// The bridge mod holds an AskUserQuestion on /api/claude/mod/ask while the TUI shows its own dialog.
// The chat card shows in either view; an answer goes back as JSON, a skip as an empty body, and a
// cancelled request (answered in the TUI, or Esc) drops the card.
// Run: node --import tsx host/test/claudeModAsk.test.mts
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { handleClaudeModAsk } from "../api/claudeMod.js";
import { globalAiManager } from "../features/ai/aiManager.js";
import { ClaudeTerminal } from "../features/ai/claudeTerminal.js";
import { setSessionAgent } from "../features/terminal/statusManager.js";

const SID = "term-ask";
const emitted: { event: string; data: { requestId?: string } }[] = [];
const session = { id: SID, destroyed: false, emitNormalized: (event: string, data: { requestId?: string }) => { emitted.push({ event, data }); } };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const terminal = new ClaudeTerminal(session as any);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
globalAiManager.sessions.set(SID, { terminal } as any);

const server = http.createServer((req, res) => { void handleClaudeModAsk(req, res); });
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;
const questions = [{ question: "Red or blue?", header: "Color", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] }];

function ask(id: string, signal?: AbortSignal) {
  return fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify({ sid: SID, id, questions }), signal });
}
const nextTick = () => new Promise((r) => setTimeout(r, 50));

// Terminal view: the card still shows, so a question is not missed there.
setSessionAgent(SID, "claude");
const inTerminal = ask("q0");
await nextTick();
assert.equal(emitted.at(-1)?.data.requestId, "q0", "the card shows in the terminal view too");
assert.equal(terminal.answer("q0", { "Red or blue?": "Red" }), true);
assert.deepEqual(await (await inTerminal).json(), { answers: { "Red or blue?": "Red" } });

const answered = ask("q1");
await nextTick();
assert.deepEqual(emitted.at(-1), { event: "permission_request", data: { requestId: "q1", tool: "AskUserQuestion", input: { questions }, type: "question" } });
assert.equal(terminal.answer("q1", { "Red or blue?": "Blue" }), true);
assert.deepEqual(await (await answered).json(), { answers: { "Red or blue?": "Blue" } }, "the chat's answer reaches the mod");

const skipped = ask("q2");
await nextTick();
terminal.answer("q2", null);
assert.equal(await (await skipped).text(), "", "a skip leaves the dialog to answer");

// Answered in the TUI dialog: the mod cancels its request and the card goes.
const ctrl = new AbortController();
const cancelled = ask("q3", ctrl.signal).catch(() => null);
await nextTick();
ctrl.abort();
await cancelled;
await nextTick();
assert.equal(emitted.at(-1)?.event, "permission_resolved", "the card is closed");
assert.equal(terminal.answer("q3", { "Red or blue?": "Red" }), false, "a late chat answer reaches nobody");

server.close();
console.log("  ✓ claude mod ask");
process.exit(0);
