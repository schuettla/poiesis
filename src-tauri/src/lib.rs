//! Project Poiesis — Tauri application backend.
//!
//! The backend is organized into subsystems that map to the implementation plan
//! (`docs/IMPLEMENTATION_PLAN.md`). Each is grown in its own phase; this module
//! wires them into the Tauri runtime and exposes the IPC command surface.

// `pub` so the `tests/eval` integration harness (EVL) can drive a real agent
// run the same way `commands/agent.rs` does, from outside the crate.
pub mod agent;
pub mod autonomy;
pub mod cloud;
mod commands;
// What `agent::turn::run_turn` takes, so the eval harness can start a turn the way
// the window does.
pub use commands::agent::TurnEnv;
pub use commands::files::DialogGrants;
pub mod connectors;
#[cfg(windows)]
mod mic_permission;
pub mod db;
mod default_app;
pub mod engines;
pub mod experiments;
pub mod experiments_report;
pub mod mac_permissions;
mod marketplace;
mod mcp;
pub mod media;
pub mod memory;
pub mod permissions;
pub mod remote;
pub mod runtime;
mod secrets;
mod telemetry;
pub mod vault;
mod tray;
pub mod voice_control;
pub mod waiting;

use tauri::{Emitter, Manager};

use db::Db;
use permissions::PermissionManager;
use runtime::{DecideManager, EmbedManager, RerankManager, RuntimeManager};

/// Application-wide error type surfaced to the frontend as a string.
#[derive(Debug, thiserror::Error)]
pub enum PoiesisError {
    #[error("{0}")]
    Message(String),
}

impl serde::Serialize for PoiesisError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

pub type PoiesisResult<T> = Result<T, PoiesisError>;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // REM-1: a second launch must not open a second copy on the same database. It brings the
    // running one forward instead. Registered first, as the plugin asks.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        tray::show_main(app);
    }));
    // REM-1: "Start with Windows". The argument keeps the window in the tray at login.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        Some(vec![tray::HIDDEN_ARG]),
    ));
    #[cfg(desktop)]
    let builder = builder.on_window_event(tray::on_window_event);
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // UPD-1: the updater plugin supplies the check/download/verify
            // machinery; `commands::updater` drives it (and stops the engines
            // before the installer runs — UPD-3). The process plugin is for the
            // relaunch on platforms where the install doesn't restart the app.
            #[cfg(desktop)]
            {
                app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle().plugin(tauri_plugin_process::init())?;
                app.handle().plugin(tauri_plugin_notification::init())?;
                app.handle().plugin(tauri_plugin_global_shortcut::Builder::new().build())?;
                commands::updater::manage(app.handle());
                // REM-1: the tray icon and the login start. The icon is what is left when the
                // window is closed.
                tray::build(app.handle())?;
                tray::hide_if_started_hidden(app.handle());
            }

            // No WebView2 microphone box: the user already asked to talk.
            #[cfg(windows)]
            mic_permission::allow_for(app.handle(), "main");

            // All local state (runtimes, models, db) lives under the app-data dir.
            let base_dir = app
                .path()
                .app_data_dir()
                .expect("could not resolve app-data directory");
            std::fs::create_dir_all(&base_dir).ok();

            // Open the SQLite database (conversations, settings, library, …).
            let db = match Db::open(&base_dir.join("poiesis.db")) {
                Ok(db) => db,
                Err(e) => {
                    // PUB-1: a database from a newer build (or one that couldn't
                    // be backed up) must be refused in words, not a panic with
                    // no window. Nothing has been written to it at this point.
                    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                    app.dialog()
                        .message(e.to_string())
                        .title("Poiesis Agent")
                        .kind(MessageDialogKind::Error)
                        .blocking_show();
                    return Err(e.into());
                }
            };
            // `CGP-3`: a refresh after a restart needs the client id the sign-in was saved with.
            cloud::chatgpt_auth::load_account(&db);
            // Content-free, opt-in only (no-ops unless the user enabled it).
            telemetry::record(&db, "app_open");

            // The durable self: markdown files the user owns, alongside models/.
            let memory =
                memory::MemoryStore::new(&base_dir).expect("failed to open the memory folder");
            // The FTS index is derived state — rebuild it from disk at startup so
            // hand-edits made outside the app are searchable.
            memory.sync_fts(&db);
            // Set aside anything a hand-edit left unreadable, and say so in the
            // activity log rather than letting it disappear quietly (HEAL-3).
            memory.quarantine_scan(&db);
            // `SKL-5`: procedures saved before Agent Skills existed become
            // skills, once. Runs before anything reads the skills folder, and
            // moves the originals to `.trash/` rather than deleting them.
            memory::recipe_legacy::migrate(&memory, &db, &base_dir.join("skills"));
            // `EXP-3`: Workspace mode became an experiment. Anyone who already has
            // a Workspace chat keeps it on, once.
            experiments::migrate(&db);
            // Drop file-undo snapshots past their retention window, so the trash
            // can't grow without bound behind the user's back.
            agent::trash::prune(&db, &base_dir);
            // BRW-1: each conversation's browsing keeps its own Chrome
            // profile — tens of megabytes — so long-dead ones are let go.
            // The profiles and screenshots sit in the folder runs are handed as their data folder,
            // `RuntimeManager::generated_media_dir`, not in the app-data root.
            let run_data = base_dir.join("generated-images");
            agent::browser::prune_profiles(&run_data);
            agent::browser::prune_screenshots(&run_data);
            // `OVR-3`: a folder saved for a job the app was closed in the middle of.
            let _ = std::fs::remove_dir_all(run_data.join("snapshots"));
            // FIX-1: fail→fix pairs hold content (arguments, error text), so
            // they're pruned on a much shorter horizon than tool_stats.
            let _ = db.prune_tool_fixes(30);
            // A read the app was closed in the middle of is not still going.
            let _ = db.end_interrupted_reads();
            // TTL-2: let short-lived facts go at startup, not only overnight.
            let swept = memory.sweep_expired(&db);
            if !swept.is_empty() {
                let _ = db.log_activity(
                    None,
                    "memory",
                    &format!("let {} expired notes go", swept.len()),
                );
                let _ = app.emit("poiesis-expiry-swept", serde_json::json!({ "count": swept.len() }));
            }
            // GLD-1: seed the built-in golden cases on first run, merging by id
            // so a user's own additions are never overwritten.
            agent::golden::seed_builtin_cases(&base_dir);
            // SKC-4: the skills that make `/init`, `/review`, `/verify`,
            // `/skillify` and `/delegate` real, written once so they can be
            // read, copied and changed like any other skill.
            agent::skillpack::seed_bundled(&base_dir, &db);
            // `TEAM-1`: the persona flagged default leads new chats, once.
            agent::leader::migrate_default_persona(&db, &memory);
            // `VLT-9`: every saved password is known to the redactor from the first moment.
            vault::system().warm(&db);
            app.manage(db);
            app.manage(memory);

            // Paths the user picks in a native dialog become readable for the
            // session — a dialog is consent, but only for what was picked.
            // Poiesis's own output (generated images, exports) is readable too.
            let grants = commands::files::DialogGrants::new();
            grants.allow_app_data(&base_dir);
            app.manage(grants);

            app.manage(RuntimeManager::new(base_dir));
            app.manage(EmbedManager::new());
            runtime::embedserver::spawn_idle_stop(app.handle().clone());
            app.manage(RerankManager::new());
            runtime::rerankserver::spawn_idle_stop(app.handle().clone());
            // `DEC-4`: the decision engine loads on first use and stops when idle.
            app.manage(DecideManager::new());
            runtime::decideserver::spawn_idle_stop(app.handle().clone());
            // VOC-1: speech engines load on first use and unload when idle.
            #[cfg(feature = "voice")]
            {
                app.manage(runtime::voice::VoiceManager::new());
                app.manage(runtime::voice_session::VoiceSessions::default());
                runtime::voice::spawn_idle_unload(app.handle().clone());
            }
            app.manage(PermissionManager::new());
            app.manage(agent::index::IndexManager::new());
            // `HRN-1`: every live run, addressable by id — what Stop and
            // mid-run steering aim at now that a turn can start other turns.
            app.manage(agent::fleet::Fleet::new());
            app.manage(commands::agent::SideQuestion::default());
            app.manage(commands::verify::VerifyRuns::default());
            app.manage(commands::scheduler::SchedulerState::new());
            commands::scheduler::spawn_ticker(app.handle().clone());
            // ART-6: artifacts are served from loopback so a preview has a real
            // origin (and therefore its own CSP, its own storage, and a URL a
            // real browser can open). Started before the first window asks for
            // the base URL; a bind failure is survivable — previews fall back to
            // the old inline rendering.
            agent::preview::start(app.handle().clone());
            // `RPC-1`: a second loopback socket, this one for a sandboxed
            // script calling the run's own tools. Bound here so the port is
            // known, but it can answer nothing until a `run_code` call arms a
            // token, and nothing arms one unless the user switched the ability
            // on in Settings → Tools.
            agent::toolrpc::start();
            // BRW-1: one browser session per conversation, closed on idle.
            app.manage(agent::browser::BrowserPool::new());
            agent::browser::spawn_idle_sweep(app.handle().clone());
            // `JOB-1`: media generation runs in the background and announces
            // itself app-wide. Also sweeps jobs a crash left mid-flight, so a
            // placeholder can't spin forever across a restart. Must come after
            // `app.manage(db)` — the sweep reads it.
            media::jobs::init(app.handle().clone());
            // `SUB-10`: the same arrangement for delegated children that outlive
            // the turn that started them. Without this handle `delegate
            // {background: true}` has nothing to spawn into and says so, rather
            // than accepting work it cannot do.
            agent::background::init(app.handle().clone());
            waiting::init(app.handle().clone());
            // `VC-2`: takes the shortcut when the experiment is on.
            app.manage(voice_control::VoiceControl::default());
            app.state::<voice_control::VoiceControl>().refresh(app.handle());
            // `REM-3`: the gateway for a phone. It reads its switch from the settings, so it
            // needs `app.manage(db)`; it does nothing until a transport hands it a message.
            let gateway = remote::Gateway::new(app.handle().clone());
            app.manage(gateway);
            app.state::<remote::Gateway>().announce_start();
            // `REM-10`: the phone link. It opens only while the switch is on.
            remote::iroh_host::start(app.handle().clone());
            // `REM-5`: the Telegram bot. It listens only while the switch is on and a token is kept.
            app.manage(remote::telegram::Telegram::default());
            remote::telegram::start(app.handle().clone());
            // `DEC-5`: the decision seam reaches its engine through this handle,
            // as `background` does. Needs `app.manage(db)` and the managers above.
            agent::decide::init(app.handle().clone());
            // `CTL-4`: refit the decision calibration when a week and enough
            // labels have gone by. Old decisions are dropped after 90 days.
            {
                let db = app.state::<db::Db>();
                let _ = db.prune_decisions(db::now_ms() - 90 * 24 * 60 * 60 * 1000);
            }
            agent::decide::seed::start_refits(app.handle().clone());
            // `USE-6a`: the small inbox's fetch loop. It does nothing while Mail
            // triage is off. Needs `app.manage(db)` and the decision seam above.
            agent::mail_sync::start(app.handle().clone());
            // `CLI-2`: find the agent apps installed on this computer, in the
            // background. Needs `app.manage(db)` above.
            commands::engines::spawn_detect_on_start(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_version,
            tray::autostart_status_cmd,
            tray::autostart_set_cmd,
            remote::cmd::remote_status_cmd,
            remote::cmd::remote_set_enabled_cmd,
            remote::cmd::remote_new_code_cmd,
            remote::cmd::remote_cancel_code_cmd,
            remote::cmd::remote_senders_cmd,
            remote::cmd::remote_remove_sender_cmd,
            remote::cmd::remote_set_control_cmd,
            remote::cmd::remote_telegram_status_cmd,
            remote::cmd::remote_telegram_connect_cmd,
            remote::cmd::remote_telegram_disconnect_cmd,
            remote::cmd::remote_telegram_code_cmd,
            commands::problem_facts_cmd,
            commands::updater::update_check_cmd,
            commands::updater::update_install_cmd,
            commands::runtime::detect_hardware_cmd,
            commands::runtime::recommend_runtime_cmd,
            commands::runtime::runtime_status_cmd,
            commands::runtime::ensure_runtime_cmd,
            commands::runtime::load_model_cmd,
            commands::runtime::stop_engine_cmd,
            commands::runtime::runtime_overview_cmd,
            commands::runtime::set_backend_override_cmd,
            commands::runtime::start_engine_cmd,
            commands::runtime::check_runtime_update_cmd,
            commands::runtime::chat_cmd,
            commands::runtime::stop_chat_cmd,
            commands::runtime::get_context_budget_cmd,
            commands::conversations::compact_conversation_cmd,
            commands::conversations::conversation_summaries_cmd,
            commands::memory::get_memory_context_cmd,
            commands::memory::context_manifest_cmd,
            commands::memory::context_sizes_cmd,
            commands::memory::context_preview_cmd,
            commands::memory::list_memory_facts_cmd,
            commands::memory::update_memory_fact_cmd,
            commands::memory::keep_memory_fact_cmd,
            commands::memory::remember_fact_cmd,
            commands::memory::list_intentions_cmd,
            commands::memory::set_fact_scope_cmd,
            commands::memory::share_memory_cmd,
            commands::memory::forget_memory_fact_cmd,
            commands::memory::restore_memory_fact_cmd,
            commands::memory::set_soul_cmd,
            commands::memory::get_profile_cmd,
            commands::memory::rebuild_profile_cmd,
            commands::memory::edit_profile_cmd,
            commands::memory::undo_profile_rebuild_cmd,
            commands::memory::open_memory_dir_cmd,
            commands::memory::export_memory_zip_cmd,
            commands::memory::list_change_proposals_cmd,
            commands::memory::update_change_proposal_text_cmd,
            commands::memory::resolve_change_proposal_cmd,
            commands::memory::make_standing_instead_cmd,
            commands::improve::improvement_group_cmd,
            commands::improve::improve_summary_cmd,
            commands::improve::delete_improve_rule_cmd,
            commands::memory::consolidate_memory_cmd,
            commands::memory::get_pending_consolidation_cmd,
            commands::memory::drop_pending_row_cmd,
            commands::memory::undo_last_tidy_cmd,
            commands::memory::apply_consolidation_cmd,
            commands::reflect::reflect_conversation_cmd,
            commands::reflect::catch_up_reflection_cmd,
            commands::reflect::list_lessons_cmd,
            commands::reflect::forget_lesson_cmd,
            commands::organism::get_vitality_cmd,
            commands::organism::get_learning_report_cmd,
            commands::episode::last_time_cmd,
            commands::memory::outdate_memory_fact_cmd,
            commands::memory::not_relevant_memory_cmd,
            commands::memory::list_earlier_versions_cmd,
            commands::memory::list_unsure_cmd,
            commands::memory::resolve_unsure_cmd,
            commands::memory::undo_belief_change_cmd,
            commands::memory::list_let_go_cmd,
            commands::memory::list_recent_changes_cmd,
            commands::organism::get_tool_health_cmd,
            commands::organism::restore_quarantined_cmd,
            commands::organism::delete_quarantined_cmd,
            commands::organism::set_surface_cmd,
            commands::organism::get_golden_status_cmd,
            commands::organism::check_golden_cmd,
            commands::conversations::list_conversations_cmd,
            commands::conversations::create_conversation_cmd,
            commands::conversations::rename_conversation_cmd,
            commands::conversations::set_conversation_model_cmd,
            commands::conversations::set_conversation_workspace_cmd,
            commands::conversations::delete_conversation_cmd,
            commands::conversations::list_messages_cmd,
            commands::conversations::append_message_cmd,
            commands::conversations::finalize_message_cmd,
            commands::conversations::set_heard_cmd,
            commands::conversations::search_messages_cmd,
            commands::conversations::list_artifacts_cmd,
            commands::conversations::list_all_artifacts_cmd,
            commands::conversations::library_artifacts_cmd,
            commands::conversations::library_sessions_cmd,
            commands::conversations::session_card_cmd,
            commands::conversations::session_board_cmd,
            commands::conversations::session_report_cmd,
            commands::conversations::session_event_cmd,
            commands::conversations::session_outputs_cmd,
            commands::conversations::session_outcomes_cmd,
            commands::conversations::list_blocks_cmd,
            commands::conversations::update_block_state_cmd,
            commands::conversations::export_conversation_cmd,
            commands::conversations::get_session_state_cmd,
            commands::conversations::set_session_state_cmd,
            commands::conversations::get_setting_cmd,
            commands::conversations::set_setting_cmd,
            commands::personas::list_personas_cmd,
            commands::personas::create_persona_cmd,
            commands::personas::update_persona_cmd,
            commands::personas::delete_persona_cmd,
            commands::personas::set_default_persona_cmd,
            commands::personas::conversation_leader_cmd,
            commands::personas::set_conversation_leader_cmd,
            commands::personas::leader_default_set_cmd,
            commands::personas::set_conversation_persona_cmd,
            commands::models::recommended_catalog_cmd,
            commands::models::search_huggingface_cmd,
            commands::models::list_repo_files_cmd,
            commands::models::list_github_models_cmd,
            commands::models::download_model_cmd,
            commands::models::add_local_model_cmd,
            commands::models::set_model_vision_file_cmd,
            commands::models::fetch_vision_file_cmd,
            commands::models::list_models_cmd,
            commands::models::delete_model_cmd,
            commands::models::set_default_model_cmd,
            commands::agent::run_turn_cmd,
            commands::agent::save_turn_cmd,
            commands::agent::steer_run_cmd,
            commands::agent::answer_question_cmd,
            commands::agent::restore_tools_cmd,
            commands::agent::side_question_cmd,
            commands::agent::cancel_side_question_cmd,
            commands::organism::checkup_cmd,
            commands::agent::rewind_cmd,
            commands::agent::changes_since_cmd,
            commands::subagents::list_subagent_runs_cmd,
            commands::subagents::list_posts_cmd,
            commands::waiting::list_waiting_cmd,
            commands::waiting::unread_sessions_cmd,
            commands::waiting::mark_seen_cmd,
            commands::waiting::mark_away_cmd,
            commands::waiting::tell_waiting_cmd,
            commands::waiting::resolve_waiting_cmd,
            commands::subagents::team_next_voice_cmd,
            commands::subagents::get_subagent_run_cmd,
            commands::subagents::stop_run_cmd,
            commands::subagents::steer_subagent_cmd,
            commands::subagents::list_agent_types_cmd,
            commands::subagents::list_delegate_targets_cmd,
            commands::usage::usage_summary_cmd,
            commands::agent::save_kept_result_cmd,
            commands::agent::resume_run_cmd,
            commands::agent::fork_conversation_cmd,
            commands::agent::record_command_cmd,
            commands::agent::conversation_commands_cmd,
            commands::agent::resolve_permission_cmd,
            commands::agent::list_toolsets_cmd,
            commands::agent::record_artifact_console_cmd,
            commands::agent::preview_base_url_cmd,
            commands::agent::clear_artifact_console_cmd,
            commands::agent::get_tool_stats_cmd,
            commands::agent::set_toolset_enabled_cmd,
            commands::imagegen::image_setup_status_cmd,
            commands::imagegen::setup_image_generation_cmd,
            commands::imagegen::install_image_engine_cmd,
            commands::desktop::desktop_status_cmd,
            commands::desktop::install_desktop_driver_cmd,
            commands::desktop::set_conversation_desktop_on_cmd,
            commands::desktop::desktop_state_cmd,
            commands::desktop::ask_mac_permission_cmd,
            commands::imagegen::image_catalog_cmd,
            commands::imagegen::list_image_models_cmd,
            commands::imagegen::download_image_model_cmd,
            commands::imagegen::download_image_catalog_model_cmd,
            commands::imagegen::generate_image_cmd,
            commands::imagegen::set_default_image_model_cmd,
            commands::imagegen::delete_image_model_cmd,
            commands::media::list_media_models_cmd,
            commands::media::generate_media_cmd,
            commands::media::cancel_media_job_cmd,
            commands::media::list_running_media_jobs_cmd,
            commands::media::media_spend_cmd,
            commands::embedgen::embed_setup_status_cmd,
            commands::embedgen::install_embed_engine_cmd,
            commands::embedgen::stop_embed_server_cmd,
            commands::embedgen::embed_switch_impact_cmd,
            commands::embedgen::embed_catalog_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_catalog_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_settings_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_status_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_download_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_delete_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_preview_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_transcribe_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_start_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_stop_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_push_audio_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_assistant_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_speak_cmd,
            #[cfg(feature = "voice")]
            commands::voice::voice_cancel_speech_cmd,
            commands::embedgen::list_embed_models_cmd,
            commands::embedgen::download_embed_model_cmd,
            commands::embedgen::set_embed_source_cmd,
            commands::embedgen::embed_cloud_catalog_cmd,
            commands::embedgen::delete_embed_model_cmd,
            commands::rerankgen::rerank_setup_status_cmd,
            commands::rerankgen::install_rerank_engine_cmd,
            commands::rerankgen::stop_rerank_server_cmd,
            commands::rerankgen::set_rerank_enabled_cmd,
            commands::rerankgen::rerank_catalog_cmd,
            commands::rerankgen::list_rerank_models_cmd,
            commands::rerankgen::download_rerank_model_cmd,
            commands::rerankgen::set_default_rerank_model_cmd,
            commands::rerankgen::delete_rerank_model_cmd,
            commands::decide::decide_status_cmd,
            commands::decide::decide_policy_cmd,
            commands::decide::decisions_list_cmd,
            commands::decide::classify_correct_cmd,
            commands::decide::steer_answer_cmd,
            commands::decide::composer_hint_cmd,
            commands::decide::composer_hint_label_cmd,
            commands::decide::pick_model_cmd,
            commands::decide::model_pick_warm_cmd,
            commands::decide::model_pick_ready_cmd,
            commands::decide::decide_calibration_unfinished_cmd,
            commands::decide::model_pick_label_cmd,
            commands::decide::reopen_plan_item_cmd,
            commands::decide::decide_calibration_cmd,
            commands::decide::run_decisions_cmd,
            commands::decide::receipt_wrong_cmd,
            commands::decide::decide_start_cmd,
            commands::decide::calibrate_decide_cmd,
            commands::decide::decide_models_cmd,
            commands::decide::download_decide_model_cmd,
            commands::decide::set_default_decide_model_cmd,
            commands::decide::delete_decide_model_cmd,
            commands::decide::set_decide_placement_cmd,
            commands::decide::decide_cloud_catalog_cmd,
            commands::decide::decide_cloud_probe_cmd,
            commands::decide::decide_cloud_select_cmd,
            commands::decide::set_decide_backend_cmd,
            commands::decide::set_decide_purpose_cloud_cmd,
            commands::decide::decide_cloud_status_cmd,
            commands::decide::decide_usage_cmd,
            commands::experiments::experiments_list_cmd,
            commands::experiments::set_experiment_cmd,
            commands::voice_control::voice_control_open_cmd,
            commands::voice_control::voice_control_close_cmd,
            commands::voice_control::voice_control_state_cmd,
            commands::voice_control::voice_control_say_cmd,
            commands::voice_control::voice_control_answer_cmd,
            commands::voice_control::voice_control_stop_cmd,
            commands::voice_control::voice_control_shortcut_cmd,
            commands::voice_control::voice_control_mode_cmd,
            commands::voice_control::voice_control_show_cmd,
            commands::voice_control::voice_control_point_cmd,
            commands::voice_control::voice_control_live_check_cmd,
            commands::experiments::experiments_seen_cmd,
            commands::experiments::experiment_report_cmd,
            commands::experiments::experiment_reset_cmd,
            commands::index::index_status_cmd,
            commands::index::should_auto_index_cmd,
            commands::index::estimate_index_cmd,
            commands::index::build_index_cmd,
            commands::index::reread_index_cmd,
            commands::index::cancel_index_cmd,
            commands::index::forget_index_cmd,
            commands::index::list_index_roots_cmd,
            commands::index::running_index_cmd,
            commands::permissions::list_permissions_cmd,
            commands::permissions::add_permission_cmd,
            commands::permissions::revoke_permission_cmd,
            commands::permissions::list_activity_cmd,
            commands::browser::browser_state_cmd,
            commands::browser::stop_browser_cmd,
            commands::browser::forget_browser_session_cmd,
            commands::browser::list_capability_grants_cmd,
            commands::browser::revoke_capability_grant_cmd,
            commands::browser::save_offered_login_cmd,
            commands::browser::dismiss_login_offer_cmd,
            commands::vault::vault_state_cmd,
            commands::vault::vault_add_cmd,
            commands::vault::vault_update_cmd,
            commands::vault::vault_delete_cmd,
            commands::vault::vault_show_cmd,
            commands::vault::vault_copy_cmd,
            commands::vault::vault_code_cmd,
            commands::vault::vault_edit_load_cmd,
            commands::vault::vault_uses_cmd,
            commands::vault::vault_set_auto_cmd,
            commands::vault::vault_import_preview_cmd,
            commands::vault::vault_import_cmd,
            commands::vault::vault_forget_signins_cmd,
            commands::connectors::add_connector_cmd,
            commands::connectors::list_connectors_cmd,
            commands::connectors::set_connector_policy_cmd,
            commands::connectors::set_tool_kind_cmd,
            commands::connectors::test_connector_cmd,
            commands::connectors::set_connector_enabled_cmd,
            commands::connectors::delete_connector_cmd,
            commands::connectors::export_connectors_cmd,
            commands::connectors::list_mcp_prompts_cmd,
            commands::connectors::get_mcp_prompt_cmd,
            commands::connectors::import_connectors_cmd,
            commands::composio::composio_status_cmd,
            commands::composio::composio_save_key_cmd,
            commands::composio::composio_remove_key_cmd,
            commands::composio::composio_refresh_cmd,
            commands::composio::composio_accounts_cmd,
            commands::composio::composio_connect_cmd,
            commands::composio::composio_reconnect_cmd,
            commands::composio::composio_cancel_cmd,
            commands::composio::composio_disconnect_cmd,
            commands::composio::composio_record_cmd,
            commands::composio::composio_catalog_cmd,
            commands::composio::composio_app_tools_cmd,
            commands::composio::composio_rename_cmd,
            commands::composio::get_persona_app_grants_cmd,
            commands::composio::set_persona_app_grants_cmd,
            commands::composio::composio_usage_cmd,
            commands::cloud::list_providers_cmd,
            commands::cloud::set_provider_key_cmd,
            commands::cloud::verify_provider_key_cmd,
            commands::cloud::clear_provider_key_cmd,
            commands::cloud::chatgpt_sign_in_cmd,
            commands::cloud::chatgpt_sign_in_cancel_cmd,
            commands::cloud::chatgpt_sign_out_cmd,
            commands::cloud::list_cloud_models_cmd,
            commands::endpoints::list_endpoints_cmd,
            commands::endpoints::add_endpoint_cmd,
            commands::endpoints::update_endpoint_cmd,
            commands::endpoints::set_endpoint_enabled_cmd,
            commands::endpoints::delete_endpoint_cmd,
            commands::endpoints::test_endpoint_cmd,
            commands::endpoints::list_endpoint_models_cmd,
            commands::engines::engines_list_cmd,
            commands::engines::engines_detect_cmd,
            commands::engines::engines_mark_seen_cmd,
            commands::engines::engines_probe_cmd,
            commands::engines::engines_update_cmd,
            commands::engines::engines_add_acp_cmd,
            commands::engines::engines_add_agui_cmd,
            commands::engines::engines_remove_cmd,
            commands::engines::engines_set_key_cmd,
            commands::engines::engines_clear_key_cmd,
            commands::engines::engines_open_login_cmd,
            commands::engines::engines_test_cmd,
            commands::engines::engines_models_cmd,
            commands::engines::engines_rule_add_cmd,
            commands::engines::engines_rule_update_cmd,
            commands::engines::engines_rule_delete_cmd,
            commands::engines::engines_rules_reorder_cmd,
            commands::engines::engines_rules_reset_cmd,
            commands::engines::engines_undo_handover_cmd,
            commands::engines::engines_prematch_counts_cmd,
            commands::engines::engines_continue_cmd,
            commands::engines::outside_sessions_cmd,
            commands::engines::engines_route_preview_cmd,
            commands::engines::set_conversation_engines_off_cmd,
            commands::ways::presets_list_cmd,
            commands::ways::skip_move_cmd,
            commands::ways::switch_run_style_cmd,
            commands::ways::branch_view_cmd,
            commands::ways::set_conversation_style_cmd,
            commands::ways_self::ways_view_cmd,
            commands::ways_self::way_add_cmd,
            commands::ways_self::way_update_cmd,
            commands::ways_self::preset_rule_cmd,
            commands::ways_self::preset_create_cmd,
            commands::ways_self::preset_update_cmd,
            commands::ways_self::preset_delete_cmd,
            commands::ways_self::preset_restore_cmd,
            commands::ways_self::style_default_set_cmd,
            commands::ways_self::conversation_default_style_cmd,
            commands::ways_self::preset_history_cmd,
            commands::ways_self::preset_back_cmd,
            commands::ways_self::preset_merge_cmd,
            commands::ways_self::way_proposal_answer_cmd,
            commands::ways_self::ways_undo_cmd,
            commands::ways_self::ways_go_back_cmd,
            commands::ways_self::ways_growth_cmd,
            commands::teams::teams_list_cmd,
            commands::teams::team_get_cmd,
            commands::teams::team_save_cmd,
            commands::teams::team_delete_cmd,
            commands::teams::team_history_cmd,
            commands::teams::team_back_cmd,
            commands::teams::team_shape_lines_cmd,
            commands::teams::team_blank_cmd,
            commands::teams::team_from_session_cmd,
            commands::teams::team_asked_cmd,
            commands::projects::list_projects_cmd,
            commands::projects::create_project_cmd,
            commands::projects::rename_project_cmd,
            commands::projects::set_project_instructions_cmd,
            commands::projects::similar_project_cmd,
            commands::projects::set_project_root_cmd,
            commands::projects::set_project_trust_cmd,
            commands::projects::set_project_archived_cmd,
            commands::projects::set_project_tabs_cmd,
            commands::projects::set_conversation_project_cmd,
            commands::projects::list_project_conversations_cmd,
            commands::projects::project_card_cmd,
            commands::projects::set_project_exec_policy_cmd,
            commands::projects::set_project_task_allowed_cmd,
            commands::projects::set_project_commands_cmd,
            commands::projects::conversation_changes_cmd,
            commands::projects::undo_changes_cmd,
            commands::projects::keep_changes_cmd,
            commands::projects::run_code_artifact_cmd,
            commands::files::pick_folder_cmd,
            commands::files::pick_files_cmd,
            commands::files::stash_dropped_file_cmd,
            commands::files::pick_zip_file_cmd,
            commands::files::set_conversation_folder_cmd,
            commands::files::set_conversation_trust_cmd,
            commands::files::read_dir_tree_cmd,
            commands::files::list_folder_files_cmd,
            commands::files::data_dir_overview_cmd,
            commands::files::read_text_file_cmd,
            commands::files::read_file_for_edit_cmd,
            commands::files::write_text_file_cmd,
            commands::files::open_path_cmd,
            commands::files::reveal_path_cmd,
            commands::files::default_app_cmd,
            commands::files::copy_file_cmd,
            commands::files::save_artifact_to_folder_cmd,
            commands::files::list_trash_cmd,
            commands::files::undo_file_op_cmd,
            commands::files::find_duplicates_cmd,
            commands::files::trash_file_cmd,
            commands::attachments::read_image_data_uri_cmd,
            commands::attachments::save_artifact_cmd,
            commands::scheduler::list_scheduler_jobs_cmd,
            commands::scheduler::create_scheduler_job_cmd,
            commands::scheduler::update_scheduler_job_cmd,
            commands::scheduler::delete_scheduler_job_cmd,
            commands::scheduler::run_scheduler_job_now_cmd,
            commands::scheduler::scheduler_status_cmd,
            commands::scheduler::note_user_input_cmd,
            commands::scheduler::stop_scheduler_job_cmd,
            commands::scheduler::get_scheduler_digest_cmd,
            commands::scheduler::mark_digest_read_cmd,
            commands::mail::add_mail_account_cmd,
            commands::mail::list_mail_accounts_cmd,
            commands::mail::test_mail_account_cmd,
            commands::mail::set_mail_account_enabled_cmd,
            commands::mail::delete_mail_account_cmd,
            commands::mail::mail_inbox_cmd,
            commands::mail::mail_sync_now_cmd,
            commands::mail::mail_retag_cmd,
            commands::mail::mail_categories_cmd,
            commands::mail::set_mail_categories_cmd,
            commands::verify::verify_message_cmd,
            commands::verify::verify_cancel_cmd,
            commands::verify::verify_list_cmd,
            commands::verify::verify_mark_cmd,
            commands::verify::verify_revise_cmd,
            commands::verify::verify_review_cmd,
            commands::skills::list_skills_cmd,
            commands::skills::set_skill_enabled_cmd,
            commands::skills::create_skill_cmd,
            commands::skills::update_skill_cmd,
            commands::skills::install_skill_cmd,
            commands::skills::install_skill_zip_cmd,
            commands::skills::forget_skill_cmd,
            commands::skills::skill_surface_cmd,
            commands::skills::skill_body_cmd,
            commands::skills::scan_skill_text_cmd,
            commands::skills::personal_skills_dir_cmd,
            commands::skills::discoverable_skill_imports_cmd,
            commands::skills::import_skills_cmd,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Poiesis application")
        .run(|app_handle, event| {
            // REM-1: with the window closed and the setting on, the app stays in the
            // tray. A real exit (code set) is never held back.
            let held_back = tray::on_run_event(app_handle, &event);
            // Lifecycle safety (§7.4): terminate the engine on exit so no orphan
            // process holds VRAM. Not when the exit was held back: the app lives on.
            if let tauri::RunEvent::ExitRequested { .. } = event {
                if !held_back {
                    shutdown_engines(app_handle);
                }
            }
        });
}

/// Stop every supervised child process. Called on normal exit and before the
/// updater hands over to the installer, so a new engine added here is covered
/// by both. Voice runs in-process and the image engine spawns no child, so
/// neither has anything to stop.
pub(crate) fn shutdown_engines(app: &tauri::AppHandle) {
    if let Some(mgr) = app.try_state::<RuntimeManager>() {
        tauri::async_runtime::block_on(mgr.stop());
    }
    if let Some(mgr) = app.try_state::<EmbedManager>() {
        tauri::async_runtime::block_on(mgr.stop());
    }
    if let Some(mgr) = app.try_state::<RerankManager>() {
        tauri::async_runtime::block_on(mgr.stop());
    }
    if let Some(mgr) = app.try_state::<DecideManager>() {
        tauri::async_runtime::block_on(mgr.stop());
    }
}
