import { realpath, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { AppSummary, HistoryVersion, PlanStatus } from "../shared/types.js";

export const validName = (value: string): boolean =>
  value.length > 0 && value.length <= 63 &&
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && value !== "." && value !== "..";

export const appDirectory = (root: string, context: string, name: string): string | null => {
  if (!validName(context) || !validName(name)) return null;
  return path.join(root, context, name);
};

export const statusForExitCode = (code: number | null): PlanStatus =>
  code === 0 ? "clean" : code === 1 ? "changes" : "error";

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
    const [source, tracked] = await Promise.all([
      readFile(path.join(dir, "source"), "utf8").catch(() => ""),
      readFile(path.join(dir, "tracked.list"), "utf8").catch(() => ""),
    ]);
    return { context, name, source: source.trim(), resourceCount: parseResources(tracked).length, status: "error" };
  } catch {
    return null;
  }
}

export async function listApps(root: string): Promise<AppSummary[]> {
  const result: AppSummary[] = [];
  for (const context of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!context.isDirectory() || !validName(context.name)) continue;
    const contextPath = path.join(root, context.name);
    for (const name of await readdir(contextPath, { withFileTypes: true }).catch(() => [])) {
      if (!name.isDirectory() || !validName(name.name)) continue;
      const app = await readApp(root, context.name, name.name);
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
    const info = await stat(path.join(historyDir, entry.name));
    versions.push({ version, modifiedAt: info.mtime.toISOString() });
  }
  return versions.sort((a, b) => a.version - b.version);
}
