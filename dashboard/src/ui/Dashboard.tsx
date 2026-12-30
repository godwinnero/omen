import { useCallback, useEffect, useState } from "react";
import type { AppDetail, AppSummary, HistoryFile, HistoryVersion, PlanResult } from "../../shared/types.js";

type PlanWithToken = PlanResult & { token?: string };
type Tab = "overview" | "history";

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.error || `Request failed (${response.status})`), { status: response.status, body });
  return body as T;
}

const appUrl = (app: Pick<AppSummary, "context" | "name">) =>
  `/api/apps/${encodeURIComponent(app.context)}/${encodeURIComponent(app.name)}`;

function AppMark({ name }: { name: string }) {
  return <span className="app-glyph kubernetes-mark">
    <img src="/kubernetes.svg" alt={`${name} app`} />
  </span>;
}

function Status({ status }: { status: AppSummary["status"] }) {
  return <span className={`status status-${status}`}><i />{status}</span>;
}

function Diff({ value }: { value: string }) {
  const lines = value.split("\n");
  return <pre className="diff">{lines.map((line, index) => {
    const cls = line.startsWith("+") && !line.startsWith("+++") ? "add" :
      line.startsWith("-") && !line.startsWith("---") ? "remove" :
      line.startsWith("@@") ? "hunk" : "";
    return <span className={cls} key={index}>{line || " "}{"\n"}</span>;
  })}</pre>;
}

export function Dashboard() {
  const [theme, setTheme] = useState<"light" | "dark">(() => window.localStorage.getItem("omen-theme") === "dark" ? "dark" : "light");
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [selected, setSelected] = useState<AppSummary | null>(null);
  const [detail, setDetail] = useState<AppDetail | null>(null);
  const [plan, setPlan] = useState<PlanWithToken | null>(null);
  const [versions, setVersions] = useState<HistoryVersion[]>([]);
  const [historyFile, setHistoryFile] = useState<HistoryFile | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [modal, setModal] = useState<"apply" | "rollback" | null>(null);

  const refreshApps = useCallback(async () => {
    try { setApps(await api<AppSummary[]>("/api/apps")); }
    catch (e) { setError((e as Error).message); }
  }, []);

  useEffect(() => { void refreshApps(); }, [refreshApps]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem("omen-theme", theme);
  }, [theme]);

  const loadSelected = useCallback(async (app: AppSummary) => {
    setSelected(app);
    setTab("overview");
    setHistoryFile(null);
    setError("");
    try {
      const [nextDetail, nextVersions] = await Promise.all([
        api<AppDetail>(appUrl(app)),
        api<HistoryVersion[]>(`${appUrl(app)}/history`),
      ]);
      setDetail(nextDetail);
      setPlan(nextDetail.plan as PlanWithToken);
      setVersions(nextVersions);
    } catch (e) { setError((e as Error).message); }
  }, []);

  const getPlan = async () => {
    if (!selected) return;
    setBusy(true); setError(""); setMessage("");
    try { setPlan(await api<PlanWithToken>(`${appUrl(selected)}/plan`, { method: "POST", body: "{}" })); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  const apply = async () => {
    if (!selected || !plan?.token) return;
    if (!window.confirm(`Apply this plan to context “${selected.context}” for app “${selected.name}”?`)) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await api<PlanWithToken>(`${appUrl(selected)}/apply`, {
        method: "POST", body: JSON.stringify({ token: plan.token }),
      });
      setMessage(`Apply finished with exit code ${result.exitCode}.\n${result.output}`);
      await loadSelected(selected); await refreshApps();
    } catch (e) {
      const error = e as Error & { body?: { changed?: boolean; plan?: PlanWithToken } };
      if (error.body?.changed && error.body.plan) {
        setPlan(error.body.plan);
        setMessage("The plan changed. Review the updated diff, then confirm again.");
      } else setError(error.message);
    } finally { setBusy(false); }
  };

  const openHistory = async (version: number) => {
    if (!selected) return;
    setError(""); setTab("history");
    try { setHistoryFile(await api<HistoryFile>(`${appUrl(selected)}/history/${version}`)); }
    catch (e) { setError((e as Error).message); }
  };

  const previewRollback = async (version: number) => {
    if (!selected) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const preview = await api<PlanWithToken>(`${appUrl(selected)}/rollback/${version}`, {
        method: "POST", body: JSON.stringify({ preview: true }),
      });
      setPlan(preview); setModal("rollback");
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  const rollback = async () => {
    if (!selected || !historyFile || !plan?.token) return;
    if (!window.confirm(`Roll back app “${selected.name}” in context “${selected.context}” to version ${historyFile.version}?`)) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await api<PlanWithToken>(`${appUrl(selected)}/rollback/${historyFile.version}`, {
        method: "POST", body: JSON.stringify({ token: plan.token }),
      });
      setMessage(`Rollback finished with exit code ${result.exitCode}.\n${result.output}`);
      setModal(null); await loadSelected(selected); await refreshApps();
    } catch (e) {
      const error = e as Error & { body?: { changed?: boolean; plan?: PlanWithToken } };
      if (error.body?.changed && error.body.plan) {
        setPlan(error.body.plan);
        setMessage("The rollback plan changed. Review the updated diff, then confirm again.");
      } else setError(error.message);
    } finally { setBusy(false); }
  };

  return <div className="shell">
    <aside className="rail">
      <button className={`nav-link ${selected ? "" : "active"}`} onClick={() => setSelected(null)}>
        <span className="nav-symbol">⌂</span> Summary
      </button>
      <button className="nav-link" onClick={() => setSelected(null)}>
        <span className="nav-symbol">☷</span> All applications <span className="nav-count">{apps.length}</span>
      </button>
      <div className="rail-rule" />
      <div className="rail-label apps-label">APPLICATIONS</div>
      <div className="app-nav">
        {apps.map((item) => <button className={`nav-app ${selected?.context === item.context && selected.name === item.name ? "selected" : ""}`} key={`${item.context}/${item.name}`} onClick={() => void loadSelected(item)}>
          <AppMark name={item.name} />
          <span className="nav-app-text"><b>{item.name}</b><small>{item.context}</small></span>
          <span className={`tiny-dot tiny-${item.status}`} />
        </button>)}
        {apps.length === 0 && <p className="empty-nav">No saved apps yet</p>}
      </div>
      <div className="rail-rule" />
      <div className="rail-label">LOCAL WORKSPACE</div>
      <div className="rail-bottom"><span className="local-dot" /> Running on this machine</div>
    </aside>

    <main className="main">
      <header className="topbar">
        <div className="top-left"><a className="header-brand" href="#home" onClick={(event) => { event.preventDefault(); setSelected(null); }}><img src={theme === "light" ? "/omen-wordmark.svg" : "/omen-wordmark-dark.svg"} alt="Omen" /></a><div className="crumb"><strong>Omen</strong><b>/</b><strong>{selected ? selected.name : "Applications"}</strong></div></div>
        <div className="top-actions"><button className="search-box" onClick={() => document.querySelector<HTMLInputElement>("#app-search")?.focus()}><span aria-hidden="true">⌕</span><input id="app-search" aria-label="Search apps" placeholder="Find an app…" readOnly /><kbd>/</kbd></button><button className="icon-button" aria-label="Refresh" title="Refresh" onClick={() => { void refreshApps(); if (selected) void loadSelected(selected); }}>↻</button><button className="icon-button theme-button" aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`} title={`Switch to ${theme === "light" ? "dark" : "light"} mode`} onClick={() => setTheme(theme === "light" ? "dark" : "light")}>{theme === "light" ? "Dark" : "Light"}</button></div>
      </header>
      <nav className="repo-nav" aria-label="Dashboard navigation"><button className={!selected ? "active" : ""} onClick={() => setSelected(null)}><span>▦</span> Applications</button><button disabled={!selected} className={selected && tab === "overview" ? "active" : ""} onClick={() => setTab("overview")}><span>⌁</span> Plan</button><button disabled={!selected} className={selected && tab === "history" ? "active" : ""} onClick={() => setTab("history")}><span>◷</span> History</button></nav>

      {!selected ? <section className="page">
        <div className="page-heading"><div><div className="eyebrow">LOCAL STATE</div><h1>Applications</h1></div><span className="section-meta">{apps.length} tracked</span></div>
        {error && <div className="alert error">{error}</div>}
        {apps.length ? <div className="table-wrap"><table className="apps-table"><thead><tr><th>Application</th><th>Context</th><th>Status</th><th>Resources</th><th>Source</th></tr></thead><tbody>{apps.map((item) => <tr key={`${item.context}/${item.name}`} onClick={() => void loadSelected(item)} tabIndex={0} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void loadSelected(item); } }}><td><button className="app-name" onClick={() => void loadSelected(item)}><AppMark name={item.name} />{item.name}</button></td><td className="mono">{item.context}</td><td><Status status={item.status} /></td><td>{item.resourceCount}</td><td className="mono source-cell">{item.source}</td></tr>)}</tbody></table></div> : <div className="empty-state"><h3>No applications tracked</h3><p>Apply a config with Omen to create its local state folder. Apps appear here once Omen has saved a source.</p><code>omen --context kind-omen --name my-app apply ./app.nero</code></div>}
      </section> : <section className="page detail-page">
        <div className="detail-title"><div><div className="eyebrow">APPLICATION / {selected.context.toUpperCase()}</div><h1>{selected.name}<span className="accent">.</span></h1><p className="subtitle source-path">{selected.source}</p></div><div className="title-buttons"><button className="button quiet" onClick={() => void loadSelected(selected)}>Refresh</button><button className="button primary" disabled={busy || !plan?.token || plan.status !== "changes"} onClick={() => void apply()}><span>↗</span> Apply changes</button></div></div>
        <div className="detail-stats"><div><span>CONTEXT</span><b><i className="local-dot" />{selected.context}</b></div><div><span>TRACKED RESOURCES</span><b>{detail?.resources.length ?? selected.resourceCount}</b></div><div><span>PLAN STATUS</span>{plan && <Status status={plan.status} />}</div></div>
        <div className="tabs"><button className={tab === "overview" ? "tab active" : "tab"} onClick={() => setTab("overview")}>Plan overview</button><button className={tab === "history" ? "tab active" : "tab"} onClick={() => { setTab("history"); setHistoryFile(null); }}>History <span>{versions.length}</span></button></div>
        {error && <div className="alert error">{error}</div>}
        {message && <pre className="alert result">{message}</pre>}
        {tab === "overview" ? <div className="detail-columns"><div className="panel plan-panel"><div className="panel-head"><div><div className="eyebrow">LIVE STATE COMPARISON</div><h2>Proposed changes</h2></div><button className="button quiet small" disabled={busy} onClick={() => void getPlan()}>↻ Re-plan</button></div><p className="panel-copy">Omen compares your config to the live cluster and the resources it last tracked.</p><div className="diff-head"><span><i className="legend add-legend" />Added or updated</span><span><i className="legend remove-legend" />Removed</span>{plan && <code>EXIT {plan.exitCode}</code>}</div>{plan ? <Diff value={plan.output || (plan.status === "clean" ? "No changes found.\n" : "No diff output.\n")} /> : <div className="loading">Loading plan…</div>}</div>
          <div className="panel resources-panel"><div className="panel-head"><div><div className="eyebrow">STATE INVENTORY</div><h2>Tracked resources</h2></div><span className="resource-count">{detail?.resources.length ?? 0}</span></div><p className="panel-copy">Resources saved in this app’s Omen state.</p><div className="resource-list">{detail?.resources.map((resource) => { const [kind, name, namespace] = resource.split(" "); return <div className="resource-row" key={resource}><span className="resource-icon">◇</span><div><b>{name}</b><small>{kind} · {namespace}</small></div><span className="resource-live">TRACKED</span></div>; })}{detail && !detail.resources.length && <p className="empty-inline">No resources are tracked yet.</p>}</div><div className="source-box"><span>CONFIG SOURCE</span><code>{selected.source}</code></div></div></div> : <div className="history-layout"><div className="panel history-list"><div className="panel-head"><div><div className="eyebrow">SAVED CONFIGURATIONS</div><h2>Deployment history</h2></div></div><p className="panel-copy">Versions are created when the applied YAML changes.</p>{versions.length ? versions.slice().reverse().map((item) => <button className={`history-row ${historyFile?.version === item.version ? "chosen" : ""}`} key={item.version} onClick={() => void openHistory(item.version)}><span className="version-badge">v{String(item.version).padStart(2, "0")}</span><span className="version-text"><b>Version {item.version}</b><small>{new Date(item.modifiedAt).toLocaleString()}</small></span><span className="arrow">↗</span></button>) : <p className="empty-inline">No history versions have been saved.</p>}</div><div className="panel yaml-panel"><div className="panel-head"><div><div className="eyebrow">VERSION CONTENT</div><h2>{historyFile ? `Version ${historyFile.version}` : "Select a version"}</h2></div>{historyFile && <button className="button primary small" disabled={busy} onClick={() => void previewRollback(historyFile.version)}>↶ Roll back</button>}</div><p className="panel-copy">{historyFile ? `Saved ${new Date(historyFile.modifiedAt).toLocaleString()}` : "Choose a saved version to inspect its rendered YAML."}</p>{historyFile ? <pre className="yaml-view">{historyFile.yaml || "(empty YAML)"}</pre> : <div className="yaml-placeholder">YAML preview</div>}</div></div>}
      </section>}
      <footer className="footer"><span>OMEN DASHBOARD <b>·</b> LOCAL SESSION</span><span>STATE ROOT <code>{"$OMEN_HOME || ~/.omen"}</code></span></footer>
    </main>

    {modal === "rollback" && historyFile && <div className="modal-backdrop" role="presentation"><section className="confirm-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div className="modal-icon">↶</div><div className="eyebrow">ROLLBACK PREVIEW · {selected?.context.toUpperCase()}</div><h2 id="modal-title">Restore version {historyFile.version}?</h2><p>This will reconcile the live cluster in <b>{selected?.context}</b> with the selected saved YAML.</p><div className="modal-diff"><Diff value={plan?.output || "No diff output.\n"} /></div>{error && <div className="alert error">{error}</div>}{message && <p className="changed-note">{message}</p>}<div className="modal-actions"><button className="button quiet" disabled={busy} onClick={() => { setModal(null); setPlan(null); }}>Cancel</button><button className="button primary" disabled={busy || !plan?.token || plan.exitCode !== 1} onClick={() => void rollback()}>{busy ? "Working…" : `Confirm rollback to ${selected?.context}`}</button></div></section></div>}
  </div>;
}
