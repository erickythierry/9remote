import type { Register } from "claude-code";

// The host's SERVER_PORT (host/lib/constants.ts): the mod runs inside Claude Code and cannot import it.
const URL = "http://localhost:2208/api/claude/mod";
const POST_TIMEOUT_MS = 2000;
const ASK_URL = "http://localhost:2208/api/claude/mod/ask";
// The longest $.http.fetch allows; the host gives up first (CLAUDE_QUESTION_WAIT_MS).
const ASK_TIMEOUT_MS = 600000;

function body(sid: string, event: string, csid: string, data: unknown) {
  return JSON.stringify({ sid, event, csid, data });
}

// The 9Remote terminal this TUI runs in; empty outside one, and then the mod sends nothing.
let sid = "";

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    sid = (await $.env.get("NINE_REMOTE_SESSION_ID")) || "";
    return next(e);
  });

  // Not awaited: a turn's first model request waits for these hooks.
  on("turn.start", async ($, e, next) => {
    if (sid && e.agentId === undefined) {
      void $.http.fetch(URL, { method: "POST", body: body(sid, "turn.start", await $.session.id(), { turnId: e.turnId }), timeoutMs: POST_TIMEOUT_MS }).catch(() => undefined);
    }
    return next(e);
  });

  on("turn.complete", async ($, e, next) => {
    const result = await next(e);
    if (sid && e.agentId === undefined) {
      void $.http.fetch(URL, { method: "POST", body: body(sid, "turn.complete", await $.session.id(), { turnId: e.turnId, reason: e.reason, durationMs: e.durationMs }), timeoutMs: POST_TIMEOUT_MS }).catch(() => undefined);
    }
    return result;
  });

  // The chat answers the question in place of the TUI dialog; an empty reply (no chat, skipped, timed out) opens the dialog.
  on("tool.call", { tool: "AskUserQuestion" }, async ($, e, next) => {
    if (!sid) return next(e);
    const res = await $.http.fetch(ASK_URL, { method: "POST", body: JSON.stringify({ sid, id: e.tool_use_id, questions: e.questions }), timeoutMs: ASK_TIMEOUT_MS });
    const answers = res.ok && res.text ? JSON.parse(res.text).answers : null;
    if (!answers || typeof answers !== "object" || !Object.keys(answers).length) return next(e);
    return { result: { questions: e.questions, answers } };
  }).catch(($, e, next) => next(e));

  on("session.load", async ($, e, next) => {
    const result = await next(e);
    if (sid && result.id) {
      void $.http.fetch(URL, { method: "POST", body: body(sid, "session.load", result.id, {}), timeoutMs: POST_TIMEOUT_MS }).catch(() => undefined);
    }
    return result;
  }).catch(($, e, next) => next(e));
};
