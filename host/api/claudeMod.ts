/**
 * Lifecycle events from the nineremote-bridge mod (host/claudeMod) loaded in a chat's Claude TUI
 * (localhost-only). They tell the chat when a turn starts and ends and which conversation the TUI is on,
 * and let the chat answer an AskUserQuestion with no keys typed into the TUI.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { jsonOk, jsonErr } from "../lib/router.js";
import { globalAiManager } from "../features/ai/aiManager.js";
import { handedBackQuestions } from "../features/ai/claudeTerminal.js";
import { dispatchNotify } from "./notify.js";
import { CLAUDE_SESSION_ID_RE } from "../features/ai/claudeTranscript.js";
import { CLAUDE_MOD_EVENTS, CLAUDE_MOD_POLL_MS, CLAUDE_QUESTION_WAIT_MS, type ClaudeModEvent } from "../features/ai/constants.js";
import { getSessionAgent } from "../features/terminal/statusManager.js";
import { isTuiChatSurface } from "../features/terminal/conversationModes.js";

// A stream batch is 100 ms of text; a long thinking block can still be large.
const MAX_BODY = 256 * 1024;
// Up to four questions, each option with a preview.
const MAX_ASK_BODY = 256 * 1024;

// Terminals the mod marked blocked; only those does the mod release, so a settings hook's blocked stays theirs.
const blockedByMod = new Set<string>();

// The notify type for a session.state change, or null for none. A "dialog open" is any dialog,
// the chat's own /model included: only a wait the agent raised marks the tab.
export function modStateType(sid: string, status: unknown, waitingFor: unknown): "blocked" | "working" | "idle" | null {
  if (status === "waiting" && waitingFor !== "dialog open") {
    blockedByMod.add(sid);
    return "blocked";
  }
  if (status === "waiting" || !blockedByMod.delete(sid)) return null;
  return status === "busy" ? "working" : "idle";
}

export async function handleClaudeModPost(req: IncomingMessage, res: ServerResponse) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) return jsonErr(res, 413, "Too large");
  }
  let msg: { sid?: unknown; event?: unknown; csid?: unknown; data?: unknown } | null;
  try { msg = JSON.parse(body || "{}"); } catch { return jsonErr(res, 400, "Invalid JSON"); }
  const { sid, event, csid, data } = msg || {};
  if (typeof sid !== "string" || typeof event !== "string" || !CLAUDE_MOD_EVENTS.has(event) || typeof csid !== "string" || !CLAUDE_SESSION_ID_RE.test(csid)) {
    return jsonErr(res, 400, "Invalid event");
  }
  const fields = data && typeof data === "object" ? data as Record<string, unknown> : {};
  // The tab status and the push hold in the terminal view too, where no chat card is on screen.
  if (event === "session.state") {
    const type = modStateType(sid, fields.status, fields.waitingFor);
    if (type) dispatchNotify({ type, sessionId: sid, tool: "claude", csid, ev: `mod:${String(fields.waitingFor || fields.status || "")}` });
    return jsonOk(res);
  }
  // A TUI the user started in a plain terminal has no chat to follow it.
  globalAiManager.getSession(sid)?.terminal?.onModEvent(event as ClaudeModEvent, csid, fields);
  jsonOk(res);
}

// The mod's command long-poll: answers a queued slash command, or an empty body after the hold.
// The request carries the result of the command the last poll handed out.
export async function handleClaudeModNext(req: IncomingMessage, res: ServerResponse) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) return jsonErr(res, 413, "Too large");
  }
  let msg: { sid?: unknown; done?: { id?: unknown; ok?: unknown } | null } | null;
  try { msg = JSON.parse(body || "{}"); } catch { return jsonErr(res, 400, "Invalid JSON"); }
  const { sid, done } = msg || {};
  if (typeof sid !== "string") return jsonErr(res, 400, "Invalid poll");
  const terminal = globalAiManager.getSession(sid)?.terminal;
  if (!terminal) return res.end();
  if (done && typeof done.id === "string") terminal.ackModCommand(done.id, done.ok === true);
  const cmd = await terminal.nextModCommand(CLAUDE_MOD_POLL_MS);
  // The mod gave up on this poll: the command waits for the next one.
  if (res.destroyed) {
    if (cmd) terminal.modQueue.unshift(cmd);
    return;
  }
  if (!cmd) return res.end();
  jsonOk(res, cmd);
}

// Holds an AskUserQuestion until the chat answers it. An empty body hands the question back to the TUI dialog.
export async function handleClaudeModAsk(req: IncomingMessage, res: ServerResponse) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_ASK_BODY) return jsonErr(res, 413, "Too large");
  }
  let msg: { sid?: unknown; id?: unknown; questions?: unknown } | null;
  try { msg = JSON.parse(body || "{}"); } catch { return jsonErr(res, 400, "Invalid JSON"); }
  const { sid, id, questions } = msg || {};
  if (typeof sid !== "string" || typeof id !== "string" || !id || !Array.isArray(questions) || !questions.length) {
    return jsonErr(res, 400, "Invalid question");
  }
  const terminal = globalAiManager.getSession(sid)?.terminal;
  // In terminal mode no chat card is on screen; the TUI asks itself.
  if (!terminal || !isTuiChatSurface(getSessionAgent(sid))) return res.end();
  // Esc in the TUI cancels the mod's request: the card must go with it.
  res.on("close", () => { if (!res.writableEnded) terminal.answer(id, null); });
  const answers = await terminal.ask(id, "AskUserQuestion", { questions }, CLAUDE_QUESTION_WAIT_MS);
  if (res.destroyed) return;
  if (!answers || typeof answers !== "object" || !Object.keys(answers).length) {
    handedBackQuestions.add(id);
    return res.end();
  }
  jsonOk(res, { answers });
}
