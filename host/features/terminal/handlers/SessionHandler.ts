import pty from "node-pty";
import type { IPty } from "node-pty";
import type { Server, Socket } from "socket.io";
import * as daemonClient from "../ptyDaemonClient.js";
import { getDefaultShell, getDefaultCwd, buildShellEnv, saveSessionBuffer, loadSessionBuffer, deleteSessionBuffer, saveSessionMetadata, saveWorkspaces, loadSessionNote, saveSessionNote, deleteSessionNote, UPLOAD_DIR } from "../ptyHelper.js";
import type { TerminalSession, TerminalSessionState, WorkspaceRecord } from "../ptyHelper.js";
import { resolveShell, getShellList, SESSION_NAME_MAX, AUTO_NAME_RE, OUTPUT_SLICE_BYTES } from "../constants.js";
import { createLogger } from "../../../lib/logger.js";

const capsLogger = createLogger("terminal");
import { listAgentClis, isCatalogAgent, agentRenameCommand, agentIdFromProcess } from "../agentCatalog.js";
import { addCustomAgent, removeCustomAgent } from "../customAgents.js";
import { learnLauncherProfiles } from "../../ai/claudeProfile.js";
import { enableToolHook } from "../hookManager.js";
import { syncMcpConfig } from "../../../mcp/mcpConfig.js";
import { listAgentSessions, matchLiveSessions, conversationTitle, deleteAgentSession, searchAgentSessions } from "../agentHistory.js";
import { getLiveConversations, forgetSession, claimResumedConversation, getConversation, getSessionAgent, setSessionAgent } from "../statusManager.js";
import { setSessionMode, sendTerminalInput, CLEAR_LINE } from "../sessionMode.js";
import { engineFromAgent } from "../conversationModes.js";
import { isCodespaces } from "../codespaceManager.js";
import { broadcast } from "../../../transport/broadcast.js";
import { isSensitivePath } from "../../fileExplorer/pathGuard.js";
import { currentSeq, getGap, clearSession } from "../seqStore.js";
import { globalAiManager } from "../../ai/aiManager.js";
import { queueSkillInstall } from "../../browserUse/skill.js";
import { aiHistoryChunk } from "../../ai/aiEventSlice.js";
import { AI_REPLAY_BYTES } from "../../ai/constants.js";
import fs from "fs";
import path from "path";

const MAX_BUFFER = 2 * 1024 * 1024;
const JOIN_REPLAY_SIZE = 256 * 1024; // 256KB tail on join — keep join latency low
const PERSISTENCE_MODE: string = "daemon";
const RESPAWN_DEFAULT_COLS = 80;
const RESPAWN_DEFAULT_ROWS = 24;
const RESPAWN_MIN_COLS = 10;
const RESPAWN_MIN_ROWS = 2;

type Ack = (response: unknown) => void;
type Workspace = WorkspaceRecord & { hiddenRepos?: string[] };
// Only the fields this handler reads from a daemon join result.
type JoinResult = { success: boolean; cwd?: string; total?: number; replaySize?: number; error?: string };
const isAck = (value: unknown): value is Ack => typeof value === "function";
const errMsg = (e: unknown): string => (e as { message: string }).message;

// Export destroyer so non-socket callers tear down sessions through the same code path.
let sessionDestroyer: ((sessionId: string) => Promise<boolean>) | null = null;
export async function destroySessionById(sessionId: string): Promise<boolean> {
  if (!sessionDestroyer) return false;
  return await sessionDestroyer(sessionId);
}

// Resolve cols/rows for respawned PTY, falling back to 80x24 if missing or below minimum.
export function pickRespawnSize(session: { lastCols?: number | null; lastRows?: number | null } | null | undefined): { cols: number; rows: number } {
  const cols = session?.lastCols;
  const rows = session?.lastRows;
  if (typeof cols === "number" && typeof rows === "number" && Number.isInteger(cols) && Number.isInteger(rows) && cols >= RESPAWN_MIN_COLS && rows >= RESPAWN_MIN_ROWS) {
    return { cols, rows };
  }
  return { cols: RESPAWN_DEFAULT_COLS, rows: RESPAWN_DEFAULT_ROWS };
}

// Check if terminal name was auto-generated rather than user-assigned.
function isAutoNamed(session: TerminalSessionState | null | undefined): boolean {
  if (session?.autoNamed === true) return true;
  if (session?.autoNamed === false) return false;
  return AUTO_NAME_RE.test(session?.name || "");
}

function fitName(title: string | null | undefined): string {
  const text = String(title || "").trim();
  if (!text) return "";
  return text.length > SESSION_NAME_MAX ? `${text.slice(0, SESSION_NAME_MAX - 1)}…` : text;
}

// Live terminals shaped for matchLiveSessions: conversation/prompt signals plus
// start time and cwd for the correlation fallbacks.
function liveHistoryRows(sessions: Map<string, TerminalSession>) {
  return getLiveConversations().map((l) => {
    const session = sessions.get(l.sessionId);
    return { ...l, startedAt: session?.createdAt || null, cwd: session?.cwd || session?.workspacePath || null };
  });
}

async function nameOneSession(io: Server, sessions: Map<string, TerminalSession>, sessionId: string): Promise<boolean> {
  const session = sessions.get(sessionId);
  if (!session || !isAutoNamed(session)) return false;
  const conv = getConversation(sessionId);
  const agent = conv?.agent || getSessionAgent(sessionId);
  const cwd = session.cwd || session.workspacePath;
  if (!agent || !cwd) return false;
  // Rescan sessions cache only if conversation is missing.
  const rows = await listAgentSessions({ cwd });
  // The engine, not the surface: a chat UI session records "claude-ui", which is no
  // store's id — the transcript source is keyed by engine.
  const engine = engineFromAgent(agent) || agent;
  // Prefer CLI-reported thread name over initial prompt from transcript.
  const named = globalAiManager.getSession(sessionId)?.threadTitle;
  // With a recorded id the title is exact; without one (hook reports no id) the
  // history list's prompt/cwd heuristic is the only signal — same single-candidate
  // rule the modal itself tags rows with.
  const matched = conv
    ? conversationTitle(engine, conv.id, cwd)
    : matchLiveSessions(rows, liveHistoryRows(sessions)).find((r) => r.openSessionId === sessionId)?.title || "";
  let title = named || matched;
  if (!title && conv) {
    await listAgentSessions({ cwd, fresh: true });
    title = conversationTitle(engine, conv.id, cwd);
  }
  if (!title) {
    title = matchLiveSessions(rows, liveHistoryRows(sessions)).find((r) => r.openSessionId === sessionId)?.title || "";
  }
  const name = fitName(title);
  if (!name || name === session.name) return false;
  session.name = name;
  session.autoNamed = true;
  broadcast(io, "session-renamed", { sessionId, name });
  return true;
}

// Sync auto-named terminal titles with their active conversation names.
export async function syncAutoNames(io: Server, sessions: Map<string, TerminalSession>, sessionId: string | null = null): Promise<void> {
  const ids = sessionId ? [sessionId] : [...sessions.keys()];
  let changed = false;
  for (const id of ids) {
    if (await nameOneSession(io, sessions, id)) changed = true;
  }
  if (changed) saveSessionMetadata(sessions);
}

// The conversation follows the terminal's new name: through the adapter when the
// chat pane owns the CLI, else as the TUI's own rename command typed into the PTY.
// Terminal-mode needs a tracked conversation (its CLI still owns the terminal) and
// an engine with a TUI rename — anything else keeps the name on our side only.
async function pushRenameToConversation(sessions: Map<string, TerminalSession>, sessionId: string, rawName?: string): Promise<void> {
  // The name rides a PTY input line and RPC payloads — control chars are noise there.
  const name = String(rawName || "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, SESSION_NAME_MAX);
  if (!name) return;
  const ai = globalAiManager.getSession(sessionId);
  if (ai) {
    await ai.renameConversation(name);
    return;
  }
  const conv = getConversation(sessionId);
  if (!conv) return;
  const agentId = engineFromAgent(conv.agent) || conv.agent;
  const cmd = agentRenameCommand(agentId);
  if (!cmd) return;
  const session = sessions.get(sessionId);
  // The tracked conversation can outlive its TUI (exit → the shell reading is not
  // confirmed yet), and a live agent's own tool can hold the foreground — only
  // the agent TUI itself in front may take the line; a miss just skips the sync.
  const foreground = session?.daemon && daemonClient.isConnected()
    ? (await daemonClient.listSessions().catch(() => [])).find((s) => s.id === sessionId)?.foregroundProcess
    : session?.pty ? path.basename(session.pty.process || "") : null;
  if (agentIdFromProcess(foreground) !== agentId) return;
  // Metachars are worthless in a title and lethal if a guard miss ever lands the
  // line in a shell — drop them from the typed line only (adapters get the full name).
  const safeName = name.replace(/[;&|`$<>\\()]/g, " ").replace(/\s+/g, " ").trim();
  if (!safeName) return;
  // CLEAR_LINE wipes whatever the user is mid-typing so the command lands whole.
  sendTerminalInput(sessionId, session, `${CLEAR_LINE}${cmd} ${safeName}\r`);
}

// Walk chunks from the end — avoid joining full ≤2MB buffer just to keep a tail
function takeBufferTail(chunks: string[], maxLen: number): string {
  if (!chunks?.length || maxLen <= 0) return "";
  let remaining = maxLen;
  const parts: string[] = [];
  for (let i = chunks.length - 1; i >= 0 && remaining > 0; i--) {
    const chunk = chunks[i];
    if (chunk.length <= remaining) {
      parts.push(chunk);
      remaining -= chunk.length;
    } else {
      parts.push(chunk.slice(chunk.length - remaining));
      remaining = 0;
    }
  }
  parts.reverse();
  let tail = parts.join("");
  // The byte cut can land mid-ANSI-sequence — the head then starts with a fragment (e.g.
  // ";36;138;61m" missing "\x1b[38;2") which xterm mis-parses. Skip to the next ESC so the replay
  // starts on a clean boundary. Bounded so we never discard a large prefix.
  if (tail.length > 1 && tail.charCodeAt(0) !== 0x1b) {
    const limit = Math.min(tail.length, 512);
    for (let i = 1; i < limit; i++) {
      if (tail.charCodeAt(i) === 0x1b) { tail = tail.slice(i); break; }
    }
  }
  return tail;
}

function attachPtyListeners(ptyProcess: IPty, sessionId: string, sessionData: TerminalSession & { buffer: string[] }, io: Server, sessions: Map<string, TerminalSession>): void {
  let saveTimeout: ReturnType<typeof setTimeout> | null = null;

  ptyProcess.onData((data) => {
    sessionData.buffer.push(data);
    // Trim by char length keeping the tail — avoids cutting whole chunks mid-ANSI
    const size = sessionData.buffer.reduce((s, c) => s + c.length, 0);
    if (size > MAX_BUFFER) sessionData.buffer = [takeBufferTail(sessionData.buffer, MAX_BUFFER)];
    broadcast(io, "output", { sessionId, data: Buffer.from(data, "utf-8") });
    if (PERSISTENCE_MODE === "buffer") {
      if (saveTimeout) clearTimeout(saveTimeout);
      saveTimeout = setTimeout(() => saveSessionBuffer(sessionId, sessionData.buffer, PERSISTENCE_MODE), 2000);
    }
  });

  ptyProcess.onExit(({ exitCode }) => {
    console.log(`PTY exited: sessionId=${sessionId}, code=${exitCode}`);
    if (PERSISTENCE_MODE === "buffer" && sessionData.buffer.length > 0) {
      saveSessionBuffer(sessionId, sessionData.buffer, PERSISTENCE_MODE);
    }
    sessions.delete(sessionId);
    deleteSessionBuffer(sessionId);
    clearSession(sessionId); // drop seq counter + gap ring
    forgetSession(sessionId);
    broadcast(io, "sessionClosed", sessionId);
  });
}

export function setupSessionHandlers(socket: Socket, io: Server, sessions: Map<string, TerminalSession>, workspaces: Map<string, Workspace>, sessionWorkspaces: Record<string, string>, sessionOrder: string[] = []): void {
  const persist = () => saveWorkspaces(workspaces, sessionWorkspaces, sessionOrder);

  // Both names are broadcast during transition so clients on previous versions refresh.
  const broadcastChanged = () => {
    broadcast(io, "workspacesChanged");
    broadcast(io, "groupsChanged");
  };

  // Tear down a session across daemon/PTY paths without broadcasting.
  const destroySession = async (sessionId: string): Promise<boolean> => {
    const session = sessions.get(sessionId);
    if (!session) return false;
    globalAiManager.destroySession(sessionId);
    if (session.daemon && daemonClient.isConnected()) {
      try {
        await daemonClient.deleteSession(sessionId);
      } catch (e) {
        return false;
      }
    } else if (session.pty) {
      session.pty.kill();
      deleteSessionBuffer(sessionId);
    }
    sessions.delete(sessionId);
    clearSession(sessionId); // drop seq counter + gap ring
    forgetSession(sessionId);
    if (sessionWorkspaces[sessionId]) { delete sessionWorkspaces[sessionId]; persist(); }
    deleteSessionNote(sessionId);
    saveSessionMetadata(sessions);
    return true;
  };
  sessionDestroyer = destroySession;

  socket.on("getSessions", async (callback: Ack) => {
    capsLogger.info("[diag] getSessions arrived (socket ready to answer)");
    try {
      const list = [];
      // Fetch live cwd for daemon sessions (OSC 7 updates daemon-side, not agent cache).
      // One daemon round-trip for every session instead of one per session: the old
      // per-session getSessionCwd loop was N serial RPCs with a 5s timeout each.
      const useDaemon = PERSISTENCE_MODE === "daemon" && daemonClient.isConnected();
      const liveCwds = new Map<string, string>();
      if (useDaemon) {
        const live = await daemonClient.listSessions().catch(() => []);
        for (const entry of live) {
          if (entry.cwd) liveCwds.set(entry.id, entry.cwd);
        }
      }
      for (const [id, session] of sessions) {
        let cwd = session.cwd;
        if (useDaemon && session.daemon) {
          const liveCwd = liveCwds.get(id);
          if (liveCwd) { cwd = liveCwd; if (session.cwd !== liveCwd) session.cwd = liveCwd; }
        }
        const workspaceId = sessionWorkspaces[id] || null;
        list.push({
          id, name: session.name, createdAt: session.createdAt, restored: session.restored || false,
          shellId: session.shellId, shellLabel: session.shellLabel, cwd,
          workspaceId,
          // workspacePath is fixed at creation: a `cd` must not move a terminal to another
          // workspace. cwd above is the live one, for display only.
          workspacePath: session.workspacePath || workspaces.get(workspaceId || "")?.path || null,
          groupId: workspaceId, // legacy field, drop at 2.6
          agent: session.agent || getSessionAgent(id) || null
        });
      }
      // Sort by persisted order; unranked ids (new sessions) fall to the end, stable
      const rank = new Map(sessionOrder.map((id, i): [string, number] => [id, i]));
      list.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
      callback(list); capsLogger.info(`[diag] getSessions ack → ${list.length} sessions`);
    } catch (error) {
      console.error("Failed to list sessions:", error);
      callback([]);
    }
  });

  socket.on("getShells", (callback: Ack) => {
    callback({ platform: process.platform, shells: getShellList() });
  });

  const listWorkspaces = (callback: Ack) => {
    capsLogger.info(`[diag] getWorkspaces arrived+ack → ${workspaces.size} workspaces`);
    callback(Array.from(workspaces.values()));
  };

  const createWorkspace = ({ name, path: wsPath }: { name?: string; path?: string }, callback: Ack) => {
    // Validate path points to a real directory if supplied.
    let resolvedPath: string | null = null;
    if (wsPath) {
      if (isSensitivePath(wsPath)) return callback({ success: false, error: "Access denied" });
      try {
        if (!fs.existsSync(wsPath) || !fs.statSync(wsPath).isDirectory()) {
          return callback({ success: false, error: "Path is not a directory" });
        }
        resolvedPath = path.resolve(wsPath);
      } catch (error) {
        return callback({ success: false, error: errMsg(error) });
      }
    }
    const existing = resolvedPath && [...workspaces.values()].find((w) => w.path === resolvedPath);
    if (existing) return callback({ success: true, workspace: existing, group: existing });

    const id = `ws-${Date.now()}`;
    const workspace: Workspace = {
      id,
      name: name || (resolvedPath ? path.basename(resolvedPath) : "Workspace"),
      path: resolvedPath,
      createdAt: Date.now()
    };
    workspaces.set(id, workspace);
    persist();
    broadcastChanged();
    callback({ success: true, workspace, group: workspace });
  };

  const renameWorkspace = ({ workspaceId, groupId, name }: { workspaceId?: string; groupId?: string; name: string }, callback: Ack) => {
    const id = workspaceId || groupId || "";
    const workspace = workspaces.get(id);
    if (!workspace) return callback({ success: false, error: "Workspace not found" });
    workspace.name = name;
    persist();
    broadcastChanged();
    callback({ success: true });
  };

  const deleteWorkspace = async ({ workspaceId, groupId }: { workspaceId?: string; groupId?: string }, callback: Ack) => {
    const id = workspaceId || groupId || "";
    if (!workspaces.delete(id)) return callback({ success: false, error: "Workspace not found" });
    try {
      const targetIds = Object.keys(sessionWorkspaces).filter((sid) => sessionWorkspaces[sid] === id);
      for (const sid of targetIds) {
        const session = sessions.get(sid);
        // Clean up AI session alongside terminal so process does not orphan.
        globalAiManager.destroySession(sid);
        if (session) {
          if (session.daemon && daemonClient.isConnected()) {
            try { await daemonClient.deleteSession(sid); } catch {}
          } else if (session.pty) {
            session.pty.kill();
            deleteSessionBuffer(sid);
          }
          sessions.delete(sid);
          clearSession(sid); // drop seq counter + gap ring
          forgetSession(sid);
          broadcast(io, "sessionClosed", sid);
        }
        delete sessionWorkspaces[sid];
      }
      persist();
      broadcastChanged();
      callback({ success: true });
    } catch (error) {
      console.error("Failed to delete workspace:", error);
      callback({ success: false, error: errMsg(error) });
    }
  };

  const moveSession = ({ sessionId, workspaceId, groupId }: { sessionId: string; workspaceId?: string; groupId?: string }, callback: Ack) => {
    const id = workspaceId ?? groupId;
    if (id && workspaces.has(id)) {
      sessionWorkspaces[sessionId] = id;
      const session = sessions.get(sessionId);
      if (session) session.workspacePath = workspaces.get(id)?.path || null;
    } else {
      delete sessionWorkspaces[sessionId];
    }
    persist();
    broadcastChanged();
    callback({ success: true });
  };

  // Repos the user marked as reference-only. Stored per workspace on the agent, so the
  // choice follows the machine rather than one browser.
  const setHiddenRepos = ({ workspaceId, paths }: { workspaceId: string; paths?: string[] }, callback?: Ack) => {
    const workspace = workspaces.get(workspaceId);
    if (!workspace) return callback?.({ success: false, error: "Workspace not found" });
    workspace.hiddenRepos = Array.isArray(paths) ? [...new Set(paths.filter((p) => typeof p === "string"))] : [];
    persist();
    broadcastChanged();
    callback?.({ success: true, hiddenRepos: workspace.hiddenRepos });
  };

  socket.on("setWorkspaceHiddenRepos", setHiddenRepos);
  socket.on("getWorkspaces", listWorkspaces);
  socket.on("createWorkspace", createWorkspace);
  socket.on("renameWorkspace", renameWorkspace);
  socket.on("deleteWorkspace", deleteWorkspace);
  socket.on("moveSession", moveSession);

  // Legacy group aliases — a client on the previous version still works. Drop at 2.6.
  socket.on("getGroups", listWorkspaces);
  socket.on("createGroup", createWorkspace);
  socket.on("renameGroup", renameWorkspace);
  socket.on("deleteGroup", deleteWorkspace);

  socket.on("reorderSession", ({ orderedIds }: { orderedIds?: string[] }, callback?: Ack) => {
    if (!Array.isArray(orderedIds)) return callback?.({ success: false, error: "orderedIds required" });
    const moving = new Set(orderedIds);
    // Rebuild global order: keep others in place, splice the workspace's ids into their first slot
    const rest = sessionOrder.filter((id) => !moving.has(id));
    const others = [...sessions.keys()].filter((id) => !moving.has(id) && !rest.includes(id));
    sessionOrder.length = 0;
    sessionOrder.push(...rest, ...others, ...orderedIds);
    persist();
    broadcastChanged();
    callback?.({ success: true });
  });

  // The Map's insertion order IS the persisted workspace order; ids not listed keep their relative order at the end.
  socket.on("reorderWorkspace", ({ orderedIds }: { orderedIds?: string[] }, callback?: Ack) => {
    if (!Array.isArray(orderedIds)) return callback?.({ success: false, error: "orderedIds required" });
    const entries = [...workspaces.entries()];
    const byId = new Map(entries);
    const listed = orderedIds.filter((id, i) => byId.has(id) && orderedIds.indexOf(id) === i);
    const rest = entries.filter(([id]) => !listed.includes(id));
    workspaces.clear();
    for (const id of listed) workspaces.set(id, byId.get(id)!);
    for (const [id, workspace] of rest) workspaces.set(id, workspace);
    persist();
    broadcastChanged();
    callback?.({ success: true });
  });

  // TUI agent CLIs detected on PATH (cached) — powers the new-terminal modal
  socket.on("getAgentClis", (_payload: unknown, callback?: Ack) => {
    if (isAck(_payload)) callback = _payload; // bare-emit legacy shape
    callback?.({ success: true, agents: listAgentClis() });
  });

  // Only a catalog agent can be a base: it carries the resume/rename/hook behaviour.
  socket.on("addCustomAgent", ({ label, base, cmd }: { label?: string; base?: string; cmd?: string } = {}, callback?: Ack) => {
    if (!isCatalogAgent(base)) return callback?.({ success: false, error: "Unknown base agent" });
    const res = addCustomAgent({ label, base, cmd });
    if (res.error) return callback?.({ success: false, error: res.error });
    // A new claude launcher may bring its own profile: learn it, then give it the hooks and MCP entry.
    if (base === "claude") {
      learnLauncherProfiles();
      enableToolHook("claude");
      try { syncMcpConfig(); } catch {}
    }
    callback?.({ success: true, agent: res.agent });
  });

  socket.on("removeCustomAgent", ({ id }: { id?: string } = {}, callback?: Ack) => {
    callback?.({ success: removeCustomAgent(id) });
  });

  // List past agent CLI conversations for a directory to resume in place.
  socket.on("getAgentSessions", async ({ cwd, limit }: { cwd?: string; limit?: number } = {}, callback?: Ack) => {
    const rows = await listAgentSessions({ cwd, limit });
    callback?.({ success: true, sessions: matchLiveSessions(rows, liveHistoryRows(sessions)) });
    syncAutoNames(io, sessions);
  });

  // Global conversation search: every directory's transcripts, content included.
  socket.on("searchAgentSessions", async ({ query }: { query?: string } = {}, callback?: Ack) => {
    const { sessions: found, truncated } = await searchAgentSessions({ query });
    callback?.({ success: true, sessions: matchLiveSessions(found, liveHistoryRows(sessions)), truncated });
  });

  // Claim conversation immediately on resume rather than waiting for first CLI hook.
  socket.on("claimAgentSession", ({ sessionId, agent, conversationId }: { sessionId?: string; agent?: string; conversationId?: string } = {}, callback?: Ack) => {
    claimResumedConversation(sessionId, { agent, sessionId: conversationId });
    queueSkillInstall(engineFromAgent(agent) || agent);
    syncAutoNames(io, sessions, sessionId);
    callback?.({ success: true });
  });

  // Move a terminal between the agent CLI in it and the chat UI, on the exact
  // conversation it is already running.
  socket.on("setSessionMode", async ({ sessionId, mode }: { sessionId?: string; mode?: string } = {}, callback?: Ack) => {
    try {
      if (!sessionId) { callback?.({ success: false, error: "Missing sessionId" }); return; }
      const res = await setSessionMode(sessionId, mode || "term", { sessions, io });
      if (res.success) saveSessionMetadata(sessions);
      callback?.(res);
    } catch (err) {
      capsLogger.error(`setSessionMode failed: ${errMsg(err)}`);
      callback?.({ success: false, error: errMsg(err) });
    }
  });

  socket.on("deleteAgentSession", async ({ agent, sessionId, cwd }: { agent?: string; sessionId?: string; cwd?: string } = {}, callback?: Ack) => {
    try {
      const ok = await deleteAgentSession({ agent, sessionId, cwd });
      callback?.({ success: ok });
    } catch (err) {
      callback?.({ success: false, error: errMsg(err) });
    }
  });

  socket.on("createSession", async ({ name, shellId, workspaceId, groupId, cwd, nameIsAuto, agent, replaces }: { name?: string; shellId: string | null; workspaceId?: string; groupId?: string; cwd?: string; nameIsAuto?: boolean; agent?: string | { id?: string }; replaces?: string }, callback: Ack) => {
    const sessionId = `session-${Date.now()}`;
    const wsId = workspaceId ?? groupId;
    const workspace = wsId ? workspaces.get(wsId) : null;
    const agentId = typeof agent === "string" ? agent : agent?.id || null;
    // Just-in-time browserUse skill — installs only if the feature is enabled.
    if (agentId) queueSkillInstall(engineFromAgent(agentId) || agentId);

    try {
      const shellConfig = resolveShell(shellId);
      const shellEnv = buildShellEnv();
      shellEnv.NINE_REMOTE_SESSION_ID = sessionId;
      // cwd comes from the client (a folder picked in the tree, or the last session's cwd);
      // validate at this trust boundary — fall back to the workspace root, then the default.
      let resolvedCwd = getDefaultCwd(isCodespaces());
      // A malformed cwd (NUL byte, non-string) makes existsSync throw
      const usable = (dir: string | null | undefined): string | boolean | null | undefined => {
        try { return dir && !isSensitivePath(dir) && fs.existsSync(dir); } catch { return false; }
      };
      if (workspace?.path && usable(workspace.path)) resolvedCwd = workspace.path;
      if (cwd && usable(cwd)) resolvedCwd = cwd;
      const workspacePath = workspace?.path || null;

      // Auto-named terminals track conversation title; user-named terminals are not renamed.
      const autoNamed = !name || nameIsAuto === true;
      const autoName = name || `Term ${sessions.size + 1}`;

      // A replacement is one transaction: the new terminal exists before the old one
      // is announced as gone, so no client ever sees a list (or a pane row) without it.
      // The retired id travels on the ack so the caller can hand its slot over.
      // Display order = persisted rank for live sessions, then the rest in creation order.
      const displayOrder = (): string[] => {
        const ranked = sessionOrder.filter((id) => sessions.has(id));
        const seen = new Set(ranked);
        for (const id of sessions.keys()) if (!seen.has(id)) ranked.push(id);
        return ranked;
      };
      const retire = async (result: { success: true; sessionId: string; shellLabel: string | null }) => {
        const replacing = replaces && replaces !== result.sessionId;
        const slot = replacing ? displayOrder().indexOf(replaces) : -1;
        const retired = replacing && await destroySession(replaces);
        // The new id has no rank yet, so it would sort to the end — hand it the
        // retired session's slot instead, matching what the pane strip already does.
        if (retired && slot !== -1) {
          const order = displayOrder().filter((id) => id !== result.sessionId);
          order.splice(Math.min(slot, order.length), 0, result.sessionId);
          sessionOrder.length = 0;
          sessionOrder.push(...order);
          persist();
        }
        broadcast(io, "sessionsChanged");
        callback({ ...result, replaced: retired ? replaces : null });
        if (retired) broadcast(io, "sessionClosed", replaces);
      };

      if (PERSISTENCE_MODE === "daemon" && daemonClient.isConnected()) {
        const result = await daemonClient.createSession(autoName, 80, 24, shellId, sessionId, resolvedCwd);
        if (result.success) {
          if (agentId) setSessionAgent(result.sessionId, agentId);
          sessions.set(result.sessionId, { daemon: true, name: autoName, autoNamed, createdAt: Date.now(), cwd: result.cwd, workspacePath, shellId: result.shellId, shellLabel: result.shellLabel, agent: agentId });
          if (workspace) { sessionWorkspaces[result.sessionId] = workspace.id; persist(); }
          saveSessionMetadata(sessions);
          await retire({ success: true, sessionId: result.sessionId, shellLabel: result.shellLabel });
        } else {
          callback({ success: false, error: result.error });
        }
        return;
      }

      const ptyProcess = pty.spawn(shellConfig.path, shellConfig.args, { name: "xterm-256color", cols: 80, rows: 24, cwd: resolvedCwd, env: shellEnv, useConpty: false });
      if (agentId) setSessionAgent(sessionId, agentId);
      const sessionData = { pty: ptyProcess, name: autoName, autoNamed, createdAt: Date.now(), buffer: [], cwd: resolvedCwd, workspacePath, shellId: shellConfig.id, shellLabel: shellConfig.label, agent: agentId };

      attachPtyListeners(ptyProcess, sessionId, sessionData, io, sessions);
      sessions.set(sessionId, sessionData);
      if (workspace) { sessionWorkspaces[sessionId] = workspace.id; persist(); }
      await retire({ success: true, sessionId, shellLabel: shellConfig.label });
    } catch (error) {
      console.error("Failed to create session:", error);
      callback({ success: false, error: errMsg(error) });
    }
  });

  socket.on("joinSession", async (payload: string | { sessionId: string; cols?: number; rows?: number }, callback: Ack) => {
    // Accept {sessionId, cols, rows} or legacy bare sessionId; use client size for respawned PTY.
    const sessionId = typeof payload === "string" ? payload : payload?.sessionId;
    const joinCols = typeof payload === "object" ? payload?.cols : undefined;
    const joinRows = typeof payload === "object" ? payload?.rows : undefined;
    let session = sessions.get(sessionId);

    // Session gone (daemon killed / restarted, metadata lost) → recreate a fresh PTY in the same tab
    if (!session && PERSISTENCE_MODE === "daemon" && daemonClient.isConnected()) {
      try {
        const autoName = `Term ${sessions.size + 1}`;
        const cwd = getDefaultCwd(isCodespaces());
        const { cols, rows } = pickRespawnSize({ lastCols: joinCols, lastRows: joinRows });
        const created = await daemonClient.createSession(autoName, cols, rows, undefined, sessionId, cwd);
        if (!created.success) return callback({ success: false, error: created.error });
        session = { daemon: true, name: autoName, createdAt: Date.now(), cwd: created.cwd, shellId: created.shellId, shellLabel: created.shellLabel, lastCols: cols, lastRows: rows };
        sessions.set(sessionId, session);
        saveSessionMetadata(sessions);
        const result: JoinResult = await daemonClient.joinSession(sessionId);
        return callback({ success: result.success, name: session.name, cwd: result.cwd || session.cwd, recreated: true, error: result.error });
      } catch (e) {
        return callback({ success: false, error: errMsg(e) });
      }
    }

    if (!session) return callback({ success: false, error: "Session not found" });

    if (session.daemon && daemonClient.isConnected()) {
      try {
        // Session lost after daemon respawn → recreate PTY with same id + title + prior cwd (buffer gone, metadata kept)
        if (session.needsRespawn) {
          const { cols, rows } = pickRespawnSize({ lastCols: joinCols ?? session.lastCols, lastRows: joinRows ?? session.lastRows });
          const created = await daemonClient.createSession(session.name, cols, rows, session.shellId, sessionId, session.cwd);
          if (!created.success) return callback({ success: false, error: created.error });
          delete session.needsRespawn;
          session.cwd = created.cwd;
          session.shellLabel = created.shellLabel;
          session.lastCols = cols;
          session.lastRows = rows;
          saveSessionMetadata(sessions);
        }
        const result: JoinResult = await daemonClient.joinSession(sessionId);
        // Persist live cwd (user may have cd'd) — agent is source of truth
        if (result.cwd && result.cwd !== session.cwd) { session.cwd = result.cwd; saveSessionMetadata(sessions); }
        callback({ success: result.success, name: session.name, cwd: result.cwd || session.cwd, total: result.total || 0, replaySize: result.replaySize || 0, error: result.error });
      } catch (e) {
        callback({ success: false, error: errMsg(e) });
      }
      return;
    }

    if (session.needsRestore && PERSISTENCE_MODE === "buffer") {
      try {
        const shell = getDefaultShell();
        const shellArgs = process.platform === "win32" ? [] : ["-l"];
        const cwd = getDefaultCwd(isCodespaces());
        const ptyProcess = pty.spawn(shell, shellArgs, { name: "xterm-256color", cols: 80, rows: 24, cwd, env: buildShellEnv(), useConpty: false });

        session.pty = ptyProcess;
        session.needsRestore = false;
        session.cwd = cwd;

        const saved = loadSessionBuffer(sessionId, PERSISTENCE_MODE);
        if (saved) session.buffer = [saved];

        attachPtyListeners(ptyProcess, sessionId, session as any, io, sessions);
        console.log(`✅ Restored PTY session: ${sessionId}`);
      } catch (error) {
        console.error("Failed to restore session:", error);
        return callback({ success: false, error: "Failed to restore session" });
      }
    }

    if (session.buffer && session.buffer.length > 0) {
      // enc:"bin" routes it through the send door's capability check like every
      // other output — a legacy peer gets b64 there instead of a raw Buffer.
      socket.emit("output", { sessionId, enc: "bin", data: Buffer.from(takeBufferTail(session.buffer, JOIN_REPLAY_SIZE), "utf-8") });
    }
    // Auto-subscribe the requesting socket so joining an active terminal immediately
    // delivers its live output without a separate subscribeSession round-trip.
    if (sessionId) socket.data?.protocol?.subscribeOutput(sessionId);
    // Return current live seq so client can resync lastSeq after reset+replay.
    callback({ success: true, name: session.name, cwd: session.cwd, seq: currentSeq(sessionId) });
  });

  // Selective terminal output subscription — saves bandwidth and CPU on mobile/inactive tabs.
  socket.on("subscribeSession", ({ sessionId }: { sessionId?: string } = {}) => {
    if (!sessionId) return;
    socket.data?.protocol?.subscribeOutput(sessionId);
  });

  socket.on("unsubscribeSession", ({ sessionId }: { sessionId?: string } = {}) => {
    if (!sessionId) return;
    socket.data?.protocol?.unsubscribeOutput(sessionId);
  });

  // Handle client capability announcement (fragOut, fragCtl) and reply with server caps.
  socket.on("caps", (caps: { fragOut?: boolean; fragCtl?: boolean } = {}) => {
    capsLogger.debug(`[caps] client announced: ${JSON.stringify(caps)}`);
    if (caps?.fragOut) socket.data.fragOut = true;
    if (caps?.fragCtl) socket.data.fragCtl = true;
    socket.emit("srvCaps", { env2: 1, fragCtl: 1, seqCtl: 1, inputAck: 1, promptDedupe: 1 });
  });

  // Scroll-up history fetch: emit older prefix only to the requesting socket.
  socket.on("requestHistory", async ({ sessionId, have }: { sessionId?: string; have?: number } = {}, callback?: Ack) => {
    if (!sessionId) return callback?.({ success: false, error: "Missing sessionId" });
    const session = sessions.get(sessionId);
    if (!session) return callback?.({ success: false, error: "Session not found" });
    if (!session.daemon || !daemonClient.isConnected()) return callback?.({ success: false, error: "History unavailable" });
    try {
      const result = await daemonClient.requestHistory(sessionId, have || 0);
      if (!result.success) return callback?.({ success: false, error: result.error });
      if (result.prefix) {
        // Slice into SCTP-safe fragments with part markers for clients supporting fragOut.
        if (socket.data?.fragOut) {
          const raw = Buffer.from(result.prefix, "base64");
          const parts = Math.max(1, Math.ceil(raw.length / OUTPUT_SLICE_BYTES));
          for (let part = 0; part < parts; part++) {
            const piece = raw.subarray(part * OUTPUT_SLICE_BYTES, (part + 1) * OUTPUT_SLICE_BYTES);
            socket.emit("output", { sessionId, enc: "bin", isHistoryPrefix: true, part, parts, data: piece });
          }
        } else {
          socket.emit("output", { sessionId, enc: "b64", isHistoryPrefix: true, data: result.prefix });
        }
      }
      callback?.({ success: true, prefixLen: result.prefixLen || 0, total: result.total || 0, remaining: result.remaining || 0 });
    } catch (e) {
      callback?.({ success: false, error: errMsg(e) });
    }
  });

  // Scroll-up history fetch for the chat pane: the events older than the oldest seq
  // the client holds. Same one-socket-only contract as requestHistory above.
  socket.on("aiHistory", ({ sessionId, before }: { sessionId?: string; before?: number } = {}, callback?: Ack) => {
    try {
      const session = globalAiManager.getSession(sessionId);
      if (!session) return callback?.({ success: false, error: "Session not found" });
      const { events, hasMore } = aiHistoryChunk(session.history, before || 0, AI_REPLAY_BYTES);
      callback?.({ success: true, events, hasMore });
    } catch (e) {
      callback?.({ success: false, error: errMsg(e) });
    }
  });

  // Peek live seq on visibility change to detect gaps without waiting for new output.
  socket.on("peekSeq", ({ sessionId }: { sessionId?: string } = {}, callback?: Ack) => {
    callback?.({ seq: currentSeq(sessionId || "") });
  });

  // Gap recovery: emit missing chunk range without full reset+replay; miss falls back to rejoin.
  socket.on("requestGap", ({ sessionId, fromSeq, toSeq }: { sessionId?: string; fromSeq?: number; toSeq?: number } = {}, callback?: Ack) => {
    if (!Number.isFinite(fromSeq) || !Number.isFinite(toSeq)) return callback?.({ hit: false });
    const chunks = getGap(sessionId || "", fromSeq!, toSeq!);
    if (!chunks) return callback?.({ hit: false });
    for (const c of chunks) {
      socket.emit("output", { sessionId, seq: c.seq, enc: c.enc, data: c.data, gap: true });
    }
    callback?.({ hit: true, count: chunks.length });
  });

  socket.on("deleteSession", async (sessionId: string, callback: Ack) => {
    if (!sessions.has(sessionId)) return callback({ success: false, error: "Session not found" });
    const ok = await destroySession(sessionId);
    if (!ok) return callback({ success: false, error: "Could not close session" });
    broadcast(io, "sessionClosed", sessionId);
    callback({ success: true });
  });

  socket.on("renameSession", async ({ sessionId, name }: { sessionId: string; name?: string }, callback: Ack) => {
    const session = sessions.get(sessionId);
    if (!session) return callback({ success: false, error: "Session not found" });

    try {
      session.name = name;
      // The user named this terminal: its conversation's title stops driving it.
      session.autoNamed = false;
      // And the conversation takes the name too, into its own CLI's store where it can.
      pushRenameToConversation(sessions, sessionId, name);
      broadcast(io, "session-renamed", { sessionId, name });
      saveSessionMetadata(sessions);
      callback({ success: true });
    } catch (error) {
      callback({ success: false, error: errMsg(error) });
    }
  });

  // Per-session note (free-form text, persisted server-side, survives restarts)
  socket.on("getNote", ({ sessionId }: { sessionId?: string } = {}, callback?: Ack) => {
    if (typeof callback !== "function") return;
    callback({ success: true, text: loadSessionNote(sessionId) });
  });

  socket.on("saveNote", ({ sessionId, text }: { sessionId?: string; text?: string } = {}, callback?: Ack) => {
    if (typeof callback !== "function") return;
    const ok = saveSessionNote(sessionId, text);
    callback({ success: ok });
  });
}
