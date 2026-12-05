/**
 * Lifecycle events from the nineremote-bridge mod (host/claudeMod) loaded in a chat's Claude TUI
 * (localhost-only). They tell the chat when a turn starts and ends and which conversation the TUI is on.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { jsonOk, jsonErr } from "../lib/router.js";
import { globalAiManager } from "../features/ai/aiManager.js";
import { CLAUDE_SESSION_ID_RE } from "../features/ai/claudeTranscript.js";
import { CLAUDE_MOD_EVENTS, type ClaudeModEvent } from "../features/ai/constants.js";

const MAX_BODY = 16 * 1024;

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
  // A TUI the user started in a plain terminal has no chat to follow it.
  globalAiManager.getSession(sid)?.terminal?.onModEvent(event as ClaudeModEvent, csid, data && typeof data === "object" ? data : {});
  jsonOk(res);
}
