// Text the bridge mod streams shows at once; the transcript record of the same text must not draw it twice,
// whichever side arrives first.
// Run: node --import tsx host/test/claudeModStream.test.mts
import assert from "node:assert/strict";
import { ClaudeTerminal, takeUnshown } from "../features/ai/claudeTerminal.js";

const A = "2dd79e54-978d-4739-86b8-63980858cd21";
const shown: string[] = [];
const session = { id: "term-stream", destroyed: false, isTurnRunning: false, turnStartedAt: 0,
  emitNormalized: (event: string, data: { text?: string }) => { if (event === "delta" || event === "thinking") shown.push(`${event}:${data.text}`); } };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const t = new ClaudeTerminal(session as any);
t.followed = A;
t.onModEvent("turn.start", A, { turnId: "t1" });

// Stream first, transcript after: the record adds nothing.
t.onModEvent("stream", A, { pieces: [{ kind: "thinking", block: 0, text: "hmm" }, { kind: "text", block: 1, text: "Hello " }] });
t.onModEvent("stream", A, { pieces: [{ kind: "text", block: 1, text: "world" }] });
assert.equal(t.unstreamed("thinking", "hmm"), "");
assert.equal(t.unstreamed("delta", "Hello world"), "");
assert.deepEqual(shown, ["thinking:hmm", "delta:Hello ", "delta:world"]);

// The record lands while the stream is still mid-block: only the missing tail shows.
shown.length = 0;
t.onModEvent("stream", A, { pieces: [{ kind: "text", block: 0, text: "Second " }] });
assert.equal(t.unstreamed("delta", "Second answer"), "answer");
// The stream always finishes its block: the piece the tail already drew is skipped.
t.onModEvent("stream", A, { pieces: [{ kind: "text", block: 0, text: "answer" }] });

// Transcript first (the mod's POST lagged): the late stream piece is skipped.
assert.equal(t.unstreamed("delta", "Third"), "Third");
t.onModEvent("stream", A, { pieces: [{ kind: "text", block: 0, text: "Third" }] });
assert.deepEqual(shown, ["delta:Second "], "a late stream piece of text the tail drew is not drawn again");

// A record that does not match the stream is drawn whole, and the record is dropped.
const ahead = { delta: "abc", thinking: "" };
const behind = { delta: "", thinking: "" };
assert.equal(takeUnshown(ahead, "delta", "xyz", behind), "xyz");
assert.equal(ahead.delta, "");

// Without the mod the tail is the only source and passes through untouched.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const plain = new ClaudeTerminal({ id: "term-plain", destroyed: false } as any);
assert.equal(plain.unstreamed("delta", "Hi"), "Hi");
assert.equal(plain.unstreamed("delta", "Hi"), "Hi");

console.log("  ✓ claude mod stream");
process.exit(0);
