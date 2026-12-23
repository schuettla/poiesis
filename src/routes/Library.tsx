import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { convertFileSrc } from "@tauri-apps/api/core";
import { useAppStore } from "../lib/store";
import * as api from "../lib/api";
import { inTauri, type Artifact } from "../lib/api";
import { chatState, runOfChat } from "../lib/chatState";
import { OUTPUT_WORD } from "../lib/railView";
import { useKept } from "../lib/useKept";
import { usePaged } from "../lib/usePaged";
import { fullTime, groupByBucket, shortTime } from "../lib/time";
import { PALETTE_SHORTCUT, splitSnippet } from "../components/CommandPalette/CommandPalette";
import { PlayIcon, SearchIcon } from "../components/Icons/Icons";
import PersonaGlyph, { TeamGlyph } from "../components/Personas/PersonaGlyph";
import { ChatSlot } from "../components/Rail/ChatState";
import { ChatMenu, RowMenu } from "../components/Rail/RowMenu";
import Select, { type SelectOption } from "../components/Select/Select";
import { artifactKind, downloadArtifact } from "../components/Workbench/artifactFiles";
import "./Surface.css";
import "./Library.css";

type Tab = "artifacts" | "chats";

const ARTIFACT_PAGE = 36;
const CHAT_PAGE = 40;

const ARTIFACT_DEFAULTS = {
  search: "",
  kind: "all",
  format: "all",
  age: "any",
  project: "all",
  sort: "newest",
};

const CHAT_DEFAULTS = {
  search: "",
  scope: "chats",
  age: "any",
  project: "all",
  leader: "any",
  has: "all",
  sort: "recent",
};

const AGES: SelectOption[] = [
  { value: "any", label: "Any time" },
  { value: "today", label: "Today" },
  { value: "week", label: "Last 7 days" },
  { value: "month", label: "Last 30 days" },
  { value: "year", label: "Last 12 months" },
];
const AGE_DAYS: Record<string, number> = { today: 0, week: 6, month: 29, year: 364 };

const FORMATS: SelectOption[] = [
  { value: "all", label: "Any format" },
  { value: "markdown", label: "Markdown" },
  { value: "html", label: "Web pages" },
  { value: "svg", label: "Drawings" },
  { value: "code", label: "Code" },
];

const SCOPES: SelectOption[] = [
  { value: "chats", label: "My chats" },
  { value: "helpers", label: "Helper chats" },
  { value: "all", label: "All chats" },
];

const ARTIFACT_SORTS: SelectOption[] = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "title", label: "By title" },
];

const CHAT_SORTS: SelectOption[] = [
  { value: "recent", label: "Last active" },
  { value: "created", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "title", label: "By title" },
];

const FIND_SHORTCUT = PALETTE_SHORTCUT.replace("K", "F");

/** How far each tab was scrolled, so opening something and coming back loses no place. */
const scrolled: Record<Tab, number> = { artifacts: 0, chats: 0 };

/** Midnight that many days back, so a range holds still for the whole day. */
function sinceFor(age: string): number | undefined {
  if (!(age in AGE_DAYS)) return undefined;
  const d = new Date();
  d.setDate(d.getDate() - AGE_DAYS[age]);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function useDebounced(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

const NOTHING = { items: [], total: 0 };

function countOf(n: number, word: string): string {
  return `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
}

/** "$2.40 for 61 images, 3 clips this month" (`CST-2`). Counts are stated because "what did
 * I make" is half the question the number answers. */
function formatSpend(spend: api.MediaSpend): string {
  const made = [spend.images > 0 && countOf(spend.images, "image"), spend.videos > 0 && countOf(spend.videos, "clip")];
  const counts = made.filter(Boolean).join(", ");
  return `$${spend.usd.toFixed(2)}${counts ? ` for ${counts}` : ""} this month`;
}

function isFiltered<T extends Record<string, string>>(now: T, defaults: T): boolean {
  return Object.keys(defaults).some((k) => k !== "sort" && now[k].trim() !== defaults[k]);
}

export default function Library() {
  const [tab, setTab] = useKept<Tab>("library.tab", "artifacts");
  const [art, keepArt] = useKept("library.artifactFilters", ARTIFACT_DEFAULTS);
  const [chat, keepChat] = useKept("library.chatFilters", CHAT_DEFAULTS);
  const allArtifacts = useAppStore((s) => s.allArtifacts);
  const conversations = useAppStore((s) => s.conversations);
  const projects = useAppStore((s) => s.projects);
  const personas = useAppStore((s) => s.personas);
  const teams = useAppStore((s) => s.teams);
  const surface = useRef<HTMLDivElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);

  // Another question starts again at the top of its answer.
  const toTop = () => {
    if (surface.current) surface.current.scrollTop = 0;
  };
  const setArt = (change: Partial<typeof ARTIFACT_DEFAULTS>) => {
    toTop();
    keepArt({ ...art, ...change });
  };
  const setChat = (change: Partial<typeof CHAT_DEFAULTS>) => {
    toTop();
    keepChat({ ...chat, ...change });
  };

  // A chat added, removed, renamed or moved elsewhere shows up here; a token streaming in does not.
  const chatRows = useMemo(
    () => conversations.map((c) => `${c.id}:${c.projectId ?? ""}:${c.title}`).join("\n"),
    [conversations]
  );
  // Deleting a chat deletes what it made, so the artifacts follow the chats too.
  const madeOrRemoved = useMemo(() => ({ allArtifacts, chatRows }), [allArtifacts, chatRows]);

  // Both lists are read here, so either tab is filled before it is picked.
  const artSearch = useDebounced(art.search, 200);
  const artQuery = {
    search: artSearch.trim(),
    kind: art.kind === "all" ? undefined : art.kind === "docs" && art.format !== "all" ? art.format : art.kind,
    since: sinceFor(art.age),
    project: art.project === "all" ? undefined : art.project,
    sort: art.sort,
  };
  const artifacts = usePaged<Artifact>(
    "library.artifacts",
    JSON.stringify(artQuery),
    async (offset, limit) => (inTauri() ? api.libraryArtifacts({ ...artQuery, offset, limit }) : NOTHING),
    ARTIFACT_PAGE,
    madeOrRemoved
  );

  const chatSearch = useDebounced(chat.search, 200);
  const chatQuery = {
    search: chatSearch.trim(),
    scope: chat.scope,
    since: sinceFor(chat.age),
    project: chat.project === "all" ? undefined : chat.project,
    leader: chat.leader === "any" ? undefined : chat.leader,
    has: chat.has === "all" ? undefined : chat.has,
    sort: chat.sort,
  };
  const chats = usePaged<api.SessionRow>(
    "library.chats",
    JSON.stringify(chatQuery),
    async (offset, limit) => (inTauri() ? api.librarySessions({ ...chatQuery, offset, limit }) : NOTHING),
    CHAT_PAGE,
    chatRows
  );

  // `CST-2`. Re-read when something new was made, which is what moves the number.
  const [spend, setSpend] = useState<api.MediaSpendReport | null>(null);
  useEffect(() => {
    if (!inTauri()) return;
    api.mediaSpend().then(setSpend).catch(() => setSpend(null));
  }, [allArtifacts]);

  useLayoutEffect(() => {
    if (surface.current) surface.current.scrollTop = scrolled[tab];
  }, [tab]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f") return;
      e.preventDefault();
      searchBox.current?.focus();
      searchBox.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const titles = useMemo(() => new Map(conversations.map((c) => [c.id, c.title])), [conversations]);

  const projectOptions: SelectOption[] = [
    { value: "all", label: "All projects" },
    ...projects.filter((p) => !p.archived).map((p) => ({ value: p.id, label: p.name })),
    { value: "none", label: "No project" },
  ];
  const leaderOptions: SelectOption[] = [
    { value: "any", label: "Led by anyone" },
    { value: "poiesis", label: "Poiesis" },
    ...personas.map((p) => ({ value: `persona:${p.id}`, label: p.name })),
    ...teams.map((t) => ({ value: `team:${t.slug}`, label: t.name })),
  ];

  const onArtifacts = tab === "artifacts";
  const list = onArtifacts ? artifacts : chats;
  const filtered = onArtifacts ? isFiltered(art, ARTIFACT_DEFAULTS) : isFiltered(chat, CHAT_DEFAULTS);
  const clear = () => {
    if (onArtifacts) setArt({ ...ARTIFACT_DEFAULTS, sort: art.sort });
    else setChat({ ...CHAT_DEFAULTS, sort: chat.sort });
    searchBox.current?.focus();
  };
  const search = onArtifacts ? art.search : chat.search;
  const setSearch = (value: string) => (onArtifacts ? setArt({ search: value }) : setChat({ search: value }));
  const searchWords = onArtifacts ? "Search titles and text" : "Search titles and messages";

  return (
    <div
      className="surface library"
      ref={surface}
      onScroll={(e) => {
        if (e.target === e.currentTarget) scrolled[tab] = e.currentTarget.scrollTop;
      }}
    >
      <div className="surface-inner">
        <div className="library-head">
          <h1>Library</h1>
          {/* The lede states what is here. `CST-2`: the month's total, only when there is money to
              report; a purely local library says nothing about cost. */}
          <p className="lede library-facts">
            <span className="library-count" aria-live="polite">
              {list.ready && `${countOf(list.total, onArtifacts ? "artifact" : "chat")}${filtered ? " found" : ""}`}
            </span>
            {filtered ? (
              <button className="library-clear" onClick={clear}>
                Clear filters
              </button>
            ) : (
              onArtifacts && spend && spend.month.usd > 0 && <span className="library-spend">{formatSpend(spend.month)}</span>
            )}
          </p>
          <div className="model-tabs" role="tablist" aria-label="Library">
            {(["artifacts", "chats"] as const).map((id) => (
              <button
                key={id}
                role="tab"
                aria-selected={tab === id}
                className={`model-tab ${tab === id ? "on" : ""}`}
                onClick={() => setTab(id)}
              >
                {id === "artifacts" ? "Artifacts" : "Chats"}
              </button>
            ))}
          </div>
        </div>

        <div className="library-toolbar">
          <label className="library-search">
            <SearchIcon size={14} />
            <input
              ref={searchBox}
              type="search"
              placeholder={searchWords}
              aria-label={searchWords}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && search) {
                  e.preventDefault();
                  setSearch("");
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  surface.current?.querySelector<HTMLElement>("[data-item]")?.focus();
                }
              }}
            />
            {!search && <kbd className="kbd">{FIND_SHORTCUT}</kbd>}
          </label>
          {onArtifacts ? (
            <Segments
              label="Kind"
              value={art.kind}
              options={[
                ["all", "All"],
                ["image", "Images"],
                ["video", "Video"],
                ["docs", "Documents"],
              ]}
              onChange={(kind) => setArt({ kind, format: "all" })}
            />
          ) : (
            <Segments
              label="Output"
              value={chat.has}
              options={[
                ["all", "All"],
                ["artifacts", OUTPUT_WORD.artifacts],
                ["files", OUTPUT_WORD.files],
              ]}
              onChange={(has) => setChat({ has })}
            />
          )}
          <div className="library-filters">
            {onArtifacts ? (
              <>
                <Filter label="Time" value={art.age} options={AGES} onChange={(age) => setArt({ age })} />
                {projects.length > 0 && (
                  <Filter label="Project" value={art.project} options={projectOptions} onChange={(project) => setArt({ project })} />
                )}
                {art.kind === "docs" && (
                  <Filter label="Format" value={art.format} options={FORMATS} onChange={(format) => setArt({ format })} />
                )}
                <Filter label="Sort" sort value={art.sort} options={ARTIFACT_SORTS} onChange={(sort) => setArt({ sort })} />
              </>
            ) : (
              <>
                <Filter label="Time" value={chat.age} options={AGES} onChange={(age) => setChat({ age })} />
                {projects.length > 0 && (
                  <Filter label="Project" value={chat.project} options={projectOptions} onChange={(project) => setChat({ project })} />
                )}
                {(personas.length > 0 || teams.length > 0) && (
                  <Filter label="Led by" value={chat.leader} options={leaderOptions} onChange={(leader) => setChat({ leader })} />
                )}
                <Filter label="Whose chats" value={chat.scope} options={SCOPES} onChange={(scope) => setChat({ scope })} />
                <Filter label="Sort" sort value={chat.sort} options={CHAT_SORTS} onChange={(sort) => setChat({ sort })} />
              </>
            )}
          </div>
        </div>

        {/* One container that is always rendered, empty filter or not, so the page keeps its
            height and width when a filter matches nothing. */}
        <div
          className="library-results"
          role="tabpanel"
          aria-label={onArtifacts ? "Artifacts" : "Chats"}
          onKeyDown={(e) => moveFocus(e, searchBox.current)}
        >
          {list.items.length === 0 ? (
            <Empty list={list} onClear={filtered ? clear : undefined}>
              {search.trim()
                ? `Nothing found for “${search.trim()}”.`
                : filtered
                  ? "Nothing matches these filters."
                  : onArtifacts
                    ? "No artifacts yet. Ask the assistant to create a document, web page, image, or diagram."
                    : "No chats yet."}
            </Empty>
          ) : onArtifacts ? (
            <div className="artifact-grid">
              {artifacts.items.map((a) => (
                <ArtifactCard
                  key={a.id}
                  artifact={a}
                  conversationTitle={a.conversation_id ? titles.get(a.conversation_id) : undefined}
                  onClick={() => void useAppStore.getState().viewArtifact(a)}
                  withMenu
                />
              ))}
            </div>
          ) : (
            <ChatList rows={chats.items} sort={chat.sort} />
          )}
          <More list={list} />
        </div>
      </div>
    </div>
  );
}

/** The arrow keys walk the cards and rows; up from the first line goes back to the search box. */
function moveFocus(e: KeyboardEvent<HTMLElement>, searchBox: HTMLInputElement | null) {
  const from = e.target as HTMLElement;
  if (!from.matches("[data-item]")) return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-item]")];
  const at = items.indexOf(from);
  const grid = from.matches(".artifact-card");
  const columns = grid ? items.filter((i) => i.offsetTop === items[0].offsetTop).length : 1;
  const steps: Record<string, number> = { ArrowDown: columns, ArrowUp: -columns };
  if (grid) Object.assign(steps, { ArrowRight: 1, ArrowLeft: -1 });
  const step = steps[e.key];
  if (!step) return;
  e.preventDefault();
  if (at + step < 0 && e.key === "ArrowUp") searchBox?.focus();
  else items[at + step]?.focus();
}

/** A dropdown that is only words until it is used: quiet at rest, filled once it narrows the list. */
function Filter({
  label,
  value,
  options,
  onChange,
  sort = false,
}: {
  label: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  /** Orders the list instead of narrowing it: stands at the end and is never marked as in use. */
  sort?: boolean;
}) {
  const used = !sort && value !== options[0].value;
  return (
    <span className={`library-filter${sort ? " sort" : ""}${used ? " used" : ""}`}>
      <Select label={label} value={value} options={options} onChange={onChange} />
    </span>
  );
}

function Segments({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: [string, string][];
  onChange: (value: string) => void;
}) {
  return (
    <div className="library-filter-row" role="group" aria-label={label}>
      {options.map(([id, text]) => (
        <button
          key={id}
          className={`filter-chip ${value === id ? "active" : ""}`}
          data-kind={id}
          aria-pressed={value === id}
          onClick={() => onChange(id)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

interface PagedList {
  items: unknown[];
  total: number;
  ready: boolean;
  failed: boolean;
  loadMore: () => void;
  retry: () => void;
}

function Empty({ list, onClear, children }: { list: PagedList; onClear?: () => void; children: ReactNode }) {
  if (!list.failed && !list.ready) return null;
  const act = list.failed ? list.retry : onClear;
  return (
    <div className="placeholder-note library-empty">
      <p>{list.failed ? "This list could not be read." : children}</p>
      {act && (
        <button className="btn-secondary" onClick={act}>
          {list.failed ? "Try again" : "Clear filters"}
        </button>
      )}
    </div>
  );
}

/** Endless scrolling: the next page is read before the end of this one comes into view. The
 * button is what is watched, and it works by hand too. */
function More({ list }: { list: PagedList }) {
  const ref = useRef<HTMLButtonElement>(null);
  const { items, total, failed, loadMore } = list;
  useEffect(() => {
    const node = ref.current;
    if (!node || failed || typeof IntersectionObserver === "undefined") return;
    // Set up anew after each page: an end that is still in view reads the next one.
    const watch = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && loadMore(), {
      root: node.closest(".surface"),
      rootMargin: "600px",
    });
    watch.observe(node);
    return () => watch.disconnect();
  }, [items, total, failed, loadMore]);
  if (items.length >= total) return null;
  return (
    <button ref={ref} className="btn-text library-more" onClick={loadMore}>
      {failed ? "Could not load more. Try again" : "Show more"}
    </button>
  );
}

/** The chats, under the sidebar's date headings while the order is by date, newest first. */
function ChatList({ rows, sort }: { rows: api.SessionRow[]; sort: string }) {
  const byCreation = sort === "created" || sort === "oldest";
  const items = rows.map((row) => ({ row, updatedAt: byCreation ? row.created_at : row.updated_at }));
  const groups = sort === "recent" || sort === "created" ? groupByBucket(items) : [{ label: null, items }];
  return (
    <>
      {groups.map((g) => (
        <section key={g.label ?? "all"} className="library-group">
          {g.label && <h2 className="library-group-title">{g.label}</h2>}
          <ul>
            {g.items.map((i) => (
              <ChatItem key={i.row.id} row={i.row} stamp={i.updatedAt} />
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function ChatItem({ row, stamp }: { row: api.SessionRow; stamp: number }) {
  const openSession = useAppStore((s) => s.openSession);
  const openItem = useAppStore((s) => s.openItem);
  const setSessionDetails = useAppStore((s) => s.setSessionDetails);
  const renameConversation = useAppStore((s) => s.renameConversation);
  const state = useAppStore((s) => chatState(s, row.id));
  const run = useAppStore((s) => (row.parent_conversation_id ? runOfChat(s, row.id) : undefined));
  const project = useAppStore((s) => s.projects.find((p) => p.id === row.project_id)?.name);
  const persona = useAppStore((s) => s.personas.find((p) => `persona:${p.id}` === row.leader));
  const team = useAppStore((s) => s.teams.find((t) => `team:${t.slug}` === row.leader));
  const coordinator = useAppStore((s) => (team ? s.personas.find((p) => `persona:${p.id}` === team.coordinator) : undefined));
  const [menuOpen, setMenuOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const parent = row.parent_conversation_id;
  const leader = persona?.name ?? team?.name;

  const open = () => {
    // A helper's work is read as the sidebar shows it: its own stream, else the chat that started it.
    if (run) openItem({ kind: "run", id: run.runId, conversationId: run.parentConversationId });
    else void openSession(parent && row.messages === 0 ? parent : row.id);
  };
  const rename = () => {
    const title = draft?.trim();
    setDraft(null);
    if (title && title !== row.title) void renameConversation(row.id, title);
  };
  const facts = [
    parent && `Helper in ${row.parent_title ?? "a chat"}`,
    project,
    row.artifacts > 0 && countOf(row.artifacts, "artifact"),
    row.files_changed > 0 && countOf(row.files_changed, "changed file"),
    countOf(row.messages, "message"),
  ].filter(Boolean);

  return (
    <li
      className="library-chat"
      data-item
      tabIndex={0}
      onClick={open}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenuOpen(true);
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter") open();
        if (e.key === "F2" && !parent) setDraft(row.title);
      }}
    >
      <div className="library-chat-line">
        {leader && (
          <span className="library-chat-leader" role="img" aria-label={`Led by ${leader}`} title={`Led by ${leader}`}>
            {team ? <TeamGlyph coordinator={coordinator} size={16} /> : <PersonaGlyph name={leader} look={persona?.look} size={16} />}
          </span>
        )}
        {draft === null ? (
          <span className="library-chat-title" title={row.title}>
            {row.title}
          </span>
        ) : (
          <input
            className="library-chat-rename"
            value={draft}
            autoFocus
            aria-label={`Rename ${row.title}`}
            onFocus={(e) => e.currentTarget.select()}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={rename}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") rename();
              if (e.key === "Escape") setDraft(null);
            }}
          />
        )}
        {state !== "idle" && <ChatSlot state={state} />}
        <span className="library-chat-facts">{facts.join(" · ")}</span>
        <span className="library-slot">
          <time dateTime={new Date(stamp).toISOString()} title={fullTime(stamp)}>
            {shortTime(stamp)}
          </time>
          {parent ? (
            <RowMenu label={row.title} open={menuOpen} setOpen={setMenuOpen}>
              <MenuItem onPick={() => void openSession(parent)} close={setMenuOpen}>
                Open the chat it came from
              </MenuItem>
              <MenuItem onPick={() => setSessionDetails(row.id)} close={setMenuOpen}>
                Session details…
              </MenuItem>
            </RowMenu>
          ) : (
            <ChatMenu id={row.id} title={row.title} open={menuOpen} setOpen={setMenuOpen} onRename={() => setDraft(row.title)} />
          )}
        </span>
      </div>
      {row.snippet && (
        <p className="library-chat-snippet">
          {splitSnippet(row.snippet).map((p, i) => (p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
        </p>
      )}
    </li>
  );
}

function MenuItem({ onPick, close, children }: { onPick: () => void; close: (open: boolean) => void; children: ReactNode }) {
  return (
    <button
      className="row-menu-item"
      role="menuitem"
      onClick={() => {
        close(false);
        onPick();
      }}
    >
      {children}
    </button>
  );
}

/** Which filter a card belongs to, and so which colour it wears. */
export function kindGroup(kind: string): "image" | "video" | "docs" {
  return kind === "image" || kind === "video" ? kind : "docs";
}

function providerLabelFor(artifact: Artifact): string | undefined {
  if (!artifact.meta_json) return undefined;
  try {
    const meta = JSON.parse(artifact.meta_json) as Record<string, unknown>;
    return typeof meta.provider_label === "string" ? meta.provider_label : undefined;
  } catch {
    return undefined;
  }
}

/** The list carries a preview only; the file gets the whole content. */
async function downloadWhole(artifact: Artifact) {
  const chat = artifact.conversation_id;
  const whole = chat ? (await api.listArtifacts(chat)).find((a) => a.id === artifact.id) : undefined;
  if (whole) await downloadArtifact(whole);
}

export function ArtifactCard({
  artifact,
  conversationTitle,
  onClick,
  withMenu = false,
}: {
  artifact: Artifact;
  conversationTitle?: string;
  onClick: () => void;
  withMenu?: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const providerLabel = providerLabelFor(artifact);
  const kind = artifactKind(artifact);
  const chatId = artifact.conversation_id;
  return (
    <article
      className="artifact-card"
      data-kind={kindGroup(artifact.kind)}
      data-item
      tabIndex={0}
      onClick={onClick}
      onContextMenu={(e) => {
        if (!withMenu) return;
        e.preventDefault();
        setMenuOpen(true);
      }}
      onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && onClick()}
      aria-label={`Open ${artifact.title}`}
    >
      <div className="artifact-preview">
        <div className="artifact-sheet">
          <ArtifactPreview kind={artifact.kind} content={artifact.content} />
        </div>
      </div>
      <div className="artifact-card-body">
        <div className="artifact-card-head">
          <h3 className="artifact-title" title={artifact.title}>{artifact.title}</h3>
          <span className="library-slot">
            <time dateTime={new Date(artifact.created_at).toISOString()} title={fullTime(artifact.created_at)}>
              {shortTime(artifact.created_at)}
            </time>
            {withMenu && (
              <RowMenu label={artifact.title} open={menuOpen} setOpen={setMenuOpen}>
                {chatId && (
                  <MenuItem onPick={() => void useAppStore.getState().openSession(chatId)} close={setMenuOpen}>
                    Open its chat
                  </MenuItem>
                )}
                <MenuItem onPick={() => void downloadWhole(artifact)} close={setMenuOpen}>
                  Download…
                </MenuItem>
              </RowMenu>
            )}
          </span>
        </div>
        <div className="artifact-card-meta">
          <span className="artifact-kind">
            <kind.Icon size={13} />
            {kind.label}
          </span>
          {/* `ART-3`: which engine made it is the single most useful thing to
              know about a picture later — Nano Banana Pro vs local SDXL. */}
          {providerLabel && <span className="artifact-provider">{providerLabel}</span>}
          {chatId && (
            <span className="artifact-source" title={conversationTitle}>
              {conversationTitle || "From a chat"}
            </span>
          )}
        </div>
      </div>
    </article>
  );
}

export function ArtifactPreview({ kind, content }: { kind: string; content: string }) {
  if (kind === "image") return <ImagePreview path={content} />;
  if (kind === "video") return <VideoPreview path={content} />;
  // Out of the tab order: a card is one stop, not one and the page inside it.
  if (kind === "html") return <iframe className="preview-frame preview-page" title="HTML preview" tabIndex={-1} sandbox="" scrolling="no" srcDoc={content} />;
  if (kind === "svg") {
    // A list leaves out a drawing too large to send with it.
    if (!content) return <div className="preview-empty">Too large to preview</div>;
    const doc = `<!doctype html><meta charset="utf8"><body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh">${content}</body>`;
    return <iframe className="preview-frame" title="SVG preview" tabIndex={-1} sandbox="" srcDoc={doc} />;
  }
  if (kind === "markdown") {
    return (
      <div className="preview-markdown">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{truncate(content, 420)}</ReactMarkdown>
      </div>
    );
  }
  return (
    <pre className="preview-code">
      <code>{truncate(content, 420)}</code>
    </pre>
  );
}

// `ART-3`: a grid of thumbnails base64'd over IPC one-by-one is fine for a
// single 1.5 MB PNG but not for a shelf of them — the asset protocol streams
// the file directly, scoped to `generated_media_dir()` in `tauri.conf.json`.
function ImagePreview({ path }: { path: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <div className="preview-empty">Image unavailable</div>;
  return (
    <img
      className="preview-image"
      src={convertFileSrc(path)}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

/** A clip shows its first frame and plays, without sound, while the pointer is on it. */
function VideoPreview({ path }: { path: string }) {
  const [failed, setFailed] = useState(false);
  const clip = useRef<HTMLVideoElement>(null);
  if (failed) return <div className="preview-empty">Video unavailable</div>;
  return (
    <div
      className="preview-clip"
      onPointerEnter={() => void clip.current?.play().catch(() => {})}
      onPointerLeave={() => {
        if (!clip.current) return;
        clip.current.pause();
        clip.current.currentTime = 0;
      }}
    >
      <video
        ref={clip}
        className="preview-video"
        src={convertFileSrc(path)}
        muted
        loop
        playsInline
        preload="metadata"
        onError={() => setFailed(true)}
      />
      <span className="preview-play" aria-hidden="true">
        <PlayIcon size={12} />
      </span>
    </div>
  );
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + "…";
}
