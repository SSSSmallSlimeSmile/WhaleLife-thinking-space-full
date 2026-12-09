/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { open, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

type LiveOptions = {
  tasksPath: string;
  executionsDir: string;
  sessionsDir: string;
  now: number;
};

type LiveItem = {
  id: string;
  kind: "dispatched" | "tool" | "model";
  executor: string;
  title: string;
  startedAt: number;
  updatedAt: number;
  stale: boolean;
};

type Archive = { path: string; name: string; mtime: number };
const SESSION_LIMIT = 3;
const LINE_LIMIT = 200;
const STALE_MS = 300_000;

function parse(text: string) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function timestamp(value: unknown, fallback: number): number {
  const at = typeof value === "string" ? Date.parse(value) : value;
  return typeof at === "number" && Number.isFinite(at) ? at : fallback;
}

function executorFor(tool: string, args: unknown): string {
  if (tool === "mcp_call" && /marvis_run|agent\.run/.test(JSON.stringify(args) ?? "")) return "marvis";
  if (tool === "codex_run" || tool === "codex_tail") return "codex";
  if (tool === "antigravity_run") return "antigravity";
  if (tool.startsWith("hands_")) return "hands";
  return "self";
}

async function readTasks(path: string, now: number): Promise<LiveItem[]> {
  const raw = await readFile(path, "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const table = parse(raw);
  if (!Array.isArray(table?.items)) return [];
  const items: LiveItem[] = [];
  for (const task of table.items) {
    if (task?.status !== "running" || typeof task.id !== "string" || !task.id) continue;
    const startedAt = timestamp(task.startedAt, now);
    const updatedAt = timestamp(task.lastHeartbeat, timestamp(task.updatedAt, startedAt));
    items.push({
      id: task.id, kind: "dispatched",
      executor: typeof task.owner === "string" && task.owner.trim() ? task.owner : "self",
      title: typeof task.title === "string" ? task.title : task.id,
      startedAt, updatedAt, stale: now - updatedAt > STALE_MS,
    });
  }
  return items;
}

async function recentSessions(dir: string) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const sessions: { name: string; files: Archive[]; mtime: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sessionDir = join(dir, entry.name);
    const files: Archive[] = [];
    const children = await readdir(sessionDir, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      if (!child.isFile() || !child.name.endsWith(".jsonl")) continue;
      const path = join(sessionDir, child.name);
      const info = await stat(path).catch(() => undefined);
      if (info?.isFile()) files.push({ path, name: child.name, mtime: info.mtimeMs });
    }
    files.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
    if (files.length) sessions.push({ name: entry.name, files, mtime: files[0].mtime });
  }
  return sessions.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name)).slice(0, SESSION_LIMIT);
}

async function tailLines(path: string, limit: number): Promise<string[]> {
  const file = await open(path, "r");
  try {
    let offset = (await file.stat()).size;
    let newlines = 0;
    const chunks: Buffer[] = [];
    while (offset > 0 && newlines <= limit) {
      const size = Math.min(offset, 64 * 1024);
      offset -= size;
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await file.read(buffer, 0, size, offset);
      const chunk = buffer.subarray(0, bytesRead);
      for (const byte of chunk) if (byte === 10) newlines++;
      chunks.push(chunk);
    }
    const lines = Buffer.concat(chunks.reverse()).toString("utf8").split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-limit);
  } finally {
    await file.close();
  }
}

function pendingItems(lines: string[], session: string, archive: Archive, now: number) {
  const tools = new Map<string, LiveItem>();
  const models = new Map<string, LiveItem>();
  for (const line of lines) {
    const row = parse(line);
    const data = row?.data ?? {};
    if (row?.kind === "finish") {
      tools.clear();
      models.clear();
    } else if (row?.kind === "tool_start" || row?.kind === "tool_result") {
      if (typeof data.call !== "string" || !data.call) continue;
      if (row.kind === "tool_result") {
        tools.delete(data.call);
        continue;
      }
      const tool = typeof data.tool === "string" ? data.tool : "";
      const at = timestamp(row.ts, archive.mtime);
      tools.set(data.call, {
        id: data.call, kind: "tool", title: tool, executor: executorFor(tool, data.arguments),
        startedAt: at, updatedAt: at, stale: now - at > STALE_MS,
      });
    } else if (row?.kind === "model_start" || row?.kind === "model_result") {
      const key = JSON.stringify([data.round ?? null, data.retry ?? null]);
      if (row.kind === "model_result") {
        models.delete(key);
        continue;
      }
      const at = timestamp(row.ts, archive.mtime);
      models.set(key, {
        id: `model:${session}/${archive.name}:${key}`, kind: "model", title: "模型在想", executor: "self",
        startedAt: at, updatedAt: at, stale: now - at > STALE_MS,
      });
    }
  }
  return [...tools.values(), ...models.values()];
}

export async function buildLive({ tasksPath, executionsDir, now }: LiveOptions): Promise<{ items: LiveItem[] }> {
  const [tasks, sessions] = await Promise.all([readTasks(tasksPath, now), recentSessions(executionsDir)]);
  const items = new Map(tasks.map(item => [item.id, item]));
  for (const session of sessions) {
    let remaining = LINE_LIMIT;
    for (const archive of session.files) {
      if (remaining === 0) break;
      const lines = await tailLines(archive.path, remaining).catch(() => []);
      remaining -= lines.length;
      for (const item of pendingItems(lines, session.name, archive, now)) {
        if (!items.has(item.id)) items.set(item.id, item);
      }
    }
  }
  return { items: [...items.values()].sort((a, b) => b.startedAt - a.startedAt) };
}
