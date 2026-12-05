// /model and /effort reach the TUI through the bridge mod's long-poll, with no keys typed.
// A command the mod does not confirm in time falls back to typing.
// Run: node --import tsx host/test/claudeModCommand.test.mts
import assert from "node:assert/strict";
import { ClaudeTerminal } from "../features/ai/claudeTerminal.js";
import { CLAUDE_MOD_COMMAND_MS } from "../features/ai/constants.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const t = new ClaudeTerminal({ id: "term-cmd", destroyed: false } as any);

assert.equal(await t.modCommand("model", "sonnet"), false, "no mod yet: the caller types it");

// A poll waits; a command answers it, and the next poll's ack resolves the command.
const poll = t.nextModCommand(10_000);
const sent = t.modCommand("model", "sonnet");
const cmd = await poll;
assert.equal(cmd?.command, "model");
assert.equal(cmd?.args, "sonnet");
t.ackModCommand(cmd!.id, true);
assert.equal(await sent, true, "the mod ran it");

// A command with no poll waiting is queued for the next poll.
const queued = t.modCommand("effort", "low");
const next = await t.nextModCommand(10_000);
assert.equal(next?.command, "effort");
t.ackModCommand(next!.id, false);
assert.equal(await queued, false, "a refused command falls back to typing");

// No poll ever takes it: the timeout drops it from the queue and the caller types it.
const lost = t.modCommand("model", "opus");
assert.equal(await lost, false);
assert.equal(t.modQueue.length, 0, "a timed-out command is not run later");
assert.equal(await t.nextModCommand(10), null, "an empty poll answers null");

console.log(`  ✓ claude mod command (fallback after ${CLAUDE_MOD_COMMAND_MS} ms)`);
process.exit(0);
