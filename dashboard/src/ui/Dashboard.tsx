import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Box, ChevronDown, ChevronRight, List, Moon, RotateCcw, Search, Sun } from "lucide-react";
import type { AppDetail, AppSummary, HistoryFile, HistoryVersion, PlanResult } from "../../shared/types.js";

type PlanWithToken = PlanResult & { token?: string };
type Tab = "overview" | "history" | "config";
type ErrorEntry = { id: number; at: Date; source: string; message: string; appKey?: string };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const method = init?.method ?? "GET";
  const canTimeOut = method === "GET" || url.endsWith("/plan") || (url.includes("/rollback/") && String(init?.body).includes('"preview":true'));
  const response = await fetch(url, {
    ...init,
    signal: init?.signal ?? (canTimeOut ? AbortSignal.timeout(30_000) : undefined),
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const details = body.error || (body.output ? `Command failed (exit ${body.exitCode ?? "unknown"}):\n${body.output}` : `Request failed (${response.status})`);
    throw Object.assign(new Error(details), { status: response.status, body });
  }
  return body as T;
}

const appUrl = (app: Pick<AppSummary, "context" | "name">) =>
  `/api/apps/${encodeURIComponent(app.context)}/${encodeURIComponent(app.name)}`;
const appErrorKey = (app: Pick<AppSummary, "context" | "name">) => JSON.stringify([app.context, app.name]);

const canEditSource = (app: AppSummary) => app.configEditable ?? /\.(?:nero|ya?ml)$/i.test(app.source);

function actionableError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/Failed to fetch|NetworkError/i.test(message)) return "Dashboard API is unreachable. Start the dashboard with `cd dashboard && npm run dev`.";
  if (/timed out|timeout|ETIMEDOUT|TimeoutError/i.test(message)) return "The request timed out. Check that the Kubernetes context is reachable, then try again.";
  if (/invalid.*ya?ml|yaml.*invalid|parsing.*ya?ml/i.test(message)) return `${message} Check the YAML syntax and indentation in the config editor.`;
  if (/context .*not found|no context exists|context.*does not exist/i.test(message)) return `${message} Check the context name with kubectl config get-contexts.`;
  return message;
}

function RefreshStatus({ lastRefresh, error }: { lastRefresh: Date | null; error: string }) {
  const text = error ? "Refresh failed" : lastRefresh ? `Updated ${lastRefresh.toLocaleTimeString()}` : "Connecting…";
  return <span className={`refresh-status${error ? " refresh-error" : ""}`} role="status" aria-live="polite" title={error || (lastRefresh ? `Last successful refresh: ${lastRefresh.toLocaleString()}` : "Waiting for the dashboard API")}>{text}</span>;
}

function AppMark({ name }: { name: string }) {
  return <span className="app-glyph kubernetes-mark">
    <img src="/kubernetes.svg" alt={`${name} app`} />
  </span>;
}

function Status({ status }: { status: AppSummary["status"] }) {
  return <span className={`status status-${status}`}><i aria-hidden="true" />{status}</span>;
}

function CustomDropdown({ label, value, options, placeholder, onChange }: {
  label: string; value: string; options: string[]; placeholder?: string; onChange: (value: string) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(Math.max(0, options.indexOf(value)));
  const buttonRef = useRef<HTMLButtonElement>(null);
  const select = (index: number) => {
    const option = options[index];
    if (option !== undefined) onChange(option);
    setOpen(false);
  };
  return <div className="custom-dropdown">
    <button ref={buttonRef} id={`${id}-button`} type="button" className="dropdown-trigger" role="combobox" aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={`${id}-listbox`} aria-activedescendant={open ? `${id}-option-${active}` : undefined} onClick={() => { setActive(Math.max(0, options.indexOf(value))); setOpen((current) => !current); }} onKeyDown={(event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!open) { setOpen(true); setActive(Math.max(0, options.indexOf(value))); }
        else setActive((current) => (current + (event.key === "ArrowDown" ? 1 : options.length - 1)) % Math.max(1, options.length));
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (open) select(active); else { setOpen(true); setActive(Math.max(0, options.indexOf(value))); }
      } else if (event.key === "Escape" && open) { event.preventDefault(); setOpen(false); }
      else if (event.key === "Home" && open) { event.preventDefault(); setActive(0); }
      else if (event.key === "End" && open) { event.preventDefault(); setActive(options.length - 1); }
    }}>
      <span className={value ? "" : "dropdown-placeholder"}>{value || placeholder || "Select an option"}</span><ChevronDown aria-hidden="true" />
    </button>
    {open && <div id={`${id}-listbox`} className="dropdown-menu" role="listbox" aria-label={label}>{options.map((option, index) => <div id={`${id}-option-${index}`} key={option} role="option" aria-selected={option === value} className={`dropdown-option${index === active ? " active" : ""}`} onMouseEnter={() => setActive(index)} onMouseDown={(event) => event.preventDefault()} onClick={() => select(index)}>{option}</div>)}</div>}
  </div>;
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
  const [authReady, setAuthReady] = useState(false);
  const [authEnabled, setAuthEnabled] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [contexts, setContexts] = useState<string[]>([]);
  const [addAppOpen, setAddAppOpen] = useState(false);
  const [newSource, setNewSource] = useState("");
  const [newName, setNewName] = useState("");
  const [newContext, setNewContext] = useState("");
  const [newEnvironment, setNewEnvironment] = useState("dev");
  const [registering, setRegistering] = useState(false);
  const [errorLog, setErrorLog] = useState<ErrorEntry[]>([]);
  const errorEntryId = useRef(0);
  const loggedPlanError = useRef("");
  const [theme, setTheme] = useState<"light" | "dark">(() => window.localStorage.getItem("omen-theme") === "dark" ? "dark" : "light");
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [selected, setSelected] = useState<AppSummary | null>(null);
  const [detail, setDetail] = useState<AppDetail | null>(null);
  const [plan, setPlan] = useState<PlanWithToken | null>(null);
  const [versions, setVersions] = useState<HistoryVersion[]>([]);
  const [historyFile, setHistoryFile] = useState<HistoryFile | null>(null);
  const [removeAppOpen, setRemoveAppOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("overview");
  const [searchQuery, setSearchQuery] = useState("");
  const [configText, setConfigText] = useState("");
  const [savedConfigText, setSavedConfigText] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const modalRef = useRef<HTMLElement>(null);
  const selectionRequest = useRef(0);
  const appsRefresh = useRef<Promise<void> | null>(null);
  const [busy, setBusy] = useState(false);
  const [removingApp, setRemovingApp] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);
  const [modal, setModal] = useState<"apply" | "rollback" | null>(null);

  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const removalDescription = `This removes Omen's local state and saved history. It leaves the source config and Kubernetes resources untouched.${configText !== savedConfigText ? " Unsaved editor changes will be discarded." : ""}`;
  const visibleApps = normalizedQuery ? apps.filter((item) =>
    [item.name, item.context, item.source, item.status].some((value) => value.toLocaleLowerCase().includes(normalizedQuery)),
  ) : apps;

  const refreshApps = useCallback(() => {
    if (appsRefresh.current) return appsRefresh.current;
    const request = api<AppSummary[]>("/api/apps")
      .then((nextApps) => {
        setApps(nextApps);
        setLastRefresh(new Date());
        setRefreshError("");
      })
      .catch((e) => {
        setRefreshError(actionableError(e));
      });
    appsRefresh.current = request;
    void request.finally(() => { if (appsRefresh.current === request) appsRefresh.current = null; });
    return request;
  }, []);

  useEffect(() => {
    void fetch("/api/session").then((response) => response.json()).then((session: { enabled: boolean; authenticated: boolean }) => {
      setAuthEnabled(session.enabled);
      setAuthenticated(session.authenticated);
      setAuthReady(true);
    }).catch((err) => { setAuthError(actionableError(err)); setAuthReady(true); });
  }, []);
  useEffect(() => { if (authReady && authenticated) void refreshApps(); }, [authReady, authenticated, refreshApps]);
  useEffect(() => {
    if (!authReady || !authenticated) return;
    void api<string[]>("/api/contexts").then((items) => {
      setContexts(items);
      // Keep the target explicit: kubeconfig's first context may be a local kind cluster.
    }).catch((err) => setError(actionableError(err)));
  }, [authReady, authenticated]);
  useEffect(() => {
    if (!authError) return;
    setErrorLog((entries) => [...entries, { id: ++errorEntryId.current, at: new Date(), source: "Authentication", message: authError }].slice(-20));
  }, [authError]);
  useEffect(() => {
    if (!refreshError) return;
    setErrorLog((entries) => [...entries, { id: ++errorEntryId.current, at: new Date(), source: "Background refresh", message: refreshError }].slice(-20));
  }, [refreshError]);
  useEffect(() => {
    if (!error) return;
    setErrorLog((entries) => [...entries, {
      id: ++errorEntryId.current,
      at: new Date(),
      source: selected ? `${selected.context}/${selected.name}` : "Dashboard",
      message: error,
      appKey: selected ? appErrorKey(selected) : undefined,
    }].slice(-20));
  }, [error, selected]);
  useEffect(() => {
    if (!plan || plan.status !== "error" || !selected) { loggedPlanError.current = ""; return; }
    const key = `${selected.context}/${selected.name}:${plan.exitCode}:${plan.output}`;
    if (key === loggedPlanError.current) return;
    loggedPlanError.current = key;
    setErrorLog((entries) => [...entries, {
      id: ++errorEntryId.current,
      at: new Date(),
      source: `Plan · ${selected.context}/${selected.name} · exit ${plan.exitCode ?? "unknown"}`,
      message: plan.output.trim() || "The plan failed without command output.",
      appKey: appErrorKey(selected),
    }].slice(-20));
  }, [plan, selected]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem("omen-theme", theme);
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (themeColor) themeColor.content = theme === "dark" ? "#0d1117" : "#ffffff";
  }, [theme]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      const isTyping = target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey && !isTyping) {
        event.preventDefault();
        searchRef.current?.focus();
      } else if (event.key === "Escape" && document.activeElement === searchRef.current) {
        setSearchQuery("");
        searchRef.current?.blur();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!modal && !removeAppOpen) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = modalRef.current;
    const focusable = () => dialog?.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])') ?? [];
    focusable()[0]?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy && !removingApp) { setModal(null); setRemoveAppOpen(false); return; }
      if (event.key !== "Tab") return;
      const items = [...focusable()];
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => { document.removeEventListener("keydown", onKeyDown); previous?.focus(); };
  }, [busy, modal, removeAppOpen, removingApp]);

  const loadSelected = useCallback(async (app: AppSummary) => {
    if (configText !== savedConfigText &&
        !window.confirm("Discard the unsaved config edits before switching apps?")) return;
    const requestId = ++selectionRequest.current;
    setSelected(app);
    setTab("overview");
    setHistoryFile(null);
    setDetail(null);
    setPlan(null);
    setVersions([]);
    setConfigText("");
    setSavedConfigText("");
    setSavingConfig(false);
    setError("");
    try {
      const [nextDetail, nextVersions] = await Promise.all([
        api<AppDetail>(appUrl(app)),
        api<HistoryVersion[]>(`${appUrl(app)}/history`),
      ]);
      if (requestId !== selectionRequest.current) return;
      setDetail(nextDetail);
      setPlan(nextDetail.plan as PlanWithToken);
      setVersions(nextVersions);
      if (canEditSource(app)) {
        try {
          const config = await api<{ content: string }>(`${appUrl(app)}/config`);
          if (requestId !== selectionRequest.current) return;
          setConfigText(config.content);
          setSavedConfigText(config.content);
        } catch (e) {
          if (requestId === selectionRequest.current) setError(`Could not load config: ${actionableError(e)}`);
        }
      }
    } catch (e) {
      if (requestId === selectionRequest.current) setError(actionableError(e));
    }
  }, [configText, savedConfigText]);

  const showApplications = () => {
    if (configText !== savedConfigText && !window.confirm("Discard the unsaved config edits and return to applications?")) return;
    selectionRequest.current++;
    setSelected(null);
    setDetail(null);
    setPlan(null);
    setHistoryFile(null);
    setConfigText("");
    setSavedConfigText("");
    setTab("overview");
  };

  const saveConfig = async () => {
    if (!selected || configText === savedConfigText) return;
    const app = selected;
    const requestId = selectionRequest.current;
    setSavingConfig(true); setError(""); setMessage("");
    try {
      const result = await api<{ content: string }>(`${appUrl(app)}/config`, {
        method: "PUT", body: JSON.stringify({ content: configText, expectedContent: savedConfigText }),
      });
      if (requestId !== selectionRequest.current) return;
      setConfigText(result.content);
      setSavedConfigText(result.content);
      setPlan(null);
      setMessage("Config saved. Re-plan to review changes before applying.");
    } catch (e) { if (requestId === selectionRequest.current) setError(actionableError(e)); }
    finally { if (requestId === selectionRequest.current) setSavingConfig(false); }
  };

  const addApp = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setRegistering(true); setError("");
    try {
      const environment = newSource.trim().toLowerCase().endsWith(".nero") ? newEnvironment : "";
      const entry = await api<AppSummary>("/api/apps", { method: "POST", body: JSON.stringify({ source: newSource, name: newName, context: newContext, environment }) });
      setAddAppOpen(false);
      setNewSource(""); setNewName("");
      await refreshApps();
      await loadSelected(entry);
    } catch (err) { setError(actionableError(err)); }
    finally { setRegistering(false); }
  };

  const refreshSelected = useCallback(async (app: AppSummary) => {
    const requestId = selectionRequest.current;
    try {
      const [nextDetail, nextVersions] = await Promise.all([
        api<AppDetail>(appUrl(app)),
        api<HistoryVersion[]>(`${appUrl(app)}/history`),
      ]);
      if (requestId !== selectionRequest.current) return;
      setDetail(nextDetail);
      setPlan(nextDetail.plan as PlanWithToken);
      setVersions(nextVersions);
    } catch (e) { if (requestId === selectionRequest.current) setError(actionableError(e)); }
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (busy || modal || removeAppOpen) return;
      void (async () => {
        await refreshApps();
        if (selected) await refreshSelected(selected);
      })();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [busy, modal, refreshApps, refreshSelected, removeAppOpen, selected]);

  const getPlan = async () => {
    if (!selected) return;
    const app = selected;
    const requestId = selectionRequest.current;
    setBusy(true); setError(""); setMessage("");
    try {
      const nextPlan = await api<PlanWithToken>(`${appUrl(app)}/plan`, { method: "POST", body: "{}" });
      if (requestId === selectionRequest.current) setPlan(nextPlan);
    }
    catch (e) { if (requestId === selectionRequest.current) setError(actionableError(e)); }
    finally { setBusy(false); }
  };

  const apply = async () => {
    if (!selected || !plan?.token) return;
    const app = selected;
    const requestId = selectionRequest.current;
    const token = plan.token;
    if (!window.confirm(`Apply this plan to context “${app.context}” for app “${app.name}”?`)) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await api<PlanWithToken>(`${appUrl(app)}/apply`, {
        method: "POST", body: JSON.stringify({ token }),
      });
      if (requestId === selectionRequest.current) {
        setMessage(`Apply finished with exit code ${result.exitCode}.\n${result.output}`);
        await loadSelected(app);
      }
      await refreshApps();
    } catch (e) {
      const error = e as Error & { body?: { changed?: boolean; plan?: PlanWithToken } };
      if (requestId === selectionRequest.current && error.body?.changed && error.body.plan) {
        setPlan(error.body.plan);
        setMessage("The plan changed. Review the updated diff, then confirm again.");
      } else if (requestId === selectionRequest.current) setError(actionableError(error));
    } finally { setBusy(false); }
  };

  const removeSelectedApp = async () => {
    if (!selected || removingApp) return;
    const app = selected;
    const requestId = selectionRequest.current;
    if (!removeAppOpen) return;
    setRemovingApp(true); setError(""); setMessage("");
    try {
      await api<void>(appUrl(app), { method: "DELETE" });
      setApps((current) => current.filter((item) => item.context !== app.context || item.name !== app.name));
      const removedAppKey = appErrorKey(app);
      setErrorLog((entries) => entries.filter((entry) => entry.appKey !== removedAppKey));
      setRemoveAppOpen(false);
      if (requestId === selectionRequest.current) {
        selectionRequest.current++;
        setSelected(null); setDetail(null); setPlan(null); setVersions([]); setHistoryFile(null);
        setConfigText(""); setSavedConfigText(""); setTab("overview");
      }
    } catch (e) {
      if (requestId === selectionRequest.current) setError(actionableError(e));
    } finally { setRemovingApp(false); }
  };

  const openHistory = async (version: number) => {
    if (!selected) return;
    const app = selected;
    const requestId = selectionRequest.current;
    setError(""); setTab("history");
    try {
      const file = await api<HistoryFile>(`${appUrl(app)}/history/${version}`);
      if (requestId === selectionRequest.current) setHistoryFile(file);
    }
    catch (e) { if (requestId === selectionRequest.current) setError(actionableError(e)); }
  };

  const previewRollback = async (version: number) => {
    if (!selected) return;
    const app = selected;
    const requestId = selectionRequest.current;
    setBusy(true); setError(""); setMessage("");
    try {
      const preview = await api<PlanWithToken>(`${appUrl(app)}/rollback/${version}`, {
        method: "POST", body: JSON.stringify({ preview: true }),
      });
      if (requestId === selectionRequest.current) { setPlan(preview); setModal("rollback"); }
    } catch (e) { if (requestId === selectionRequest.current) setError(actionableError(e)); }
    finally { setBusy(false); }
  };

  const rollback = async () => {
    if (!selected || !historyFile || !plan?.token) return;
    const app = selected;
    const version = historyFile.version;
    const token = plan.token;
    const requestId = selectionRequest.current;
    if (!window.confirm(`Roll back app “${app.name}” in context “${app.context}” to version ${version}?`)) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await api<PlanWithToken>(`${appUrl(app)}/rollback/${version}`, {
        method: "POST", body: JSON.stringify({ token }),
      });
      if (requestId === selectionRequest.current) {
        setMessage(`Rollback finished with exit code ${result.exitCode}.\n${result.output}`);
        setModal(null); await loadSelected(app);
      }
      await refreshApps();
    } catch (e) {
      const error = e as Error & { body?: { changed?: boolean; plan?: PlanWithToken } };
      if (requestId === selectionRequest.current && error.body?.changed && error.body.plan) {
        setPlan(error.body.plan);
        setMessage("The rollback plan changed. Review the updated diff, then confirm again.");
      } else if (requestId === selectionRequest.current) setError(actionableError(error));
    } finally { setBusy(false); }
  };

  async function signIn(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthBusy(true);
    setAuthError("");
    try {
      const response = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "Sign in failed");
      setPassword("");
      setAuthenticated(true);
    } catch (err) { setAuthError(err instanceof Error ? err.message : "Sign in failed"); }
    finally { setAuthBusy(false); }
  }

  async function signOut() {
    await fetch("/api/logout", { method: "POST" }).catch(() => undefined);
    setAuthenticated(false);
    setApps([]);
    setSelected(null);
  }

  if (!authReady) return <main className="auth-screen"><p>Connecting to Omen…</p></main>;
  if (authError && !authEnabled) return <main className="auth-screen"><div className="auth-panel"><h1>Omen dashboard unavailable</h1><div key={authError} className="alert error" role="alert">{authError}</div></div></main>;
  if (authEnabled && !authenticated) return <main className="auth-screen"><form className="auth-panel" onSubmit={(event) => void signIn(event)}><img src={theme === "light" ? "/omen-wordmark.svg" : "/omen-wordmark-dark.svg"} alt="Omen" /><h1>Sign in</h1><p>Enter the dashboard password configured by the machine owner.</p><label htmlFor="dashboard-password">Password</label><input id="dashboard-password" type="password" autoComplete="current-password" autoFocus required value={password} onChange={(event) => setPassword(event.target.value)} />{authError && <div key={authError} className="alert error" role="alert">{authError}</div>}<button className="button primary" disabled={authBusy}>{authBusy ? "Signing in…" : "Sign in"}</button></form></main>;

  return <div className="shell">
    <aside className="rail">
      <button className={`nav-link ${selected ? "" : "active"}`} aria-current={!selected ? "page" : undefined} onClick={showApplications}>
        <span className="nav-symbol"><List aria-hidden="true" /></span> All applications <span className="nav-count">{apps.length}</span>
      </button>
      <div className="rail-rule" />
      <div className="rail-label apps-label">APPLICATIONS</div>
      <div className="app-nav">
        {visibleApps.map((item) => <button className={`nav-app ${selected?.context === item.context && selected.name === item.name ? "selected" : ""}`} key={`${item.context}/${item.name}`} onClick={() => void loadSelected(item)}>
          <AppMark name={item.name} />
          <span className="nav-app-text"><b>{item.name}</b><small>{item.context}</small></span>
          <span className={`tiny-dot tiny-${item.status}`} />
        </button>)}
        {apps.length === 0 ? <p className="empty-nav">No saved apps yet</p> : visibleApps.length === 0 ? <p className="empty-nav">No matching apps</p> : null}
      </div>
      <div className="rail-workspace"><div className="rail-rule" /><div className="rail-label">LOCAL WORKSPACE</div><div className="rail-bottom"><span className="local-dot" /> Running on this machine</div></div>
    </aside>

    <main className="main">
      <header className="topbar">
        <div className="top-left"><a className="header-brand" href="#home" onClick={(event) => { event.preventDefault(); showApplications(); }}><img src={theme === "light" ? "/omen-wordmark.svg" : "/omen-wordmark-dark.svg"} alt="Omen" /></a><div className="crumb"><strong>{selected ? selected.name : "Applications"}</strong></div></div>
        <div className="top-actions"><label className="search-box"><Search aria-hidden="true" /><input ref={searchRef} id="app-search" aria-label="Filter applications" placeholder="Filter applications…" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} /><kbd>/</kbd></label><button className="button quiet small" onClick={() => { setNewContext(""); setAddAppOpen(true); }}>Add app</button>{authEnabled && <button className="button quiet small" onClick={() => void signOut()}>Sign out</button>}<button className="icon-button theme-button" aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`} title={`Switch to ${theme === "light" ? "dark" : "light"} mode`} onClick={() => setTheme(theme === "light" ? "dark" : "light")}>{theme === "light" ? <Moon aria-hidden="true" /> : <Sun aria-hidden="true" />}</button></div>
      </header>
      {!selected ? <section className="page">
        <div className="page-heading"><div><div className="eyebrow">LOCAL STATE</div><h1>Applications</h1></div><div className="heading-meta"><RefreshStatus lastRefresh={lastRefresh} error={refreshError} /><span className="section-meta">{apps.length} tracked</span></div></div>
        {refreshError && <div key={refreshError} className="alert error" role="alert">{refreshError}</div>}
        {error && <div key={error} className="alert error" role="alert">{actionableError(error)}</div>}
        {apps.length ? <div className="table-wrap"><table className="apps-table"><thead><tr><th>Application</th><th>Context</th><th>Status</th><th>Resources</th><th>Source</th></tr></thead><tbody>{visibleApps.map((item) => <tr key={`${item.context}/${item.name}`} onClick={() => void loadSelected(item)} tabIndex={0} onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); void loadSelected(item); } }}><td><button className="app-name" onClick={(event) => { event.stopPropagation(); void loadSelected(item); }}><AppMark name={item.name} />{item.name}</button></td><td className="mono">{item.context}</td><td><Status status={item.status} /></td><td>{item.resourceCount}</td><td className="mono source-cell">{item.source}</td></tr>)}{visibleApps.length === 0 && <tr><td colSpan={5} className="empty-inline">No applications match “{searchQuery}”.</td></tr>}</tbody></table></div> : <div className="empty-state"><h3>No applications tracked</h3><p>Apply a config with Omen to create its local state folder. Apps appear here once Omen has saved a source.</p><code>omen --context kind-omen --name my-app apply ./app.nero</code></div>}
      </section> : <section className="page detail-page">
        <div className="detail-title"><div><div className="eyebrow">APPLICATION / {selected.context.toUpperCase()}</div><h1>{selected.name}<span className="accent">.</span></h1><p className="subtitle source-path">{selected.source}</p></div><div className="title-buttons"><button className="button danger small" disabled={busy || removingApp} onClick={() => { setError(""); setRemoveAppOpen(true); }}>Remove app</button><button className="button primary" disabled={busy || removingApp || !plan?.token || plan.status !== "changes" || configText !== savedConfigText} onClick={() => void apply()}>Apply changes</button></div></div>
        <div className="detail-stats"><div><span>CONTEXT</span><b><i className="local-dot" />{selected.context}</b></div><div><span>TRACKED RESOURCES</span><b>{detail?.resources.length ?? selected.resourceCount}</b></div><div><span>PLAN STATUS</span>{plan && <Status status={plan.status} />}</div></div>
        <div className="tabs" role="tablist" aria-label="Application details" onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const order: Tab[] = selected && canEditSource(selected) ? ["overview", "config", "history"] : ["overview", "history"];
          const current = order.indexOf(tab);
          const next = event.key === "Home" ? 0 : event.key === "End" ? order.length - 1 : (current + (event.key === "ArrowRight" ? 1 : order.length - 1)) % order.length;
          setTab(order[next]);
          document.getElementById(`tab-${order[next]}`)?.focus();
          if (order[next] === "history") setHistoryFile(null);
        }}>
          <button id="tab-overview" role="tab" aria-selected={tab === "overview"} aria-controls="panel-overview" tabIndex={tab === "overview" ? 0 : -1} className={tab === "overview" ? "tab active" : "tab"} onClick={() => setTab("overview")}>Plan overview</button>
          {canEditSource(selected) && <button id="tab-config" role="tab" aria-selected={tab === "config"} aria-controls="panel-config" tabIndex={tab === "config" ? 0 : -1} className={tab === "config" ? "tab active" : "tab"} onClick={() => setTab("config")}>Config</button>}
          <button id="tab-history" role="tab" aria-selected={tab === "history"} aria-controls="panel-history" tabIndex={tab === "history" ? 0 : -1} className={tab === "history" ? "tab active" : "tab"} onClick={() => { setTab("history"); setHistoryFile(null); }}>History <span>{versions.length}</span></button>
        </div>
        {error && <div key={error} className="alert error" role="alert">{actionableError(error)}</div>}
        {message && <pre className="alert result">{message}</pre>}
        {tab === "config" ? <div className="panel config-panel" id="panel-config" role="tabpanel" aria-labelledby="tab-config" tabIndex={0}><div className="panel-head"><div><div className="eyebrow">SOURCE CONFIGURATION</div><h2>Edit {selected.name}</h2></div><div className="config-actions"><span className="config-state" aria-live="polite">{configText === savedConfigText ? "Saved" : "Unsaved edits"}</span><button className="button primary small" disabled={savingConfig || configText === savedConfigText} onClick={() => void saveConfig()}>{savingConfig ? "Saving…" : "Save config"}</button></div></div><p className="panel-copy">Edits are saved to <code className="mono">{selected.source}</code>. Re-plan to inspect the cluster changes before applying.</p><textarea className="config-editor" aria-label="Application configuration" disabled={savingConfig} spellCheck={false} value={configText} onChange={(event) => setConfigText(event.target.value)} /></div> : tab === "overview" ? <div className="detail-columns" id="panel-overview" role="tabpanel" aria-labelledby="tab-overview" tabIndex={0}><div className="panel plan-panel"><div className="panel-head"><div><div className="eyebrow">LIVE STATE COMPARISON</div><h2>Proposed changes</h2></div><button className="button quiet small" disabled={busy || configText !== savedConfigText} onClick={() => void getPlan()}>Re-plan</button></div><p className="panel-copy">Omen compares your config to the live cluster and the resources it last tracked.</p>{plan?.status === "error" ? <section className="plan-failure" role="alert"><div><b>Plan failed</b><span>Exit code {plan.exitCode ?? "unknown"}</span></div><pre>{plan.output.trim() || "The plan failed without command output."}</pre><p>Review the command output, fix the reported issue, then run Re-plan.</p></section> : <><div className="diff-head"><span><i className="legend add-legend" />Added or updated</span><span><i className="legend remove-legend" />Removed</span>{plan && <code>EXIT {plan.exitCode}</code>}</div>{plan ? <Diff value={plan.output || (plan.status === "clean" ? "No changes found.\n" : "No diff output.\n")} /> : <div className="loading">Loading plan…</div>}</>}</div>
          <div className="panel resources-panel"><div className="panel-head"><div><div className="eyebrow">STATE INVENTORY</div><h2>Tracked resources</h2></div><span className="resource-count">{detail?.resources.length ?? 0}</span></div><p className="panel-copy">Resources saved in this app’s Omen state.</p><div className="resource-list">{detail?.resources.map((resource) => { const [kind, name, namespace] = resource.split(" "); return <div className="resource-row" key={resource}><span className="resource-icon"><Box aria-hidden="true" /></span><div><b>{name}</b><small>{kind} · {namespace}</small></div><span className="resource-live">TRACKED</span></div>; })}{detail && !detail.resources.length && <p className="empty-inline">No resources are tracked yet.</p>}</div><div className="source-box"><span>CONFIG SOURCE</span><code>{selected.source}</code></div></div></div> : <div className="history-layout" id="panel-history" role="tabpanel" aria-labelledby="tab-history" tabIndex={0}><div className="panel history-list"><div className="panel-head"><div><div className="eyebrow">SAVED CONFIGURATIONS</div><h2>Deployment history</h2></div></div><p className="panel-copy">Versions are created when the applied YAML changes.</p>{versions.length ? versions.slice().reverse().map((item) => <button className={`history-row ${historyFile?.version === item.version ? "chosen" : ""}`} key={item.version} onClick={() => void openHistory(item.version)}><span className="version-badge">v{String(item.version).padStart(2, "0")}</span><span className="version-text"><b>Version {item.version}</b><small>{new Date(item.modifiedAt).toLocaleString()}</small></span><ChevronRight className="arrow" aria-hidden="true" /></button>) : <p className="empty-inline">No history versions have been saved.</p>}</div><div className="panel yaml-panel"><div className="panel-head"><div><div className="eyebrow">VERSION CONTENT</div><h2>{historyFile ? `Version ${historyFile.version}` : "Select a version"}</h2></div>{historyFile && <button className="button primary small" disabled={busy} onClick={() => void previewRollback(historyFile.version)}>Roll back</button>}</div><p className="panel-copy">{historyFile ? `Saved ${new Date(historyFile.modifiedAt).toLocaleString()}` : "Choose a saved version to inspect its rendered YAML."}</p>{historyFile ? <pre className="yaml-view">{historyFile.yaml || "(empty YAML)"}</pre> : <div className="yaml-placeholder">YAML preview</div>}</div></div>}
      </section>}
      <footer className="footer"><span>OMEN DASHBOARD <b>·</b> LOCAL SESSION</span><span>STATE ROOT <code>{"$OMEN_HOME || ~/.omen"}</code></span></footer>
    </main>
    {errorLog.length > 0 && <details className="error-log"><summary>Error log <span>{errorLog.length}</span></summary><div className="error-log-head"><strong>Recent errors</strong><button className="button quiet small" onClick={() => setErrorLog([])}>Clear</button></div><ol>{[...errorLog].reverse().map((entry) => <li key={entry.id}><div><b>{entry.source}</b><time dateTime={entry.at.toISOString()}>{entry.at.toLocaleString()}</time></div><pre>{entry.message}</pre></li>)}</ol></details>}

    {removeAppOpen && selected && <div className="modal-backdrop" role="presentation"><section ref={modalRef} className="confirm-modal remove-app-modal" role="dialog" aria-modal="true" aria-labelledby="remove-app-title" tabIndex={-1}><div className="eyebrow">REMOVE FROM OMEN</div><h2 id="remove-app-title">Remove {selected.name}?</h2><p>{removalDescription}</p><dl className="remove-app-card"><div><dt>APP</dt><dd>{selected.name}</dd></div><div><dt>CONTEXT</dt><dd>{selected.context}</dd></div><div><dt>CONFIG SOURCE</dt><dd>{selected.source}</dd></div></dl>{error && <div key={error} className="alert error" role="alert">{actionableError(error)}</div>}<div className="modal-actions"><button type="button" className="button quiet" disabled={removingApp} onClick={() => setRemoveAppOpen(false)}>Cancel</button><button type="button" className="button danger" aria-busy={removingApp} disabled={removingApp} onClick={() => void removeSelectedApp()}>{removingApp && <span className="button-spinner" aria-hidden="true" />}{removingApp ? "Removing…" : "Remove app"}</button></div></section></div>}

    {addAppOpen && <div className="modal-backdrop" role="presentation"><form className="confirm-modal add-app-modal" role="dialog" aria-modal="true" aria-labelledby="add-app-title" onSubmit={(event) => void addApp(event)}><div className="eyebrow">REGISTER CONFIGURATION</div><h2 id="add-app-title">Add app</h2><p>Register a .nero or YAML file, Kustomize directory, or Helm chart. The selected kubeconfig context is the target cluster for every format. Omen previews the plan without applying it.</p><label htmlFor="new-source">Config path</label><input id="new-source" required placeholder="./app.nero, ./manifests, or ./chart" value={newSource} onChange={(event) => { setNewSource(event.target.value); const raw = event.target.value.trim().replace(/[\\/]+$/, ""); const leaf = raw.split(/[\\/]/).pop() ?? ""; const base = /\.(?:nero|ya?ml)$/i.test(leaf) ? leaf.replace(/\.(?:nero|ya?ml)$/i, "") : leaf; if (base) setNewName(base); }} /><label htmlFor="new-name">App name</label><input id="new-name" required pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,62}" value={newName} onChange={(event) => setNewName(event.target.value)} /><label>Target Kubernetes cluster</label><CustomDropdown label="Target Kubernetes cluster" value={newContext} options={contexts} placeholder="Select a kubeconfig context" onChange={setNewContext} />{newSource.trim().toLowerCase().endsWith(".nero") && <><label>Target environment</label><CustomDropdown label="Target environment" value={newEnvironment} options={["dev", "staging", "prod"]} onChange={setNewEnvironment} /></>}{error && <div key={error} className="alert error" role="alert">{actionableError(error)}</div>}<div className="modal-actions"><button type="button" className="button quiet" disabled={registering} onClick={() => setAddAppOpen(false)}>Cancel</button><button className="button primary" disabled={registering || contexts.length === 0 || !newContext}>{registering ? "Registering…" : "Register and plan"}</button></div></form></div>}

    {modal === "rollback" && historyFile && <div className="modal-backdrop" role="presentation"><section ref={modalRef} className="confirm-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabIndex={-1}><div className="modal-icon"><RotateCcw aria-hidden="true" /></div><div className="eyebrow">ROLLBACK PREVIEW · {selected?.context.toUpperCase()}</div><h2 id="modal-title">Restore version {historyFile.version}?</h2><p>This will reconcile the live cluster in <b>{selected?.context}</b> with the selected saved YAML.</p><div className="modal-diff"><Diff value={plan?.output || (plan?.exitCode === 0 ? "No changes: this version already matches the tracked resources.\n" : "No diff output.\n")} /></div>{plan?.exitCode === 0 && <p className="changed-note">This version already matches the current resource state, so there is nothing to roll back.</p>}{error && <div key={error} className="alert error" role="alert">{actionableError(error)}</div>}{message && <p className="changed-note">{message}</p>}<div className="modal-actions"><button className="button quiet" disabled={busy} onClick={() => { setModal(null); setPlan(null); }}>Cancel</button><button className="button primary" disabled={busy || !plan?.token || plan.exitCode !== 1} onClick={() => void rollback()}>{busy ? "Working…" : plan?.exitCode === 0 ? "Already up to date" : `Confirm rollback to ${selected?.context}`}</button></div></section></div>}
  </div>;
}
