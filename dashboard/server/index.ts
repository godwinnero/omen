import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import { runCommand, runOmen, runOmenConfirmed } from "./command.js";
import { appDirectory, detectSourceFormat, listApps, listHistory, readApp, registerApp, removeApp, stateRoot, statusForExitCode, validContext, validName } from "./state.js";
import type { PlanResult } from "../shared/types.js";

const app = express();
const port = Number(process.env.OMEN_DASHBOARD_PORT || 4179);
const rootPromise = stateRoot();
const active = new Set<string>();
const plans = new Map<string, { token: string; normalized: string; action: "apply" | "rollback"; version?: number }>();
const dashboardPassword = process.env.OMEN_DASHBOARD_PASSWORD;
const sessions = new Map<string, number>();
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const sessionCookie = "omen_dashboard_session";

app.disable("x-powered-by");
app.use((req, res, next) => {
  const host = req.get("host") || "";
  try {
    const parsedHost = new URL(`http://${host}`);
    const portPart = parsedHost.port;
    if (!["127.0.0.1", "localhost", "[::1]"].includes(parsedHost.hostname) ||
        ![String(port), "5173"].includes(portPart || (port === 80 ? "80" : ""))) {
      res.status(403).json({ error: "Host must be loopback" });
      return;
    }
  } catch {
    res.status(400).json({ error: "Invalid Host" });
    return;
  }
  const origin = req.get("origin");
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
          ![String(port), "5173"].includes(parsed.port || (parsed.protocol === "https:" ? "443" : "80"))) {
        res.status(403).json({ error: "Origin must be loopback" });
        return;
      }
    } catch {
      res.status(400).json({ error: "Invalid Origin" });
      return;
    }
  }
  next();
});
app.use(express.json({ limit: "1mb" }));

function cookieValue(header: string | undefined, key: string): string | undefined {
  return header?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${key}=`))?.slice(key.length + 1);
}

app.get("/api/session", (req, res) => {
  if (!dashboardPassword) return res.json({ enabled: false, authenticated: true });
  const token = cookieValue(req.get("cookie"), sessionCookie);
  const expires = token ? sessions.get(token) : undefined;
  if (!token || !expires || expires <= Date.now()) {
    if (token) sessions.delete(token);
    return res.json({ enabled: true, authenticated: false });
  }
  res.json({ enabled: true, authenticated: true });
});

app.post("/api/login", (req, res) => {
  if (!dashboardPassword) return res.status(400).json({ error: "Dashboard authentication is not enabled" });
  const now = Date.now();
  const ip = req.socket.remoteAddress || "unknown";
  const attempt = loginAttempts.get(ip);
  if (attempt && attempt.resetAt > now && attempt.count >= 5) {
    res.setHeader("Retry-After", String(Math.ceil((attempt.resetAt - now) / 1000)));
    return res.status(429).json({ error: "Too many login attempts. Try again later." });
  }
  const supplied = typeof req.body?.password === "string" ? Buffer.from(req.body.password) : Buffer.alloc(0);
  const expected = Buffer.from(dashboardPassword);
  const valid = supplied.length === expected.length && timingSafeEqual(supplied, expected);
  if (!valid) {
    const current = attempt && attempt.resetAt > now ? attempt : { count: 0, resetAt: now + 15 * 60_000 };
    current.count += 1;
    loginAttempts.set(ip, current);
    return res.status(401).json({ error: "Incorrect password" });
  }
  loginAttempts.delete(ip);
  const token = randomUUID();
  sessions.set(token, now + 12 * 60 * 60_000);
  res.setHeader("Set-Cookie", `${sessionCookie}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`);
  res.json({ authenticated: true });
});

app.post("/api/logout", (req, res) => {
  const token = cookieValue(req.get("cookie"), sessionCookie);
  if (token) sessions.delete(token);
  res.setHeader("Set-Cookie", `${sessionCookie}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  res.json({ authenticated: false });
});

app.use((req, res, next) => {
  if (!dashboardPassword || req.path === "/api/session" || req.path === "/api/login" || req.path === "/api/logout") return next();
  const token = cookieValue(req.get("cookie"), sessionCookie);
  const expires = token ? sessions.get(token) : undefined;
  if (!token || !expires || expires <= Date.now()) {
    if (token) sessions.delete(token);
    res.status(401).json({ error: "Sign in to the Omen dashboard" });
    return;
  }
  sessions.set(token, Date.now() + 12 * 60 * 60_000);
  next();
});

const keyOf = (context: string, name: string) => `${context}\0${name}`;
const normalizedPlan = (output: string) => output
  .replace(/^.*\bgeneration:\s*\d+.*(?:\r?\n|$)/gm, "")
  .replace(/\b(?:next|query|list)\.\d+\.ya?ml\b/g, "<temp>")
  .replace(/\/tmp\/[^\s]+/g, "<temp>")
  .trim();

function acquire(key: string, res: Response): boolean {
  if (active.has(key)) {
    res.status(409).json({ error: "An action is already running for this app" });
    return false;
  }
  active.add(key);
  return true;
}

async function appState(context: string, name: string, res: Response) {
  const root = await rootPromise;
  const state = await readApp(root, context, name);
  if (!state || !state.source) {
    res.status(404).json({ error: "App state folder was not found" });
    return null;
  }
  return { root, state, dir: appDirectory(root, context, name)! };
}

function commandArgs(context: string, name: string, verb: string, source: string, version?: number, environment?: string) {
  const args = ["--context", context, "--name", name, verb, source];
  if (version !== undefined) args.push(String(version));
  if (environment) args.unshift("--environment", environment);
  return args;
}

async function runPlan(context: string, name: string, source: string, environment?: string): Promise<PlanResult> {
  const result = await runOmen(commandArgs(context, name, "plan", source, undefined, environment));
  return { ...result, status: statusForExitCode(result.exitCode) };
}

async function rollbackPlan(dir: string, context: string, version: number): Promise<PlanResult> {
  const yaml = path.join(dir, "history", `${version}.yaml`);
  const targetList = await runCommand("kubectl", ["--context", context, "create", "--dry-run=client", "-f", yaml, "-o",
    'jsonpath={.apiVersion} {.kind} {.metadata.name} {.metadata.namespace}{"\\n"}']);
  if (targetList.exitCode !== 0) return { ...targetList, status: "error" };
  const defaultNamespace = await runCommand("kubectl", ["--context", context, "config", "view", "--minify", "-o", "jsonpath={..namespace}"]);
  const fallbackNamespace = defaultNamespace.output.trim() || "default";
  const targetResources = new Set(targetList.output.split(/\r?\n/).flatMap((line) => {
    const [api, rawKind, name, namespace] = line.trim().split(/\s+/);
    if (!api || !rawKind || !name) return [];
    const kind = rawKind.toLowerCase() + (api.includes("/") ? `.${api.split("/", 1)[0]}` : "");
    return [`${kind} ${name} ${namespace || fallbackNamespace}`];
  }));
  const diff = targetResources.size
    ? await runCommand("kubectl", ["--context", context, "diff", "-f", yaml])
    : { output: "", exitCode: 0 };
  if (diff.exitCode !== 0 && diff.exitCode !== 1) return { ...diff, status: "error" };
  const tracked = await readFile(path.join(dir, "tracked.list"), "utf8").catch(() => "");
  const removed = tracked.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !targetResources.has(line)).sort();
  const output = `${diff.output}${removed.length ? `${diff.output.endsWith("\n") || !diff.output ? "" : "\n"}${removed.map((line) => `will delete: ${line}`).join("\n")}\n` : ""}`;
  const exitCode = diff.exitCode === 1 || removed.length ? 1 : 0;
  return { output, exitCode, status: statusForExitCode(exitCode) };
}

const beforePrompt = (output: string) => output.split("apply these changes? (yes/no)", 1)[0]
  .replace(/^cluster: .*\r?\n/gm, "").trimEnd();

app.get("/api/contexts", async (_req, res) => {
  const result = await runCommand("kubectl", ["config", "get-contexts", "-o", "name"]);
  if (result.exitCode !== 0) {
    res.status(500).json({ error: result.output || "Could not list Kubernetes contexts" });
    return;
  }
  res.json(result.output.split(/\r?\n/).filter((item) => validContext(item)));
});

app.get("/api/apps", async (_req, res) => {
  const root = await rootPromise;
  const entries = await listApps(root);
  const apps = await Promise.all(entries.map(async (entry) => {
    const key = keyOf(entry.context, entry.name);
    if (active.has(key)) return entry;
    active.add(key);
    try { return { ...entry, status: (await runPlan(entry.context, entry.name, entry.source, entry.environment)).status }; }
    finally { active.delete(key); }
  }));
  res.json(apps);
});

app.post("/api/apps", async (req, res) => {
  const context = typeof req.body?.context === "string" ? req.body.context : "";
  const name = typeof req.body?.name === "string" ? req.body.name : "";
  const environment = typeof req.body?.environment === "string" ? req.body.environment : "";
  const sourceInput = typeof req.body?.source === "string" ? req.body.source.trim() : "";
  if (!validContext(context) || !validName(name) || (environment && !validName(environment)) || !sourceInput) {
    res.status(400).json({ error: "Choose a valid context, app name, and config source" });
    return;
  }
  try {
    const source = await realpath(path.resolve(sourceInput));
    const sourceFormat = await detectSourceFormat(source);
    if (!sourceFormat) {
      res.status(400).json({ error: "Use a .nero or YAML file, a Kustomize source directory, or a Helm chart directory" });
      return;
    }
    if (sourceFormat === "nero" && !validName(environment)) {
      res.status(400).json({ error: "Choose a target environment for this .nero config" });
      return;
    }
    const contexts = await runCommand("kubectl", ["config", "get-contexts", "-o", "name"]);
    if (contexts.exitCode !== 0 || !contexts.output.split(/\r?\n/).map((item) => item.trim()).includes(context)) {
      res.status(400).json({ error: `Kubernetes context “${context}” was not found in kubeconfig` });
      return;
    }
    const root = await rootPromise;
    const existing = await readApp(root, context, name);
    if (existing?.source && existing.source !== source) {
      res.status(409).json({ error: `App “${name}” is already registered in context “${context}” with another config source` });
      return;
    }
    const selectedEnvironment = sourceFormat === "nero" ? environment : "";
    const entry = await registerApp(root, context, name, source, selectedEnvironment);
    const plan = await runPlan(context, name, source, selectedEnvironment || undefined);
    res.status(201).json({ ...entry, status: plan.status, plan });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

app.delete("/api/apps/:context/:name", async (req, res) => {
  const record = await appState(req.params.context, req.params.name, res);
  if (!record) return;
  const key = keyOf(req.params.context, req.params.name);
  if (!acquire(key, res)) return;
  try {
    if (!await removeApp(record.root, req.params.context, req.params.name)) {
      res.status(404).json({ error: "App state folder was not found" });
      return;
    }
    plans.delete(key);
    res.status(204).end();
  } catch (error) {
    res.status(500).json({ error: `Could not remove app state: ${String(error)}` });
  } finally {
    active.delete(key);
  }
});

app.get("/api/apps/:context/:name", async (req, res) => {
  const record = await appState(req.params.context, req.params.name, res);
  if (!record) return;
  const key = keyOf(req.params.context, req.params.name);
  if (!acquire(key, res)) return;
  try {
    const [tracked, plan] = await Promise.all([
      readFile(path.join(record.dir, "tracked.list"), "utf8").catch(() => ""),
      runPlan(req.params.context, req.params.name, record.state.source, record.state.environment),
    ]);
    const token = randomUUID();
    plans.set(key, { token, normalized: normalizedPlan(plan.output), action: "apply" });
    res.json({ ...record.state, resources: tracked.split(/\r?\n/).map((line) => line.trim()).filter(Boolean), plan: { ...plan, token } });
  } catch (error) {
    res.status(500).json({ error: String(error) });
  } finally {
    active.delete(key);
  }
});

app.get("/api/apps/:context/:name/config", async (req, res) => {
  const record = await appState(req.params.context, req.params.name, res);
  if (!record) return;
  if (record.state.sourceFormat !== "nero" && record.state.sourceFormat !== "yaml") {
    res.status(400).json({ error: "Only .nero and raw YAML source files can be edited in the dashboard" });
    return;
  }
  try {
    const source = await realpath(record.state.source);
    const info = await stat(source);
    if (!info.isFile()) {
      res.status(400).json({ error: "Config source is not a regular file" });
      return;
    }
    res.json({ content: await readFile(source, "utf8") });
  } catch {
    res.status(404).json({ error: "Config source could not be read" });
  }
});

app.put("/api/apps/:context/:name/config", async (req, res) => {
  const record = await appState(req.params.context, req.params.name, res);
  if (!record) return;
  if (record.state.sourceFormat !== "nero" && record.state.sourceFormat !== "yaml") {
    res.status(400).json({ error: "Only .nero and raw YAML source files can be edited in the dashboard" });
    return;
  }
  const key = keyOf(req.params.context, req.params.name);
  if (!acquire(key, res)) return;
  const { content, expectedContent } = req.body ?? {};
  if (typeof content !== "string" || typeof expectedContent !== "string") {
    res.status(400).json({ error: "Config content and expectedContent must be strings" });
    active.delete(key);
    return;
  }
  try {
    const source = await realpath(record.state.source);
    const info = await stat(source);
    if (!info.isFile()) {
      res.status(400).json({ error: "Config source is not a regular file" });
      return;
    }
    const current = await readFile(source, "utf8");
    if (current !== expectedContent) {
      res.status(409).json({ error: "Config changed on disk. Reload it before saving." });
      return;
    }
    const temporary = path.join(path.dirname(source), `.${path.basename(source)}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, content, { encoding: "utf8", mode: info.mode });
      await rename(temporary, source);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    plans.delete(key);
    res.json({ content });
  } catch (error) {
    res.status(500).json({ error: `Could not save config: ${String(error)}` });
  } finally {
    active.delete(key);
  }
});

app.post("/api/apps/:context/:name/plan", async (req, res) => {
  const record = await appState(req.params.context, req.params.name, res);
  if (!record) return;
  const key = keyOf(req.params.context, req.params.name);
  if (!acquire(key, res)) return;
  try {
    const result = await runPlan(req.params.context, req.params.name, record.state.source, record.state.environment);
    const token = randomUUID();
    plans.set(key, { token, normalized: normalizedPlan(result.output), action: "apply" });
    res.json({ ...result, token });
  } finally {
    active.delete(key);
  }
});

app.post("/api/apps/:context/:name/apply", async (req, res) => {
  const record = await appState(req.params.context, req.params.name, res);
  if (!record) return;
  const key = keyOf(req.params.context, req.params.name);
  if (!acquire(key, res)) return;
  try {
    const shown = plans.get(key);
    if (!shown || shown.action !== "apply" || req.body?.token !== shown.token) {
      res.status(409).json({ error: "Plan this app again before applying" });
      return;
    }
    const fresh = await runPlan(req.params.context, req.params.name, record.state.source, record.state.environment);
    if (normalizedPlan(fresh.output) !== shown.normalized || fresh.exitCode !== 1) {
      const token = randomUUID();
      plans.set(key, { token, normalized: normalizedPlan(fresh.output), action: "apply" });
      res.status(409).json({ changed: true, plan: { ...fresh, token } });
      return;
    }
    plans.delete(key);
    const result = await runOmenConfirmed(commandArgs(req.params.context, req.params.name, "apply", record.state.source, undefined, record.state.environment),
      (actual) => normalizedPlan(beforePrompt(actual)) === normalizedPlan(fresh.output));
    if (!result.confirmationMatched) {
      const output = beforePrompt(result.output);
      if (result.exitCode === 2) {
        res.status(500).json({ error: output || "Omen failed before reaching its confirmation prompt.", output, exitCode: 2, status: "error" });
        return;
      }
      const exitCode = result.exitCode === 0 && !result.output.includes("cancelled") ? 0 : 1;
      const token = randomUUID();
      plans.set(key, { token, normalized: normalizedPlan(output), action: "apply" });
      res.status(409).json({ changed: true, plan: { output, exitCode, status: statusForExitCode(exitCode), token } });
      return;
    }
    res.status(result.exitCode === 0 ? 200 : 500).json({ ...result, status: statusForExitCode(result.exitCode) });
  } finally {
    active.delete(key);
  }
});

app.get("/api/apps/:context/:name/history/:n", async (req, res) => {
  const record = await appState(req.params.context, req.params.name, res);
  if (!record) return;
  if (!/^\d+$/.test(req.params.n) || !Number.isSafeInteger(Number(req.params.n))) {
    res.status(400).json({ error: "Invalid history version" });
    return;
  }
  const file = path.join(record.dir, "history", `${Number(req.params.n)}.yaml`);
  try {
    if (!(await listHistory(record.dir)).some((item) => item.version === Number(req.params.n))) {
      res.status(404).json({ error: "History version was not found" });
      return;
    }
    const [yaml, info] = await Promise.all([readFile(file, "utf8"), import("node:fs/promises").then((fs) => fs.stat(file))]);
    res.json({ version: Number(req.params.n), modifiedAt: info.mtime.toISOString(), yaml });
  } catch {
    res.status(404).json({ error: "History version was not found" });
  }
});

app.get("/api/apps/:context/:name/history", async (req, res) => {
  const record = await appState(req.params.context, req.params.name, res);
  if (!record) return;
  res.json(await listHistory(record.dir));
});

app.post("/api/apps/:context/:name/rollback/:n", async (req, res) => {
  const record = await appState(req.params.context, req.params.name, res);
  if (!record) return;
  if (!/^\d+$/.test(req.params.n) || !Number.isSafeInteger(Number(req.params.n))) {
    res.status(400).json({ error: "Invalid history version" });
    return;
  }
  const version = Number(req.params.n);
  if (!(await listHistory(record.dir)).some((item) => item.version === version)) {
    res.status(404).json({ error: "History version was not found" });
    return;
  }
  const key = keyOf(req.params.context, req.params.name);
  if (!acquire(key, res)) return;
  try {
    if (req.body?.preview === true) {
      const preview = await rollbackPlan(record.dir, req.params.context, version);
      const token = randomUUID();
      plans.set(key, { token, normalized: normalizedPlan(preview.output), action: "rollback", version });
      res.json({ ...preview, token, status: statusForExitCode(preview.exitCode) });
      return;
    }
    const shown = plans.get(key);
    if (!shown || shown.action !== "rollback" || shown.version !== version || req.body?.token !== shown.token) {
      res.status(409).json({ error: "Preview this rollback before confirming" });
      return;
    }
    const fresh = await rollbackPlan(record.dir, req.params.context, version);
    if (normalizedPlan(fresh.output) !== shown.normalized || fresh.exitCode !== 1) {
      const token = randomUUID();
      plans.set(key, { token, normalized: normalizedPlan(fresh.output), action: "rollback", version });
      res.status(409).json({ changed: true, plan: { ...fresh, token, status: statusForExitCode(fresh.exitCode) } });
      return;
    }
    plans.delete(key);
    const result = await runOmenConfirmed(commandArgs(req.params.context, req.params.name, "rollback", record.state.source, version, record.state.environment),
      (actual) => normalizedPlan(beforePrompt(actual)) === shown.normalized);
    if (!result.confirmationMatched) {
      const output = beforePrompt(result.output);
      if (result.exitCode === 2) {
        res.status(500).json({ error: output || "Omen failed before reaching its confirmation prompt.", output, exitCode: 2, status: "error" });
        return;
      }
      const token = randomUUID();
      plans.set(key, { token, normalized: normalizedPlan(output), action: "rollback", version });
      res.status(409).json({ changed: true, plan: { output, exitCode: 1, status: "changes", token } });
      return;
    }
    res.status(result.exitCode === 0 ? 200 : 500).json({ ...result, status: statusForExitCode(result.exitCode) });
  } finally {
    active.delete(key);
  }
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(400).json({ error: error instanceof Error ? error.message : "Invalid request" });
});

if (process.env.NODE_ENV === "production") {
  const web = path.resolve("dist");
  app.use(express.static(web));
  app.get("*", (_req, res) => res.sendFile(path.join(web, "index.html")));
}

app.listen(port, "127.0.0.1", () => {
  console.log(`Omen dashboard API listening on http://127.0.0.1:${port}`);
});
