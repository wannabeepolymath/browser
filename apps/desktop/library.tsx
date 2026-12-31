import {
  Activity,
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  ArrowUpToLine,
  Bookmark,
  Brain,
  ChevronDown,
  CircleX,
  Clock3,
  CornerDownLeft,
  Download,
  Eye,
  EyeOff,
  FileArchive,
  FileImage,
  FileText,
  Folder,
  FolderOpen,
  Globe2,
  Import,
  KeyRound,
  LockKeyholeOpen,
  type LucideIcon,
  Palette,
  PanelsTopLeft,
  Pause,
  Pencil,
  Play,
  Plug,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
  Unlink,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Agents, ProjectChoices, ProjectPicker } from "./agents";
import { AppearancePanel } from "./appearance-panel";
import { accessLabels } from "./chat";
import type { Entry, HistoryPage, State, StoredVisit, Transfer } from "./contract";
import type { ImportReply, ImportRequest } from "./import";
import { type MemoryEntry, maxEntries, maxEntryLength, memorySpace } from "./memory";
import {
  engines,
  exportMessage,
  home,
  internal,
  loadFailure,
  maxFilterRuleBytes,
  newId,
  pages,
  sleepMinutes,
  type Tab,
} from "./model";
import { type Mode, modes } from "./notify";
import type { PasswordEntry, PasswordReply, PasswordRequest } from "./passwords";
import { Icon, openSettings, pageLink, run, SiteIcon, send, takeSettingsTarget } from "./ui";
import { updateMessage } from "./update-message";
import type { NoteTitle } from "./vault";

export function useHistory(q: string, enabled: boolean, revision = 0) {
  const [entries, set] = useState<{ q: string; revision: number; rows: StoredVisit[] }>();
  useEffect(() => {
    let valid = true;
    if (enabled)
      void window.browzer.history(q).then((rows) => {
        if (valid) set({ q, revision, rows });
      });
    return () => {
      valid = false;
    };
  }, [q, enabled, revision]);
  return enabled && entries?.q === q && entries.revision === revision ? entries.rows : [];
}
// An action can move focus to another row before the key is released.
function preventRepeatedEnter(e: React.KeyboardEvent) {
  if (e.key === "Enter" && e.repeat) e.preventDefault();
}
function highlight(text: string, query: string) {
  const term = query.trim();
  if (!term) return text;
  const index = text.toLowerCase().indexOf(term.toLowerCase());
  if (index < 0) return text;
  return (
    <>
      {text.slice(0, index)}
      <mark>{text.slice(index, index + term.length)}</mark>
      {text.slice(index + term.length)}
    </>
  );
}
function Link({ entry, query = "" }: { entry: Entry; query?: string }) {
  return (
    <button
      type="button"
      className="link flex-1 min-w-0 text-left"
      title={entry.url}
      onKeyDown={preventRepeatedEnter}
      {...pageLink(entry.url)}
    >
      <SiteIcon url={entry.url} />
      <strong
        className="block truncate"
        title={
          entry.title && entry.title !== entry.url ? `${entry.title}\n${entry.url}` : undefined
        }
      >
        {highlight(entry.title, query)}
      </strong>
      <span className="block truncate subtle">{highlight(entry.url, query)}</span>
    </button>
  );
}
function History({ q, day, revision }: { q: string; day: string | undefined; revision: number }) {
  const dateFormat = new Intl.DateTimeFormat(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
  const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  const preciseTime = new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
  const [page, setPage] = useState<HistoryPage & { focusIndex?: number }>();
  const [loading, setLoading] = useState(false);
  const focusRow = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const loaded = useRef(0);
  useLayoutEffect(() => {
    loaded.current = page?.rows.length ?? 0;
    const link = focusRow.current?.querySelector("button");
    if (link) {
      link.focus({ preventScroll: true });
      // A new date heading can push the first appended visit below the viewport.
      link.scrollIntoView({ block: "nearest" });
    }
  }, [page]);
  const removed = useRef<{ index: number; count: number; button: Element | null } | null>(null);
  const latest = useRef(revision);
  useLayoutEffect(() => {
    latest.current = revision;
    const pending = removed.current;
    removed.current = null;
    // Keep keyed visits mounted as other tabs finish loading. A new query remounts History.
    const count = pending ? pending.count - 1 : loaded.current;
    const focused =
      !pending && document.activeElement?.closest<HTMLElement>("[data-visit]")?.dataset.visit;
    setLoading(true);
    let cancelled = false;
    async function refresh() {
      let result = await window.browzer.historyPage({ q, day });
      while (!cancelled && result.more) {
        const last = result.rows.at(-1);
        if (!last) break;
        // A new visit can push the focused link just across a page boundary.
        if (
          result.rows.length >= count &&
          (!focused ||
            result.rows.length > count ||
            result.rows.some((v) => String(v.rowid) === focused))
        )
          break;
        const next = await window.browzer.historyPage({
          q,
          day,
          after: { time: last.time, rowid: last.rowid },
        });
        result = { rows: result.rows.concat(next.rows), more: next.more };
        if (!next.rows.length) break;
      }
      if (cancelled) return;
      const focus = pending && document.activeElement === pending.button;
      setPage({
        ...result,
        ...(focus ? { focusIndex: Math.min(pending.index, result.rows.length - 1) } : {}),
      });
      if (focus && !result.rows.length)
        pending?.button
          ?.closest(".library-page")
          ?.querySelector<HTMLInputElement>('input[aria-label="Search history"]')
          ?.focus();
      setLoading(false);
    }
    void refresh();
    return () => {
      cancelled = true;
    };
  }, [q, day, revision]);
  if (!page)
    return (
      <p className="subtle" role="status">
        Loading history…
      </p>
    );
  const last = page.rows.at(-1);
  const sameMinute = (index: number, time: number) => {
    const neighbor = page.rows[index];
    return neighbor && Math.floor(neighbor.time / 60000) === Math.floor(time / 60000);
  };
  const older = async (last: StoredVisit) => {
    setLoading(true);
    const next = await window.browzer.historyPage({
      q,
      day,
      after: { time: last.time, rowid: last.rowid },
    });
    if (latest.current !== revision) return;
    // Disabling Show older can leave focus on the body. Respect a new focus target
    // if the reader moved to search or another visit while the page was loading.
    const focus =
      document.activeElement === more.current || document.activeElement === document.body;
    setPage({
      rows: page.rows.concat(next.rows),
      more: next.more,
      ...(focus ? { focusIndex: page.rows.length } : {}),
    });
    setLoading(false);
  };
  return (
    <div className="history-visits">
      {!page.rows.length && (
        <p className="subtle" role="status">
          {day
            ? q
              ? "No matching pages on this date."
              : "No visits on this date."
            : q
              ? "No matching pages."
              : "Visited pages will appear here."}
        </p>
      )}
      {page.more && (
        <button
          type="button"
          className="history-skip secondary sr-only focus:not-sr-only"
          onClick={() => more.current?.focus()}
        >
          Skip to older visits
        </button>
      )}
      {Array.from(
        Map.groupBy(page.rows.entries(), ([, v]) => dateFormat.format(v.time)),
        ([date, visits]) => (
          <section key={date}>
            <h2 className="history-date">{date}</h2>
            {visits.map(([i, v]) => (
              <div
                key={v.rowid}
                ref={i === page.focusIndex ? focusRow : null}
                className="row"
                data-visit={v.rowid}
              >
                <Link entry={v} query={q} />
                <time className="subtle" title={new Date(v.time).toLocaleString()}>
                  {(sameMinute(i - 1, v.time) || sameMinute(i + 1, v.time)
                    ? preciseTime
                    : timeFormat
                  ).format(v.time)}
                </time>
                <Icon
                  label={`Remove visit to ${v.title}`}
                  caption="Remove"
                  description={`${v.url} · ${new Date(v.time).toLocaleString()}`}
                  icon={Trash2}
                  click={() => {
                    removed.current = {
                      index: i,
                      count: page.rows.length,
                      button: document.activeElement,
                    };
                    send("deleteVisit", v);
                  }}
                />
              </div>
            ))}
          </section>
        ),
      )}
      {page.more && last && (
        <button
          type="button"
          ref={more}
          className="secondary mt-3"
          disabled={loading}
          onClick={() => older(last)}
        >
          Show older
        </button>
      )}
    </div>
  );
}
function ImportSection({ passwords }: { passwords: boolean }) {
  const [data, set] = useState<ImportReply>({});
  const [source, choose] = useState<NonNullable<ImportReply["browsers"]>[number]>();
  const [dir, select] = useState("");
  const [bookmarks, save] = useState(true);
  const [history, visits] = useState(true);
  const [allHistory, setAllHistory] = useState(false);
  const [startup, setStartup] = useState(false);
  const [busy, start] = useState("");
  const [percent, progress] = useState(0);
  const [retry, failed] = useState<ImportRequest>();
  const { browsers, profiles, counts, runs, error, file, format } = data;
  const summary = file && (
    <>
      {file.added.toLocaleString()}{" "}
      {file.history
        ? file.added === 1
          ? "visit"
          : "visits"
        : file.added === 1
          ? "bookmark"
          : "bookmarks"}{" "}
      added, {file.duplicates.toLocaleString()} already there, {file.skipped.toLocaleString()}{" "}
      skipped
    </>
  );
  function reset() {
    set({ browsers, profiles, runs, format });
    failed(undefined);
  }
  const request = useCallback(async (q: ImportRequest) => {
    start(q.op);
    progress(0);
    const result = await window.browzer
      .browserImport(q, progress)
      .catch((): ImportReply => ({ error: "Couldn’t reach Browzer." }));
    if (q.op === "profiles") {
      choose(result.profiles || result.error ? q.browser : undefined);
      select(result.profiles?.[0]?.dir ?? "");
      setStartup(false);
      setAllHistory(false);
    }
    failed(result.error ? q : undefined);
    set(({ browsers, profiles, runs, format }) =>
      q.op === "profiles"
        ? { browsers, runs, ...result }
        : { browsers, profiles, runs, format, ...result },
    );
    start("");
  }, []);
  useEffect(() => {
    void request({ op: "list" });
  }, [request]);
  function choice(name: string, checked: boolean, toggle: (value: boolean) => void) {
    const found =
      name === "History"
        ? counts?.visits
        : name === "Startup pages"
          ? data.startup?.found
          : counts?.bookmarks;
    const added =
      name === "History"
        ? counts?.newVisits
        : name === "Startup pages"
          ? data.startup?.added
          : counts?.newBookmarks;
    function change() {
      toggle(!checked);
      reset();
    }
    return (
      <label className="row">
        <span>
          {name}
          {name === "Startup pages" && <span className="subtle ml-2">Saved as bookmarks</span>}
          {name === "Bookmarks" && format === "safari" && (
            <span className="subtle ml-2">Includes Reading List</span>
          )}
        </span>
        {checked && counts && (
          <span className="ml-auto subtle">
            {found?.toLocaleString()} found · {added?.toLocaleString()} new
          </span>
        )}
        <input type="checkbox" checked={checked} onChange={change} />
      </label>
    );
  }
  function review() {
    if (source)
      void request({
        op: counts ? "import" : "preview",
        browser: source,
        dir,
        bookmarks,
        history,
        allHistory,
        startup,
      });
  }
  function profile(dir: string) {
    select(dir);
    reset();
  }
  const cancel = () => window.browzer.browserImport({ op: "cancel" });
  const disabled = counts
    ? !counts.newBookmarks && !counts.newVisits && !data.startup?.added
    : !bookmarks && !history && !startup;
  return (
    <section aria-label="Import from another browser">
      <h2>Import from another browser</h2>
      <p className="subtle">
        Browzer skips duplicates and keeps your current bookmarks. You’ll need to sign in to sites
        again.
      </p>
      <fieldset disabled={!!busy}>
        {browsers?.length === 0 ? (
          <p className="subtle mt-3">
            No profiles found automatically. Choose a profile folder or import a bookmarks file.
          </p>
        ) : (
          <label className="row">
            Browser
            <select
              value={source === "Selected folder" ? "" : (source ?? "")}
              onChange={(e) => {
                const browser = browsers?.find((b) => b === e.target.value);
                choose(browser);
                set({ browsers, runs });
                if (browser) void request({ op: "profiles", browser });
              }}
            >
              <option value="" disabled>
                {source === "Selected folder"
                  ? (profiles?.[0]?.name ?? "Selected folder")
                  : "Choose a browser"}
              </option>
              {browsers?.map((b) => (
                <option key={b}>{b}</option>
              ))}
            </select>
          </label>
        )}
        <button
          type="button"
          className="secondary mt-3"
          data-preference="choose profile folder"
          onKeyDown={preventRepeatedEnter}
          onClick={() => request({ op: "profiles", browser: "Selected folder" })}
        >
          Choose profile folder…
        </button>
        {source === "Safari" && (
          <p className="subtle mt-2">
            Uses Safari’s default profile. For other profiles, export browsing data in Safari, unzip
            the download and choose the history JSON file below.
          </p>
        )}
        {source === "Arc" && <p className="subtle mt-2">Arc sidebar pins aren’t included.</p>}
        {profiles?.length === 0 && (
          <p className="subtle mt-3">No bookmarks or history found in {source}.</p>
        )}
        {source && profiles?.length ? (
          <>
            {profiles.length > 1 && (
              <label className="row">
                Profile
                <select value={dir} onChange={(e) => profile(e.target.value)}>
                  {profiles.map((p) => (
                    <option key={p.dir} value={p.dir}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {choice("Bookmarks", bookmarks, save)}
            {choice("History", history, visits)}
            {history && (
              <label className="row">
                History range
                <select
                  value={allHistory ? "all" : "recent"}
                  onChange={(e) => {
                    setAllHistory(e.target.value === "all");
                    reset();
                  }}
                >
                  <option value="recent">Latest 100,000 visits</option>
                  <option value="all">All available visits</option>
                </select>
              </label>
            )}
            {format === "chromium" && choice("Startup pages", startup, setStartup)}
            {!busy && !error && (
              <div className="inline-flex gap-3 items-center mt-3 mr-3">
                <button className="primary" type="button" disabled={disabled} onClick={review}>
                  {counts ? "Import" : "Review import"}
                </button>
                {counts && (
                  <button type="button" className="secondary" onClick={reset}>
                    Cancel
                  </button>
                )}
                {counts && disabled && <span className="subtle">Nothing new to import.</span>}
              </div>
            )}
          </>
        ) : null}
        <p className="subtle mt-3">To move open tabs, bookmark them in a folder first.</p>
        <p className="mt-4 font-medium">Import from a file</p>
        <p className="subtle">History files can come from Safari or Google Takeout.</p>
        <div className="import-files mt-2">
          <button type="button" className="secondary" onClick={() => request({ op: "file" })}>
            Bookmarks (HTML)…
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => request({ op: "historyFile" })}
          >
            History (JSON)…
          </button>
          {passwords && (
            <button
              className="secondary inline-flex items-center justify-center gap-1"
              type="button"
              aria-description="Go to password import in Passwords"
              onClick={() => {
                const button = document.getElementById("import-passwords");
                const target = button?.matches(":enabled")
                  ? button
                  : button?.closest<HTMLElement>("[data-setting]");
                target?.scrollIntoView({ block: "center" });
                target?.focus({ preventScroll: true });
              }}
            >
              Passwords (CSV) <ArrowRight size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </fieldset>
      <div aria-live="polite">
        {!busy && file?.added === 0 && <p className="subtle mt-3">{summary}</p>}
        {busy && (
          <div className="flex gap-3 items-center mt-3">
            {["import", "file", "historyFile"].includes(busy)
              ? "Importing…"
              : busy === "undo"
                ? "Undoing import…"
                : "Checking…"}
            <progress
              className="flex-1"
              aria-label="Import progress"
              value={percent || undefined}
              max={100}
            />
            {["preview", "import", "historyFile"].includes(busy) && (
              <button className="secondary" type="button" onClick={cancel}>
                Cancel
              </button>
            )}
          </div>
        )}
        {!busy && error && retry && (
          <div className="row">
            {error}
            <button type="button" onClick={() => request(retry)}>
              Retry
            </button>
          </div>
        )}
        {runs?.map((r) => (
          <div key={r.id} className="row">
            <span className="truncate">{r.label}</span>
            <span className="ml-auto subtle">
              {file?.added && r === runs.at(-1) ? (
                summary
              ) : (
                <>
                  {r.imported.toLocaleString()} imported · {r.skipped.toLocaleString()} skipped
                </>
              )}
            </span>
            <button
              disabled={!!busy}
              type="button"
              onClick={() => request({ op: "undo", id: r.id })}
            >
              Undo
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}
export const passwordErrors = {
  note_title: "Use 1 to 120 characters for the note title.",
  note_body: "This note is too long. Shorten it to 64 KiB or less.",
  note_limit: "You can save up to 500 notes. Delete a note to add another.",
  note_missing: "This note is no longer saved.",
  invalid_request: "Open Settings in a regular window.",
  auth_required: "Touch ID is required. Try again and confirm with Touch ID.",
  auth_unavailable:
    "Touch ID isn't available right now (for example with the lid closed). Browzer needs it to show, change or export passwords.",
  not_found: "This login is no longer saved.",
  unavailable: "Browzer can’t access saved passwords right now.",
  invalid_csv: "Choose a CSV file with URL, username and password columns.",
  file_error: "Browzer couldn’t open or save the file. Imports must be 5 MB or smaller.",
};
function passwordRequest(request: PasswordRequest): Promise<PasswordReply> {
  return window.browzer.passwords(request).catch(() => ({ error: "unavailable" as const }));
}

function PasswordSection({ enabled, available }: NonNullable<State["fillTouchID"]>) {
  const [entries, setEntries] = useState<PasswordEntry[]>();
  const [listError, setListError] = useState("");
  const passwordSearch = useRef<HTMLInputElement>(null);
  const retryList = useRef<HTMLButtonElement>(null);
  const [notes, setNotes] = useState<NoteTitle[]>();
  const [note, editNote] = useState<{ id?: string; title: string; body: string }>();
  const [deleting, confirmDelete] = useState("");
  const [noteError, notify] = useState("");
  const titleField = useRef<HTMLInputElement>(null);
  const noteSection = useRef<HTMLElement>(null);
  const [sites, setSites] = useState<string[]>([]);
  const [q, search] = useState("");
  const [message, report] = useState<React.ReactNode>("");
  const [busy, wait] = useState(false);
  const [edit, select] = useState<{ id: string; op: "update" | "remove" | "setup" }>();
  const hide = useRef<() => void>(undefined);
  // A reveal belongs only to the current render of Settings.
  useLayoutEffect(() => {
    if (!note) return () => hide.current?.();
    titleField.current?.focus();
    function close() {
      if (hide.current !== close) return;
      hide.current = undefined;
      editNote(undefined);
    }
    hide.current = close;
    return close;
  });
  const loadNotes = useCallback(async () => {
    const result = await passwordRequest({ op: "list-notes" });
    if ("notes" in result) setNotes(result.notes);
    if ("error" in result) notify(passwordErrors[result.error]);
  }, []);
  function finishNote() {
    flushSync(() => hide.current?.());
    if (document.activeElement !== document.body) return;
    const target = note?.id ? `[data-open-note="${CSS.escape(note.id)}"]` : "[data-new-note]";
    noteSection.current?.querySelector<HTMLButtonElement>(target)?.focus();
  }
  async function changeNote(op: "open-note" | "delete-note", id: string) {
    wait(true);
    notify("");
    confirmDelete("");
    const result = await passwordRequest({ op, id });
    if ("note" in result) editNote({ id, ...result.note });
    if ("error" in result) notify(passwordErrors[result.error]);
    if ("ok" in result) await loadNotes();
    wait(false);
  }
  async function saveNote(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const fields = form.querySelector("fieldset");
    const error = form.querySelector("p");
    if (!fields || !error) return;
    fields.disabled = true;
    const result = await passwordRequest({
      op: "save-note",
      id: note?.id,
      title: String(data.get("title")),
      body: String(data.get("body")),
    });
    fields.disabled = false;
    if ("error" in result) error.textContent = passwordErrors[result.error];
    else {
      if (form.isConnected) finishNote();
      await loadNotes();
    }
  }
  const load = useCallback(async () => {
    setListError("");
    const result = await passwordRequest({ op: "list" });
    if ("entries" in result) setEntries(result.entries);
    if ("error" in result) setListError(passwordErrors[result.error]);
  }, []);
  useEffect(() => {
    void load();
    void loadNotes();
    void passwordRequest({ op: "never-saved" }).then((result) => {
      if ("origins" in result) setSites(result.origins);
      if ("error" in result) report(passwordErrors[result.error]);
    });
  }, [load, loadNotes]);
  async function run(action: PasswordRequest, trigger?: HTMLButtonElement) {
    wait(true);
    report("");
    select(undefined);
    const result = await passwordRequest(action);
    if ("error" in result) report(<span className="warning">{passwordErrors[result.error]}</span>);
    if ("invalidSetup" in result) report(<span className="warning">{result.invalidSetup}</span>);
    if ("imported" in result) {
      search("");
      report(
        "stopped" in result ? (
          <span className="warning">
            Import stopped because encryption is unavailable. {result.imported} imported.
          </span>
        ) : (
          <>
            <strong className="block tabular-nums">
              {result.imported} imported · {result.duplicates}{" "}
              {result.duplicates === 1 ? "duplicate" : "duplicates"} · {result.skipped} skipped
            </strong>
            {result.skipped > 0 && (
              <small className="block">
                Check that each row has an HTTPS address and a password. Browzer also skips entries
                it can’t read.
              </small>
            )}
          </>
        ),
      );
    }
    if (action.op === "fill-touch-id") {
      wait(false);
      return;
    }
    if ("ok" in result && action.op === "allow-saving") {
      setSites((sites) => sites.filter((origin) => origin !== action.origin));
      wait(false);
      return;
    }
    if ("omitted" in result) report(<span className="warning">{exportMessage(result)}</span>);
    else if ("ok" in result && action.op === "setup")
      report(action.key ? "One-time code saved." : "One-time code removed.");
    else if ("ok" in result)
      report(
        action.op === "export"
          ? exportMessage()
          : action.op === "remove"
            ? "Login deleted."
            : "Password updated.",
      );
    if ("imported" in result || "ok" in result) await load();
    if (!trigger) return wait(false);
    // Re-enable the fieldset before restoring focus, unless the user moved on.
    flushSync(() => wait(false));
    if (document.activeElement === document.body) trigger.focus({ preventScroll: true });
  }
  const term = q.trim().toLowerCase();
  const matches = entries?.filter(
    ({ origin, username }) =>
      origin.toLowerCase().includes(term) || username.toLowerCase().includes(term),
  );
  const cancel = (
    <button type="button" onClick={() => select(undefined)}>
      Cancel
    </button>
  );
  return (
    <section aria-label="Passwords">
      <h2>Passwords</h2>
      <label className="row mb-3">
        <span>
          <span id="fill-touch-id">Ask for Touch ID before filling</span>
          <small id="fill-touch-help" className="block">
            {available
              ? "Applies to saved passwords and one-time codes."
              : "Touch ID isn’t available on this Mac right now."}
          </small>
        </span>
        <input
          type="checkbox"
          aria-labelledby="fill-touch-id"
          aria-describedby="fill-touch-help"
          disabled={busy || !available}
          checked={enabled}
          onChange={(e) => run({ op: "fill-touch-id", enabled: e.target.checked })}
        />
      </label>
      <div role="status">
        {listError ? (
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="warning">{listError}</span>
            <button
              ref={retryList}
              type="button"
              className="secondary"
              disabled={busy}
              onClick={async () => {
                wait(true);
                await load();
                wait(false);
                requestAnimationFrame(() => {
                  if (document.activeElement === document.body)
                    (retryList.current ?? passwordSearch.current)?.focus();
                });
              }}
            >
              Retry
            </button>
          </div>
        ) : (
          !entries && <p className="subtle mb-2">Loading saved passwords…</p>
        )}
      </div>
      <fieldset disabled={busy || !entries}>
        <div className="flex flex-wrap gap-2">
          <input
            ref={passwordSearch}
            className="field min-w-40 flex-1"
            type="search"
            aria-label="Search sites or usernames"
            placeholder="Search passwords"
            value={q}
            onChange={(e) => {
              search(e.target.value);
              select(undefined);
            }}
          />
          <button
            id="import-passwords"
            className="secondary"
            type="button"
            onClick={(event) => run({ op: "import" }, event.currentTarget)}
          >
            Import from CSV…
          </button>
          <button
            className="secondary"
            type="button"
            disabled={!entries?.length}
            onClick={(event) => run({ op: "export" }, event.currentTarget)}
          >
            Export all passwords…
          </button>
        </div>
        <p className="subtle mt-2">
          Exported CSV files are unencrypted. Anyone with the file can read your passwords. CSV
          import and export exclude one-time code setup keys.
        </p>
        <div aria-live="polite">
          {message && (
            <div className="login-result mt-3 flex items-start gap-2">
              <p className="min-w-0 flex-1">{message}</p>
              <Icon
                label="Dismiss password notice"
                icon={X}
                click={() => {
                  report("");
                  passwordSearch.current?.focus();
                }}
              />
            </div>
          )}
        </div>
        {matches?.length === 0 && (
          <p className="subtle mt-3">{term ? "No matching logins." : "No saved passwords."}</p>
        )}
        {matches?.map(({ id, origin, username, hasCode }) => (
          <fieldset
            key={id}
            className="row login-entry flex-wrap"
            aria-label={`${new URL(origin).host} · ${username || "No username"}`}
          >
            <div className="min-w-0 flex-1">
              <strong className="block truncate" title={origin}>
                {new URL(origin).host}
              </strong>
              <span className="block truncate subtle" title={username}>
                {username || "No username"}
              </span>
            </div>
            {edit?.id === id ? (
              <>
                {edit.op !== "remove" ? (
                  <form
                    className={`flex flex-wrap gap-2 ${edit.op === "setup" ? "w-full" : "max-w-sm"}`}
                    onSubmit={(e) => {
                      e.preventDefault();
                      const password = String(new FormData(e.currentTarget).get("password"));
                      void run(
                        edit.op === "setup"
                          ? { op: "setup", id, key: password }
                          : { op: "update", id, password },
                      );
                    }}
                  >
                    {edit.op === "setup" && !hasCode && (
                      <p className="subtle w-full">
                        Keeping the setup key with your password offers less protection than a
                        separate authenticator app.
                      </p>
                    )}
                    <input
                      required
                      name="password"
                      type="password"
                      className={edit.op === "setup" ? "field min-w-0 flex-1" : "field"}
                      autoComplete="new-password"
                      placeholder={edit.op === "setup" ? "Setup key or address" : "New password"}
                      aria-label={edit.op === "setup" ? "Setup key" : "New password"}
                    />
                    <button type="submit">Save</button>
                    {edit.op === "setup" && hasCode && (
                      <button
                        type="button"
                        className="warning"
                        onClick={() => run({ op: "setup", id, key: null })}
                      >
                        Remove code
                      </button>
                    )}
                    {edit.op === "setup" && cancel}
                  </form>
                ) : (
                  <>
                    Delete this login{hasCode && " and its one-time code"}?
                    <button
                      type="button"
                      className="warning"
                      onClick={() => run({ op: "remove", id })}
                    >
                      Confirm delete
                    </button>
                  </>
                )}
                {edit.op !== "setup" && cancel}
              </>
            ) : (
              <>
                <RevealPassword id={id} hide={hide} />
                {hasCode && <RevealPassword id={id} hide={hide} otp />}
                <button type="button" onClick={() => select({ op: "setup", id })}>
                  {hasCode ? "Edit" : "Add"} one-time code
                </button>
                <button type="button" onClick={() => select({ op: "update", id })}>
                  Edit password
                </button>
                <button
                  type="button"
                  className="icon warning"
                  aria-label="Delete"
                  title="Delete login…"
                  onClick={() => select({ op: "remove", id })}
                >
                  <Trash2 size={16} aria-hidden="true" />
                </button>
              </>
            )}
          </fieldset>
        ))}
        <section ref={noteSection} aria-label="Secure notes" tabIndex={-1}>
          <h2 className="flex items-center justify-between">
            {note ? (note.id ? "Edit secure note" : "New secure note") : "Secure notes"}
            {!note && (
              <button
                data-new-note=""
                type="button"
                className="secondary"
                disabled={!notes}
                onClick={() => {
                  hide.current?.();
                  notify("");
                  confirmDelete("");
                  editNote({ title: "", body: "" });
                }}
              >
                New note
              </button>
            )}
          </h2>
          {noteError && <p role="alert">{noteError}</p>}
          {note && (
            <form key={note.id} onSubmit={saveNote} autoComplete="off" spellCheck={false}>
              <fieldset className="grid gap-2 mb-3">
                <label className="grid gap-1">
                  <span>Note title</span>
                  <input
                    ref={titleField}
                    className="field w-full"
                    required
                    name="title"
                    defaultValue={note.title}
                  />
                </label>
                <label className="grid gap-1">
                  <span>Note body</span>
                  <textarea
                    className="field w-full resize-y"
                    rows={8}
                    name="body"
                    placeholder="Write a note"
                    defaultValue={note.body}
                  />
                </label>
                <p role="alert" className="empty:hidden" />
                <div className="flex gap-2">
                  <button className="primary" type="submit">
                    Save
                  </button>
                  <button className="secondary" type="button" onClick={finishNote}>
                    Cancel
                  </button>
                </div>
              </fieldset>
            </form>
          )}
          {!note && notes?.length === 0 && (
            <p className="subtle">Notes you add are encrypted with your saved passwords.</p>
          )}
          {!note &&
            notes?.map(({ id, title, modifiedAt }) => (
              <div key={id} className="row flex-wrap">
                <div className="min-w-0 flex-1">
                  <strong className="block truncate">{title}</strong>
                  <time className="subtle">{new Date(modifiedAt).toLocaleDateString()}</time>
                </div>
                {deleting === id ? (
                  <>
                    Delete this note?
                    <button
                      type="button"
                      className="warning"
                      onClick={() => changeNote("delete-note", id)}
                    >
                      Confirm delete
                    </button>
                    <button type="button" onClick={() => confirmDelete("")}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      data-open-note={id}
                      type="button"
                      onClick={() => changeNote("open-note", id)}
                    >
                      Open
                    </button>
                    <button className="warning" type="button" onClick={() => confirmDelete(id)}>
                      Delete
                    </button>
                  </>
                )}
              </div>
            ))}
        </section>
        {sites.length > 0 && (
          <>
            <h2>Sites where Browzer never offers to save</h2>
            {sites.map((origin) => (
              <div className="row" key={origin}>
                <SiteIcon url={origin} />
                <span className="flex-1 truncate" title={origin}>
                  {new URL(origin).host}
                </span>
                <button type="button" onClick={() => run({ op: "allow-saving", origin })}>
                  Allow saving again
                </button>
              </div>
            ))}
          </>
        )}
      </fieldset>
    </section>
  );
}

function RevealPassword({
  id,
  hide,
  otp,
}: {
  otp?: boolean;
  id: string;
  hide: React.RefObject<(() => void) | undefined>;
}) {
  const [seconds, count] = useState(0);
  const [password, show] = useState<string>();
  const [error, report] = useState("");
  async function copy(code: string) {
    await navigator.clipboard.writeText(code).then(
      () => report("Copied"),
      () => report("Copy failed"),
    );
  }
  async function reveal() {
    hide.current?.();
    let timer: number | undefined;
    function close() {
      window.clearTimeout(timer);
      show(undefined);
      report("");
      hide.current = undefined;
    }
    hide.current = close;
    const result = await passwordRequest({ op: otp ? "code" : "reveal", id });
    if (hide.current !== close) return;
    if ("error" in result) report(passwordErrors[result.error]);
    if ("remaining" in result || "password" in result) {
      const duration = "remaining" in result ? result.remaining : 30000;
      // Honor sleep without letting a wall-clock adjustment extend a reveal.
      const end = Date.now() + duration;
      const elapsedEnd = performance.now() + duration;
      show("remaining" in result ? result.code : result.password);
      const tick = () => {
        const left = Math.ceil(Math.min(end - Date.now(), elapsedEnd - performance.now()));
        if (left <= 0) return close();
        count(Math.ceil(left / 1000));
        timer = window.setTimeout(tick, left % 1000 || 1000);
      };
      tick();
    }
  }
  const visible = password !== undefined;
  const Icon = visible ? EyeOff : Eye;
  return (
    <>
      <button
        type="button"
        className="login-reveal"
        aria-expanded={visible}
        title={visible ? undefined : "Requires Touch ID"}
        onClick={visible ? () => hide.current?.() : reveal}
      >
        <Icon size={15} aria-hidden="true" />
        {visible ? "Hide" : "Show"} {otp ? "code" : "password"}
      </button>
      {visible && (
        <div className="login-value order-last flex w-full flex-wrap items-center gap-3">
          <code className="min-w-0 text-base whitespace-pre-wrap break-all">{password}</code>
          <span className="subtle tabular-nums">
            {otp ? `${seconds}s left` : `Hides in ${seconds}s`}
          </span>
          {otp && (
            <button type="button" onClick={() => copy(password)}>
              {error || "Copy"}
            </button>
          )}
        </div>
      )}
      {!visible && error && (
        <p className="password-alert order-last flex w-full items-start gap-2" role="alert">
          <TriangleAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </p>
      )}
    </>
  );
}

function Updates({ state: { update, private: privateMode } }: { state: State }) {
  const removal = useRef<HTMLDialogElement>(null);
  const { status, configured, version } = update;
  const unavailable = status === "unavailable";
  const staged = status === "ready" || status === "later" || status === "waiting";
  const busy = ["checking", "downloading", "verifying", "waiting"].includes(status);
  const check = ["current", "idle", "unavailable"].includes(status) || busy;
  const act = window.browzer.update;
  return (
    <section aria-label="Updates">
      <h2>Updates</h2>
      <div className="row">
        <div className="flex-1">
          <strong>Browzer {version}</strong>
          <div className={status === "current" ? "connected" : "subtle"} role="status">
            {updateMessage(update)}
          </div>
        </div>
        {!staged && (
          <button
            type="button"
            data-preference="Check for updates"
            disabled={unavailable || busy}
            onClick={() => run("checkUpdates")}
          >
            {check ? "Check for updates" : "Retry"}
          </button>
        )}
        {!privateMode && staged && status !== "later" && (
          <button type="button" onClick={() => act("later")}>
            Later
          </button>
        )}
        {!privateMode && staged && !busy && (
          <button
            type="button"
            data-preference="Restart to update"
            className="primary"
            onClick={() => act("restart")}
          >
            Restart to update
          </button>
        )}
      </div>
      {!unavailable &&
        (privateMode ? (
          <p className="subtle">Manage updates in a regular window.</p>
        ) : (
          <details
            open={status === "needsToken" || status === "rejected"}
            onToggle={({ currentTarget }) => {
              if (currentTarget.open && currentTarget.contains(document.activeElement))
                currentTarget.closest("section")?.scrollIntoView({ block: "start" });
            }}
          >
            <summary>GitHub token{configured && " · Saved on this Mac"}</summary>
            <p className="subtle">
              Use a fine-grained token for wannabeepolymath/browser with read-only access to
              Contents.
            </p>
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                const input = e.currentTarget.querySelector("input");
                if (!input || busy || staged) return;
                act("token", input.value.trim());
                input.value = "";
              }}
            >
              <input
                type="password"
                className="field min-w-0 flex-1"
                aria-label="GitHub token"
                placeholder={configured ? "Replace token" : "Paste token"}
                autoComplete="off"
                required
                maxLength={512}
                pattern="[!-~]+"
                disabled={busy || staged}
              />
              <button type="submit" className="secondary" disabled={busy || staged}>
                Save
              </button>
            </form>
            {configured && (
              <>
                <button
                  type="button"
                  className="warning my-2 inline-flex items-center gap-1.5 px-2 py-1.5"
                  disabled={busy}
                  onClick={() => removal.current?.showModal()}
                >
                  <Trash2 size={14} /> Remove saved token
                </button>
                <dialog
                  ref={removal}
                  className="token-dialog"
                  aria-labelledby="remove-token-title"
                  aria-describedby="remove-token-detail"
                >
                  <div className="tray">
                    <div>
                      <strong id="remove-token-title">Remove the saved GitHub token?</strong>
                      <p id="remove-token-detail" className="subtle mt-1">
                        Updates may need a token again. Removing it from this Mac won’t revoke it on
                        GitHub.
                      </p>
                    </div>
                    <button
                      type="button"
                      className="secondary ml-auto"
                      onClick={() => removal.current?.close()}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="secondary warning"
                      disabled={busy}
                      onClick={() => {
                        removal.current?.close();
                        act("remove");
                      }}
                    >
                      Remove token
                    </button>
                  </div>
                </dialog>
              </>
            )}
          </details>
        ))}
    </section>
  );
}
const clients = { codex: "Codex", claude: "Claude Code", cursor: "Cursor" };
function Connections({ rows }: { rows: State["connections"] }) {
  useEffect(() => send("connections"), []);
  return (
    <section aria-label="Agent connections">
      <h2>Agent connections</h2>
      <p className="subtle">
        Restart the client after a change. Keep Browzer open while agents work.
      </p>
      {rows === "failed" ? (
        <div className="row">
          <p role="alert">Couldn’t check connections.</p>
          <button type="button" onClick={() => send("connections")}>
            Retry
          </button>
        </div>
      ) : (
        (Object.keys(clients) as (keyof typeof clients)[]).map((client) => {
          const row = rows && rows !== "busy" ? rows[client] : undefined;
          return (
            <div key={client}>
              <div className="row">
                {clients[client]}
                {!row ? (
                  <span className="subtle">Checking…</span>
                ) : "action" in row ? (
                  <>
                    {row.action === "Remove" && (
                      <span className="connected ml-auto">Connected</span>
                    )}
                    <button
                      type="button"
                      aria-label={`${row.action} ${clients[client]}`}
                      onClick={() => send("connections", client, row.action)}
                    >
                      {row.action}
                    </button>
                  </>
                ) : (
                  <span className="subtle">Manual setup</span>
                )}
              </div>
              {row && "error" in row ? (
                <p className="subtle select-text whitespace-pre-wrap break-all">{row.error}</p>
              ) : (
                row?.hint && <p className="subtle select-text wrap-anywhere">{row.hint}</p>
              )}
            </div>
          );
        })
      )}
    </section>
  );
}
function FilterRules({ text, result, request, skipped, line }: NonNullable<State["filterRules"]>) {
  const field = useRef<HTMLTextAreaElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const id = useId();
  const [draft, edit] = useState<string>();
  // The previous result stays in window state until the next save finishes.
  const [pending, submit] = useState<string>();
  const submitted = !!pending && pending === request;
  const changed = draft !== undefined && draft !== text;
  const failed = submitted && changed && !!result;
  const partial = submitted && !changed && !!skipped;
  useLayoutEffect(() => {
    const row = actions.current;
    if (!submitted || !result || !row) return;
    // A successful save disables the focused button. Leave other controls alone.
    if (document.activeElement !== document.body && !row.contains(document.activeElement)) return;
    const viewport = row.closest(".settings-content")?.getBoundingClientRect();
    const bounds = row.getBoundingClientRect();
    if (viewport && bounds.top < viewport.bottom && bounds.bottom > viewport.top) {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [submitted, result]);
  function selectRule() {
    const editor = field.current;
    if (!editor || !line) return;
    const lines = editor.value.split("\n");
    const rule = lines[line - 1];
    if (rule === undefined) return;
    const start = lines.slice(0, line - 1).join("\n").length + (line > 1 ? 1 : 0);
    editor.focus();
    editor.setSelectionRange(start, start + rule.length);
  }
  // A list or storage failure leaves the draft unsaved but doesn't invalidate its contents.
  const tooLarge = failed && new Blob([draft]).size > maxFilterRuleBytes;
  useEffect(() => {
    if (draft === text) edit(undefined);
  }, [draft, text]);
  return (
    <section className="py-2" aria-label="My filter rules">
      <label htmlFor={id}>My filter rules</label>
      <textarea
        ref={field}
        id={id}
        aria-describedby={`${id}-hint ${id}-result`}
        aria-invalid={tooLarge || undefined}
        className="field mt-1 block w-full resize-y font-mono text-sm"
        rows={4}
        placeholder="Paste one rule per line"
        spellCheck={false}
        value={draft ?? text}
        onChange={(e) => {
          edit(e.target.value);
          submit(undefined);
        }}
      />
      <div className="row flex-wrap" ref={actions}>
        <div className="flex-1 min-w-[min(210px,100%)]">
          {partial && line && (
            <button
              type="button"
              className="link text-sm underline underline-offset-2"
              onClick={selectRule}
            >
              Go to line {line}
            </button>
          )}
          <small id={`${id}-hint`} className={submitted && result ? "hidden" : "block"}>
            Rules starting with @@ can allow requests that the built-in lists block.
          </small>
          <small
            id={`${id}-result`}
            className={
              failed || partial ? "flex items-start gap-2 warning font-medium" : "block font-medium"
            }
            role="status"
          >
            {(failed || partial) && <TriangleAlert size={16} aria-hidden="true" />}
            {submitted && (
              <span>
                {result}
                {partial && (
                  <span className="block">Only network blocking and exception rules apply.</span>
                )}
              </span>
            )}
          </small>
        </div>
        {changed && (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              edit(undefined);
              submit(undefined);
              field.current?.focus();
            }}
          >
            Revert
          </button>
        )}
        <button
          disabled={!changed}
          className={changed && !failed ? "primary" : "secondary"}
          type="button"
          onClick={() => {
            const key = newId();
            submit(key);
            send("filterRules", draft ?? text, key);
          }}
        >
          Save
        </button>
      </div>
    </section>
  );
}

function Memory({ enabled, entries }: { enabled: boolean; entries: MemoryEntry[] }) {
  const [draft, edit] = useState("");
  const [confirm, ask] = useState(false);
  const remaining = memorySpace(entries);
  const full = entries.length >= maxEntries || !remaining;
  const text = draft.trim();
  const canAdd = !full && !!text && text.length <= remaining;
  return (
    <section aria-label="Memory">
      <h2>Memory</h2>
      <label className="row">
        <span>
          <span id="memory-label">Use memory in chat</span>
          <small id="memory-description" className="block">
            Browzer stores entries on this Mac and sends them to your chat provider with your
            messages while memory is on.
            <span className="block">
              Turning memory off keeps your entries and stops sending them.
            </span>
          </small>
        </span>
        <input
          type="checkbox"
          aria-labelledby="memory-label"
          aria-describedby="memory-description"
          checked={enabled}
          onChange={() => {
            ask(false);
            send("memory", "enabled", !enabled);
          }}
        />
      </label>
      {enabled && (
        <>
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              if (!canAdd) return;
              send("memory", "add", text);
              edit("");
              ask(false);
            }}
          >
            <input
              className="field min-w-0 flex-1"
              aria-label="New memory entry"
              placeholder="Add a fact or preference"
              autoComplete="off"
              disabled={full}
              maxLength={maxEntryLength}
              value={draft}
              onChange={(e) => edit(e.target.value)}
            />
            <button type="submit" disabled={!canAdd}>
              Add
            </button>
          </form>
          {full ? (
            <small role="status">Memory is full. Delete an entry to add another.</small>
          ) : (
            text.length > remaining && (
              <small role="status">Shorten this entry or delete another to make room.</small>
            )
          )}
          {entries.map(({ id, text }) => (
            <div className="row" key={id}>
              <bdi className="select-text wrap-anywhere">{text}</bdi>
              <Icon
                label={`Delete ${text}`}
                icon={Trash2}
                click={() => {
                  ask(false);
                  send("memory", "delete", id);
                }}
              />
            </div>
          ))}
          {entries.length > 0 && (
            <div className="row flex-wrap">
              {confirm && (
                <>
                  <span role="status">Delete all memory entries?</span>
                  <button className="ml-auto" type="button" onClick={() => ask(false)}>
                    Cancel
                  </button>
                </>
              )}
              <button
                className="warning"
                type="button"
                onClick={() => {
                  if (confirm) send("memory", "clear");
                  ask(!confirm);
                }}
              >
                {confirm ? "Confirm delete" : "Delete all"}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

// Search only the names of settings. Personal data in forms and lists stays out of the index.
const appearanceSections = {
  "Colors and finish":
    "Accent, Derive accent from site hostname, Background, Direction, Intensity, Blur, Grain, Shadow, Corner radius, Frame width, Borderless, Animate wallpaper and gradient",
  "Layout and controls":
    "Tab position, Sidebar width, Address bar, Auto-hide sidebar, Chat position, Interface density, Distraction-free mode, Hide toolbar, Hide tab strip or sidebar, Pinned toolbar buttons, Sidebar shortcuts, Sidebar sections",
  "Day and night": "Schedule themes, Day begins, Night begins, Day theme, Night theme",
  "Accessibility and text":
    "Browser interface size, Sidebar text, Text size, Color palette, High contrast, Reduce motion, Reduce transparency",
};
const regularSections = {
  "Saved themes and sharing":
    "Theme name, Save theme, Import theme, Community gallery, Browse GitHub, Automatic sync, Sync between devices",
  "Wallpaper and Dock icon":
    "Choose wallpaper, Play wallpaper animation, Choose Dock icon, Reset icon",
  "Generate with Codex": "Describe your theme",
  "Websites and Reader": "Website colors, Reader typefaces, Reader line spacing",
  "Customize a website":
    "Website address, Website color mode, Font, Text color, Background color, Brightness, Hide elements, Custom CSS",
  "Agent display and alerts":
    "Agent colour, Agent icon, Panel theme, Panel spacing, Maximum grid columns, Show page previews in the grid, Background alerts, Play a sound with agent alerts",
};

function matchingPreference(group: HTMLElement, term: string) {
  if (!term) return group;
  const targets = Array.from(
    group.querySelectorAll<HTMLElement>(
      "label, section[tabindex], button[data-preference]:enabled",
    ),
  );
  return (
    targets.find((el) => {
      const name =
        el.dataset.preference ??
        el.getAttribute("aria-label") ??
        el.querySelector("span[id]")?.textContent ??
        el.firstChild?.textContent;
      return name?.trim().toLowerCase() === term;
    }) ?? group
  );
}

function revealSetting(group: HTMLElement, summary: string, term: string) {
  if (summary === "Browser defaults") {
    const defaults = group.querySelector<HTMLButtonElement>(".look-scope button:first-child");
    if (defaults?.getAttribute("aria-pressed") === "false") flushSync(() => defaults.click());
    if (term === "color mode") return matchingPreference(group, "browser color mode");
    return defaults ?? group;
  }
  if (summary === "Workspace") {
    const workspace = group.querySelector<HTMLButtonElement>(".look-scope button:last-child");
    if (workspace?.getAttribute("aria-pressed") === "false") flushSync(() => workspace.click());
    if (term === "workspace") return workspace ?? group;
    return (
      Array.from(group.querySelectorAll(":scope > label")).find((label) =>
        label.firstChild?.textContent?.toLowerCase().includes(term),
      ) ??
      workspace ??
      group
    );
  }
  const find = () =>
    Array.from(group.querySelectorAll("details")).find(
      (item) =>
        !item.closest("[hidden]") &&
        item.querySelector("summary")?.textContent?.split(" · ")[0] === summary,
    );
  let panel = find();
  if (!panel) {
    // Some controls are only available under Browser defaults.
    const defaults = group.querySelector<HTMLButtonElement>(
      '.look-scope button:first-child[aria-pressed="false"]',
    );
    if (!defaults) return group;
    flushSync(() => defaults.click());
    panel = find();
  }
  if (!panel) return group;
  const parent = panel.parentElement?.closest("details");
  if (parent) parent.open = true;
  panel.open = true;
  if (!term) return panel;
  const labels = Array.from(panel.querySelectorAll("label, legend, h3"));
  const name = (label: Element) => label.firstChild?.textContent?.trim().toLowerCase();
  return (
    labels.find((label) => name(label) === term) ??
    labels.find((label) => name(label)?.includes(term)) ??
    panel
  );
}

function showCurrentSection(button: HTMLButtonElement | null) {
  button?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function SettingsIndex({ state: s }: { state: State }) {
  const nav = useRef<HTMLElement>(null);
  const [query, search] = useState("");
  const [current, setCurrent] = useState("browsing");
  const [canReturn, setCanReturn] = useState(false);
  const selected = useRef<{ id: string; top: number } | null>(null);
  const sections = Object.entries(
    s.private ? appearanceSections : { ...appearanceSections, ...regularSections },
  );
  const appearanceKeywords =
    "Theme, Presets, Browser defaults, Browser color mode, Workspace, Workspace icon, Workspace mode";
  const groups: [string, string, LucideIcon, string][] = [
    [
      "browsing",
      "Browsing",
      Globe2,
      `${s.private ? "" : "Default browser, On startup, Restore windows and tabs, Open a new tab, "}Search engine, Tabs, Sleep inactive tabs, Show bookmarks bar, Downloads folder`,
    ],
    ["appearance", "Appearance", Palette, `${appearanceKeywords}, ${sections.flat().join(", ")}`],
    [
      "privacy",
      "Privacy & security",
      ShieldCheck,
      `HTTPS, Always use secure connections, Block ads and trackers, ${s.filterRules ? "My filter rules, " : ""}Clear browsing data`,
    ],
    [
      "permissions",
      "Site permissions",
      SlidersHorizontal,
      "Camera, Microphone, Location, Notifications, Popups",
    ],
  ];
  if (!s.private)
    groups.push([
      "connections",
      "Agents",
      Plug,
      "Agent connections, Codex, Claude Code, Cursor, Agent capacity, Agent notifications",
    ]);
  if (s.memory)
    groups.push(["memory", "Memory", Brain, "Use memory in chat, Chat preferences, Saved entries"]);
  if (s.fillTouchID)
    groups.push([
      "passwords",
      "Passwords",
      KeyRound,
      "Ask for Touch ID before filling, Secure notes, One-time codes, Logins, Import from CSV, Export all passwords, Import passwords, Export passwords",
    ]);
  if (!s.private)
    groups.push([
      "import",
      "Import",
      ArrowDownToLine,
      "Import from another browser, Browser profile, Choose profile folder, Bookmarks (HTML), History (JSON), History range, Startup pages",
    ]);
  groups.push([
    "updates",
    "Updates",
    RefreshCw,
    s.private || s.update.status === "unavailable"
      ? "Browzer version, Check for updates"
      : "Browzer version, Check for updates, GitHub token, Restart to update",
  ]);
  const jump = useCallback((id: string, summary?: string, term = "") => {
    const group = nav.current?.nextElementSibling?.querySelector<HTMLElement>(
      `[data-setting="${id}"]`,
    );
    const scroller = nav.current?.nextElementSibling;
    if (!group || !scroller) return;
    const target = summary ? revealSetting(group, summary, term) : matchingPreference(group, term);
    let focus: HTMLElement =
      id === "appearance" ? (target.closest("details")?.querySelector("summary") ?? group) : group;
    if (
      target instanceof HTMLButtonElement ||
      (target instanceof HTMLElement && target.hasAttribute("tabindex"))
    )
      focus = target;
    if (target instanceof HTMLLabelElement && target.control?.matches(":enabled"))
      focus = target.control;
    if (target instanceof HTMLDetailsElement) focus = target.querySelector("summary") ?? focus;
    const order = target.closest<HTMLDetailsElement>("details.look-order");
    if (order && target instanceof HTMLHeadingElement) {
      order.open = true;
      focus = order.querySelector<HTMLInputElement>('input[type="checkbox"]:enabled') ?? focus;
    }
    if (target instanceof HTMLLegendElement) {
      focus =
        target
          .closest("fieldset")
          ?.querySelector<HTMLElement>("input:enabled, select:enabled, button:enabled") ?? focus;
    }
    focus.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start" });
    // Several end sections can share the same scroll position.
    selected.current = { id, top: scroller.scrollTop };
    setCurrent(id);
  }, []);
  useLayoutEffect(() => {
    const scroller = nav.current?.nextElementSibling;
    if (!scroller) return;
    const update = () => {
      if (selected.current?.top === scroller.scrollTop) return;
      selected.current = null;
      const bounds = scroller.getBoundingClientRect();
      // Keep a visible control's section selected during small scroll adjustments.
      // Once the control leaves the pane, resume tracking the section at the top.
      const focused = document.activeElement;
      if (
        focused?.matches('input, select, textarea, button, summary, [aria-label="Secure notes"]') &&
        scroller.contains(focused)
      ) {
        const id = focused.closest<HTMLElement>("[data-setting]")?.dataset.setting;
        const rect = focused.getBoundingClientRect();
        if (id && rect.height && rect.top >= bounds.top && rect.bottom <= bounds.bottom) {
          setCurrent(id);
          return;
        }
      }
      // Track the reading area, even while the previous section's last rows are visible.
      const edge = bounds.top + Math.min(160, bounds.height / 5);
      let active = "browsing";
      for (const section of scroller.querySelectorAll<HTMLElement>("[data-setting]")) {
        if (section.getBoundingClientRect().top > edge) break;
        active = section.dataset.setting ?? active;
      }
      if (
        scroller.scrollTop > 0 &&
        scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1
      )
        active = "updates";
      setCurrent(active);
    };
    function locate(event: Event) {
      if (!(event.target instanceof Element) || !scroller) return;
      const id = event.target.closest<HTMLElement>("[data-setting]")?.dataset.setting;
      if (!id) return;
      selected.current = { id, top: scroller.scrollTop };
      setCurrent(id);
    }
    scroller.addEventListener("focusin", locate);
    scroller.addEventListener("click", locate);
    scroller.addEventListener("scroll", update);
    update();
    return () => {
      scroller.removeEventListener("focusin", locate);
      scroller.removeEventListener("click", locate);
      scroller.removeEventListener("scroll", update);
    };
  }, []);
  // A focused section can be below the top edge. Only offer an upward jump
  // once its heading has actually scrolled out of view.
  useLayoutEffect(() => {
    const scroller = nav.current?.nextElementSibling;
    const heading = scroller?.querySelector(`[data-setting="${current}"] h2`);
    if (!scroller || !heading) return;
    heading.setAttribute("data-current-section", "");
    const measure = () =>
      setCanReturn(heading.getBoundingClientRect().bottom <= scroller.getBoundingClientRect().top);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    scroller.addEventListener("scroll", measure);
    return () => {
      heading.removeAttribute("data-current-section");
      observer.disconnect();
      scroller.removeEventListener("scroll", measure);
    };
  }, [current]);
  // A narrow search temporarily replaces the editor. Restore it before
  // focusing a section requested by a menu command.
  const pendingTarget = useRef<ReturnType<typeof takeSettingsTarget>>(undefined);
  useLayoutEffect(() => {
    const target = takeSettingsTarget() ?? pendingTarget.current;
    if (!target) return;
    if (query) {
      pendingTarget.current = target;
      search("");
      return;
    }
    pendingTarget.current = undefined;
    jump(target);
  });
  const input = query.trim().toLowerCase();
  const term = ["adblock", "ad blocker", "ad blocking"].includes(input)
    ? "block ads and trackers"
    : input;
  const rank = ([, label, , keywords]: (typeof groups)[number]) => {
    if (term === "startup" && label === "Browsing") return 0;
    if (label.toLowerCase() === term) return 0;
    const words = keywords.toLowerCase().split(", ");
    if (words.includes(term)) return 1;
    if (label.toLowerCase().startsWith(term)) return 2;
    return words.some((word) => word.startsWith(term)) ? 3 : 4;
  };
  const matches = groups
    .filter(([, label, , keywords]) => `${label}, ${keywords}`.toLowerCase().includes(term))
    .sort((a, b) => rank(a) - rank(b));
  const hits = term
    ? sections.filter(([name, labels]) => `${name}, ${labels}`.toLowerCase().includes(term))
    : [];
  const exact = hits.find(([name, labels]) =>
    `${name}, ${labels}`.toLowerCase().split(", ").includes(term),
  );
  // A broad search such as “sidebar” spans several closed panels. Keep the
  // category shortcut, and let the user choose which panel to reveal.
  const results = matches.flatMap(([id, label, Graphic, keywords]) => {
    const panels = id === "appearance" && term.length >= 2 && hits.length > 1 && !exact;
    return [
      { id, label, Graphic, keywords: panels ? appearanceKeywords : keywords, panel: "" },
      ...(panels
        ? hits.map(([name, labels]) => ({
            id,
            label: name,
            Graphic: ArrowRight,
            keywords: labels,
            panel: name,
          }))
        : []),
    ];
  });
  function choose(id: string, panel?: string) {
    // Restore the full navigation before measuring the available content height.
    if (query) flushSync(() => search(""));
    if (
      id === "browsing" &&
      ["startup", "restore", "restore windows and tabs", "open a new tab"].includes(term)
    )
      return jump(id, undefined, "on startup");
    if (id === "appearance" && term) {
      if (panel) return jump(id, panel, term);
      if (term === "browser defaults") return jump(id, "Browser defaults");
      if (term === "color mode" || term === "browser color mode")
        return jump(id, "Browser defaults", "color mode");
      if (term === "website color mode") return jump(id, "Customize a website", "color mode");
      if (["workspace", "workspace icon", "workspace mode", "icon"].includes(term))
        return jump(id, "Workspace", term);
      const section = exact ?? (hits.length === 1 ? hits[0] : undefined);
      return jump(id, section?.[0], section ? term : "");
    }
    const group = matches.find(([key]) => key === id);
    if (!term || !group || group[1].toLowerCase() === term) return jump(id);
    const keywords = group[3]
      .toLowerCase()
      .split(", ")
      .filter((word) => word.includes(term));
    const match = keywords.includes(term) ? term : keywords.length === 1 ? keywords[0] : "";
    if (id === "updates" && match === "github token") return jump(id, "GitHub token");
    jump(id, undefined, match);
  }
  const returnLabel = `Go to top of ${groups.find(([id]) => id === current)?.[1] ?? "section"}`;
  return (
    <nav
      ref={nav}
      aria-label="Settings sections"
      className="settings-index"
      data-searching={term ? true : undefined}
      onKeyDown={(event) => {
        if (!query || event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        event.preventDefault();
        search("");
        nav.current?.querySelector("input")?.focus();
      }}
    >
      <h1>Settings</h1>
      <label className="page-search">
        <Search size={16} />
        <input
          type="search"
          aria-label="Search settings"
          placeholder="Search settings"
          aria-description={term && matches[0] ? `Enter opens ${matches[0][1]}` : undefined}
          value={query}
          onChange={(e) => search(e.target.value)}
          onFocus={() => {
            // Enter always activates the first match, including after tabbing back.
            if (term) nav.current?.querySelector(".settings-links")?.scrollTo(0, 0);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing || !matches[0]) return;
            // Moving focus during keydown must not insert a newline in the destination.
            e.preventDefault();
            choose(matches[0][0]);
          }}
        />
      </label>
      {!term && (
        <select
          className="settings-jump"
          aria-label="Settings category"
          value={current}
          onChange={(event) => choose(event.target.value)}
        >
          {groups.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      )}
      {term && results.length > 0 && (
        <span className="settings-count subtle text-xs" role="status">
          {results.length} {results.length === 1 ? "result" : "results"}
        </span>
      )}
      <div className="settings-links" key={term}>
        {results.map(({ id, label, Graphic, keywords, panel }, index) => (
          <button
            key={panel || id}
            type="button"
            ref={current === id && !term ? showCurrentSection : undefined}
            aria-current={!term && current === id ? "location" : undefined}
            onClick={() => choose(id, panel)}
          >
            <Graphic size={16} />
            <span className="min-w-0 wrap-anywhere">
              {label}
              {term && keywords && !label.toLowerCase().includes(term) && (
                <small className="block">
                  {keywords
                    .split(", ")
                    .filter((k) => k.toLowerCase().includes(term))
                    .slice(0, 3)
                    .join(", ")}
                </small>
              )}
            </span>
            {term && index === 0 && (
              <kbd>
                <CornerDownLeft size={14} aria-hidden="true" />
              </kbd>
            )}
          </button>
        ))}
        {!matches.length && (
          <p className="subtle" role="status">
            No matching settings.
          </p>
        )}
      </div>
      {!term && canReturn && (
        <button
          type="button"
          className="settings-return"
          title={returnLabel}
          aria-label={returnLabel}
          onClick={() => jump(current)}
        >
          <ArrowUpToLine size={15} aria-hidden="true" />
          <span>Go to top</span>
        </button>
      )}
    </nav>
  );
}

function Settings({ state: s }: { state: State }) {
  const p = s.prefs;
  return (
    <article className="settings-page">
      <div className="settings-layout">
        <SettingsIndex state={s} />
        <div className="settings-content">
          <div data-setting="browsing" tabIndex={-1}>
            <h2>Browsing</h2>
            {!s.private && (
              <section className="row" aria-label="Default browser">
                <div className="flex-1">
                  {s.defaultBrowser ? "Browzer is your default browser" : "Default browser"}
                  {s.defaultBrowser === undefined && (
                    <div className="subtle">Unavailable in a development run</div>
                  )}
                </div>
                {!s.defaultBrowser && (
                  <button
                    type="button"
                    disabled={s.defaultBrowser === undefined}
                    onClick={() => send("makeDefault")}
                  >
                    Make default
                  </button>
                )}
              </section>
            )}
            {(
              [
                ["engine", "Search engine", Object.keys(engines)],
                ["startup", "On startup", ["restore", "new"]],
                ["layout", "Tabs", ["vertical", "horizontal"]],
                ["sleep", "Sleep inactive tabs", Object.keys(sleepMinutes)],
              ] as const
            )
              .filter(([key]) => !s.private || key !== "startup")
              .map(([key, label, values]) => (
                <label key={key} className="row">
                  {label}
                  <select
                    value={p[key]}
                    onChange={(e) => {
                      const value = e.target.value;
                      if (key === "layout") {
                        send("adjustLayout", null, {
                          tabs: value === "horizontal" ? "Top" : "Left",
                        });
                      } else send("prefs", { ...p, [key]: value });
                    }}
                  >
                    {values.map((value) => (
                      <option key={value} value={value}>
                        {value === "restore"
                          ? "Restore windows and tabs"
                          : value === "new"
                            ? "Open a new tab"
                            : value.charAt(0).toUpperCase() + value.slice(1)}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            <label className="row">
              Show bookmarks bar
              <input type="checkbox" checked={p.bar} onChange={() => run("bar")} />
            </label>
            <div className="row">
              <span className="min-w-0 wrap-anywhere">
                Downloads <span className="subtle ml-2">{s.folder}</span>
              </span>
              <button
                type="button"
                data-preference="downloads folder"
                onKeyDown={preventRepeatedEnter}
                onClick={() => run("directory")}
              >
                Change…
              </button>
            </div>
          </div>
          <AppearancePanel key={s.current} state={s} />
          <div data-setting="privacy" tabIndex={-1}>
            <h2>Privacy &amp; security</h2>
            <label className="row">
              Always use secure connections
              <input
                type="checkbox"
                checked={p.httpsFirst}
                onChange={() => send("prefs", { ...p, httpsFirst: !p.httpsFirst })}
              />
            </label>
            <label className="row">
              <span>
                <span id="blocking-label">Block ads and trackers</span>
                {!s.blocking.available && (
                  <small role="status" className="ml-2">
                    Blocking lists could not be loaded
                  </small>
                )}
                <small id="blocking-description" className="block">
                  Blocks ads and trackers in your tabs using EasyList and EasyPrivacy. Agents' pages
                  are not filtered.
                </small>
              </span>
              <input
                type="checkbox"
                aria-labelledby="blocking-label"
                aria-describedby="blocking-description"
                checked={p.blocking}
                onChange={() => send("prefs", { ...p, blocking: !p.blocking })}
              />
            </label>
            {s.filterRules && <FilterRules {...s.filterRules} />}

            <button
              className="secondary warning"
              type="button"
              data-preference="clear browsing data"
              onKeyDown={preventRepeatedEnter}
              onClick={() => run("clear")}
            >
              Clear browsing data…
            </button>
          </div>
          <section data-setting="permissions" tabIndex={-1} aria-label="Site permissions">
            <h2>Site permissions</h2>
            {!s.grants.length && (
              <p className="subtle" role="status">
                No saved permissions. Sites must ask before they get access.
              </p>
            )}
            {s.grants.map((g) => (
              <div key={g.origin + g.right} className="row">
                <bdi className="min-w-0 wrap-anywhere">{g.origin}</bdi>
                <span className="ml-auto capitalize">
                  {g.right} · {g.decision}
                </span>
                <button
                  type="button"
                  aria-description={`${g.right} for ${g.origin}`}
                  onKeyDown={preventRepeatedEnter}
                  onClick={(e) => {
                    const row = e.currentTarget.parentElement;
                    const next =
                      row?.nextElementSibling?.querySelector("button") ??
                      row?.previousElementSibling?.querySelector("button");
                    if (next) next.focus({ preventScroll: true });
                    else {
                      row?.parentElement?.focus({ preventScroll: true });
                      row?.parentElement?.querySelector("h2")?.scrollIntoView({ block: "nearest" });
                    }
                    send("revoke", g.origin, g.right);
                  }}
                >
                  Reset
                </button>
              </div>
            ))}
          </section>
          {!s.private && (
            <div data-setting="connections" tabIndex={-1}>
              <Connections rows={s.connections} />

              <label className="row">
                Agent notifications
                <select
                  value={s.notifications}
                  onChange={(e) => send("notifications", e.target.value as Mode)}
                >
                  {Object.entries(modes).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>

              <div className="row flex-wrap">
                <div>
                  <label htmlFor="agent-capacity">Agent capacity</label>
                  <small className="block">
                    {s.agents.status === "external"
                      ? "A separate service controls these limits."
                      : s.agents.status !== "connected"
                        ? "Available when the agent service connects."
                        : "Limits apply across all agents. Current work continues."}
                  </small>
                  {s.agents.presetFailed && (
                    <small role="alert">Couldn’t change capacity. Try again.</small>
                  )}
                </div>
                <select
                  id="agent-capacity"
                  disabled={s.agents.status !== "connected"}
                  value={p.agentPreset}
                  onChange={(e) => send("agentPreset", e.target.value as typeof p.agentPreset)}
                >
                  <option value="battery-saver">Battery saver · 2 sessions, 8 pages</option>
                  <option value="balanced">Balanced · 5 sessions, 20 pages</option>
                  <option value="performance">Performance · 8 sessions, 32 pages</option>
                </select>
              </div>
            </div>
          )}
          {s.memory && (
            <div data-setting="memory" tabIndex={-1}>
              <Memory enabled={p.chatMemory} entries={s.memory} />
            </div>
          )}
          {s.fillTouchID && (
            <div data-setting="passwords" tabIndex={-1}>
              <PasswordSection {...s.fillTouchID} />
            </div>
          )}
          {!s.private && (
            <div data-setting="import" tabIndex={-1}>
              <ImportSection passwords={!!s.fillTouchID} />
            </div>
          )}
          <div data-setting="updates" tabIndex={-1}>
            <Updates state={s} />
          </div>
        </div>
      </div>
    </article>
  );
}
function DownloadIcon({ file }: { file: Transfer }) {
  let Graphic = FileText;
  if (file.state === "interrupted") Graphic = TriangleAlert;
  else if (file.state === "cancelled") Graphic = CircleX;
  else if (file.state === "paused") Graphic = Clock3;
  else if (/\.(zip|tar|gz|rar|7z)$/i.test(file.name)) Graphic = FileArchive;
  else if (/\.(png|jpe?g|webp|gif|heic|svg)$/i.test(file.name)) Graphic = FileImage;
  return <Graphic size={18} className="download-icon" aria-hidden="true" />;
}
function DownloadActions({ file }: { file: Transfer }) {
  const paused = file.state === "paused";
  if (!paused && file.state !== "progressing" && file.state !== "completed") return null;
  const toggle = paused ? "Resume" : "Pause";
  return (
    <div className="transfer-actions flex flex-wrap items-center gap-2">
      {file.state === "completed" ? (
        <button
          type="button"
          className="secondary"
          aria-label="Show in Finder"
          aria-description={file.name}
          onClick={() => send("download", file.id, "show")}
        >
          <FolderOpen size={15} aria-hidden="true" /> Show in Finder
        </button>
      ) : (
        <>
          <button
            type="button"
            className="secondary"
            aria-label={toggle}
            aria-description={file.name}
            onClick={() => send("download", file.id, paused ? "resume" : "pause")}
          >
            {paused ? (
              <Play size={14} aria-hidden="true" />
            ) : (
              <Pause size={14} aria-hidden="true" />
            )}
            {toggle}
          </button>
          <button
            type="button"
            className="subtle cancel-download"
            aria-label="Cancel"
            aria-description={file.name}
            onClick={() => send("download", file.id, "cancel")}
          >
            Cancel
          </button>
        </>
      )}
    </div>
  );
}
function bytes(n: number) {
  return n < 1024
    ? `${n} B`
    : n < 1048576
      ? `${Math.ceil(n / 1024)} KB`
      : `${(n / 1048576).toFixed(1)} MB`;
}
function Projects({ state: { projects, projectTasks } }: { state: State }) {
  const [deleting, confirm] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLElement>(null);
  const removing = useRef<{ button: HTMLButtonElement; index: number } | null>(null);
  function remember(button: HTMLButtonElement, id: string) {
    removing.current = { button, index: projects?.findIndex((p) => p.id === id) ?? 0 };
  }
  useLayoutEffect(() => {
    const pending = removing.current;
    const root = list.current;
    if (!pending || !root || pending.button.isConnected) return;
    removing.current = null;
    if (document.activeElement !== document.body) return;
    const rows = root.querySelectorAll<HTMLElement>("[data-project]");
    const next = rows[Math.min(pending.index, (projects?.length ?? 0) - 1)];
    (next ?? root.querySelector("input"))?.focus();
  }, [projects]);
  function cancelDelete() {
    flushSync(() => confirm(""));
    trigger.current?.focus();
  }
  const [error, show] = useState<{ id: string; message: string }>();
  async function runTask(id: string) {
    const result = await window.browzer.saved("run", id).catch(() => "Couldn’t run saved task.");
    show(result === true ? undefined : { id, message: result });
  }
  function removeAction(id: string, key: string, title: string, url?: string) {
    return (
      <button
        type="button"
        className="link inline-flex items-center justify-end gap-1.5 text-[13px]"
        aria-label={`Remove ${title} from project`}
        aria-description={url}
        title={`Remove ${title} from project${url ? `\n${url}` : ""}`}
        onKeyDown={preventRepeatedEnter}
        onClick={(e) => {
          remember(e.currentTarget, id);
          send("project", ["remove", id, key]);
        }}
      >
        <Unlink className="shrink-0" size={15} aria-hidden="true" />
        <span>Remove from project</span>
      </button>
    );
  }
  return (
    <section ref={list} aria-label="Projects">
      <ProjectPicker projects={projects ?? []} />
      {!projects?.length && (
        <p className="subtle">Create a project to keep pages and saved tasks together.</p>
      )}
      {projects?.map(({ id, name, pages, tasks }) => (
        <section key={id} data-project={id} tabIndex={-1} aria-label={name} className="mt-6">
          <div className="row">
            <Folder size={17} aria-hidden="true" className="text-(--accent)" />
            <label
              className="project-title min-w-0 flex-1 flex items-center gap-1"
              title={`Rename ${name}`}
            >
              <input
                key={name}
                className="field font-semibold min-w-0"
                aria-label={`Rename ${name}`}
                aria-description="Enter to save, Escape to cancel"
                readOnly={deleting === id}
                title={name}
                maxLength={40}
                defaultValue={name}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    e.currentTarget.value = name;
                  }
                  if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
                }}
                onBlur={(e) => {
                  const value = e.target.value.trim();
                  // Show the saved title until the desktop confirms a rename.
                  e.target.value = name;
                  if (value && value !== name) send("project", ["rename", id, value]);
                }}
              />
              {deleting !== id && (
                <span className="subtle text-[13px]" aria-hidden="true">
                  <span className="rename-caption flex items-center gap-1">
                    <Pencil size={15} /> Rename
                  </span>
                  <span className="rename-hint">Enter to save · Esc to cancel</span>
                </span>
              )}
            </label>
            {deleting === id ? (
              <fieldset
                className="flex min-w-0 flex-wrap items-center gap-2"
                aria-label={`Delete ${name}?`}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    cancelDelete();
                  }
                  preventRepeatedEnter(e);
                }}
              >
                <span>
                  Delete this project? Bookmarks and saved tasks will stay.
                  {pages.length > 0 && <span> Links saved only here will be lost.</span>}
                </span>
                <button ref={cancel} type="button" onClick={cancelDelete}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="warning"
                  onClick={(e) => {
                    remember(e.currentTarget, id);
                    send("project", ["delete", id]);
                  }}
                >
                  Delete project
                </button>
              </fieldset>
            ) : (
              pages.length > 0 && (
                <button
                  type="button"
                  className="project-open inline-flex items-center gap-1.5"
                  onClick={() => send("openProject", id)}
                >
                  <PanelsTopLeft size={16} aria-hidden="true" />
                  {tasks.length
                    ? `Open ${pages.length} ${pages.length === 1 ? "page" : "pages"} in new workspace`
                    : "Open all in new workspace"}
                </button>
              )
            )}
            <button
              hidden={deleting === id}
              type="button"
              aria-label={`Delete ${name}`}
              title={`Delete ${name}`}
              className="link project-remove subtle inline-flex items-center gap-1.5 text-[13px]"
              onKeyDown={preventRepeatedEnter}
              onClick={(e) => {
                trigger.current = e.currentTarget;
                flushSync(() => confirm(id));
                cancel.current?.focus();
              }}
            >
              <Trash2 size={14} aria-hidden="true" /> Delete project…
            </button>
          </div>
          {!pages.length && !tasks.length && (
            <p className="subtle">Add a page from the address bar or a saved task from Agents.</p>
          )}
          {pages.map((entry) => (
            <div className="row" key={entry.url}>
              <Link entry={entry} />
              {removeAction(id, entry.url, entry.title, entry.url)}
            </div>
          ))}
          {tasks.map((taskId) => {
            const task = projectTasks?.find((t) => t.id === taskId);
            if (!task) return null;
            return (
              <div className="row" key={taskId}>
                <Activity size={16} className="subtle" />
                <div className="min-w-0 flex-1">
                  <strong className="block truncate" title={task.name}>
                    {task.name}
                  </strong>
                  <span className="subtle">
                    {accessLabels[task.mode]} · {task.outcome}
                  </span>
                  {error?.id === taskId && (
                    <p className="warning" role="alert">
                      {error.message}
                    </p>
                  )}
                </div>
                <button type="button" disabled={task.running} onClick={() => runTask(taskId)}>
                  Run
                </button>
                {removeAction(id, taskId, task.name)}
              </div>
            );
          })}
        </section>
      ))}
    </section>
  );
}
function folderName(folder: string) {
  if (!folder) return "Bookmarks bar";
  if (folder === "Bookmarks bar") return "Bookmarks bar (folder)";
  // Preserve the distinction between literal folder names and the built-in bar.
  if (folder === "Bookmarks bar (folder)" || folder.startsWith("“") || folder !== folder.trim())
    return `“${folder}”`;
  return folder;
}

function BookmarkFolder({
  entry,
  folders,
  move,
}: {
  entry: State["bookmarks"][number];
  folders: string[];
  move: (folder: string, existing: boolean, follow: boolean) => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // A single-line input strips line breaks even if its value came from an import.
  const displayed = entry.folder.replace(/[\r\n]/g, "");
  const [query, filter] = useState<string>();
  const [active, setActive] = useState(-1);
  // Only the open field materializes options, including folders hidden by library search.
  const term = query?.toLowerCase();
  const options =
    term === undefined ? [] : folders.filter((f) => folderName(f).toLowerCase().includes(term));
  const create = !!query && !folders.includes(query) && query !== displayed;
  if (create) options.push(query);
  const open = options.length > 0;
  const selected = options[active];
  useLayoutEffect(() => {
    if (!options.length) return;
    // Keep the list in the scrolling pane. An adjacent native page covers top-layer popovers.
    const menu = list.current?.parentElement;
    const pane = menu?.closest(".pane");
    if (!menu) return;
    if (pane)
      menu.style.maxHeight = `min(36vh, 240px, ${pane.clientHeight / menu.currentCSSZoom - 48}px)`;
    menu.scrollIntoView({ block: "nearest" });
  }, [options.length]);
  useLayoutEffect(() => {
    if (active >= 0) list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active]);
  function choose(folder: string, existing = !create || folder !== query) {
    if (!input.current) return;
    input.current.value = displayed;
    filter(undefined);
    setActive(-1);
    if (folder !== entry.folder) move(folder, existing && !!folder, true);
  }
  return (
    <div className="bookmark-folder flex items-center gap-2">
      <div className="relative min-w-0 flex-1">
        <input
          ref={input}
          id={id}
          role="combobox"
          aria-label={`Folder for ${entry.title}`}
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? `${id}-options` : undefined}
          aria-activedescendant={selected !== undefined ? `${id}-${active}` : undefined}
          className="field w-full min-w-0"
          placeholder="Bookmarks bar"
          aria-description={`${entry.url}. Press Down to choose a folder or type a new name to create one. Clear for the bookmarks bar. Enter or leaving the field saves. Escape cancels.`}
          defaultValue={displayed}
          autoComplete="off"
          maxLength={80}
          onChange={(e) => {
            filter(e.currentTarget.value.trim());
            setActive(-1);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") {
              e.stopPropagation();
              choose(entry.folder);
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (e.repeat) return;
              if (selected !== undefined) choose(selected);
              else if (e.currentTarget.value !== displayed)
                choose(e.currentTarget.value.trim(), false);
              else choose(entry.folder);
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const down = e.key === "ArrowDown";
              if (!open) filter("");
              const count = open ? options.length : folders.length;
              setActive(down ? (active + 1) % count : active <= 0 ? count - 1 : active - 1);
            } else if (open && active >= 0 && (e.key === "Home" || e.key === "End")) {
              e.preventDefault();
              setActive(e.key === "Home" ? 0 : options.length - 1);
            }
          }}
          onBlur={(e) => {
            filter(undefined);
            setActive(-1);
            if (e.currentTarget.value === displayed) return;
            const folder = e.currentTarget.value.trim();
            e.currentTarget.value = folder;
            if (folder !== entry.folder) {
              const row = e.currentTarget.closest("[data-bookmark]");
              move(
                folder,
                false,
                e.relatedTarget instanceof Node && !!row?.contains(e.relatedTarget),
              );
            }
          }}
        />
        <button
          type="button"
          className="folder-choices link absolute inset-y-0 right-0 grid w-8 place-items-center"
          aria-label={`Choose destination for ${entry.title}`}
          aria-description={entry.url}
          title="Choose a folder"
          aria-expanded={open}
          tabIndex={-1}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            input.current?.focus();
            filter(open && !query ? undefined : "");
            setActive(-1);
          }}
        >
          <ChevronDown size={15} />
        </button>
        {open && (
          <div className="folder-options">
            <div
              ref={list}
              id={`${id}-options`}
              role="listbox"
              aria-label="Bookmark folders"
              onMouseDown={(e) => e.preventDefault()}
            >
              {options.map((folder, index) => (
                <button
                  type="button"
                  role="option"
                  className="link"
                  key={folder}
                  id={`${id}-${index}`}
                  aria-selected={active === index}
                  tabIndex={-1}
                  onClick={() => choose(folder)}
                >
                  {folder ? <Folder size={14} /> : <Bookmark size={14} />}
                  {create && folder === query && <span className="font-medium">Create</span>}
                  <bdi className="whitespace-break-spaces">{folderName(folder)}</bdi>
                </button>
              ))}
            </div>
            <div className="subtle border-t px-2 py-1.5 text-xs">
              Clear for the bookmarks bar. Enter or click away to save. Esc cancels.
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function Library({ state: s, tab: t }: { state: State; tab: Tab }) {
  const [q, setQ] = useState("");
  const [day, setDay] = useState("");
  const dateField = useRef<HTMLInputElement>(null);
  const bookmarks = t.url === "browzer://bookmarks/";
  const groups = Map.groupBy(bookmarks ? s.bookmarks : [], (b) => b.folder);
  const [scope, setScope] = useState<string>();
  const selected = groups.size > 1 && scope !== undefined && groups.has(scope) ? scope : undefined;
  useEffect(() => {
    if (scope !== selected) setScope(undefined);
  }, [scope, selected]);
  const [projects, showProjects] = useState(false);
  const [removing, askToRemove] = useState<State["bookmarks"][number]>();
  const confirmation = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLElement>(null);
  const removedIndex = useRef<number | undefined>(undefined);
  const removeTitle = useId();
  const removeDetail = useId();
  useLayoutEffect(() => {
    const root = list.current;
    if (!root || !removing) return;
    const entry = s.bookmarks.find((b) => b.url === removing.url);
    if (entry && entry.title === removing.title && entry.folder === removing.folder) return;
    confirmation.current?.close();
    const index = removedIndex.current;
    removedIndex.current = undefined;
    askToRemove(undefined);
    if (index === undefined || document.activeElement !== document.body) return;
    const links = root.querySelectorAll<HTMLButtonElement>("[data-bookmark] > .link");
    (links[Math.min(index, links.length - 1)] ?? root.querySelector("input"))?.focus();
  }, [removing, s.bookmarks]);
  const [move, setMove] = useState<{ url: string; folder: string }>();
  const followMove = useRef(false);
  const moved = move && s.bookmarks.find((b) => b.url === move.url && b.folder === move.folder);
  useLayoutEffect(() => {
    if (!moved || !followMove.current) return;
    followMove.current = false;
    // Moving between folder sections remounts the row. Respect focus moved elsewhere during IPC.
    const root = list.current;
    if (!root || document.activeElement !== document.body) return;
    const row = Array.from(root.querySelectorAll<HTMLElement>("[data-bookmark]")).find(
      (item) => item.dataset.bookmark === moved.url,
    );
    (row?.querySelector<HTMLButtonElement>(".link") ?? root.querySelector("input"))?.focus();
  }, [moved]);
  useEffect(() => {
    if (!move) return;
    const timer = setTimeout(() => setMove(undefined), 5000);
    return () => clearTimeout(timer);
  }, [move]);
  const start = useRef<HTMLDivElement>(null);
  const dismissing = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const button = dismissing.current;
    if (!button || button.isConnected) return;
    dismissing.current = null;
    if (document.activeElement !== document.body || !start.current) return;
    const next =
      start.current.querySelector<HTMLButtonElement>(".hints button") ??
      start.current.querySelector<HTMLButtonElement>(".searchbox");
    next?.focus();
  });
  if (t.error || t.crashed) {
    if (t.error === "HTTPS unavailable")
      return (
        <div className="center error-page text-center">
          <LockKeyholeOpen size={36} strokeWidth={1.5} />
          <h1>This site doesn’t offer a secure connection</h1>
          <p className="max-w-md wrap-anywhere">
            Others on the network could see or change what you send to{" "}
            <bdi>{new URL(t.url).hostname}</bdi>. If you continue, Browzer will allow HTTP for this
            site until you {s.private ? "close this private window" : "quit"}.
          </p>
          <div className="flex flex-wrap justify-center gap-3">
            <button
              className="secondary"
              type="button"
              onClick={() => send("continueHttp", t.id, t.url)}
            >
              Continue to the site
            </button>
            <button className="primary" type="button" onClick={() => run("back")}>
              Go back
            </button>
          </div>
        </div>
      );
    const failure = loadFailure(t);
    return (
      <div className="center error-page text-center">
        <TriangleAlert size={32} strokeWidth={1.5} aria-hidden="true" />
        <h1>{failure.heading}</h1>
        {!t.crashed && !failure.advice && (
          <p className="max-w-md wrap-anywhere">
            {t.error === "ERR_NAME_NOT_RESOLVED" ? (
              <>
                Check the spelling of{" "}
                <strong>
                  <bdi>{URL.parse(t.url)?.host}</bdi>
                </strong>
                . If the address is correct, check your internet connection.
              </>
            ) : t.error === "ERR_INTERNET_DISCONNECTED" ? (
              "Reconnect to the internet, then reload this tab."
            ) : t.error === "ERR_CONNECTION_REFUSED" ? (
              "The site refused the connection. Check the address or try again later."
            ) : (
              "Check the address or try again in a moment."
            )}
          </p>
        )}
        {failure.advice && (
          <>
            <p className="max-w-full wrap-anywhere select-text">{t.url}</p>
            <p>{failure.advice}</p>
          </>
        )}
        {failure.reload && (
          <div className="flex flex-wrap justify-center gap-3">
            {!t.crashed && t.error === "ERR_NAME_NOT_RESOLVED" && (
              <button className="secondary" type="button" onClick={() => run("address")}>
                Edit address
              </button>
            )}
            <button className="primary" type="button" onClick={() => run("reload")}>
              {failure.reload}
            </button>
          </div>
        )}
        {t.error && (
          <small className="subtle wrap-anywhere select-text">
            Error code · <code>{t.error}</code>
          </small>
        )}
      </div>
    );
  }
  if (!internal(t.url)) return null;
  if (t.url === "browzer://agents/")
    return (
      <ProjectChoices value={s.projects ?? []}>
        <Agents state={s.agents} privateMode={s.private} />
      </ProjectChoices>
    );
  if (t.url === home)
    return (
      <div className="center start-page" ref={start}>
        <div className="start-title">
          {s.private ? (
            <ShieldCheck size={42} className="text-(--accent)" aria-hidden="true" />
          ) : (
            <div className="mark" aria-hidden="true">
              <i />
              <i />
              <i />
            </div>
          )}
          <h1>{s.private ? "Private window" : "Browzer"}</h1>
        </div>
        {s.private && (
          <p className="subtle max-w-sm text-center">
            History isn’t saved. Bookmarks last until you close this window. Files you download stay
            on your Mac.
          </p>
        )}
        <button
          type="button"
          className="searchbox primary"
          aria-description="Focus the address bar"
          aria-keyshortcuts="Meta+L"
          onClick={() => run("address")}
        >
          <Search size={17} aria-hidden="true" />
          Search or enter address<kbd>⌘ L</kbd>
        </button>
        <nav className="start-links" aria-label="Browser shortcuts">
          {(
            [
              ["history", Clock3, "History"],
              ["bookmarks", Bookmark, "Bookmarks"],
              ["downloads", Download, "Downloads"],
              ["settings", Settings2, "Settings"],
            ] as const
          )
            .filter(([command]) => !s.private || command !== "history")
            .map(([command, Graphic, label]) => (
              <button
                type="button"
                key={command}
                onClick={(event) => {
                  if (t.pinned || event.metaKey || event.ctrlKey || event.shiftKey) run(command);
                  else send("navigate", `browzer://${command}/`);
                }}
              >
                <Graphic size={20} aria-hidden="true" />
                {label}
              </button>
            ))}
        </nav>
        {!s.private && !!s.prefs.hints?.length && (
          <div className="hints flex flex-wrap justify-center gap-3">
            {s.prefs.hints.map((hint) => {
              const importing = hint === "import";
              const text = importing ? "Import bookmarks and history" : "Manage agents";
              const Graphic = importing ? Import : Activity;
              return (
                <div key={hint} className="flex items-center">
                  <button
                    type="button"
                    className="flex items-center gap-1.5 px-2"
                    onClick={() => {
                      if (importing) openSettings("import");
                      else run("agents");
                    }}
                  >
                    <Graphic size={14} />
                    {text}
                  </button>
                  <Icon
                    icon={X}
                    label={`Dismiss ${text}`}
                    click={() => {
                      dismissing.current = document.activeElement?.closest(".hints .icon") ?? null;
                      send("prefs", {
                        ...s.prefs,
                        hints: s.prefs.hints?.filter((h) => h !== hint),
                      });
                    }}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  if (t.url === "browzer://settings/") return <Settings state={s} />;
  const history = t.url === "browzer://history/";
  const term = q.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(term);
  const populated = [...groups.keys()].sort();
  const folders = groups.has("") ? populated : ["", ...populated];
  const visible = (selected === undefined ? populated : [selected]).flatMap((folder) => {
    const items = groups.get(folder) ?? [];
    const results =
      !term || (selected === undefined && matches(folderName(folder)))
        ? items
        : items.filter((b) => matches(b.title) || matches(b.url));
    return results.length ? [{ folder, items: results }] : [];
  });
  const downloads = s.downloads.filter((d) => matches(d.name));
  const placeholder = history
    ? "Search history"
    : bookmarks
      ? "Search bookmarks"
      : "Search downloads";
  return (
    <article ref={list} className="library-page" data-history={history} data-bookmarks={bookmarks}>
      <div className="page-heading">
        <h1 aria-live="polite">{projects ? "Projects" : pages[t.url]}</h1>
        {bookmarks && s.projects && (
          <button
            type="button"
            className="library-switch inline-flex items-center gap-1.5"
            title={
              projects ? "Return to your bookmark list" : "Open saved pages and tasks by project"
            }
            onClick={() => showProjects(!projects)}
          >
            {projects && <ArrowLeft size={15} aria-hidden="true" />}
            {projects ? "Back to bookmarks" : "Projects"}
            {!projects && <ArrowRight size={15} aria-hidden="true" />}
          </button>
        )}
        {history && !s.private && (
          <div className="history-filter">
            <input
              className="field"
              ref={dateField}
              type="date"
              aria-label="Filter history by date"
              max="9999-12-31"
              value={day}
              onChange={(e) => setDay(e.currentTarget.validity.valid ? e.currentTarget.value : "")}
            />
            {day && (
              <Icon
                label="Clear date filter"
                icon={CircleX}
                click={() => {
                  setDay("");
                  dateField.current?.focus();
                }}
              />
            )}
          </div>
        )}
        {!projects && !(history && s.private) && (
          <label className="page-search">
            <Search size={15} />
            <input
              type="search"
              maxLength={8192}
              value={q}
              aria-label={placeholder}
              placeholder={placeholder}
              onChange={(e) => setQ(e.target.value)}
            />
          </label>
        )}
        {bookmarks && !projects && populated.length > 1 && (
          <select
            className="folder-filter"
            aria-label="Filter bookmarks by folder"
            value={selected === undefined ? "" : `folder:${selected}`}
            onChange={(e) => setScope(populated[e.currentTarget.selectedIndex - 1])}
          >
            <option value="">All folders</option>
            {populated.map((folder) => (
              <option key={folder} value={`folder:${folder}`}>
                {folderName(folder)} ({groups.get(folder)?.length})
              </option>
            ))}
          </select>
        )}
      </div>
      {history &&
        (s.private ? (
          <p className="subtle">Pages you visit in a private window aren’t added to history.</p>
        ) : (
          <History key={`${day}:${q}`} q={q} day={day || undefined} revision={s.historyRevision} />
        ))}
      {projects && s.projects && <Projects state={s} />}
      {t.url === "browzer://bookmarks/" && !projects && (
        <>
          {s.private && (
            <p className="subtle">Bookmarks in this window disappear when you close it.</p>
          )}
          {!visible.length && (
            <p className="subtle" role="status">
              {term ? "No matching bookmarks." : "Press ⌘D on a page to save it here."}
            </p>
          )}
          <p role="status" className="subtle text-[13px] wrap-anywhere empty:hidden">
            {moved ? (
              <>
                Moved <bdi>{moved.title || moved.url}</bdi> to{" "}
                <bdi className="whitespace-break-spaces">{folderName(moved.folder)}</bdi>.
              </>
            ) : (
              visible.length > 0 &&
              "Click a title to open it. Choose or type a folder to move a bookmark."
            )}
          </p>
          {visible.map(({ folder, items }) => (
            <section key={folder}>
              <h2 className="flex items-center gap-2">
                {folder ? <Folder size={16} /> : <Bookmark size={16} />}
                <span className="wrap-anywhere whitespace-break-spaces">
                  {highlight(folderName(folder), q)}
                </span>
                <small className="subtle">{items.length}</small>
              </h2>
              {items.map((b) => (
                <div key={b.url} className="row" data-bookmark={b.url}>
                  <Link entry={b} query={q} />
                  <BookmarkFolder
                    entry={b}
                    folders={folders}
                    move={(folder, existing, follow) => {
                      followMove.current = follow;
                      setMove({ url: b.url, folder });
                      if (existing) send("folder", b.url, folder, "existing");
                      else send("folder", b.url, folder);
                    }}
                  />
                  <Icon
                    label={`Remove ${b.title || b.url}`}
                    description={b.url}
                    icon={Trash2}
                    click={() => {
                      flushSync(() => askToRemove(b));
                      confirmation.current?.showModal();
                    }}
                  />
                </div>
              ))}
            </section>
          ))}
          {removing && (
            <dialog
              ref={confirmation}
              className="bookmark-dialog"
              aria-labelledby={removeTitle}
              aria-describedby={removeDetail}
              onClose={() => {
                if (removedIndex.current === undefined) askToRemove(undefined);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") e.stopPropagation();
                preventRepeatedEnter(e);
              }}
            >
              <div className="tray">
                <div className="w-full min-w-0 wrap-anywhere">
                  <strong id={removeTitle}>Remove bookmark?</strong>
                  <div id={removeDetail} className="mt-2">
                    <bdi>{removing.title}</bdi>
                    <p className="subtle">
                      <bdi>{removing.url}</bdi>
                    </p>
                    <p className="subtle mt-2">
                      Saved in <bdi>{folderName(removing.folder)}</bdi>
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="secondary ml-auto"
                  onClick={() => {
                    confirmation.current?.close();
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="secondary warning"
                  onClick={() => {
                    const rows = list.current?.querySelectorAll<HTMLElement>("[data-bookmark]");
                    removedIndex.current = Array.from(rows ?? []).findIndex(
                      (row) => row.dataset.bookmark === removing.url,
                    );
                    confirmation.current?.close();
                    send("remove", removing.url);
                  }}
                >
                  Remove bookmark
                </button>
              </div>
            </dialog>
          )}
        </>
      )}
      {t.url === "browzer://downloads/" && (
        <>
          {!downloads.length && (
            <p className="subtle" role="status">
              {term ? "No matching downloads." : "No downloads yet."}
            </p>
          )}
          {downloads.map((d) => (
            <fieldset key={d.id} className="row transfer" data-state={d.state} aria-label={d.name}>
              <DownloadIcon file={d} />
              <div className="flex-1 min-w-0">
                <strong className="block truncate" title={d.name}>
                  {d.name}
                </strong>
                <span className="subtle">
                  {d.state === "interrupted" ? (
                    <span className="warning font-semibold">Interrupted</span>
                  ) : d.state === "progressing" ? (
                    "Downloading"
                  ) : (
                    d.state.charAt(0).toUpperCase() + d.state.slice(1)
                  )}{" "}
                  · {bytes(d.received)}
                  {d.total > 0 && d.received !== d.total ? ` of ${bytes(d.total)}` : ""}
                </span>
                {d.state === "interrupted" && (
                  <>
                    <p className="subtle text-xs">Restart the download from the original page.</p>
                    <button
                      type="button"
                      className="link mt-1 inline-flex min-h-7 items-center gap-1.5 text-[13px] text-(--accent)"
                      aria-description={d.name}
                      onClick={() => run("palette")}
                    >
                      <Search size={14} aria-hidden="true" />
                      {s.private ? "Search open tabs" : "Search tabs and history"}
                    </button>
                  </>
                )}
                {["progressing", "paused"].includes(d.state) && (
                  <progress
                    className="block w-full"
                    aria-label={d.name}
                    value={d.total ? d.received : undefined}
                    max={d.total || 1}
                  />
                )}
              </div>
              <DownloadActions file={d} />
            </fieldset>
          ))}
        </>
      )}
    </article>
  );
}
