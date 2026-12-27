import {
  ArrowUpRight,
  Bookmark,
  Clock3,
  Download,
  FolderOpen,
  Pause,
  Play,
  Search,
  Settings2,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Agents } from "./agents";
import type { Entry, State, Visit } from "./contract";
import { engines, home, internal, pages, type Tab } from "./model";
import { Icon, run, send } from "./ui";

export function useHistory(q: string, enabled: boolean) {
  const [entries, set] = useState<Visit[]>([]);
  useEffect(() => {
    let valid = true;
    if (enabled)
      void window.pool.history(q).then((rows) => {
        if (valid) set(rows);
      });
    return () => {
      valid = false;
    };
  }, [q, enabled]);
  return entries;
}
function Link({ entry }: { entry: Entry }) {
  return (
    <button
      type="button"
      className="link flex-1 min-w-0 text-left"
      onClick={() => send("navigate", entry.url)}
    >
      <strong className="block truncate">{entry.title}</strong>
      <span className="block truncate subtle">{entry.url}</span>
    </button>
  );
}
function Settings({ state: s }: { state: State }) {
  const p = s.prefs;
  return (
    <>
      <h2>Browsing</h2>
      {(
        [
          ["engine", "Search engine", Object.keys(engines)],
          ["startup", "On startup", ["restore", "new"]],
          ["layout", "Tabs", ["vertical", "horizontal"]],
          ["theme", "Appearance", ["system", "light", "dark"]],
        ] as const
      ).map(([key, label, values]) => (
        <label key={key} className="row">
          {label}
          <select value={p[key]} onChange={(e) => send("prefs", { ...p, [key]: e.target.value })}>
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
        <span className="truncate">
          Downloads <span className="subtle ml-2">{s.folder}</span>
        </span>
        <button type="button" onClick={() => run("directory")}>
          Change…
        </button>
      </div>
      <h2>Site permissions</h2>
      {!s.grants.length && (
        <p className="subtle">No saved permissions. Sites must ask before they can get access.</p>
      )}
      {s.grants.map((g) => (
        <div key={g.origin + g.right} className="row">
          <span className="truncate">{g.origin}</span>
          <span className="ml-auto capitalize">
            {g.right} · {g.decision}
          </span>
          <button type="button" onClick={() => send("revoke", g.origin, g.right)}>
            Reset
          </button>
        </div>
      ))}
      <h2>Privacy</h2>
      <button className="secondary" type="button" onClick={() => run("clear")}>
        Clear browsing data…
      </button>
    </>
  );
}
function bytes(n: number) {
  return n < 1024
    ? `${n} B`
    : n < 1048576
      ? `${Math.ceil(n / 1024)} KB`
      : `${(n / 1048576).toFixed(1)} MB`;
}
export function Library({ state: s, tab: t }: { state: State; tab: Tab }) {
  const [q, setQ] = useState("");
  const history = useHistory(q, t.url === "pool://history/");
  if (t.error || t.crashed)
    return (
      <div className="center">
        <h1>{t.crashed ? "This tab stopped responding" : "Couldn’t open this page"}</h1>
        <p className="subtle">{t.error}</p>
        <button className="primary" type="button" onClick={() => run("reload")}>
          Reload
        </button>
      </div>
    );
  if (!internal(t.url)) return null;
  if (t.url === "pool://agents/") return <Agents state={s.agents} />;
  if (t.url === home)
    return (
      <div className="center">
        <div className="mark" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
        <h1>{s.private ? "Private window" : "Pool"}</h1>
        {s.private && (
          <p className="subtle">History isn’t saved. Files you download stay on your Mac.</p>
        )}
        <button type="button" className="searchbox" onClick={() => run("address")}>
          <Search size={17} />
          Search or enter address<kbd className="ml-auto">⌘ L</kbd>
        </button>
        <div className="flex gap-2 subtle">
          <Icon label="History" icon={Clock3} click={() => run("history")} />
          <Icon label="Bookmarks" icon={Bookmark} click={() => run("bookmarks")} />
          <Icon label="Downloads" icon={Download} click={() => run("downloads")} />
          <Icon label="Settings" icon={Settings2} click={() => run("settings")} />
        </div>
      </div>
    );
  const folders = [...new Set(s.bookmarks.map((b) => b.folder))].sort();
  return (
    <article>
      <h1>{pages[t.url]}</h1>
      {t.url === "pool://settings/" && <Settings state={s} />}
      {t.url === "pool://history/" && (
        <>
          <input
            className="field w-full mb-4"
            type="search"
            maxLength={8192}
            value={q}
            aria-label="Search history"
            placeholder="Search history"
            onChange={(e) => setQ(e.target.value)}
          />
          {!history.length && (
            <p className="subtle">{q ? "No matching pages." : "Visited pages will appear here."}</p>
          )}
          {history.map((v) => (
            <div key={v.url + v.time} className="row">
              <Link entry={v} />
              <time className="subtle">{new Date(v.time).toLocaleString()}</time>
              <ArrowUpRight size={14} />
            </div>
          ))}
        </>
      )}
      {t.url === "pool://bookmarks/" && (
        <>
          {!s.bookmarks.length && <p className="subtle">Press ⌘D on a page to save it here.</p>}
          <datalist id="folders">
            {folders.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </datalist>
          {folders.map((folder) => (
            <section key={folder}>
              <h2>{folder || "Bookmarks bar"}</h2>
              {s.bookmarks
                .filter((b) => b.folder === folder)
                .map((b) => (
                  <div key={b.url} className="row">
                    <Link entry={b} />
                    <input
                      aria-label={`Folder for ${b.title}`}
                      className="field w-36"
                      placeholder="Add folder"
                      defaultValue={b.folder}
                      list="folders"
                      maxLength={80}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                      }}
                      onBlur={(e) => {
                        if (e.target.value !== b.folder) send("folder", b.url, e.target.value);
                      }}
                    />
                    <Icon
                      label={`Remove ${b.title}`}
                      icon={Trash2}
                      click={() => send("remove", b.url)}
                    />
                  </div>
                ))}
            </section>
          ))}
        </>
      )}
      {t.url === "pool://downloads/" && (
        <>
          {!s.downloads.length && <p className="subtle">No downloads yet.</p>}
          {s.downloads.map((d) => (
            <div key={d.id} className="row">
              <div className="flex-1 min-w-0">
                <strong className="block truncate">{d.name}</strong>
                <span className="subtle capitalize">
                  {d.state} · {bytes(d.received)}
                  {d.total > 0 ? ` of ${bytes(d.total)}` : ""}
                </span>
                {["progressing", "paused"].includes(d.state) && (
                  <progress
                    className="block w-full"
                    aria-label={d.name}
                    value={d.total ? d.received : undefined}
                    max={d.total || 1}
                  />
                )}
              </div>
              {d.state === "completed" && (
                <Icon
                  label="Show in Finder"
                  icon={FolderOpen}
                  click={() => send("download", d.id, "show")}
                />
              )}
              {["progressing", "paused"].includes(d.state) && (
                <>
                  <Icon
                    label={d.state === "paused" ? "Resume" : "Pause"}
                    icon={d.state === "paused" ? Play : Pause}
                    click={() => send("download", d.id, d.state === "paused" ? "resume" : "pause")}
                  />
                  <Icon label="Cancel" icon={X} click={() => send("download", d.id, "cancel")} />
                </>
              )}
            </div>
          ))}
        </>
      )}
    </article>
  );
}
