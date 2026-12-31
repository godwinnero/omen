import { randomUUID } from "node:crypto";
import { readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import { runCommand, runOmen, runOmenConfirmed } from "./command.js";
import { appDirectory, listApps, listHistory, readApp, stateRoot, statusForExitCode } from "./state.js";
import type { PlanResult } from "../shared/types.js";

const app = express();
const port = Number(process.env.OMEN_DASHBOARD_PORT || 4179);
const rootPromise = stateRoot();
const active = new Set<string>();
const plans = new Map<string, { token: string; normalized: string; action: "apply" | "rollback"; version?: number }>();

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
app.use(express.json({ limit: "16kb" }));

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

function commandArgs(context: string, name: string, verb: string, source: string, version?: number) {
  const args = ["--context", context, "--name", name, verb, source];
  if (version !== undefined) args.push(String(version));
  return args;
}

async function runPlan(context: string, name: string, source: string): Promise<PlanResult> {
  const result = await runOmen(commandArgs(context, name, "plan", source));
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

app.get("/api/apps", async (_req, res) => {
  const root = await rootPromise;
  const entries = await listApps(root);
  const apps = await Promise.all(entries.map(async (entry) => {
    const key = keyOf(entry.context, entry.name);
    if (active.has(key)) return entry;
    active.add(key);
    try { return { ...entry, status: (await runPlan(entry.context, entry.name, entry.source)).status }; }
    finally { active.delete(key); }
  }));
  res.json(apps);
});

app.get("/api/apps/:context/:name", async (req, res) => {
  const record = await appState(req.params.context, req.params.name, res);
  if (!record) return;
  const key = keyOf(req.params.context, req.params.name);
  if (!acquire(key, res)) return;
  try {
    const [tracked, plan] = await Promise.all([
      readFile(path.join(record.dir, "tracked.list"), "utf8").catch(() => ""),
      runPlan(req.params.context, req.params.name, record.state.source),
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
    const result = await runPlan(req.params.context, req.params.name, record.state.source);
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
    const fresh = await runPlan(req.params.context, req.params.name, record.state.source);
    if (normalizedPlan(fresh.output) !== shown.normalized || fresh.exitCode !== 1) {
      const token = randomUUID();
      plans.set(key, { token, normalized: normalizedPlan(fresh.output), action: "apply" });
      res.status(409).json({ changed: true, plan: { ...fresh, token } });
      return;
    }
    plans.delete(key);
    const result = await runOmenConfirmed(commandArgs(req.params.context, req.params.name, "apply", record.state.source),
      (actual) => normalizedPlan(beforePrompt(actual)) === normalizedPlan(fresh.output));
    if (!result.confirmationMatched) {
      const output = beforePrompt(result.output);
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
    const result = await runOmenConfirmed(commandArgs(req.params.context, req.params.name, "rollback", record.state.source, version),
      (actual) => normalizedPlan(beforePrompt(actual)) === shown.normalized);
    if (!result.confirmationMatched) {
      const output = beforePrompt(result.output);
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
