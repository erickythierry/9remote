import type { Register } from "claude-code";

// The host's SERVER_PORT (host/lib/constants.ts): the mod runs inside Claude Code and cannot import it.
const URL = "http://localhost:2208/api/claude/mod";
const POST_TIMEOUT_MS = 2000;
const ASK_URL = "http://localhost:2208/api/claude/mod/ask";
// The longest $.http.fetch allows; the host gives up first (CLAUDE_QUESTION_WAIT_MS).
const ASK_TIMEOUT_MS = 600000;
const NEXT_URL = "http://localhost:2208/api/claude/mod/next";
// Above the host's hold (CLAUDE_MOD_POLL_MS).
const POLL_TIMEOUT_MS = 30000;
const POLL_MIN_MS = 1000;
const POLL_RETRY_MS = 5000;
// How often streamed text goes to the host.
const STREAM_FLUSH_MS = 100;
// The only commands the host may run here.
const COMMANDS = new Set(["model", "effort"]);

function body(sid: string, event: string, csid: string, data: unknown) {
  return JSON.stringify({ sid, event, csid, data });
}

// The 9Remote terminal this TUI runs in; empty outside one, and then the mod sends nothing.
let sid = "";

export const register: Register = (on) => {
  // A long-poll the host answers with a slash command to run; the next poll carries its result.
  on("session.start", async ($, e, next) => {
    sid = (await $.env.get("NINE_REMOTE_SESSION_ID")) || "";
    if (!sid) return next(e);
    let done: { id: string; ok: boolean } | null = null;
    const poll = async (): Promise<void> => {
      const startedAt = await $.clock.now();
      let cmd: { id?: unknown; command?: unknown; args?: unknown } | null = null;
      try {
        const res = await $.http.fetch(NEXT_URL, { method: "POST", body: JSON.stringify({ sid, done }), timeoutMs: POLL_TIMEOUT_MS });
        done = null;
        cmd = res.ok && res.text ? JSON.parse(res.text) : null;
      } catch {
        cmd = null;
      }
      if (cmd && typeof cmd.id === "string") {
        const allowed = typeof cmd.command === "string" && COMMANDS.has(cmd.command);
        const ok = allowed && await $.command.run({ command: String(cmd.command), args: String(cmd.args ?? "") }).then(() => true, () => false);
        done = { id: cmd.id, ok };
      }
      // An answer that came back at once with nothing (host down, no chat) must not spin the loop.
      const isQuick = !cmd && (await $.clock.now()) - startedAt < POLL_MIN_MS;
      $.clock.after(isQuick ? POLL_RETRY_MS : 0, poll);
    };
    $.clock.after(0, poll);
    return next(e);
  });

  // Not awaited: a turn's first model request waits for these hooks.
  on("turn.start", async ($, e, next) => {
    if (sid && e.agentId === undefined) {
      void $.http.fetch(URL, { method: "POST", body: body(sid, "turn.start", await $.session.id(), { turnId: e.turnId }), timeoutMs: POST_TIMEOUT_MS }).catch(() => undefined);
    }
    return next(e);
  });

  // The response as it streams, so the chat shows text before the transcript has the record.
  on("turn.step", async function* ($, e, next) {
    if (!sid || e.agentId !== undefined) return yield* next(e);
    const csid = await $.session.id();
    let pieces: { kind: string; block: number; text: string }[] = [];
    let sentAt = Date.now();
    // One POST at a time, so the host gets the pieces in order.
    let sending: Promise<unknown> = Promise.resolve();
    const flush = () => {
      if (!pieces.length) return;
      const data = { turnId: e.turnId, step: e.index, pieces };
      pieces = [];
      sentAt = Date.now();
      sending = sending.then(() => $.http.fetch(URL, { method: "POST", body: body(sid, "stream", csid, data), timeoutMs: POST_TIMEOUT_MS }).catch(() => undefined));
    };
    const stream = next(e);
    for await (const chunk of stream) {
      if (chunk.kind === "text" || chunk.kind === "thinking") {
        const last = pieces[pieces.length - 1];
        if (last && last.kind === chunk.kind && last.block === chunk.index) last.text += chunk.text;
        else pieces.push({ kind: chunk.kind, block: chunk.index, text: chunk.text });
        if (Date.now() - sentAt >= STREAM_FLUSH_MS) flush();
      }
      yield chunk;
    }
    flush();
    return await stream.result;
  });

  // Waiting on the person (a question, a dialog, a permission) marks the tab and sends the push.
  on("session.state", async ($, e, next) => {
    if (sid) {
      void $.http.fetch(URL, { method: "POST", body: body(sid, "session.state", await $.session.id(), { status: e.status, waitingFor: e.waitingFor }), timeoutMs: POST_TIMEOUT_MS }).catch(() => undefined);
    }
    return next(e);
  });

  // The context window as the CLI measures it; the transcript has the tokens but not the window.
  on("session.measure", async ($, e, next) => {
    if (sid && e.context.window > 0) {
      void $.http.fetch(URL, { method: "POST", body: body(sid, "session.measure", await $.session.id(), { contextWindow: e.context.window, contextTokens: e.context.tokens }), timeoutMs: POST_TIMEOUT_MS }).catch(() => undefined);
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

  // The question shows in the TUI dialog and in the chat card at once; the first answer wins. An answer in the
  // TUI cancels the chat's request, so the card goes; an answer in the chat closes the dialog.
  on("tool.call", { tool: "AskUserQuestion" }, async ($, e, next) => {
    if (!sid) return next(e);
    const dialog = next(e);
    const stop = new AbortController();
    const fromChat = (async () => {
      const feed = $.http.stream(ASK_URL, { method: "POST", body: JSON.stringify({ sid, id: e.tool_use_id, questions: e.questions }), timeoutMs: ASK_TIMEOUT_MS }, { signal: stop.signal });
      let text = "";
      for await (const piece of feed) if ("text" in piece) text += piece.text;
      const res = await feed.result;
      const answers = res.ok && text ? JSON.parse(text).answers : null;
      return answers && typeof answers === "object" && Object.keys(answers).length ? answers as Record<string, string> : null;
    })().catch(() => null);
    // A chat that hands the question back (no chat, skipped, timed out) leaves the dialog to answer.
    const first = await Promise.race([dialog.then(() => null), fromChat.then((answers) => answers || dialog.then(() => null))]);
    if (!first) {
      stop.abort();
      return dialog;
    }
    return { result: { questions: e.questions, answers: first } };
  }).catch(($, e, next) => next(e));

  on("session.load", async ($, e, next) => {
    const result = await next(e);
    if (sid && result.id) {
      void $.http.fetch(URL, { method: "POST", body: body(sid, "session.load", result.id, {}), timeoutMs: POST_TIMEOUT_MS }).catch(() => undefined);
    }
    return result;
  }).catch(($, e, next) => next(e));
};
