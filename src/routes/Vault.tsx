import { useCallback, useEffect, useRef, useState } from "react";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import {
  inTauri,
  vaultAdd,
  vaultCode,
  vaultCopy,
  vaultDelete,
  vaultEditLoad,
  vaultForgetSignins,
  vaultImport,
  vaultImportPreview,
  vaultSetAuto,
  vaultShow,
  vaultState,
  vaultUpdate,
  vaultUses,
  type VaultImportPreview,
  type VaultInput,
  type VaultLogin,
  type VaultState,
  type VaultUse,
} from "../lib/api";
import { useAppStore } from "../lib/store";
import { clockTime, groupByBucket } from "../lib/time";
import { closedLine, countLine, filterLogins, importedLine, listSubline, previewLine, useChip, useGlyph, useLine, type UseGlyph } from "../lib/vault";
import ConfirmDialog from "../components/Confirm/ConfirmDialog";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  EditIcon,
  EyeIcon,
  EyeOffIcon,
  GlobeIcon,
  KeyIcon,
  PlusIcon,
  type IconProps,
} from "../components/Icons/Icons";
import Toggle from "../components/Toggle/Toggle";
import "./Vault.css";

/** The glyph at the start of a row in a login's log (`VLT-UI-2`). */
const USE_GLYPHS: Record<UseGlyph, (p: IconProps) => React.ReactElement> = {
  key: KeyIcon,
  eye: EyeIcon,
  copy: CopyIcon,
  add: PlusIcon,
  import: DownloadIcon,
  edit: EditIcon,
  check: CheckIcon,
};

/** How long a shown password or code stays on the screen. */
const SHOWN_MS = 30_000;
/** How long a line like "Saved 12 logins." stays. */
const NOTE_MS = 6_000;

type Form = { name: string; website: string; username: string; password: string; totp: string };
const EMPTY: Form = { name: "", website: "", username: "", password: "", totp: "" };

/** A small borderless button with only a glyph; its words are its tooltip and its accessible name. */
function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" className="vault-icon-btn" aria-label={label} title={label} onClick={onClick}>
      {children}
    </button>
  );
}

/**
 * Settings > Vault: the logins I sign in to websites with. A list on the left, the chosen login on the right.
 * The password is typed by me into the page, never shown to the model; here it is shown only when asked for, and
 * every Show and Copy is written to the login's log.
 */
export default function Vault() {
  const [state, setState] = useState<VaultState | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<"view" | "edit" | "add" | "import">("view");
  const [importing, setImporting] = useState<{ path: string; preview: VaultImportPreview } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const [query, setQuery] = useState("");
  const [form, setForm] = useState<Form>(EMPTY);
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [uses, setUses] = useState<VaultUse[]>([]);
  const [deleting, setDeleting] = useState<VaultLogin | null>(null);
  const firstRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const setView = useAppStore((s) => s.setView);
  const setActiveConversation = useAppStore((s) => s.setActiveConversation);

  const refresh = useCallback(async () => {
    if (!inTauri()) return;
    try {
      setState(await vaultState());
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const logins = state?.logins ?? [];
  const selected = logins.find((l) => l.id === selectedId) ?? null;
  const open = state?.health.state !== "closed";

  // Without a choice, the first login is the one shown.
  useEffect(() => {
    if (mode === "view" && !selected && logins.length > 0) setSelectedId(logins[0].id);
  }, [mode, selected, logins]);

  // What was shown goes away with the choice, and by itself after a while.
  useEffect(() => {
    setShown(null);
    setCode(null);
    setShowPw(false);
  }, [selectedId, mode]);
  useEffect(() => {
    if (shown === null && code === null) return;
    const t = setTimeout(() => {
      setShown(null);
      setCode(null);
    }, SHOWN_MS);
    return () => clearTimeout(t);
  }, [shown, code]);

  // A note says what just happened; it goes when another login is chosen, or after a few seconds.
  useEffect(() => {
    if (note === null) return;
    const t = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(t);
  }, [note]);

  useEffect(() => {
    if (!selectedId || !inTauri()) {
      setUses([]);
      return;
    }
    vaultUses(selectedId).then(setUses, () => setUses([]));
  }, [selectedId, state]);

  useEffect(() => {
    if (mode === "add" || mode === "edit") firstRef.current?.focus();
  }, [mode]);

  const fail = (e: unknown) => setError(String(e).replace(/^Error: /, ""));

  const startAdd = () => {
    setError(null);
    setForm(EMPTY);
    setMode("add");
  };

  const cancel = () => {
    setError(null);
    setImporting(null);
    setMode("view");
  };

  /** Choose a password manager's CSV, and show what is in it before anything is saved. */
  const startImport = async () => {
    setError(null);
    setNote(null);
    try {
      const path = await openFile({ multiple: false, filters: [{ name: "Passwords (CSV)", extensions: ["csv"] }] });
      if (typeof path !== "string") return;
      setImporting({ path, preview: await vaultImportPreview(path) });
      setMode("import");
    } catch (e) {
      fail(e);
    }
  };

  const runImport = async () => {
    if (!importing) return;
    try {
      const done = await vaultImport(importing.path);
      setImporting(null);
      setMode("view");
      await refresh();
      setNote(importedLine(done));
    } catch (e) {
      // An import that stopped halfway keeps what it saved, so the list shows those.
      fail(e);
      await refresh();
    }
  };

  const forget = async () => {
    setForgetting(false);
    try {
      await vaultForgetSignins();
      setNote("Poiesis's browser forgot the sites it was signed in to.");
    } catch (e) {
      fail(e);
    }
  };

  const startEdit = async (l: VaultLogin) => {
    setError(null);
    try {
      const v = await vaultEditLoad(l.id);
      setForm({ name: l.name, website: l.origin, username: l.username, password: v.password, totp: v.totp ?? "" });
      setMode("edit");
    } catch (e) {
      fail(e);
    }
  };

  const save = async () => {
    setError(null);
    const input: VaultInput = {
      name: form.name,
      website: form.website,
      username: form.username,
      password: form.password,
      totp: mode === "edit" ? form.totp : form.totp.trim() || null,
    };
    try {
      const saved = mode === "edit" && selected ? await vaultUpdate(selected.id, input) : await vaultAdd(input);
      setSelectedId(saved.id);
      setMode("view");
      await refresh();
    } catch (e) {
      fail(e);
    }
  };

  const copy = async (what: string, text: Promise<string> | string) => {
    try {
      await navigator.clipboard.writeText(await text);
      setCopied(what);
      setTimeout(() => setCopied((c) => (c === what ? null : c)), 1500);
    } catch (e) {
      fail(e);
    }
  };

  const remove = async (l: VaultLogin) => {
    setDeleting(null);
    try {
      await vaultDelete(l.id);
      setSelectedId(null);
      setMode("view");
      await refresh();
    } catch (e) {
      fail(e);
    }
  };

  const setAuto = async (l: VaultLogin, on: boolean) => {
    try {
      await vaultSetAuto(l.id, on);
      await refresh();
    } catch (e) {
      fail(e);
    }
  };

  const openChat = (id: string) => {
    void setActiveConversation(id);
    setView("chat");
  };

  const choose = (id: string) => {
    setError(null);
    setNote(null);
    setSelectedId(id);
    setMode("view");
  };

  if (!inTauri()) {
    return (
      <div className="surface">
        <div className="surface-inner">
          <h1>Vault</h1>
          <p className="lede">Saved logins work in the desktop app.</p>
        </div>
      </div>
    );
  }

  const searching = query.trim() !== "";
  const shownLogins = filterLogins(logins, query);
  const closed = state ? closedLine(state.health) : null;
  const editing = mode === "add" || mode === "edit";
  const canSave = form.website.trim() !== "" && (mode === "edit" || form.password !== "");
  const field = (key: keyof Form) => ({
    value: form[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [key]: e.target.value }),
  });

  /** Up and down move through the list the way they do in any list. */
  const onListKey = (e: React.KeyboardEvent<HTMLUListElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const at = shownLogins.findIndex((l) => l.id === selectedId);
    const next = shownLogins[Math.min(shownLogins.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)))];
    if (!next) return;
    choose(next.id);
    listRef.current?.querySelector<HTMLButtonElement>(`[data-id="${next.id}"]`)?.focus();
  };

  const formView = (
    <form
      className="vault-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave) void save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          cancel();
        }
      }}
    >
      <h2>{mode === "add" ? "New login" : "Edit login"}</h2>
      <label className="vault-field">
        <span className="field-label">Website</span>
        <input className="field-input" ref={firstRef} placeholder="billing.example.com" autoComplete="off" {...field("website")} />
      </label>
      <label className="vault-field">
        <span className="field-label">
          Name <span className="field-hint">(optional)</span>
        </span>
        <input className="field-input" placeholder="The website's name" autoComplete="off" {...field("name")} />
      </label>
      <label className="vault-field">
        <span className="field-label">
          Username <span className="field-hint">(optional)</span>
        </span>
        <input className="field-input" autoComplete="off" placeholder="you@example.com" {...field("username")} />
      </label>
      <label className="vault-field">
        <span className="field-label">Password</span>
        <span className="vault-pw-field">
          <input className="field-input" type={showPw ? "text" : "password"} autoComplete="new-password" {...field("password")} />
          <IconButton label={showPw ? "Hide password" : "Show password"} onClick={() => setShowPw(!showPw)}>
            {showPw ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
          </IconButton>
        </span>
      </label>
      <label className="vault-field">
        <span className="field-label">
          Authenticator key <span className="field-hint">(optional)</span>
        </span>
        <input className="field-input" autoComplete="off" placeholder="Setup key or otpauth:// link" {...field("totp")} />
        <span className="vault-field-hint">
          The key a website shows when you turn on two-step sign-in. With it, Poiesis types the codes itself.
        </span>
      </label>
      {error && <p className="vault-error" role="alert">{error}</p>}
      <div className="vault-form-actions">
        <button type="submit" className="btn-primary" disabled={!canSave}>
          {mode === "add" ? "Save login" : "Save"}
        </button>
        <button type="button" className="btn-secondary" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );

  const autoOn = selected?.signs_in_without_asking ?? false;
  const detailView = selected && (
    <div className="vault-detail-inner">
      <div className="vault-detail-head">
        <div className="vault-detail-title">
          <h2>{selected.name}</h2>
          <div className="vault-host">{selected.host}</div>
        </div>
        <div className="vault-detail-actions">
          {open && (
            <button className="btn-secondary" onClick={() => void startEdit(selected)}>
              <EditIcon size={14} />
              Edit
            </button>
          )}
          <button className="btn-text danger" onClick={() => setDeleting(selected)}>
            Delete
          </button>
        </div>
      </div>

      {open && (
        <dl className="vault-rows">
          <div className="vault-row">
            <dt>Username</dt>
            <dd>
              <span className="vault-value">{selected.username || <span className="vault-none">None</span>}</span>
              {selected.username && (
                <IconButton label={copied === "username" ? "Copied" : "Copy username"} onClick={() => void copy("username", selected.username)}>
                  {copied === "username" ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
                </IconButton>
              )}
            </dd>
          </div>
          <div className="vault-row">
            <dt>Password</dt>
            <dd>
              <span className="vault-value vault-secret">{shown ?? "••••••••"}</span>
              <IconButton
                label={shown === null ? "Show password (hides again after 30 seconds)" : "Hide password"}
                onClick={() => (shown === null ? vaultShow(selected.id).then(setShown, fail) : setShown(null))}
              >
                {shown === null ? <EyeIcon size={15} /> : <EyeOffIcon size={15} />}
              </IconButton>
              <IconButton label={copied === "password" ? "Copied" : "Copy password"} onClick={() => void copy("password", vaultCopy(selected.id))}>
                {copied === "password" ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
              </IconButton>
            </dd>
          </div>
          <div className="vault-row">
            <dt>Authenticator</dt>
            <dd>
              {selected.has_totp ? (
                <>
                  <span className="vault-value vault-secret">{code ?? "••• •••"}</span>
                  <IconButton
                    label={code === null ? "Show code" : "Hide code"}
                    onClick={() => (code === null ? vaultCode(selected.id).then(setCode, fail) : setCode(null))}
                  >
                    {code === null ? <EyeIcon size={15} /> : <EyeOffIcon size={15} />}
                  </IconButton>
                  <IconButton
                    label={copied === "code" ? "Copied" : "Copy code"}
                    onClick={() => void copy("code", code ?? vaultCode(selected.id).then((c) => c ?? ""))}
                  >
                    {copied === "code" ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
                  </IconButton>
                </>
              ) : (
                <>
                  <span className="vault-value vault-none">None</span>
                  <button className="btn-text" onClick={() => void startEdit(selected)}>
                    Set up
                  </button>
                </>
              )}
            </dd>
          </div>
          <div className="vault-row vault-row-auto">
            <dt>Signs in without asking</dt>
            <dd>
              <Toggle checked={autoOn} onChange={(on) => void setAuto(selected, on)} label="Signs in without asking" />
              <span className="vault-auto-hint">
                {autoOn
                  ? "Poiesis signs in with it whenever a page asks, in scheduled tasks too."
                  : "Poiesis asks you first. Scheduled tasks can't sign in with it."}
              </span>
            </dd>
          </div>
        </dl>
      )}

      <div className="vault-used">
        <h3>History</h3>
        {uses.length === 0 ? (
          <p className="vault-muted">Not used yet.</p>
        ) : (
          groupByBucket(uses.map((u) => ({ ...u, updatedAt: u.at }))).map((g) => (
            <div key={g.label} className="vault-day">
              <div className="vault-day-label">{g.label}</div>
              <ul>
                {g.items.map((u) => {
                  const Glyph = USE_GLYPHS[useGlyph(u)];
                  const chip = useChip(u);
                  return (
                    <li key={u.id} className="vault-use">
                      <span className="vault-use-glyph" aria-hidden="true">
                        <Glyph size={14} />
                      </span>
                      <div className="vault-use-main">
                        <span>{useLine(u)}</span>
                        <span className="vault-muted">
                          {clockTime(u.at)}
                          {u.conversation_id && u.chat_title && (
                            <>
                              {" · "}
                              <button className="btn-text vault-chat-link" onClick={() => openChat(u.conversation_id!)}>
                                {u.chat_title}
                              </button>
                            </>
                          )}
                        </span>
                      </div>
                      {chip && <span className="vault-chip">{chip}</span>}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))
        )}
      </div>
    </div>
  );

  return (
    <div className="surface vault">
      <div className="surface-inner vault-inner">
        <header className="vault-head">
          <div className="vault-title-row">
            <h1>Vault</h1>
            {open && (
              <div className="vault-head-actions">
                <button className="btn-secondary" onClick={() => void startImport()}>
                  <DownloadIcon size={14} />
                  Import
                </button>
                <button className="btn-secondary" onClick={startAdd}>
                  <PlusIcon size={14} />
                  Add login
                </button>
              </div>
            )}
          </div>
          <p className="lede">
            Poiesis signs in to websites for you with the logins you keep here. It types the password itself and never
            shows it to the model.
          </p>
        </header>

        <div className="vault-body">
          <aside className="vault-list-col" aria-label="Saved logins">
            {logins.length > 0 && (
              <>
                <input
                  className="field-input"
                  type="search"
                  placeholder="Search logins"
                  aria-label="Search logins"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <div className="vault-count" aria-live="polite">
                  {countLine(shownLogins.length, logins.length, searching)}
                </div>
              </>
            )}
            {searching && shownLogins.length === 0 ? (
              <p className="vault-list-none">No login matches “{query.trim()}”.</p>
            ) : (
              <ul className="vault-list" ref={listRef} onKeyDown={onListKey}>
                {shownLogins.map((l) => {
                  const sub = listSubline(l);
                  const active = l.id === selectedId && mode !== "add";
                  return (
                    <li key={l.id}>
                      <button
                        data-id={l.id}
                        className={`vault-item ${active ? "active" : ""}`}
                        aria-current={active ? "true" : undefined}
                        onClick={() => choose(l.id)}
                      >
                        <span className="vault-item-icon" aria-hidden="true">
                          <GlobeIcon size={15} />
                        </span>
                        <span className="vault-item-text">
                          <span className="vault-item-name">{l.name}</span>
                          {sub && <span className="vault-item-sub">{sub}</span>}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="vault-list-foot">
              <p>Poiesis's browser stays signed in to sites between chats.</p>
              <button className="btn-text" onClick={() => setForgetting(true)}>
                Forget sign-ins
              </button>
            </div>
          </aside>

          <section className="vault-detail">
            {closed && <p className="vault-closed">{closed}</p>}
            {note && mode === "view" && (
              <p className="vault-note" role="status">
                <CheckIcon size={14} />
                {note}
              </p>
            )}
            {mode === "import" && importing ? (
              <div className="vault-import">
                <h2>Import passwords</h2>
                <p>{previewLine(importing.preview)}</p>
                {importing.preview.names.length > 0 && (
                  <p className="vault-muted">
                    {importing.preview.names.join(", ")}
                    {importing.preview.count > importing.preview.names.length ? ", …" : ""}
                  </p>
                )}
                {error && <p className="vault-error" role="alert">{error}</p>}
                <div className="vault-form-actions">
                  <button className="btn-primary" onClick={() => void runImport()} disabled={importing.preview.count === 0}>
                    Import
                  </button>
                  <button className="btn-secondary" onClick={cancel}>
                    Cancel
                  </button>
                </div>
                <p className="vault-muted">Delete the exported file afterwards. It isn't encrypted.</p>
              </div>
            ) : editing ? (
              formView
            ) : selected ? (
              detailView
            ) : state && logins.length === 0 ? (
              <div className="empty-note vault-empty">
                <p>No saved logins yet.</p>
                {open && (
                  <div className="vault-empty-actions">
                    <button className="btn-secondary" onClick={startAdd}>
                      <PlusIcon size={14} />
                      Add a login
                    </button>
                    <button className="btn-secondary" onClick={() => void startImport()}>
                      <DownloadIcon size={14} />
                      Import passwords
                    </button>
                  </div>
                )}
                <p className="vault-muted">
                  Import reads a CSV export from Chrome, 1Password or Bitwarden. Or sign in once while Poiesis browses,
                  and save it then.
                </p>
              </div>
            ) : null}
            {error && mode === "view" && <p className="vault-error" role="alert">{error}</p>}
            <span className="vault-sr" aria-live="polite">
              {copied ? "Copied" : ""}
            </span>
          </section>
        </div>
      </div>
      {forgetting && (
        <ConfirmDialog
          title="Forget sign-ins?"
          body="Poiesis's browser forgets every site it is signed in to. Saved logins stay."
          confirmLabel="Forget sign-ins"
          onConfirm={() => void forget()}
          onCancel={() => setForgetting(false)}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete “${deleting.name}”?`}
          body="Poiesis can no longer sign in with it."
          confirmLabel="Delete login"
          onConfirm={() => void remove(deleting)}
          onCancel={() => setDeleting(null)}
        />
      )}
    </div>
  );
}
