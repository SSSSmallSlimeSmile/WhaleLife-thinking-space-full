/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLive } from "../live.ts";

const base = await realpath(fileURLToPath(new URL(".", import.meta.url)));
const directory = await mkdtemp(join(base, ".live-selftest-"));
try {
  const now = Date.parse("2026-12-09T14:00:00Z");
  const options = {
    tasksPath: join(directory, "tasks.json"),
    executionsDir: join(directory, "executions"),
    sessionsDir: join(directory, "sessions"),
    codexRunsDir: join(directory, "codex-runs"),
    agentsDir: join(directory, "agents"),
    now,
  };
  const read = async () => (await buildLive(options)).items;
  const row = (kind, data, age = 0) => JSON.stringify({ kind, data, ts: new Date(now - age) });
  async function archive(session, name, lines, age = 0) {
    const dir = join(options.executionsDir, session);
    await mkdir(dir, { recursive: true });
    const path = join(dir, name + ".jsonl");
    await writeFile(path, lines.join("\r\n"));
    const mtime = new Date(now - age);
    await utimes(path, mtime, mtime);
  }
  const writeTasks = items => writeFile(options.tasksPath, JSON.stringify({ version: 1, items }));

  assert.deepEqual(await read(), []);
  console.log("PASS empty archive");

  await archive("main", "first", [
    row("tool_start", { call: "same", tool: "hands_node" }, 1),
    '{"kind":"tool_start"',
  ]);
  assert.deepEqual((await read()).map(item => item.id), ["same"]);
  console.log("PASS partial JSONL line");

  await archive("main", "first", [
    row("tool_start", { call: "same", tool: "hands_node" }, 1),
    row("tool_start", { call: "same", tool: "mcp_call", arguments: { name: "agent.run" } }),
  ], 2_000);
  const repeated = await read();
  assert.equal(repeated.length, 1);
  assert.equal(repeated[0].executor, "marvis");
  assert.equal(repeated[0].startedAt, now);
  console.log("PASS duplicate start uses latest event");

  await writeTasks([
    { id: "old", status: "running", startedAt: now - 500_000, updatedAt: now - 300_001 },
    { id: "edge", status: "running", startedAt: now - 400_000, updatedAt: now - 300_000 },
    { id: "ended", status: "done", startedAt: now },
  ]);
  await archive("main", "old", [row("tool_start", { call: "old-tool", tool: "hands_node" }, 300_001)], 1_000);
  const stale = await read();
  assert.deepEqual(stale.filter(item => item.stale).map(item => item.id).sort(), ["old", "old-tool"]);
  assert.equal(stale.find(item => item.id === "edge").stale, false);
  assert.equal(stale.some(item => item.id === "ended"), false);
  console.log("PASS stale task and tool retained, exact threshold stays fresh");

  await writeTasks([{ id: "same", owner: "codex", status: "running", startedAt: now }]);
  const merged = (await read()).filter(item => item.id === "same");
  assert.deepEqual(merged.map(({ kind, executor }) => ({ kind, executor })), [
    { kind: "dispatched", executor: "codex" },
  ]);
  console.log("PASS task wins cross-source deduplication");

  await archive("second", "finished", [
    row("tool_start", { call: "finished", tool: "codex_run" }),
    row("model_start", { round: 1 }),
    row("finish", {}),
  ], 5_000);
  await archive("second", "active", [
    row("tool_start", { call: "paired", tool: "antigravity_run" }),
    row("tool_result", { call: "paired" }),
    row("model_start", { round: 1 }),
    row("model_start", { round: 2, retry: "protocol" }),
    row("model_result", { round: 1 }),
  ], 1_000);
  await archive("third", "tail", [
    row("tool_start", { call: "outside-tail", tool: "hands_node" }),
    ...Array(199).fill(row("context", {})),
    row("tool_start", { call: "inside-tail", tool: "codex_tail" }, 30_000),
  ], 3_000);
  await archive("fourth", "oldest", [row("tool_start", { call: "outside-sessions", tool: "hands_node" })], 13_000);
  const active = await read();
  assert.deepEqual(active.filter(item => item.kind === "model").map(item => item.executor), ["self"]);
  assert.deepEqual(active.filter(item => item.kind === "tool").map(item => item.id).sort(), ["inside-tail", "old-tool"]);
  assert.equal(active.find(item => item.id === "inside-tail").executor, "codex");
  console.log("PASS pairing, finish, mtime session limit and line limit");
} finally {
  if (dirname(directory) !== base || await realpath(directory) !== directory) {
    throw new Error("Refusing cleanup outside the self-test directory");
  }
  await rm(directory, { recursive: true, force: true });
}
