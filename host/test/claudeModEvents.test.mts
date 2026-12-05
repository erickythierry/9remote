// The bridge mod's turn events drive the chat's turn state: an aborted turn leaves no
// transcript record, so only the mod can end it, and a /clear moves the chat at once.
// Run: node --import tsx host/test/claudeModEvents.test.mts
import assert from "node:assert/strict";
import { ClaudeTerminal } from "../features/ai/claudeTerminal.js";
import { CLAUDE_MOD_TURN_GRACE_MS } from "../features/ai/constants.js";
import { modStateType } from "../api/claudeMod.js";

// A dialog the chat opened (the /model notice) is no wait on the person; a real wait is released when it ends.
assert.equal(modStateType("s", "waiting", "dialog open"), null);
assert.equal(modStateType("s", "idle", undefined), null, "nothing to release after a dialog");
assert.equal(modStateType("s", "waiting", "input needed"), "blocked");
assert.equal(modStateType("s", "busy", undefined), "working", "answered: back to working");
assert.equal(modStateType("s", "busy", undefined), null, "released once");
assert.equal(modStateType("s", "waiting", "permission prompt"), "blocked");
assert.equal(modStateType("s", "idle", undefined), "idle", "aborted while waiting: no Stop hook will clear it");

const A = "2dd79e54-978d-4739-86b8-63980858cd21";
const B = "6a17911d-5500-411d-99b3-4e19f41c3cc2";
const events: string[] = [];
const session = {
  id: "term-1", destroyed: false, isTurnRunning: false, turnStartedAt: 0, attachmentOffset: 1 as number | null, cliSessionId: A,
  emitNormalized(ev: string) {
    events.push(ev);
    if (ev === "stopped" || ev === "turn_complete") this.isTurnRunning = false;
  }
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const t = new ClaudeTerminal(session as any);
t.followed = A;

t.onModEvent("turn.start", A, { turnId: "t1" });
assert.equal(session.isTurnRunning, true, "turn.start opens the turn");
t.onModEvent("turn.complete", A, { turnId: "t1", reason: "aborted" });
assert.deepEqual(events, ["stopped"], "an aborted turn ends at once");

t.onModEvent("turn.start", A, { turnId: "t2" });
t.onModEvent("turn.complete", A, { turnId: "t2", reason: "answer", durationMs: 1800 });
assert.deepEqual(events, ["stopped"], "an answered turn waits for the transcript first");

t.onModEvent("turn.start", B, { turnId: "x" });
assert.equal(t.modTurnId, "t2", "another conversation's turn is ignored");

t.onModEvent("session.load", B, {});
assert.equal(session.cliSessionId, B, "session.load follows the new conversation");
assert.equal(session.attachmentOffset, null);

await new Promise((r) => setTimeout(r, CLAUDE_MOD_TURN_GRACE_MS + 200));
assert.deepEqual(events, ["stopped", "turn_complete"], "the grace fallback closes a turn the tail never closed");

// session.measure adds the context window, unrecorded; a zero window adds nothing.
const stats: unknown[] = [];
session.emitNormalized = function (ev: string, data?: unknown, record?: boolean) { if (ev === "stats") stats.push({ data, record }); };
t.onModEvent("session.measure", B, { contextWindow: 950000 });
t.onModEvent("session.measure", B, { contextWindow: 0 });
assert.deepEqual(stats, [{ data: { stats: { contextWindow: 950000 } }, record: false }]);
console.log("  ✓ claude mod events");
process.exit(0);
