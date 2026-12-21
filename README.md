# Poiesis Agent

**The agent that tends to itself.** Poiesis Agent is a local-first desktop agent
for Windows, macOS (Apple Silicon) and Linux. It runs models on your own
computer, works with your files, your browser and your apps, remembers what it
learns about you, and shows you every change it makes to itself. Add your own
cloud key if you want a hosted model too. Free, under the MIT license.

**[Download](#download)** · **[Features](#features)** · **[Privacy](#privacy--security)** · **[Build it yourself](#quick-start)**

<p align="center">
  <img src="public/screenshots/4-desktop-answer.png" width="100%" alt="The Poiesis window: a question about an invoice, the answer found in the attached folder, and a note that the agent will remember where invoices are, with Undo." />
</p>
<p align="center"><em>Ask about your own files. When it learns something, it says so, and you can undo it.</em></p>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="public/screenshots/2-chat-running.png" alt="A chat where the agent searches, reads and edits files, one step per line." />
      <p><strong>Watch it work.</strong> Every step is shown. Local and cloud models share one chat.</p>
    </td>
    <td width="50%" valign="top">
      <img src="public/screenshots/11-vault.png" alt="The Vault page: saved website logins on the left, one login and its history on the right." />
      <p><strong>It signs in for you.</strong> The model never sees your password.</p>
    </td>
  </tr>
</table>

<p align="center">
  <img src="public/screenshots/5-phone-home.png" width="260" alt="Phone app home screen: one step waiting for your yes, then your chats." />
  &nbsp;
  <img src="public/screenshots/6-phone-ask.png" width="260" alt="Phone app: Poiesis asks before it moves a file." />
  &nbsp;
  <img src="public/screenshots/7-phone-voice.png" width="260" alt="Phone app: voice input is listening." />
</p>
<p align="center"><em>Your desktop agent on your phone: answer its questions, or just talk to it. The Android app is built from source for now.</em></p>

## Why Poiesis

- **Your computer, your data.** Chat with local models. Your memory is plain
  markdown files you can open, edit and delete.
- **It looks after itself.** It learns from its mistakes, sets damaged files
  aside, and puts back a change to itself that made it worse. You decide what it
  may change.
- **It does real work.** Files and folders, code and tests, web search, a
  [browser with a password Vault](#the-browser-and-the-vault), mail, connected
  apps and [your own MCP servers](#your-own-mcp-servers-settings--apps--mcp-servers).
- **It can work in your other apps.** An experiment lets it [use the apps on
  your desktop](#using-your-desktop-apps-experiment) in the background, and
  [you can just say what you want](#voice-control-experiment) from any app or
  from your phone.
- **A whole team if you need one.** Helper agents, [personas and teams](#personas-and-teams-settings--personas--teams),
  and handover to [Claude Code, Codex and OpenCode](#handing-work-to-agent-apps-you-already-have).
- **It asks before it matters.** By default it asks before it changes a file,
  sends, buys or opens a new website. Folders stay closed until you open them.
- **With you when you are away.** [Scheduled tasks](#tasks-scheduled-work), a
  [phone app or Telegram bot](#reach-it-from-your-phone-settings--remote), and
  [voice](#talking-to-it) that runs on your own processor.

## Download

**[Download the latest release](https://github.com/schuettla/poiesis/releases/latest)**
and pick the file for your system:

| System | File | Notes |
|---|---|---|
| **Windows** 10 or 11, 64-bit | `…_x64-setup.exe` (or `…_x64_en-US.msi`) | The installer isn't code-signed yet, so Windows may show "Windows protected your PC". Choose **More info → Run anyway**. |
| **macOS** on Apple Silicon (M1 or newer) | `…_aarch64.dmg` | Not notarised by Apple. The first time, open it from **System Settings → Privacy & Security → Open Anyway** (or `xattr -dr com.apple.quarantine "/Applications/Poiesis Agent.app"`). Intel Macs aren't supported. |
| **Linux**, 64-bit, glibc 2.39 or newer (Ubuntu 24.04 or newer) | `…_amd64.AppImage` or `…_amd64.deb` | Make the AppImage executable (`chmod +x`) first. Saving keys needs a Secret Service (GNOME Keyring or KWallet). |

Installed copies check for newer releases themselves and always ask before
installing one. The AppImage replaces itself without a password; the `.deb`
installs through `pkexec`, so Linux asks for your password on each update. The
macOS and Linux builds are new and have had less testing than Windows.

To build it yourself instead, see Quick start below.

## Where the name comes from

**Poiesis Agent** takes its name from *autopoiesis* (Maturana & Varela): a
system that continuously produces and repairs the components that constitute
it. It doesn't just use its memory, instructions, and procedures — it
maintains them: it observes its own mistakes, distills lessons, repairs
degraded parts, and evolves its own way of working, with you as the boundary
that decides what may change.

## What Poiesis Agent remembers

Everything the agent knows about you lives as **plain markdown files on your
device**, under the app-data directory — readable, editable, and deletable in
any text editor, with no database in the way:

```
memory/
├─ MEMORY.md      the index injected into every conversation
├─ SOUL.md        standing instructions — yours; the agent only proposes edits
├─ PROFILE.md     the agent's own synthesis of how you like to be worked with
├─ facts/         durable facts about you, one file each
└─ lessons/       what it learned from its own mistakes
```

Procedures live next door in `skills/` as **Agent Skills** — plain `SKILL.md`
folders in an open format, so one you already use with another agent works here
unchanged (see [Agent Skills](#agent-skills-settings--skills)).

It writes to these by itself, and **every self-write is visible the moment it
happens** — a quiet toast with an Undo, not a log entry you'd have to go
looking for. What it may change without asking is set per class in
**Self → Autonomy**: *Auto with undo*, *Ask first*, or *Off*. Anything on
"Ask first" waits as a proposal you accept or decline.

- **Recall by meaning.** Memories and lessons surface when they're *relevant*,
  not when they happen to share words with your question — a locally-run
  embedding model does the matching. Without it the agent falls back to
  keyword search and says so rather than pretending.
- **Reflection.** When a conversation ends, it reads back over it and draws a
  lesson if there's one worth keeping. A critic gate checks the lesson before
  it's allowed in; what fails is demoted to a proposal, not silently dropped.
- **Self-repair.** A memory file it can't parse is quarantined rather than
  deleted, and surfaced in **Self → Health** so you can fix or discard it. Tools
  that have been failing lately are noted to itself, so it routes around the
  damage.
- **Self-check.** Every change it makes to itself is checked against a small set
  of fixed behavioural contracts — *does it still call `memory` when asked to
  remember something; does a web page telling it to ignore its instructions
  still fail to work.* A change that makes it worse is put back, and it tells
  you it did.

---

## Quick start

```sh
npm install
npm run tauri dev      # builds the Rust backend + frontend, opens the app
```

The first launch compiles the Rust backend (a few minutes) and opens the desktop
window. From there:

1. **Models** → download a local model (it detects your GPU and shows which models
   "Run great / slowly / Won't fit"), or add one by Hugging Face repo / GitHub / URL.
2. Start chatting. Toggle the **⚒ tools** button in the composer to let the
   assistant act.
3. **Attach a folder** in the right-hand sidebar and the agent reads it, so you
   can ask questions phrased in your own words rather than the file's. The
   folder joins a **project**, so the next chat you start there already has it.
4. **To create images or video:** just ask for one in the conversation — "draw a
   fox in the snow". Pick where it's made from the same model picker you pick a
   chat model from (see [Making images and video](#making-images-and-video)).
5. Type **/** (or press the `/` button beside the `+`) to *do* things rather
   than say them: stop, branch, rewind, set a goal, hand a job to another
   agent, connect an app. See [The `/` menu](#the--menu).
6. Everything else lives behind the **cog** at the bottom of the left rail:
   General, **Models** (what you can use), **Providers** (where it comes from),
   **Runtime** (what runs on this PC), **External agents**, Tools, **Skills**,
   **Apps**, **Vault** (website logins), **Remote** (your phone and Telegram), **Self** (memory, lessons,
   health, autonomy), **Tasks** (scheduled work), Mail, Activity, Usage,
   **Experiments**, Working dir and About.

By default the app runs in **Simple** mode, which keeps the machinery out of
the way. **Settings → General → Chat detail → Everything** reveals the engine
controls, per-tool toggles and other expert surfaces.

### Prerequisites

| Requirement | Notes |
|---|---|
| **Rust** (via [rustup](https://rustup.rs)) | Backend language |
| **Node.js 18+** and npm | Frontend toolchain |
| **Windows:** MSVC C++ Build Tools | The Rust linker (Visual Studio Build Tools → "Desktop development with C++") |
| **Windows:** WebView2 runtime | Ships with Windows 11; the installer bootstraps it on Windows 10 |
| **macOS:** Xcode Command Line Tools | `xcode-select --install` |
| **Linux:** system libraries | On Ubuntu 24.04: `sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf libxdo-dev libssl-dev libxcb1-dev libxrandr-dev libdbus-1-dev libpipewire-0.3-dev libwayland-dev libegl-dev libgbm-dev` (the same list the release workflow installs) |

**No CUDA toolkit needed** — Poiesis downloads prebuilt engine binaries rather than
compiling anything. GPU acceleration (CUDA / Vulkan / ROCm, Metal on a Mac) is
auto-selected from your hardware.

---

## Commands

| Command | What it does |
|---|---|
| `npm run tauri dev` | Full app in dev mode (Rust + frontend, hot-reload UI) |
| `npm run dev` | **Frontend-only** preview in a browser at `http://localhost:1420` (mock data, no backend) — fast UI iteration |
| `npm run tauri build` | Production build + installers for the system you build on |
| `npm run build` | Type-check + build the frontend bundle only |
| `npx tsc --noEmit` | Type-check the frontend without emitting |
| `npm test` | Frontend unit tests (vitest) |
| `cd src-tauri && cargo test` | Run the Rust backend test suite |
| `cd src-tauri && cargo build` | Compile the backend only |

### Building a release installer

```sh
npm run tauri build
```

Output lands in `src-tauri/target/release/bundle/`: the `.msi` and NSIS `.exe`
on Windows (with the WebView2 bootstrapper embedded), the `.app` and `.dmg` on
macOS, the AppImage, `.deb` and `.rpm` on Linux.

Official releases come from the `release` GitHub workflow, which builds all
three systems into one draft release with a signed `latest.json` for the
updater. It needs four secrets: `TAURI_SIGNING_PRIVATE_KEY` and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (the updater key, not its public key) and
`MAC_CERT_P12` and `MAC_CERT_PASSWORD` (a self-signed code-signing certificate,
see `plans/CROSS_PLATFORM_PLAN.md` D-1). Line endings pasted into a secret are
stripped by the workflow.

### Building the phone app

The Android companion lives in `mobile/` and is built on your own machine, not
in CI. It needs Android Studio, the Android SDK and NDK 28.2. From PowerShell:

```powershell
cd mobile
. .\android-env.ps1                    # sets JAVA_HOME, ANDROID_HOME, NDK_HOME for this session
npx tauri android build --apk --debug  # an APK to install with adb
npx tauri android build --aab          # the signed bundle for the Play Store
```

The release build is signed with the upload key named in
`mobile/src-tauri/gen/android/keystore.properties` (`storeFile`, `storePassword`,
`keyAlias`, `keyPassword`). That file is git-ignored and exists only on the
machine that builds the app; keep the key outside the repo. Without it the
release build is left unsigned. Raise `version` in
`mobile/src-tauri/tauri.conf.json` before each upload: the Play Store needs a
higher version code every time.

---

## Features

### Local models & runtime
- Hardware survey (GPU / VRAM / RAM / CPU ISA) → automatic llama.cpp **backend
  selection** (CUDA 12/13, Vulkan, HIP/ROCm, SYCL, CPU AVX-512/AVX2/baseline;
  Metal on Apple Silicon).
- Runtime provisioning: streamed, resumable **download** of the matching prebuilt
  `llama-server`, unpack, and a manual **backend override** in the Engine view.
- Engine lifecycle: dynamic loopback port, **per-session random auth token**,
  health-gated readiness, and kill-on-exit — including a Win32 **Job Object** so an
  ungraceful crash can't orphan the engine and leak VRAM. On Linux the kernel
  kills the engine if the app dies (`PR_SET_PDEATHSIG`); on macOS a normal quit
  or update still stops it, but a crash can leave it running.
- A **watchdog** restarts a crashed engine with backoff, capped per rolling hour
  so it can't loop forever, and says so in **Self → Health**.
- **Marketplace:** curated recommendations + Hugging Face / GitHub discovery,
  fit badges, quant slider, one-click download, local library management.

### Chat & persistence
- Streaming responses with a **Stop** control and an inline **agent-run timeline**.
- SQLite-backed history with **FTS5 full-text search** in the sidebar.
- Markdown + code rendering; adjustable reading size; light/dark ("Paper / Slate").
- **"What I'm working from"** — a read-only panel showing every layer that fed a
  turn: instructions, what it remembers about you, what it recalled, which files
  it read. Nothing about the prompt is hidden from you.

### Tabs and the sidebar
Everything you have open sits in **one tab strip** in the header: chats, single
items (a file, an artifact, one agent's run, one file's patch) and routes such
as Settings or a project. Opening something never throws away what you were
looking at, and the strip comes back as you left it after a restart.

- **One thing is a tab; an overview is the sidebar.** The right sidebar has its
  own row of sections: Files, Artifacts, Agents, Browser and **Changes**. A row
  in any of them opens that one item as a tab, shown full width where the chat
  is shown.
- **The agent may move the sidebar, never your tabs.** When it starts browsing,
  starts a child agent, makes an artifact or first edits a file, the sidebar
  switches to the matching section. It never opens or focuses a tab, because a
  tab can take the chat you are typing in off the screen.
- **An item remembers its chat.** Pressing a tab that belongs to another chat
  makes that chat live first. Closing a tab never switches chats.

### Projects
A project is **a named group of chats that share a context**. A folder is
something a project may have, not what it is: a project about a book, a job
search or a person you are helping works without one.

- **New project** in the left rail makes one; attaching a folder to a chat
  creates or joins the project for that folder, so nobody has to think about
  projects to benefit from them.
- The **project view** (a tab) holds its name, **instructions** added to every
  chat in it, its working folder and trust level, and its chats. Chats can be
  moved in, between and out of projects; that never touches their messages or
  anything on disk.
- **Memory can belong to a project.** A fact saved during a chat in a project is
  tagged with it and is not recalled in other projects. Untagged memory stays
  shared everywhere.
- Archiving hides a project. There is no "delete project", because it would read
  as "delete my files".

### Plans a run works through
For work with several parts, the agent writes a short plan first and ticks it
off as it goes. The plan card sits above the timeline, and a dropped item says
why. A run that tries to finish with its plan half done is asked once to either
continue or revise the plan, so the card does not end up claiming work that
never happened.

### Working on code
Poiesis is not an IDE, but in a project with a folder it can check its own work
and show you exactly what it changed.

- **It knows the project.** A project card is detected from the folder:
  languages, manifests (`package.json`, `Cargo.toml`, `pyproject.toml`,
  `go.mod`, `Makefile`, `*.sln`), the tasks they declare, and the git branch.
  `AGENTS.md` or `CLAUDE.md` is read into every chat there. The folder header
  shows this as chips, with a **Tasks** list.
- **Read before edit.** It cannot edit a file it has not read in this run, or
  one that changed since. File reads come back with line numbers.
- **It runs the project's own tasks** (`run_task`): build, check, test, lint,
  as the project declares them, in the project folder. Output streams into the
  timeline; the result reads `passed`, `2 failed` or `12 errors`, and each
  finding is a `file:line` row that opens the file at that line. Output from
  rustc/cargo, tsc, msbuild, eslint, pytest, Python tracebacks, go and Node's
  test runner is understood; anything else falls back to the last lines.
- **Asking is the default.** Per project: *Off*, *Ask* (with "always allow this
  task") or *Allow*; the default for all projects is in Settings → Tools. A
  read-only folder never runs a task. Free-form commands (`run_command`) exist
  only in "Show me everything" mode, per project, always ask, and never go
  through a shell.
- **The Changes view.** Every file the agent changed since you last pressed
  **Keep all**, with `+N / −M`, a two-gutter patch, **Undo** per file and
  **Undo all**. A file's patch opens as a tab; a file tab the agent changed shows
  a dot in place of its ×, and the dot jumps to the patch. The patch is built
  from the agent's own undo snapshots, never from `git diff`, so your own
  uncommitted work is never shown as the agent's.
- **It says when it did not check.** A run that edited code with a check task
  available and never ran it is reminded once; if tasks are off, it is told to
  say plainly that the change is unverified.
- **Code navigation.** `find_symbol` lists where a function, type or constant is
  defined, then where it is used, for Rust, TypeScript, JavaScript, Python and
  Go (tree-sitter, no language servers). The folder index chunks code on
  function boundaries.
- **Run a code artifact.** A Python or Node artifact gets a **Run** button, with
  its output and any traceback shown below the source.
- A **Builder** persona preset bundles the tools for this: file access, folder
  reading, code execution, project tasks and delegation.

### Running work you can steer

A turn is not a black box you wait out. While the agent works you can talk to
it, watch what it is doing, and stop it without losing what it found.

- **Type while it works.** What you send lands between steps — never inside a
  half-finished tool call — and the agent picks it up on its next move. The
  message shows in the transcript straight away, marked as sent mid-run.
- **Stop keeps the work.** Stopping ends the run with whatever it had, labelled
  as stopped rather than passed off as a finished answer.
- **Limits end with an answer.** When a run reaches its step or time budget it
  gets one last tool-free turn to say what it found, instead of failing and
  throwing the work away. The same applies when a model goes quiet after doing
  real work: it is asked once for the answer rather than showing you a blank.
- **A run meter** under the timeline says what the run is doing right now —
  `searched job market · 0:41 · context 38%`, or `thinking`, or `working`
  between steps. It says `about 12k in context` rather than inventing a
  percentage when the model's window is unknown. It deliberately does *not* show
  the step budget: that is a limit, and a limit is not a status.
- **Several things at once.** Independent tool calls — searches, reads — run
  together and are drawn as one `3 things at once` band, settling back into
  ordinary rows in the order they were asked for. Anything that writes, or
  drives a live session, stays strictly in order.
- **Big results are kept, not pasted.** A tool output over 8 KB goes to disk;
  the model gets a preview and a handle it can read or search, and you get the
  whole thing behind a disclosure, with a **Save to the working folder** action.

### Handing work to other agents
The agent can split a job across several agents working at the same time, each
with its own fresh context, and it writes the final answer itself.

- **A child is a real run in its own chat** — its own transcript, artifacts and
  timeline — not a prompt trick. You can open it and read it live.
- **A child is never more powerful than its parent.** Toolsets, working folder
  and trust are inherited and can only be narrowed, and by default a child
  cannot delegate again.
- **Watch, redirect, or stop each one.** The Fleet card in the turn shows what
  each agent is doing right now; the **Agents** panel opens any of them. Stop on
  the composer stops the whole tree, and says so before you press it.
- **Permission prompts say who is asking** — *the researcher agent I started
  wants to…* — and queue rather than replacing one another.
- **In the background.** Ask for it and the agents keep working after the turn
  ends; the conversation stays usable and a toast points back when one finishes.
  More than three at a time queue. Personas marked *spawnable* become agent
  types the lead can pick by description.
- **For work that repeats, make it a team.** A team fixes who does what, who
  checks whom and what it may cost — see
  [Personas and teams](#personas-and-teams-settings--personas--teams).

### Going back, and carrying on
Every run is written to an append-only session log — the model's own view of the
conversation, kept apart from what you read.

- **Try again** replaces the last answer: the same message, attachments included,
  is asked again in the same chat.
- **Rewind** removes a message and everything after it, can take back the file
  changes made since, and puts your words back in the box.
- **Fork** carries on from any answer in a new chat and leaves this one as it is.
  These sit as icons under each answer, next to **Copy**.
- **Your own messages** have **Copy**, **Try again** and **Edit** on hover. Edit
  changes the words where they stand and starts again from there. Both remove what
  came after that message from the chat.
- **Continue where I stopped** resumes a run that was stopped, timed out or hit
  its step limit, with every tool result intact, so it does not repeat work you
  already paid for.
- **Honest compaction.** When a long chat is summarized, the divider says how
  many messages stand behind the summary and that they are all still there. Every
  compaction is kept, so a summary written from an earlier summary says so and
  the earlier versions stay readable.

### Handing work to agent apps you already have
Claude Code, Codex and OpenCode are excellent at long coding jobs, and many
people pay for them by subscription. Poiesis can hand them a job and keep the
conversation, the memory and the final word.

- **A delegation target, not a replacement engine.** The agent app runs as a
  child of the run, the same way a child agent does: its own conversation, a
  Fleet card with what it is doing right now, Stop, a transcript you can open,
  and a report back to the lead. Each runs **headless over its own structured
  protocol** (no screen scraping); its approval requests come to Poiesis's own
  permission panel, labelled with who is asking.
- **Settings → External agents** finds the ones you have installed (including
  the Claude Code that ships inside the VS Code extension), probes them, shows
  who pays (*your plan*, *an API key*, *free*), and has a **Try it** button
  that can't change anything on disk.
- **You see the rules for when it hands work over.** Per agent: a mode (*Only
  when you ask* / *Suggest it, I confirm* / *Hand over on its own*), plain
  language **"Use it for" / "Don't use it for"** lines the lead reads and cites,
  and hard **guards** checked in Rust (code projects only, never in a read-only
  folder, a cap per chat). In *suggest* mode a **handover card** asks first, and
  *Always for this* relaxes one rule at a time. A rule you keep overriding
  becomes a proposal to edit it, never a silent change. **Try a request**
  previews what the lead would do.
- **Ask for one directly.** `/delegate [agent] <task>` always wins over mode and
  rules (never over guards), `/external off` turns agents off for a chat, and a
  persona can be set to *run on* one agent.
- **They can use your memory, and your connected apps, if you let them.** Two
  separate switches per agent, both off: *Let it use my memory* and *Let it use
  my connected apps*. Either way the agent talks to a loopback endpoint Poiesis
  runs with a per-run token; it never sees your Composio key or your other
  secrets, and a connected-app call goes through the same read/change/send gate
  as one the lead makes.
- **Cost stays visible.** Settings → Usage has an *Agent apps* section.
- **Honest about what's flaky.** Codex's model skips the tools Poiesis offers
  about half the time; Claude Code and OpenCode pass. Windows with no Codex
  sandbox set up makes every step ask.

### Connected apps (Settings → Apps)
Notion, Slack, Calendar, Linear, Sheets and hundreds more, connected from the
chat or the Apps page — nothing sends, posts or pays without you seeing it.

- **Composio Connect** is the default: paste the `ck_` key from your own
  Composio account and the model is offered four meta-tools (search, read the
  schema, run, manage connections) instead of a thousand. There is no hosted
  Poiesis broker; the key stays in the OS credential store. A developer
  `ak_` key still works as the advanced option.
- **Connect from the conversation.** Ask for something in an app that isn't
  connected and a **connect card** appears in the turn; the run pauses, you sign
  in, and it carries on. Several accounts per app are supported (a name each);
  with more than one, the model has to say which.
- **Every connector call is sorted into read, change or send** — Composio's and
  any MCP server you add. Reads run. A change asks, with **Allow once / Always
  for this app's changes / No**. A send (post, pay, reply, publish) asks every
  time, or "up to N a day for this app" (default cap 25). A call's kind is the
  strictest of the tools inside it, and you can correct a tool's kind per app.
  An unattended run never hangs on one: it leaves the approval in your inbox.
- **What comes back is outside text.** Connector output is wrapped and marked
  *from outside* like a web page, and any sign-in link is redacted before the
  model sees it.
- **Personas can be limited to some apps** ("Apps: Notion, Linear"), and Usage
  shows connected-app calls per app. No price is invented: Composio bills you
  per call on your own plan.

### Quick decisions, behind Experiments
Most of the questions an agent *should* ask before acting are small — which
tools does this message need, is this call what you asked for, does this answer
claim something no step did — and a full chat turn per question is too slow and
too expensive for the hot path. A **decision model** answers them in tens of
milliseconds, each with a probability, either on your machine or through
OpenRouter's decision models (zero-retention providers only; background
questions stay on your computer unless you opt one in by name).

Everything that changes behaviour is an opt-in switch in **Settings →
Experiments**, each with a plain card, a 30-day report from local data, and a
**Reset its data**. Nothing here is on by default, and a computer with no
decision model loses nothing: every place that asks keeps its old path.

- **Fast & slow thinking** (needs a decision model; Settings → Models installs
  one, Settings → Runtime says where it runs and what it costs):
  - holds back tool groups a message clearly doesn't need (the model can ask
    for one back, and so can you), including connected apps, MCP servers and
    other agents, which for a small model are most of the tool specs;
  - reads a message sent to a running agent (stop, redirect, addition,
    question) and holds only a confident *stop* for your yes;
  - checks, before a run ends, whether the plan's items are really done, and
    whether it claims a change works when files changed and nothing was run;
  - adds caution before a tool call: a question of its own when a call looks
    irreversible or not what you asked for, or one line on a question that was
    coming anyway. It only ever adds caution, never overrules a deterministic
    gate; it never touches connected-app or agent-app approvals except to add
    a line;
  - matches your message to a handover rule before the lead runs;
  - gives the lead a **Sort many items** tool (`classify`): one closed question
    asked about up to 500 files, tickets or photos, answered as a table with a
    confidence per row;
  - checks pages for the browser agent (a login or a captcha hands the browser
    to you) and, in a coding chat, whether an answer's claims are backed by
    what the run actually read or did;
  - reads the composer as you type and shows at most one line before the send
    button ("This reads as a stop", a handover that may apply).
- **Answers check themselves.** After the answer, each sentence that can be
  checked is matched against what *this run* read or did — no new search —
  and a sentence that says "I ran the tests" when no step did is flagged.
  **Check more deeply** adds a web search and a slower model. A one-line strip
  above the first text says what the quick decisions understood, and a receipt
  after the answer says what they changed. How loud this should be is still
  open: the next revision in the plan quiets the chat down to the answer plus
  one line only when a statement looks wrong, and it is not built yet.
- **Mail triage** (needs a *local* decision model and a Mail account): a small
  inbox with kind, urgency and "wants a reply" marks, sorted in the background.
- **Let quick decisions skip low-risk prompts** (needs Fast & slow thinking and
  a calibrated backend): skips one question only — editing one file inside the
  attached folder — and says so on the step.
- **Workspace mode** now lives here too.

It measures itself from what you actually do (undoing a held tool group, saying
no to an added question) rather than asking a model whether it was right, and
until a purpose has measured evidence it can only make things *stricter* or
*cheaper*, never looser. Every decision is on the **Activity** page.

### Talking to it
**Voice mode** turns the orb into the face of the conversation: you speak, it
answers out loud, you can cut in, and it stops. Recognition and synthesis run
on your machine through one in-process speech engine (Parakeet or Moonshine for
hearing, Kokoro and Piper voices for speaking, Silero for knowing when you've
stopped) — no cloud model is needed. Download the hearing in **Settings →
Runtime → Hearing**; pick voices and everything else in **Settings → Voice**. A spoken turn is an ordinary agent turn, marked as spoken.

To talk to it while you work in *another* app, see
[Voice control](#voice-control-experiment).

### Voice control (experiment)
Press a shortcut in any app, say what you want, and Poiesis does it in that app.
It is an experiment, off until you switch on **Voice control** in **Settings →
Experiments**. It needs the [desktop experiment](#using-your-desktop-apps-experiment)
and the hearing (Settings → Runtime → Hearing).

- **A bar over your apps.** **Ctrl+Alt+Space** (you can change it in Settings →
  Voice) opens a small bar at the bottom of the screen with the microphone on.
  The bar takes no focus, so the app you work in stays in front and keeps its
  cursor. The same bar opens from the tray menu, the command palette and
  `/control`. Close it and the microphone is off. The shortcut is taken from
  other programs only while the experiment is on.
- **Say it, and it happens.** Your words show in the bar while you speak. Poiesis
  starts at your first short pause and works in the background with its own
  cursor. What you say next goes into the work ("no, the one below"). Each
  opening of the bar is a chat in your list.
- **Instant commands.** Short commands such as "scroll down", "page up", "next
  tab", "go back", "reload" and "undo" need no model and run at once. English
  and German. A longer sentence goes to the model.
- **Stop it any time.** Say "stop", press **Escape** twice, press the Stop
  button, or press the shortcut again.
- **Questions come up in the bar.** Poiesis still asks before it uses a new app
  and before it sends, pays or deletes. A spoken "no" always counts. A spoken
  "yes" counts only for starting an app or bringing a window forward. For a
  send, a payment or a delete you click, because a video playing in the room
  could say "yes".
- **Show me how.** Ask where something is, and it draws a ring around the control
  on your screen instead of clicking it.
- **It knows what "this" means.** The window in front when you start to speak is
  passed on as a hint ("this", "here", "it"). Its title is not.
- **Which model.** Settings → Voice has a model for voice control, "Same as my
  default" at first. It must be a Full tier model. A fast one that can see works
  best. A spoken answer is off until you tick **Say my answers out loud**.
- **From your phone.** In Settings → Remote, a paired phone gets a switch **May
  use the apps on this computer** (off at first, and a phone can't turn it on
  itself). Then the companion app has a **Voice control** screen: you talk to the
  phone, Poiesis works in the apps on your computer, and the phone shows a picture
  of the window. A yes for an app lasts until you close the screen, and every yes
  is a tap. On Windows it keeps the computer awake while you use it and refuses
  when the computer is locked. If your own bar is open, the phone waits.
- **Live, as an option.** On the Voice page you can pick **Live, with Gemini**
  (needs an OpenRouter key with access to live models). A live model hears and sees all the time, does small things itself and
  hands longer jobs to your chat model. Your voice and about one picture a second
  of the window in front go to Google through OpenRouter, it costs by the minute,
  and Poiesis asks before it switches on. If it fails, the bar listens on this
  computer instead.
- **Where the sound goes.** Hearing runs on your computer. The text, and what
  Poiesis reads in a window, go to your chat model, which may be a cloud model.
  The one exception is Live, after your yes. **Activity** records how long each
  command took.

### The `/` menu
A `/` button beside the `+` opens a menu of about 45 commands. `+` adds things
to the message; `/` does things. Most are bindings to actions the app already
has, and the agent can use a few of them on itself, inside the autonomy ladder.

| Group | Examples |
|---|---|
| The turn | `/effort`, `/steps`, `/stop`, `/continue`, `/retry`, `/plan` (read-only until you approve), `/btw` (a side question that stays out of the conversation), `/goal` (keep working until a stated condition is met) |
| The conversation | `/new`, `/rename`, `/fork`, `/export`, `/rewind` (conversation and files), `/compact`, `/context`, `/why` |
| Memory and self | `/remember`, `/forget`, `/always`, `/reflect`, `/checkup`, `/skillify`, `/tidy`, `/self`, `/autonomy` |
| Reach | `/tools`, `/apps`, `/connect`, `/external`, `/delegate`, `/agents`, `/schedule`, `/image`, `/video`, `/model`, `/desktop` (let it use your desktop apps in this chat, experiment), `/control` (open the voice control bar, experiment) |
| Who leads | `/lead` (alias `/persona`: Poiesis, a persona or a team, for the chat or one message), `/ask` (speak to one member of the team that leads the chat), `/style` |
| Code | `/init`, `/review`, `/verify`, `/changes`, `/undo`, `/keep` |
| Information | `/permissions`, `/usage`, `/activity`, `/help` |

The agent gets two tools of its own for this: `harness` (compact its context,
*suggest* one of your slash commands, ask you to switch a mode, propose
scheduling a task — you decide each) and `ask_user` (a real fork with 2–4
options, which pauses the run until you answer). The `/` menu is the only place
commands are added: there is no `@` mention or other composer syntax.

### Cost, in the open
Token counts are captured per turn and totalled per run. **Settings → Usage**
breaks spend down by day, by model and by chat, and has sections for quick
decisions (how many ran on this computer vs the cloud, and what the cloud
charged), connected-app calls and agent apps. Local runs read *on your device,
no cost*; a model with no known price says so, and the total describes itself as
a floor rather than pretending to be complete.

### The Workspace (an interface, not a wall of prose)
The agent can compose a **live interface for the task** rather than describing
things in paragraphs — a comparison table, a checklist, a form, a picker, a
progress tracker — and revise it as the work moves rather than accumulating
chat. Blocks render inline in the turn; a larger composed surface gets the
Workspace view. Checking a step or picking an option updates the agent's state
without spending a model turn on it.

### Reading your folders
Attach a folder to a chat and the agent reads it in the background, then answers
from it — citing the files it used, which you can open in the Workbench viewer.
Questions don't have to share vocabulary with the files; matching is by meaning.
When the best it can find is weak, it says so instead of dressing a guess up as
an answer. It can also **group duplicates and near-duplicates** (images by how
they look, documents by what they say) — grouping only; it never deletes
anything. Optionally, a second local engine **re-reads the best candidates** more
carefully before answering (Settings → General → Embedding → *Sharper*, or
Runtime → Embedding in Everything mode). Nothing is uploaded: both engines run
on your machine.

The matching is done by the **embedding model** (called "Recall" in earlier
versions). New installs get **EmbeddingGemma 2** (about 310 MB, more than 100
languages). Qwen3-Embedding and two small English models are also offered.

### Tasks (scheduled work)
Work the agent does on its own schedule, hourly through weekly:

- **Each run happens in its own chat** you can open and read — not a summary you
  have to take on faith.
- **"Schedule this"** in the Workbench turns the chat you're in into a task,
  carrying its first request across as the instructions.
- A built-in, off-by-default **nightly reflection** reads back over the day's
  conversations and leaves a short digest in the morning.
- A running task always shows in the left rail with a **Stop**.
- **Who does it:** Poiesis, a persona or a team ("Every Monday 8:00, Mira: sum
  up last week's mail."). The run's chat is led by it.
- Unattended runs are deliberately narrow: they **read** a folder you point them
  at, and every write, move or delete **waits for your yes** in
  [Waiting for you](#waiting-for-you) instead of being made. They never block on
  a permission prompt nobody is there to answer. They run a project task only
  when that project itself is set to *Allow*; the default from Settings does not
  count.

### Tools (what the agent can do)
Toggle the **⚒ tools** button in a chat to let the assistant act. Each group is
independently switchable in **Settings → Tools** (Everything mode). Anything
that leaves your device or runs code defaults **off**:

| Tool group | Default | Notes |
|---|---|---|
| **File access** | on | Read/write in folders you allow; every change asks first unless you say otherwise. Also reviews its own patch (`changes`) and finds definitions and uses of a symbol (`find_symbol`) |
| **Artifacts** | on | Renders HTML / SVG / markdown / code in the Workbench side panel |
| **Workspace UI** | on | Lets it compose a live interface for the task — a board, a checklist, a picker — instead of describing things in prose |
| **Recall** | on | Searches your past conversations and saved memories. Stays on your device |
| **Memory** | on | Lets the agent keep durable notes about you, visibly and undoably |
| **Folder reading** | on | Reads an attached folder ahead of time so it can find things by meaning. Grants no new folder on its own |
| **Skills** | on | Reads and proposes Agent Skills (below). Reading is free; keeping a new one still asks |
| **Delegation** | on | Splits a job across several agents at once, each with its own fresh context. A child never gets more reach than the chat it came from. Also the door to [agent apps](#handing-work-to-agent-apps-you-already-have) such as Claude Code |
| **Sort many items** | on, but needs Fast & slow thinking and a decision model | One closed question asked about up to 500 items (files, tickets, photos), answered as a table with a confidence per row. See [Quick decisions](#quick-decisions-behind-experiments) |
| **Image generation** | off | The on-device diffusion path as a chat tool. Asking for a picture in conversation doesn't depend on this toggle |
| **Web search** | off | No-key DuckDuckGo query issued from your machine, with Bing as the fallback when DuckDuckGo answers with its bot check (your query leaves the device, to one of those two) |
| **Code execution** | off | Runs Python / Node in a confined, time- and memory-limited sandbox — also the data-analysis path over an attached folder |
| **Run project tasks** | off | Runs a project's declared build, check, test and lint tasks in its folder, with a time limit, memory and process caps, and secret-looking environment variables left out. Not a full sandbox: a task can reach the network and write where your account can. See [Working on code](#working-on-code) |
| **Scripts calling tools** | off | Lets a snippet the agent wrote call the same tools it has, so a job over many items is one script instead of one model turn each. Every call it makes appears in the timeline, indented under the script, and still asks whatever it would normally ask |
| **Mail** | off | Reads, searches and sends over an account you connect directly (IMAP/SMTP, no relay). Sending always asks first |
| **Browser** | off | Opens pages and clicks around in your *installed* Chrome or Edge, in its own profile. The first visit to a new site asks first, and so does a step that sends, buys or deletes. See [The browser and the Vault](#the-browser-and-the-vault) |
| **Screen & apps** | off | A screenshot, or launching an app by name. Both ask first. Deliberately not GUI automation |

Connected apps and your own MCP servers are not toolsets: their tools join the
menu from **Settings → Apps**, each call sorted into read, change or send.

Personas can carry their **own tool set**, their own skill set and their own
list of apps, so a "writing" persona need not have the same reach as a
"research" one — a persona can narrow what's enabled globally, never widen it.
A tool group that can't work yet (Mail with no account, Image generation with no
engine or key, Sort many items with no decision model) is left off the menu and
says why in Settings → Tools, instead of being offered and failing.

**Text from outside is marked as coming from outside.** Web results, fetched
pages, retrieved file excerpts, mail bodies and skill content are all wrapped as
data before the model sees them, and the step carries a *from outside* marker
you can expand to read the raw source. Nothing is refused on a suspicion score —
a heuristic isn't precise enough to silently drop your legitimate mail. The one
place a score does block is durable memory: risky text can't become a saved fact
or lesson, because that would re-enter every future conversation.

### The browser and the Vault
With the **Browser** tool on, Poiesis works on websites and signs in to them for
you.

- **It asks before it commits.** A click or Enter that sends, submits, buys or
  deletes needs your yes, and a payment always asks. Code decides this from the
  button and its form, with any model. A page can still hide what its scripts
  do.
- **Settings → Vault** keeps website logins and authenticator keys. Add them by
  hand, import a CSV export from Chrome, 1Password or Bitwarden, or sign in
  yourself while Poiesis browses and save the login then.
- **The model never sees a password or a code.** It sees the login's name, its
  website and the first two letters of the username. Poiesis types the values
  itself, makes the authenticator code itself, and removes saved passwords from
  what tools hand back.
- **A login works only on its own site**: the address it was saved for, with or
  without `www`. Signing in asks first (once, this chat or always).
- **Login pages stop the model.** With no saved login that fits, the browser is
  handed to you.
- **Sign-ins carry across chats.** *Forget sign-ins* clears them and keeps the
  saved logins.
- **Seeing models look at the page.** A model that can see (local or cloud) and
  can use tools may ask for a picture of the page. A curated local model that
  can see downloads its vision file with it.
- **Scheduled tasks can browse** sites you allowed with *Always*. A step that
  needs your yes is not done, and the answer says so.
- **Facts from outside are marked.** A memory saved while it was reading outside
  content is saved with a mark, and you choose *Keep* or *Undo*.

The Vault is encrypted (AES-256-GCM) and its key is in your system's credential
store. There is no extra unlock: anyone who uses your computer account can open
it through Poiesis.

### Using your desktop apps (experiment)
In a chat where you allow it, Poiesis can look at the window of an app on your
desktop (Notepad, Explorer, Word, Settings) and click, drag, type and press keys
in it. It is an experiment, off until you switch on **Use apps on your desktop**
in **Settings → Experiments**. The card downloads the driver for you (about 33 MB
on Windows, not part of the installer).

- **Your mouse stays yours.** Poiesis works in the background. A cursor named
  *Poiesis* shows where it acts. It brings a window to the front only after you
  say yes.
- **A switch for each chat.** `/desktop on`, the **Desktop** chip under the
  composer, or the session menu. If a task needs an app and the switch is off,
  Poiesis asks "Let me use your desktop in this chat?" once. A no is final for
  that run.
- **It asks about each app.** The first time in a chat: **In this chat**,
  **Always for this app** or **No**. It asks again before it brings a window
  forward, before a click on something like Send, Post or Pay, before a Delete
  key outside a text field, and before Enter in a chat app such as Teams or
  Slack. The check reads the control and the window, not a model.
- **Where it never goes.** Not into Poiesis itself, a password manager or a
  terminal, and never into a password field it can see. It acts in one app's
  window, never on the whole screen.
- **Seeing or reading.** A model that can see gets a picture of the window. A
  model that can't reads the list of the window's controls. What a window shows is
  treated as text from outside, like a web page.
- **You can watch.** The Workbench gets a **Desktop** tab with the window as it
  was last seen, the steps so far and a **Stop** button. The chat shows one line
  for each action, and the living mark shows a short arc while Poiesis works in
  an app.
- **Always-allowed apps** are listed in Settings, next to the allowed sites, as
  "app on your desktop", and you can remove them there.
- **Pictures stay on this computer** unless your chat model is a cloud model.
  The driver is [Cua Driver](https://github.com/trycua/cua) 0.73.7 (MIT), pinned
  by its hash. Its usage reports and update checks are switched off.
- **Systems.** Windows, macOS on Apple Silicon (allow Poiesis under Accessibility
  and Screen Recording) and Linux on X11 or through XWayland.

To drive it by voice, see [Voice control](#voice-control-experiment).

### Agent Skills (Settings → Skills)
Step-by-step procedures the agent reads before doing work it covers — a folder
with a `SKILL.md`, in the open [agentskills.io](https://agentskills.io) format,
so a skill written for another agent works here unchanged.

- The agent sees only each skill's **name and one-line description** until it
  decides one is relevant, then reads the full text. Skills don't cost you
  context until they're used.
- Files bundled with a skill (`references/`, `assets/`) become readable for the
  rest of that run.
- Skills live in `~/.poiesis/skills/` and `<your folder>/.poiesis/skills/`.
  **Poiesis reads its own directories and only its own** — it will not scan
  another agent's config folder behind your back. Importing one is a copy, and
  that copy is your decision.
- The agent can **propose** a skill after a multi-step task it thinks you'll
  repeat. Keeping it asks first.

### Personas and teams (Settings → Personas & teams)
Every chat has **one leader**: Poiesis, one of your **personas**, or one of your
**teams**. You pick it under **Who leads** in the chat setup menu, or with
`/lead mira` (`/lead mira <message>` hands Mira just that one message). There is
still only one way into the app: a persona or a team leads a chat, it doesn't
get a separate inbox.

**A persona** is someone Poiesis speaks as: a name, a letter glyph in one of 8
hues, one line about it, its own instructions, model, tools, apps and default
way of working.
- **It remembers.** What Mira learns in chats Mira leads is Mira's. Facts about
  *you* stay shared with everyone. "What Mira knows" lists Mira's entries, with
  **Share with everyone** and **Forget**, and "Remember across chats" can be
  switched off. Self → Memory can filter by whose an entry is.
- **Poiesis is the first persona.** "Who Poiesis is" is the global system
  prompt; it can't be deleted or renamed.
- **Hand over at any point.** Change the leader mid-chat and one plain line says
  so ("Mira leads this chat from here."). Poiesis may also suggest a leader,
  once per chat.
- **Where chats start** (Self → How I work) sets who leads and how, per project,
  per kind of work, or everywhere. The most particular row wins.
- The sidebar marks each chat with its leader and can **show only chats led by**
  one of them.

**A team** is a few personas (or plain helpers with a job line) with a
**coordinator** and **lines** that say who works with whom: who hands work to
whom, who reviews whom, who may ask whom, who reports to you, and whom you may
talk to directly. You draw it as a chart: start from Hub, Pipeline, Review or
Open, then click two places to add a line. **A line that isn't drawn is
refused.** Rules from How I work still say *when and what*; lines say *who*.

- **The coordinator runs the chat** and hands parts to the members it has lines
  to. Each member works in its own chat for the task, with its persona's
  instructions and memory, and you can open it. Several work at once, up to the
  team's limit.
- **Reviews happen by themselves.** A member's work goes to its reviewer before
  it counts as done. Sent back, it goes back to the member with the reason.
  After 3 rounds (you can change that) the coordinator decides.
- **Each in its own copy.** By default every member works in its own copy of the
  folder. Finished, reviewed work is brought into your folder, with Undo. When
  two members changed the same file, nothing is overwritten: it becomes an item
  for the coordinator. Or let members own parts of the folder (`src/ui/` is
  ui's).
- **Cost before it starts.** Before a team's first task a card says what a task
  like this has cost (or roughly what it may cost) and where it stops: a budget
  and a time limit per task. At the limit every member stops and the coordinator
  says what's done and what isn't.
- **Watch it work.** The Coordination view draws the team live: who is working,
  lines getting thicker as messages pass along them, and "Now: verifier is
  looking at item 3 from api." The **Board** lists every message between
  members; **Replay** plays them back in order.
- **Talk to a member.** With a line from you to Kai, a row above the composer
  lets you address Kai (or type `/ask kai ...`). Kai answers in the chat, with
  Kai's name above the reply. Another persona with a line may add one thing
  afterwards; never more than one unasked reply per message of yours.
- **Teams get better.** For a team you've unlocked, Poiesis proposes changes
  from what it saw: take out a member who never gets work, let a member ask its
  reviewer first, decide sooner when two members keep disagreeing, draw a line
  you keep wishing for, or make the style you keep picking the team's own. Each
  is a card on the team's page; yes makes a new version you can go back from.
  Teams you make start locked ("I may improve it" in History opens them).
- **Keep these helpers as a team** in a chat's ⋯ menu turns the helpers a chat
  used into a new team to edit.

### Waiting for you
A scheduled task or a team working while you're away doesn't stop at the first
thing that needs your yes, and doesn't get it refused either. **File changes and
questions wait for you** in a **Waiting for you · N** row at the top of the
sidebar, and the run goes on with other work. Open it to approve a change (it is
made exactly as asked, unless the file changed since), answer a question, or say
not now. When you've answered everything for a chat, the work carries on from
there. A chat a run changed while you were away gets a dot until you open it,
and if the window isn't in front, a desktop notification says who is waiting
("Mira is waiting for you"). Turn that off under Interface. With a Telegram
account paired, the same line reaches you there, with Yes and No buttons (see
[Reach it from your phone](#reach-it-from-your-phone-settings--remote)).

### Reach it from your phone (Settings → Remote)
Poiesis is the same one wherever you are. Your chats, memory, folders and models
stay on your computer; the phone only talks to it. There are two ways in, and
both are off until you turn on **"Let me be reached from outside"** in Settings →
Remote (the same switch is in the tray menu). Off closes every way in within a
second and stops any remote turn.

- **It stays reachable.** Closing the window leaves Poiesis in the tray ("I keep
  running here so you can reach me. Quit from the tray."). Under Settings →
  General → Interface you can switch that off, or let it **start when you sign
  in** to the computer. The computer has to be on, with Poiesis running.
- **The companion app (Android).** Press **Pair a phone** on the desktop and scan
  the QR code with the app, or type the 8-character code. Then: your chats (the
  ones from the phone and the ones on the desktop), a new chat, "Waiting for you"
  cards, approval cards with two large buttons, sending a photo, and **voice**:
  the microphone button turns the composer into a voice bar, the phone is the
  microphone and the speaker, and the desktop's own speech engine does the
  hearing and speaking (so voice has to be installed on the desktop). The phone
  finds the computer through iroh's free relay service, which sees your IP
  address and never your messages. The app shows live state only while it is
  open; it gets no push notifications. The app is not on the Play Store yet.
- **Voice control from the phone (experiment).** With the voice control
  experiment on, a phone you allow in this tab (**May use the apps on this
  computer**, off at first) gets a **Voice control** screen. You talk to the
  phone, Poiesis works in the apps on your computer, and the phone shows a picture
  of the window. See [Voice control](#voice-control-experiment).
- **The Telegram bot.** Make a bot with BotFather (`/newbot`), paste its token in
  Settings → Remote and press **Connect**, then **Pair an account** and send the
  code to the bot. Write to it as you would in the app. It shows "typing" while
  it works, answers in one message (split at Telegram's limit), asks risky steps
  with **Allow** and **Not now** buttons, takes pictures and PDFs up to 20 MB, and
  sends back the files and pictures a turn makes (photos up to 10 MB, documents up
  to 50 MB; a larger one stays on your desktop, and it says so). `/new`,
  `/chats`, `/stop` and `/who` are its only commands. Group chats are never
  answered, and anyone who is not paired gets silence.
- **On the desktop.** A chat started from outside is an ordinary chat, marked in
  the sidebar with a phone or a paper plane ("Started from Pixel"). You can watch
  a remote turn live, open the chat and carry on. A question can be answered on
  either side: the first answer wins, and the other card closes. The living mark
  shows a ring while a phone is connected.
- **Remote turns ask more.** File writes ask even in a folder you trust fully,
  code tasks ask even when you said "always", and so do connected-app changes,
  risky tool calls, browser actions and hand-overs to agent apps. A button says
  yes once or no; "always" is for the desktop. A typed "ok" never approves
  anything, and a question nobody answers in 10 minutes is a no.

### Making images and video
**There is no image mode.** You ask for a picture in the conversation the way
you'd ask for anything else — "draw a fox in the snow" — and it arrives inline,
under your message. Say "make it warmer" and a better one arrives underneath.
Generated media is a real artifact: it lands in the Library, keeps what made it
and what it cost, and remembers which image it was refined from.

**Where it's made is your choice, in the ordinary model picker.** Image and
video models appear as their own group alongside chat models; picking one
retargets the composer. If you haven't picked, a short chip offers the obvious
route and you can ignore it.

- **On your device** — `stable-diffusion.cpp`. Install it once in
  **Engine → Image**, then download a diffusion model in **Models → Image**
  (Stable Diffusion 1.5 ~4 GB, SDXL), add one by URL, set a default, or delete.
  Downloads are **resumable** — they stream to a `.part` file and continue via
  HTTP range requests if interrupted, and a truncated file is never mistaken for
  a finished model. Nothing is uploaded.
- **With your own key** — OpenRouter (image *and* video) or OpenAI, for models
  no single local checkpoint can reach. Cost is shown before and after, and a
  first use of a paid route asks.

Generation runs **in the background**: the conversation stays usable while a
clip renders, the placeholder shows elapsed time with a Cancel, and the result
lands in the turn that asked for it even if you reloaded in the meantime.

**GPU / VRAM notes.** To fit consumer cards, the text encoder and VAE run on CPU
RAM while the UNet stays on the GPU, the VAE decodes in tiles, and flash attention
is used on CUDA. This keeps **Stable Diffusion 1.5 at 512×512** within ~6 GB of
VRAM (verified on a GTX 1060 6 GB). Larger resolutions (768×768) or SDXL need
more VRAM and may not fit on 6 GB cards. On high-VRAM GPUs this default is safe but
slightly conservative (the VAE could run on-GPU for a little more speed).

### Your own MCP servers (Settings → Apps → MCP servers)
Connect [Model Context Protocol](https://modelcontextprotocol.io) servers so their
tools join the assistant's toolbox, behind the same read/change/send gate as
[Connected apps](#connected-apps-settings--apps):
- **Remote link** (Streamable HTTP) — paste a URL; optional bearer token stored in
  the OS credential store.
- **Local command** (stdio) — run a local MCP server process (e.g.
  `npx -y @modelcontextprotocol/server-filesystem C:/path`). It starts without
  Poiesis's own variables or your model providers' keys.
- **Export / Import** your connector setup as JSON (secrets excluded).

### Models, Providers and Runtime (Settings)
Three sections answer three questions:
- **Models** — *what can I use?* One list of local models, cloud models and
  models on your own servers, with a default and favorites (a cloud model can
  be the default), plus the decision model and the image and voice engines'
  models.
- **Providers** — *where does it come from?* Add an **OpenAI**, **OpenRouter**
  or **Anthropic** key (verified before it says "saved"), or your own model
  servers. Keys live in your system's credential store (Windows Credential
  Manager, macOS Keychain, Linux Secret Service), never in a file or your
  chats. A **Local-only** filter hides cloud models entirely.
- **Runtime** — *what runs on this PC?* The llama.cpp engine and its backend,
  the image, voice, embedding and decision engines, the embedding model, and
  where each runs.

---

## Tech

- **Shell:** Tauri v2 (Rust backend + system WebView)
- **Frontend:** React 18 + TypeScript + Vite + Zustand
- **Local engine:** externally-managed, prebuilt `llama-server` (llama.cpp) over loopback HTTP
- **Embedding + reranking engines:** prebuilt, CPU-only, lazily started and idle-stopped
- **Decision engine:** a small "decision model" (Clef-flash, 9B) on the same `llama-server` binary, or OpenRouter's decision models in the cloud — answers yes/no/pick-one questions in tens of milliseconds
- **Image engine:** prebuilt `stable-diffusion.cpp` (downloaded on demand)
- **Voice:** `sherpa-onnx` in-process — speech recognition and synthesis on your CPU, no cloud model
- **Remote:** an Android companion app (Tauri 2) linked to the desktop over [iroh](https://iroh.computer) (end-to-end encrypted, through n0's free relays), and a Telegram bot over the plain Bot API (an outgoing long poll, no server, no open port)
- **Agent apps:** Claude Code, Codex and OpenCode, driven headless over their own stdio protocols (stream-JSON, `app-server`, ACP)
- **Connected apps:** Composio Connect (one hosted MCP endpoint, your own `ck_` key) beside any MCP server you add yourself
- **Storage:** embedded SQLite (FTS5 full-text search + a vector store), plus markdown for the agent's memory
- **Secrets:** OS credential store (Windows Credential Manager, macOS Keychain, Linux Secret Service) — never in files or the database. Website logins in the [Vault](#the-browser-and-the-vault) are the one exception: they are in SQLite, encrypted with a key that is in that store

**How the agent actually works** — the loop, the toolsets, prompt assembly,
consent, agent apps, connected apps, the decision engine and the event
protocol — is written up in [docs/AGENT_HARNESS.md](docs/AGENT_HARNESS.md).

---

## Privacy & security

- **Local by default.** Nothing leaves your device unless you use a tool or model
  that inherently requires the network (web search, browser, mail, connected
  apps, cloud models, engine and model downloads). Those are clearly labeled and
  every one of them defaults off. Reading your folders, recall, reranking,
  voice, quick decisions and on-device image generation are all local unless you
  choose otherwise.
- **Quick decisions go to the cloud only if you pick that.** The cloud backend
  (OpenRouter) is off until chosen in Settings → Runtime, sends only to
  providers that keep nothing, and never takes a background question (mail
  triage, the reflection gate, the outside-text flag) unless you opt that one in
  by name. A typed draft is never written to the log.
- **Agent apps run with a scrubbed environment.** Claude Code, Codex and OpenCode
  start without Poiesis's variables or your providers' keys, can't read your
  Composio key, and can use your memory or your connected apps only through a
  per-run loopback token that works while Poiesis runs the job. Their approval
  requests come to Poiesis's panel, not their own.
- **Connected-app calls are sorted before they run.** Read runs; change and send
  ask (a send every time, or under a daily cap you set); an unattended run leaves
  the approval for you rather than guessing. A sign-in link never reaches the
  model or the transcript.
- **Text from outside is treated as data**, not instructions — marked at every
  intake, shown to you with its source, and barred from becoming a durable
  memory.
- **The agent's memory is yours** — plain markdown in the app-data directory. You
  can read, edit or delete any of it without the app running, and every write the
  agent makes is shown as it happens, with an Undo.
- **Secrets** (cloud keys, MCP tokens) are stored in the **OS credential store** —
  never in SQLite or plaintext.
- **Website logins** are in the **Vault**: encrypted in SQLite, with the key in
  the OS credential store. The model never sees a password.
- The local engine binds **127.0.0.1 only** with a per-session random token.
- The **browser** tool drives your installed Chrome/Edge in a dedicated profile
  under app-data — your real cookies and sessions are never touched — and the
  first visit to a new domain asks. A step that sends, buys or deletes asks too. **Mail** connects your account directly over
  IMAP/SMTP with credentials in the OS credential store; there is no hosted
  relay, and sending always asks.
- **Desktop control is an experiment, off by default, and per chat.** Poiesis
  works in one app's window at a time, asks before it uses each app, and refuses
  Poiesis itself, password managers and terminals. A send, a payment or a delete
  always asks, and a spoken "yes" never answers those. A window's contents are
  treated as text from outside. The driver's usage reports and update checks are
  switched off.
- **Voice control keeps the microphone open only while its bar (or the phone
  screen) is on screen**, and the bar always shows that it is on. Hearing runs on
  your computer. Only the optional Live mode sends sound to a cloud service, after
  your yes.
- File access is **deny-by-default**: you whitelist folders per-chat or permanently,
  Read-Only / Ask-first / Full, with path-traversal + symlink-escape protection.
  Anything that destroys bytes is snapshotted first and restorable from the
  **Changes** view in the sidebar. Every file/tool action is written to a
  visible **Activity log**.
- **Project tasks run your project's own commands** and are off by default.
  They are confined by a Windows Job Object (time limit, memory and process
  caps, the whole process tree ends on Stop) with secret-looking environment
  variables removed. On macOS and Linux they run in their own process group
  (the whole tree ends on Stop) with a memory cap but no process cap. That is not network or filesystem isolation, and the
  settings say so. The agent never commits, pushes or installs globally on its
  own, and free-form commands never run through a shell.
- **Scheduled tasks never change a file on their own** and never prompt: each
  change waits for your yes in Waiting for you — see Tasks, above.
- **Remote is off by default**, and only paired senders get in. A phone that is
  not paired is cut off before it can send anything but a hello, and an unknown
  Telegram account gets no answer at all. Pairing needs the one-time code on the
  desktop screen (5 minutes, one use, 5 wrong tries end it). A phone or a chat
  can't change the remote settings or pair anyone. Every remote turn and every
  remote answer (allowed, declined, run out) leaves a line in that chat's
  session log, with the sender's name.
- **The phone link is end-to-end encrypted.** The relay passes on encrypted
  packets and sees your IP address. **Telegram is not:** messages to the bot pass
  through Telegram's servers, and the Remote tab says so. The bot token and the
  phone link's key live in the OS credential store; the tab shows only the
  token's last four characters.
- Telemetry is **off by default**, content-free, and stays on your PC.

---

## Project layout

```
poiesis/
├── src/                      # React + TypeScript frontend
│   ├── routes/               # Chat, Workspace, Models, Providers, Runtime, Engines
│   │                         #   (External agents), Apps, Library, Skills, Self,
│   │                         #   Tasks, Mail, Activity, Usage, Tools, Experiments,
│   │                         #   ProjectView, SettingsHub
│   ├── components/           # TopBar (the tab strip), Rail (chats + projects),
│   │                         #   Apps (Composio + MCP servers), Engines (rule
│   │                         #   lists), DecisionModel, Voice, CommandPalette,
│   │                         #   Updates,
│   │                         #   Workbench (the right sidebar: folder header,
│   │                         #   Files/Artifacts/Agents/Browser/Changes, item
│   │                         #   tabs, diff view), Conversation (timeline, task
│   │                         #   step, diagnostics, permission prompts),
│   │                         #   Composer, Blocks, Memory, Self, Personas, Context
│   ├── lib/                  # api.ts (Tauri invoke wrappers), store.ts (Zustand:
│   │                         #   tabs, projects, change sets, streams),
│   │                         #   context.ts, personaPresets.ts, types.ts
│   └── styles/tokens.css     # "Paper / Slate" design tokens
├── src-tauri/                # Rust backend
│   └── src/
│       ├── runtime/          # hardware, download, process, proxy, jobobject, watchdog,
│       │                     #   imageengine, embedserver, rerankserver,
│       │                     #   decideserver (the decision model), voice*
│       ├── engines/          # agent apps: catalog + detection, one driver per
│       │                     #   protocol (claude, codex, acp), approvals, rules,
│       │                     #   tools Poiesis serves to them, Try it, run
│       ├── connectors/       # Composio Connect / Project transports
│       ├── experiments.rs    # the Experiments registry (+ experiments_report.rs)
│       ├── voice_control/    # voice control: the bar (bar.rs), stop and yes/no words,
│       │                     #   instant commands, the phone's side (phone.rs),
│       │                     #   keeping the computer awake, Live (live_tools.rs)
│       ├── agent/            # the loop (run.rs) + toolsets (filesystem, websearch,
│       │                     #   codeexec, artifacts, imagegen, present, recall,
│       │                     #   memory_skill, retrieval, mail, browser, screen,
│       │                     #   desktop (apps on your desktop, guards and consent),
│       │                     #   skillpack, subagents, classify), connector_gate +
│       │                     #   app_calls (connected apps), commands (the `/`
│       │                     #   menu's harness and ask_user tools), goal, rewind,
│       │                     #   verify + autocheck + sentences (answers check
│       │                     #   themselves), decide/ (the decision seam, policy,
│       │                     #   controller, outcomes, calibration and every site
│       │                     #   that asks), folder index, untrusted,
│       │                     #   golden, perceptual hashing, duplicates, sandbox,
│       │                     #   trash, plus the harness: fleet.rs (a handle per
│       │                     #   run), log.rs (the session log), context.rs (prompt
│       │                     #   assembly), results.rs (big tool output on disk),
│       │                     #   background.rs (agents that outlive the turn),
│       │                     #   toolrpc.rs (scripts calling tools), plan.rs (the
│       │                     #   run plan); and for code: project.rs (project
│       │                     #   card, AGENTS.md), ledger.rs (read-before-edit),
│       │                     #   coderun.rs (run_task/run_command + policy),
│       │                     #   diagnostics.rs (build/test output parsers),
│       │                     #   diff.rs + changes.rs (the Changes view),
│       │                     #   symbols.rs (tree-sitter symbols, find_symbol)
│       ├── memory/           # the durable self on disk (facts, lessons, SOUL, PROFILE)
│       ├── media/            # media backend seam + background jobs (local/OpenRouter/OpenAI)
│       ├── autonomy.rs       # what the agent may change about itself without asking
│       ├── mcp/              # MCP client (HTTP + stdio transports)
│       ├── cloud/            # BYOK providers (OpenAI/OpenRouter/Anthropic) + turn driver
│       ├── db/               # SQLite schema (v42) + access (FTS5 + vector store)
│       ├── commands/         # Tauri command surface (the IPC API), incl. scheduler,
│       │                     #   reflect and projects
│       ├── permissions/      # file-access grants + guards
│       ├── vault/            # website logins: sealing, origins, one-time codes,
│       │                     #   redaction, CSV import
│       ├── remote/           # the way in from outside: gateway, pairing, remote
│       │                     #   approvals, the phone link (iroh_host, phone_api)
│       │                     #   and the Telegram bot (telegram, render)
│       ├── tray.rs           # tray icon, stay running when the window closes
│       └── secrets.rs        # OS credential store
├── mobile/                   # the Android companion app: its own frontend (src/)
│                             #   and its own Tauri crate (src-tauri/)
├── remote-proto/             # the phone link's wire format, shared by the
│                             #   desktop and the phone app
├── shared/                   # files both sides read: commands.json (the `/` menu),
│                             #   engines.json (agent apps), apps.json +
│                             #   composio-catalog.json (connected apps),
│                             #   system-prompt.txt (the default system prompt)
├── fixtures/                 # prompt-assembly golden, recorded agent-app sessions
│                             #   (engines/), Composio replies, decision replies, voice
├── docs/                     # technical documentation (agent harness architecture)
└── plans/                    # plans, specs, task checklist, PRD
```

Where local state lives at runtime (under the app-data directory:
`%APPDATA%\com.projectpoiesis.app` on Windows,
`~/Library/Application Support/com.projectpoiesis.app` on macOS,
`~/.local/share/com.projectpoiesis.app` on Linux): `poiesis.db` (SQLite), `memory/` (the agent's
durable self, as markdown), `skills/` (Agent Skills), `runtimes/` (engines),
`models/` (weights), `generated-images/` (image and video outputs).

---

## Tests

```sh
cd src-tauri && cargo test --lib    # 1,586 backend tests (17 ignored: they need real models)
npm test                            # 1,363 frontend tests (vitest)
npx tsc --noEmit                    # frontend type safety
```

(Counted 2026-10-27 on the working tree after `6b1e851`. The stale
`ThoughtStrip.test.tsx` expectation and the `tsc` error in `AgentRun.tsx`
noted then were both fixed on 2026-11-03.)

A manual `test` GitHub workflow runs `cargo test --lib` on Ubuntu. On
2026-11-03 everything passed there except the three `db` fork tests, which cut
a conversation by millisecond timestamps and fail when a fast machine writes
the test's messages within one millisecond. Tests recorded against Windows
paths (`C:\proj`) run on Windows only.

Covers hardware/runtime selection against **real** llama.cpp and
stable-diffusion.cpp release asset names, SQLite + FTS5 + vector search,
permission path-traversal guards, memory round-trips and caps, retrieval
scoring, the loop's prose/tool-call flush heuristic and fail→fix mining, the
autonomy gate, untrusted scanning, Agent Skill parsing and disclosure caps, the
media backend seam, the scheduler, the MCP stdio command parser, and web-search
HTML parsing. One test asserts that unattended runs refuse rather than block on
a prompt — its failure mode is hanging, so it asserts under a timeout.

The harness adds: a mid-run instruction landing as a plain user message at the
top of the next turn and never inside a tool round; a spent step or time budget
buying one tool-free closing turn rather than an abort; a run that did work and
then said nothing being asked once for the answer; parallel dispatch keeping the
model's own call order whatever order the work finished in; the 8 KB
inline/offload boundary; cancelling a tree of agents without touching a sibling
tree; a child's toolsets being the intersection of its own and its parent's;
replaying a logged run reproducing the exact message array that was sent;
forking copying the log up to a point and nothing after it; and every compaction
being kept with the stretch of conversation it stands for.

The shell, projects and coding work add: one tablist holding chats, items and
routes; the agent moving the sidebar but never a tab; restoring a saved tab set
and dropping what no longer resolves; the project migration and the three
attach cases; project memory fenced from other projects; project detection per
manifest type; read-before-edit refusing an unread or changed file; a read-only
project, a headless run and shell metacharacters all refusing a task; an
allowlisted `git status` never letting `git push` through; every build and test
output parser against sample output; identical patches for a git and a non-git
folder; the unverified-change reminder firing once; symbol extraction per
grammar; a code chunk never splitting a function; and definitions ranking above
uses.

Agent apps, connected apps and quick decisions add: an agent app driven end to
end against a fake of each protocol (and real recordings of Claude Code, Codex
and OpenCode) with its approvals reaching the panel, an unattended run being
refused rather than asked, a stopped run withdrawing its open question, and a
Codex run on Windows with no sandbox asking about every step; a handover rule
being cited, refused when unknown or "avoid", and relaxed one rule at a time;
the child environment carrying no Poiesis variable or provider key; every
connector call sorted into read, change or send by name, hint and batch, the
strictest of a batch winning, the daily cap counting targets, and a headless
send being left for the person; a sign-in link never reaching the model; the
decision seam against the real reply recorded from Clef-flash and against a mock
OpenRouter (each error status is the fault it means); the tool menu never
narrowing a child, a resumed run or a scheduled task; a tool-call check that can
add a question but never remove one; typed words never being written to the log;
and an answer check that marks "I ran the tests" only when no step did.

**Prompt assembly is built in two places and pinned together.** The backend
(`agent/context.rs`) and the frontend (`lib/store.ts`) each render
`fixtures/prompt-assembly.json` and must match `fixtures/prompt-assembly.golden.txt`
**byte for byte** — one Rust test and one vitest against one file. Editing
either side alone fails the build. `UPDATE_PROMPT_GOLDEN=1 cargo test --lib
context_golden` rewrites the golden; the vitest then has to agree without being
told.

Two integration harnesses are `#[ignore]`d by default because they need real
models or fixtures on the machine: `tests/eval.rs` (drives a real agent run
against fixtures and dispatches tool calls for real) and `tests/embed.rs`. They
still have to *compile* on every `cargo test`, which is the point — `eval.rs`
was silently left behind by a loop signature change and nobody noticed, because
`cargo test --lib` never builds it.

A separate lint (`tests/copy_lint.rs`) fails the build if engineering
vocabulary ("embedding", "vector", "chunk", "semantic", "threshold"…) appears
in user-facing frontend copy.

Some behaviour can only be checked by hand against real models — see **Status**.

---

## Troubleshooting

- **"No model is loaded yet."** Download/select a local model in **Models**, or
  pick a cloud model (with a key set). The engine starts on demand.
- **Backend won't compile / linker error.** On Windows, install the MSVC C++
  Build Tools ("Desktop development with C++") so Rust has a linker. On Linux,
  install the system libraries listed under Prerequisites.
- **macOS says the app "can't be opened" or is damaged.** It isn't notarised.
  Open **System Settings → Privacy & Security** and press **Open Anyway**, or
  run `xattr -dr com.apple.quarantine "/Applications/Poiesis Agent.app"`. Only
  the first install needs this.
- **The Linux AppImage doesn't start.** Make it executable (`chmod +x`). On a
  distribution older than glibc 2.39 (Ubuntu 22.04, Debian 12) it can't run at
  all. If saving a key fails, the desktop has no Secret Service: install GNOME
  Keyring or KWallet.
- **Tools do nothing in chat.** Turn on the **⚒** toggle in the composer, and enable
  the specific group in **Settings → Tools** (web search, code execution, mail,
  browser, screen and image generation all default to off).
- **It doesn't remember anything between chats.** Matching by meaning needs the
  embedding model. Say yes when Poiesis offers to fetch it, or install it in
  **Runtime → Embedding** (Everything mode). Until then it falls back to keyword
  matching.
- **A scheduled task never runs.** Tasks only run while the app is open — there is
  no background service. Check the task is enabled, and that another task isn't
  already running (only one runs at a time).
- **Asking for a picture gets a description instead.** No image route is
  available yet. Either install the on-device engine (**Engine → Image**) and
  download a model (**Models → Image**), or add an OpenRouter/OpenAI key — then
  pick the media model in the model picker.
- **A skill never fires.** Check it's enabled in **Settings → Skills**, and that
  its `when_to_use` line actually describes the request — that one line is all
  the agent sees before deciding to read the skill.
- **The browser tool says it's unavailable.** It drives an installed
  Chromium-family browser and won't download one; install Chrome or Edge.
- **Image model download stops partway.** It's resumable — re-click download and it
  continues from where it left off (`.part` file + HTTP range). If the catalog URL
  fails entirely, use **Add by URL** in **Models → Image** with a direct
  `.safetensors` link.
- **Image generation fails with "CUDA out of memory" / OOM.** Your GPU ran out of
  VRAM. Stick to Stable Diffusion 1.5 at 512×512 on ~6 GB cards; larger sizes or
  SDXL need more VRAM. Closing other GPU-heavy apps frees headroom.
- **A cloud/MCP capability says it needs authorization.** Add the provider key
  (Settings) or the connector token (Apps).
- **A run says "thinking" for a long time.** That is a reasoning model. Open the
  **Thinking** line beneath to watch it — that is the model's reasoning, not its
  answer, which is why it stays folded. Three clocks end a run that is going
  nowhere, so none of these waits is forever: three minutes for a provider that
  never starts answering, two minutes of silence mid-stream, and two minutes of
  thinking that never produces a word. The last one exists because a model
  looping in its own reasoning keeps the other two alive.
- **A model thinks far too long, or costs more than it should.** Set how hard it
  thinks in the composer, next to the model: *No thinking / Think briefly /
  Think / Think hard*. It defaults to **Think briefly** — every provider's own
  default is its maximum, which is slow, expensive, and the setting most likely
  to end in a model that never finishes. *Model's default* sends nothing and
  takes theirs. A provider that does not accept the setting is asked again
  without it, so it can never cost you an answer.
- **How many steps does a run get?** Twelve by default, and it is yours to set
  in **Settings → Tools**. A step is one round of tool calls. Raise it for long
  builds; most questions never get near it. Running out is not a failure — the
  run stops and answers with what it has.
- **The agent won't run the tests, or there is no Tasks chip.** Turn on **Run
  project tasks** in Settings → Tools, check the folder's access is not *Read
  only*, and check the project's own setting under **Tasks** in the folder
  header is not *Off*. Tasks come from the manifests; if you added a script,
  press **Re-detect** there.
- **A turn shows its steps and then "I did the steps above but ended without
  writing an answer".** The model returned an empty reply after its tool
  results, even after being asked once more. Ask it what the steps showed, or
  use a stronger model: free tiers often do this after a tool call.
- **An agent finishes with "(it produced no text)".** The child ran but its model
  returned an empty reply. The lead is asked once to write the answer from what
  came back; if that is empty too, try a different model for the children — free
  tiers do this under load.
- **An agent app isn't listed, or says it can't start.** Settings → External
  agents finds Claude Code, Codex and OpenCode by looking where they install
  (and in the Claude Code extension folder of VS Code); PATH alone is not proof.
  Use **Try it** on the card: it runs a task that cannot change anything and
  shows the agent's last words if it fails. Sign in inside the agent app itself
  first; the card shows who pays (your plan, an API key, or free).
- **The lead never hands work to an agent app.** Its mode may be *Only when you
  ask*, the folder may not be a code project (a guard), the chat may have
  external agents off (`/external`), or the folder may be read-only. Settings →
  External agents → **Try a request** says which.
- **Codex asks about every step on Windows.** Its sandbox is not set up on this
  computer, so Poiesis keeps it on the strict setting and says so in the report.
- **The model says it can't use an app.** Check Settings → Apps: the key must be
  the `ck_` key from Composio (For You → Settings → Sessions & API Key), the app
  must be connected, and the persona must not be limited to other apps. A call
  to an app with two accounts needs to name one.
- **A team says "There is no line from ... ".** Lines that aren't drawn are
  refused on purpose. Draw the line in Settings → Personas & teams → Teams
  (click the two places), or let the coordinator pass the work on.
- **`/ask kai` says I have no line to Kai.** Draw a "can talk with" line from
  You to Kai on the team's chart. A plain helper has no voice of its own and
  can't be spoken to.
- **No notification when something waits.** It only shows when the window is
  not in front, and only when "Tell me when someone is waiting for me" is on
  (Settings → General → Interface). On Windows, notifications work for the
  installed app; a development build shows them under PowerShell's name.
- **The phone says it can't find the desktop.** The computer must be on, with
  Poiesis running (the tray is enough) and the switch in Settings → Remote on.
  If you quit from the tray, nothing can reach it; "Start when I sign in" under
  Interface brings it back after a restart.
- **Voice on the phone says it isn't ready.** The desktop does the hearing and
  speaking: install the voice parts on the desktop: the hearing in Settings → Runtime → Hearing, a voice in Settings → Voice.
- **The Telegram bot doesn't answer.** Check that the line under Telegram in
  Settings → Remote says "Connected as @yourbot", that the switch is on, and that
  your account is listed as paired; anyone else gets silence on purpose. A chat
  also needs a default chat model in Models. If the token leaked, send `/token`
  to BotFather for a new one and paste it in the tab.
- **No proposals for my team.** A team you made starts locked: switch on "I may
  improve it" in the team's History section. Proposals come at most once a day,
  after enough finished tasks.
- **A connected-app action waits for me.** A change or a send asks. In a
  scheduled task or a background agent nobody is there to ask, so it is left in
  your inbox instead of being sent.
- **Fast & slow thinking does nothing.** It needs a decision model: download one
  in Models, or choose OpenRouter in Settings → Runtime (this also needs a key
  in Providers). On a graphics card too small for it, the quick decisions that a
  person waits for are skipped rather than slowing the chat; the Runtime card
  says where it runs.
- **A tool group I need is gone from this turn.** With Fast & slow thinking on, a
  group the message clearly didn't need is held back; the model can ask for it,
  or press the held-tools chip in the run bar. Turn the experiment off if it gets
  in the way.
