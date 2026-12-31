import { chmod, mkdir, realpath, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppSummary, ConfigFormat, HistoryVersion, PlanStatus } from "../shared/types.js";

export const validName = (value: string): boolean =>
  value.length > 0 && value.length <= 63 &&
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && value !== "." && value !== "..";

export const validContext = (value: string): boolean =>
  value.length > 0 && Buffer.byteLength(value, "utf8") <= 1024 && !/[\u0000-\u001f\u007f]/.test(value);

const contextKey = (context: string): string => validName(context)
  ? context
  : `~${Buffer.from(context, "utf8").toString("hex")}`;

const contextFromKey = (key: string): string | null => {
  if (validName(key)) return key;
  if (!/^~(?:[0-9a-f]{2})+$/.test(key)) return null;
  const context = Buffer.from(key.slice(1), "hex").toString("utf8");
  return validContext(context) && contextKey(context) === key ? context : null;
};

export const appDirectory = (root: string, context: string, name: string): string | null => {
  if (!validContext(context) || !validName(name)) return null;
  return path.join(root, contextKey(context), name);
};

export const statusForExitCode = (code: number | null): PlanStatus =>
  code === 0 ? "clean" : code === 1 ? "changes" : "error";

const kustomizeFiles = new Set(["kustomization.yaml", "kustomization.yml", "kustomization"]);

export async function detectSourceFormat(source: string): Promise<ConfigFormat | null> {
  const info = await stat(source).catch(() => null);
  if (!info) return null;
  const filename = path.basename(source);
  const base = filename.toLowerCase();
  if (info.isFile()) {
    if (filename === "Chart.yaml") return "helm";
    if (kustomizeFiles.has(base)) return "kustomize";
    const ext = path.extname(base);
    if (ext === ".nero") return "nero";
    if (ext === ".yaml" || ext === ".yml") return "yaml";
    return null;
  }
  if (!info.isDirectory()) return null;
  const children = new Set(await readdir(source).catch(() => []));
  const hasKustomization = [...kustomizeFiles].some((name) => children.has(name)) || children.has("Kustomization");
  const hasChart = children.has("Chart.yaml");
  if (hasKustomization && hasChart) throw new Error("Source directory contains both Kustomize and Helm markers; pass a specific source path");
  if (hasChart) return "helm";
  if (hasKustomization) return "kustomize";
  return null;
}

export const parseResources = (text: string): string[] =>
  [...new Set(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))].sort();

export async function stateRoot(): Promise<string> {
  const configured = process.env.OMEN_HOME;
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ".";
  return path.resolve(configured || path.join(home, ".omen"));
}

export async function readApp(root: string, context: string, name: string): Promise<AppSummary | null> {
  const dir = appDirectory(root, context, name);
  if (!dir) return null;
  try {
    const [rootReal, dirReal, info] = await Promise.all([realpath(root), realpath(dir), stat(dir)]);
    const relative = path.relative(rootReal, dirReal);
    if (!info.isDirectory() || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    const [source, tracked, environment] = await Promise.all([
      readFile(path.join(dir, "source"), "utf8").catch(() => ""),
      readFile(path.join(dir, "tracked.list"), "utf8").catch(() => ""),
      readFile(path.join(dir, "environment"), "utf8").catch(() => ""),
    ]);
    const sourcePath = source.trim();
    const sourceFormat = await detectSourceFormat(sourcePath).catch(() => null);
    return { context, name, source: sourcePath, sourceFormat: sourceFormat ?? undefined,
      configEditable: sourceFormat === "nero" || sourceFormat === "yaml",
      environment: environment.trim() || undefined, resourceCount: parseResources(tracked).length, status: "error" };
  } catch {
    return null;
  }
}

export async function registerApp(root: string, context: string, name: string, source: string, environment: string): Promise<AppSummary> {
  const dir = appDirectory(root, context, name);
  if (!dir) throw new Error("Invalid context or app name");
  await mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
  await chmod(path.dirname(dir), 0o700);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const canonicalDir = await realpath(dir);
  const canonicalRoot = await realpath(root);
  const relative = path.relative(canonicalRoot, canonicalDir);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("App state path is outside the state root");
  await writeFile(path.join(dir, "source"), `${source}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(path.join(dir, "source"), 0o600);
  await writeFile(path.join(dir, "environment"), `${environment}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(path.join(dir, "environment"), 0o600);
  const entry = await readApp(root, context, name);
  if (!entry) throw new Error("Could not register app state");
  return entry;
}

export async function removeApp(root: string, context: string, name: string): Promise<boolean> {
  const dir = appDirectory(root, context, name);
  if (!dir) return false;
  try {
    const [rootReal, dirReal, info] = await Promise.all([realpath(root), realpath(dir), stat(dir)]);
    const expected = path.join(rootReal, contextKey(context), name);
    if (!info.isDirectory() || dirReal !== expected) {
      throw new Error("App state path is not a direct child of its Omen state context");
    }
    await rm(dirReal, { recursive: true, force: false });
    await rmdir(path.dirname(dirReal)).catch(() => undefined);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

export async function listApps(root: string): Promise<AppSummary[]> {
  const result: AppSummary[] = [];
  for (const context of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!context.isDirectory()) continue;
    const contextName = contextFromKey(context.name);
    if (!contextName) continue;
    const contextPath = path.join(root, context.name);
    for (const name of await readdir(contextPath, { withFileTypes: true }).catch(() => [])) {
      if (!name.isDirectory() || !validName(name.name)) continue;
      const app = await readApp(root, contextName, name.name);
      if (app?.source) result.push(app);
    }
  }
  return result.sort((a, b) => a.context.localeCompare(b.context) || a.name.localeCompare(b.name));
}

export async function listHistory(dir: string): Promise<HistoryVersion[]> {
  const historyDir = path.join(dir, "history");
  try {
    const [rootReal, historyReal] = await Promise.all([realpath(dir), realpath(historyDir)]);
    const relative = path.relative(rootReal, historyReal);
    if (relative !== "history" && relative !== `history${path.sep}`) return [];
  } catch {
    return [];
  }
  const entries = await readdir(historyDir, { withFileTypes: true }).catch(() => []);
  const versions: HistoryVersion[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^\d+\.yaml$/.test(entry.name)) continue;
    const version = Number(entry.name.slice(0, -5));
    if (!Number.isSafeInteger(version)) continue;
    try {
      const info = await stat(path.join(historyDir, entry.name));
      versions.push({ version, modifiedAt: info.mtime.toISOString() });
    } catch {
      // Ignore entries removed between readdir and stat.
    }
  }
  return versions.sort((a, b) => a.version - b.version);
}
