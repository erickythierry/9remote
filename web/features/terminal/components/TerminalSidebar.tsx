"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { startWidthDrag } from "@/shared/utils/dragResize";
import {
  Pencil, Trash2, ChevronRight, QrCode, PanelLeft, Settings, Download, RotateCw, Bot, Sparkles, Zap, Check, Image as ImageIcon, Maximize2, Minimize2, Eye, EyeOff, Columns2, Monitor, KeyRound
} from "@/shared/components/ui/Icon";
import { useTerminalStore } from "@/shared/stores/terminalStore";
import { useFleetStore } from "@/shared/stores/fleetStore";
import { useShallow } from "zustand/react/shallow";
import { connForSession, useAllSessionStatus } from "@/shared/transport/hostConn";
import { useI18n } from "@/shared/i18n";
import { usePwaInstallStore } from "@/shared/stores/pwaInstallStore";
import { vibrate } from "@/shared/utils/vibration";
import ConfirmDialog from "@/shared/components/ui/ConfirmDialog";
import PromptDialog from "@/shared/components/ui/PromptDialog";
import useClampedMenu from "@/shared/hooks/useClampedMenu";
import { SIDEBAR_WIDTH } from "../constants/terminalConfig";
import { PANEL_HEADER_HEIGHT } from "@/shared/constants/layout";
import { sessionWorkspaceId, UNGROUPED_KEY } from "../lib/paneLayout";
import { useInputMode } from "@/shared/hooks/useInputMode";
import { withHint } from "../constants/shortcuts";
import AgentHistoryPanel from "./AgentHistoryPanel";
import { useNotificationStore } from "@/shared/stores/notificationStore";
import { isHostEnvironment } from "@/shared/utils/localOrigin";
import { isChatEngine, SWITCHABLE_STATES } from "./TerminalHeader";
import SessionBackgroundModal from "./SessionBackgroundModal";
import HostTreeRow from "@/features/hosts/components/HostTreeRow";
import HostTree, { FleetHostTree } from "@/features/hosts/components/HostTree";
import AddHostModal from "@/features/hosts/components/AddHostModal";
import IconMenu from "@/shared/components/ui/IconMenu";
import { orderedHostsOf, activeWsForHost } from "@/features/hosts/lib/fleetTree";

// Inside the host environment (Tauri shell, host-served page, or the
// NEXT_PUBLIC_DEV_AGENT dev flag) the sidebar's brand row becomes the
// pair-device button instead. The public web keeps the brand.
const SHOW_PAIR_DEVICE = isHostEnvironment();

// Second line of a terminal row lives in SessionMeta.js — shared with the mobile
// session list so both screens render a terminal the same way.

export { SessionMeta } from "./SessionMeta";
import { REVEAL_CLS } from "./WorkspaceHeader";

export interface TerminalSidebarProps {
  allSessions?: any[];
  mainSessions?: any[] | null;
  workspaces?: any[];
  activeSessionId?: string | null;
  activeWorkspaceId?: string | null;
  sessionStatus?: any;
  notifications?: any;
  onSelectSession?: (id: string) => void;
  onSelectWorkspace?: (ws: any) => void;
  onCreateNamedSession?: (opts: any) => void;
  onDeleteWorkspace?: (id: string) => void;
  shells?: any[];
  onRenameSession?: (id: string, name: string) => void;
  onDeleteSession?: (id: string) => void;
  onReorderSession?: (activeId: string, overId: string) => void;
  onReorderWorkspace?: (orderedIds: string[]) => void;
  onAddWorkspace?: (name: string) => void;
  onRenameWorkspace?: ((id: string, name: string) => void) | null;
  onOpenSettings?: () => void;
  onOpenRemoteHost?: ((key: string) => void) | null;
  onOpenMobileHost?: ((key: string) => void) | null;
  onRenameHost?: ((key: string, name: string) => void) | null;
  onDeleteHost?: ((key: string) => void) | null;
  onMainDisconnect?: (() => void) | null;
  onMainReconnect?: (() => void) | null;
  busRef?: any;
  fileBus?: any;
  homeDir?: string;
  connected?: boolean;
  width?: number;
  onResize?: (width: number) => void;
  onCollapse?: () => void;
  onResumeAgentSession?: (row: any) => void;
  onLogout?: () => void;
}

// Desktop-only persistent sidebar: sessions grouped by workspace, full item ops
// (rename / delete / drag-reorder within workspace).
function TerminalSidebar({
  allSessions = [],
  mainSessions = null,
  workspaces = [],
  activeSessionId,
  activeWorkspaceId,
  sessionStatus: propStatus,
  notifications: propNotifications,
  onSelectSession,
  onSelectWorkspace,
  onCreateNamedSession,
  onDeleteWorkspace,
  shells = [],
  onRenameSession,
  onDeleteSession,
  onReorderSession,
  onReorderWorkspace,
  onAddWorkspace,
  onRenameWorkspace = null,
  onOpenSettings,
  onOpenRemoteHost = null,
  onOpenMobileHost = null,
  onRenameHost = null,
  onDeleteHost = null,
  onMainDisconnect = null,
  onMainReconnect = null,
  busRef = null,
  fileBus,
  homeDir,
  connected = true,
  width = SIDEBAR_WIDTH.default,
  onResize,
  onCollapse,
  onResumeAgentSession,
}: TerminalSidebarProps) {
  const { t } = useI18n();
  const agentBySession = useTerminalStore((s) => s.agentBySession || {});
  const cwdBySession = useTerminalStore((s) => s.cwdBySession);
  const fleetHosts = useFleetStore(useShallow((s) => Object.values(s.hosts)));
  // Same as the session list: the viewed host is a pointer, never a status.
  const currentKey = useFleetStore((s) => s.currentKey);
  const currentHost = useFleetStore((s) => (currentKey ? s.hosts[currentKey] : undefined));
  const [addHostOpen, setAddHostOpen] = useState(false);
  // Remote-SSH style: every other saved key is a tree root below the current
  // host's tree, fed by its fleet background bus; tapping a session opens a
  // parallel tab on that host's bus.
  const orderedHosts = orderedHostsOf(fleetHosts, currentHost?.key);
  const fullModes = useTerminalStore((s) => s.fullModes || {});
  const fullMode = useTerminalStore((s) => s.fullMode);
  const toggleFullMode = useTerminalStore((s) => s.toggleFullMode);
  const setFullMode = useTerminalStore((s) => s.setFullMode);
  const pushView = useTerminalStore((s) => s.pushView);
  const viewStack = useTerminalStore((s) => s.viewStack);
  const setViewStack = useTerminalStore((s) => s.setViewStack);
  const topViewType = viewStack[viewStack.length - 1]?.type;
  const pairActive = topViewType === "pair";
  const hiddenPaneSessionIds = useTerminalStore((s) => s.hiddenPaneSessionIds || []);
  const toggleHidePane = useTerminalStore((s) => s.toggleHidePane);
  const unhidePane = useTerminalStore((s) => s.unhidePane);
  const storeSessionStatus = useAllSessionStatus();
  const sessionStatus = propStatus || storeSessionStatus;
  const hasKeyboard = useInputMode() === "mouse";
  const collapseHint = hasKeyboard ? withHint(t("common.close"), "toggleSidebar") : t("common.close");
  // Which terminals actually exist right now — the history rows are a snapshot
  // and can name one that has since closed.
  const liveSessionIds = useMemo(() => new Set(allSessions.map((s) => s.id)), [allSessions]);
  const mainHostSessions = useMemo(() => mainSessions || allSessions.filter((s) => !s.hostKey), [mainSessions, allSessions]);
  const activeCwd = activeSessionId
    ? (cwdBySession[activeSessionId] ?? allSessions.find((s) => s.id === activeSessionId)?.cwd ?? allSessions.find((s) => s.id === activeSessionId)?.workspacePath ?? null)
    : null;
  // History follows the focused pane's host (bus + cache scope), via the one door.
  const historyConn = connForSession(activeSessionId ?? null);

  // PWA install — desktop only, so the row shows solely when the browser can
  // actually install (Chromium beforeinstallprompt). Manual guides live in Settings.
  const canInstall = usePwaInstallStore((s) => s.canInstall);
  const isInstalled = usePwaInstallStore((s) => s.isInstalled);
  const install = usePwaInstallStore((s) => s.install);
  const isApp = typeof window !== "undefined" && (
    window.matchMedia("(display-mode: standalone)").matches || !!window.ReactNativeWebView
  );
  const showInstall = canInstall && !isApp && !isInstalled && !isHostEnvironment();

  // Resize handle
  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    startWidthDrag(e, { startWidth: width, onWidth: (w) => onResize?.(w) });
  };

  // Context menu (right-click / long-press)
  const [ctxMenu, setCtxMenu] = useState<{ sessionId: string; left: number; top: number; name: string } | null>(null); // { sessionId, x, y }
  const ctxRef = useRef<HTMLDivElement | null>(null);
  const ctxPos = useClampedMenu(ctxRef, ctxMenu?.left ?? 0, ctxMenu?.top ?? 0);

  // Per-session background picker, opened from the context menu
  const [bgSessionId, setBgSessionId] = useState<string | null>(null);

  // The switch door: which surface this terminal is on, and whether the host may be
  // asked to move it right now (same rule as the tab menu).
  const ctxAgent = (ctxMenu?.sessionId ? agentBySession[ctxMenu.sessionId] : null) || (ctxMenu?.sessionId ? sessionStatus[ctxMenu.sessionId]?.tool : null) || allSessions.find((s) => s.id === ctxMenu?.sessionId)?.agent;
  const ctxAsUi = ctxAgent?.endsWith("-ui");
  const ctxConversationId = ctxMenu?.sessionId ? sessionStatus[ctxMenu.sessionId]?.conversationId : null;
  const ctxSwitchable = isChatEngine(ctxAgent);
  const ctxSwitchReady = ctxSwitchable && SWITCHABLE_STATES.has((ctxMenu?.sessionId ? sessionStatus[ctxMenu.sessionId]?.state : null) || "idle");
  const ctxWsId = sessionWorkspaceId(allSessions.find((s) => s.id === ctxMenu?.sessionId) as any) ?? UNGROUPED_KEY;
  const ctxFullMode = fullModes[ctxWsId] ?? false;

  // Rename prompt (shared modal — same UX as tab header and session list)
  const [renameDialog, setRenameDialog] = useState<{ sessionId: string | null; name: string; value: string }>({ sessionId: null, name: "", value: "" });
  // { key, label } of the host key being renamed (null = dialog closed).

  // Delete confirm
  const [delConfirm, setDelConfirm] = useState<{ sessionId: string; name: string } | null>(null); // { sessionId, name }

  // Close context menu on outside click / Escape
  useEffect(() => {
    if (!ctxMenu) return;
    const onDoc = (e: Event) => { if (ctxRef.current && !ctxRef.current.contains(e.target as Node)) setCtxMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setCtxMenu(null); };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("touchstart", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("touchstart", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [ctxMenu]);

  const sessionById = (id?: string | null) => allSessions.find((s) => s.id === id);
  // Read through a ref so the row handlers below keep one identity for the memoized HostTree.
  const allSessionsRef = useRef(allSessions);
  useEffect(() => { allSessionsRef.current = allSessions; }, [allSessions]);
  const sessionNameOf = (id: string) => allSessionsRef.current.find((s) => s.id === id)?.name || "";

  const openContext = useCallback((e: React.MouseEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const sessionId = e.currentTarget.dataset.sid;
    if (!sessionId) return;
    setCtxMenu({
      sessionId,
      left: e.clientX,
      top: e.clientY,
      name: sessionNameOf(sessionId),
    });
  }, []);

  // Touch long-press → context menu
  const longPressRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearLongPress = useCallback(() => { if (longPressRef.current) { clearTimeout(longPressRef.current); longPressRef.current = null; } }, []);
  const rowTouch = useMemo(() => ({
    start: (e: React.TouchEvent<HTMLElement>) => {
      const sessionId = e.currentTarget.dataset.sid;
      if (!sessionId) return;
      const touch = e.touches[0];
      longPressRef.current = setTimeout(() => {
        vibrate();
        setCtxMenu({
          sessionId,
          left: touch.clientX,
          top: touch.clientY,
          name: sessionNameOf(sessionId),
        });
      }, 500);
    },
    move: clearLongPress,
    end: clearLongPress
  }), [clearLongPress]);
  const openRowMenu = useCallback((sessionId: string, name: string, rect: DOMRect) => {
    setCtxMenu({ sessionId, left: rect.left, top: rect.bottom + 2, name });
  }, [setCtxMenu]);

  const mainHost = useMemo(() => ({
    ...(currentHost || {}),
    key: currentHost?.key || "main",
    label: currentHost?.label || "",
    workspaces,
    sessions: mainHostSessions,
    statusMap: sessionStatus
  }), [currentHost, workspaces, mainHostSessions, sessionStatus]);

  const mainActions = useMemo(() => ({
    selectSession: (sid: string) => {
      if (useTerminalStore.getState().hiddenPaneSessionIds?.includes(sid)) unhidePane(sid);
      onSelectSession?.(sid);
    },
    selectWorkspace: async (wsId?: string | null) => { vibrate(); onSelectWorkspace?.(wsId); },
    createSession: onCreateNamedSession,
    renameSession: onRenameSession,
    deleteSession: onDeleteSession,
    reorderSession: onReorderSession as any,
    renameWorkspace: onRenameWorkspace || undefined,
    reorderWorkspace: onReorderWorkspace,
    deleteWorkspace: onDeleteWorkspace,
    renameHost: onRenameHost || undefined,
    deleteHost: onDeleteHost || undefined
  }), [unhidePane, onSelectSession, onSelectWorkspace, onCreateNamedSession, onRenameSession, onDeleteSession, onReorderSession, onRenameWorkspace, onReorderWorkspace, onDeleteWorkspace, onRenameHost, onDeleteHost]);

  const startRename = (sessionId: string) => {
    const name = sessionById(sessionId)?.name || "";
    setRenameDialog({ sessionId, name, value: name });
    setCtxMenu(null);
  };
  const saveRename = () => {
    const value = renameDialog.value.trim();
    if (renameDialog.sessionId && value) onRenameSession?.(renameDialog.sessionId, value);
    setRenameDialog({ sessionId: null, name: "", value: "" });
  };

  return (
    <div
      className="flex-shrink-0 h-full hidden sm:flex flex-col terminal-sidebar-bg border-r border-border-subtle relative"
      style={{ width }}
    >
      <div
        style={{ height: PANEL_HEADER_HEIGHT }}
        className="pl-[18px] pr-1 flex items-center justify-between flex-shrink-0 border-b border-border-subtle relative z-10"
      >
        {/* Brand doubles as the welcome-stage launcher — the fresh-machine screen
            stays reachable once workspaces exist. No hover/active background: the
            logo must read as static chrome, not a row button. */}
        <button
          onClick={() => { vibrate(); setViewStack([{ type: "list" }]); }}
          title="9Remote"
          className="flex items-center gap-2 min-w-0 flex-shrink-0"
        >
          <img src="/icon-192.png" alt="9Remote" draggable={false} className="w-4 h-4 rounded-[4px] object-contain flex-shrink-0 pointer-events-none select-none" />
          <span className="text-[13px] font-semibold text-text truncate">9Remote</span>
        </button>
        <div className="flex items-center gap-0.5 flex-shrink-0">
          {/* Add another machine — kept here in the brand row, not down in the tree. */}
          <button
            onClick={() => { vibrate(); setAddHostOpen(true); }}
            className="p-1 text-text-muted hover:text-text rounded-[3px] hover:bg-surface-2 transition-colors"
            title={t("hosts.addHost")}
          >
            <KeyRound size={14} />
          </button>
          {onCollapse && (
            <button
              onClick={() => { vibrate(); onCollapse(); }}
              className="p-1 text-text-muted hover:text-text rounded-[3px] hover:bg-surface-2 transition-colors"
              title={collapseHint}
            >
              <PanelLeft size={14} />
            </button>
          )}
        </div>
      </div>

      {/* Every host root in ADD order — equal siblings, the current host's tree at
          its own spot (same HostTree component; only its action set and rich-menu
          hooks differ). The -ml cancels the container's pl so each root sits at
          x=0 like every other host's, with its workspaces indented by treeCls. */}
      <div className="flex-1 min-h-0 overflow-y-auto modal-scrollable pt-1.5 pl-3.5 relative z-10">
        {/* Agent-env only: the local dashboard (QR, devices, services) as an item above the hosts. */}
        {SHOW_PAIR_DEVICE && (
          <button
            onClick={() => { vibrate(); pushView({ type: "pair" }); }}
            aria-label="Pair Device"
            className={`-ml-3.5 w-[calc(100%+0.875rem)] flex items-center gap-2 pl-[17px] pr-3 py-1 rounded-[6px] text-left transition-colors duration-150 ${
              pairActive ? "bg-brand-500/10 text-brand-500" : "text-text-muted hover:text-text hover:bg-surface-2"
            }`}
            title="Pair Device"
          >
            {/* Icon follows text color (nav-item spec) — reads as a tree row, not a button */}
            <QrCode size={15} className="flex-shrink-0" />
            <span className="text-xs font-medium truncate">Pair Device</span>
          </button>
        )}
        {orderedHosts.map((h, i) => (
          <div key={h.key} className={i === 0 ? "-ml-3.5" : "mt-1 -ml-3.5 border-t border-border-subtle pt-1"}>
          {h.key === (currentHost?.key || "main") ? (
            <HostTree
              host={mainHost}
              onDisconnect={onMainDisconnect}
              onConnect={onMainReconnect}
              busRef={busRef}
              actions={mainActions}
              activeSessionId={activeSessionId}
              activeWorkspaceId={activeWorkspaceId}
              connected={connected}
              fileBus={fileBus}
              homeDir={homeDir}
              cwdBySession={cwdBySession}
              agentBySession={agentBySession}
              hiddenPaneSessionIds={hiddenPaneSessionIds}
              onUnhidePane={unhidePane}
              onAddWorkspace={onAddWorkspace as any}
              menuAddWorkspace={onAddWorkspace as any}
              onOpenRemoteHost={onOpenRemoteHost}
              onOpenMobileHost={onOpenMobileHost}
              onRowContextMenu={openContext as any}
              onRowTouch={rowTouch}
              onRowMenu={openRowMenu}
              treeCls="pl-3.5"
            />
          ) : (
            <FleetHostTree
              host={h}
              onSelectSession={onSelectSession}
              onSelectWorkspace={onSelectWorkspace}
              onRenameHost={onRenameHost}
              onDeleteHost={onDeleteHost}
              activeSessionId={activeSessionId}
              activeWorkspaceId={activeWsForHost(activeWorkspaceId, h.key)}
              connected={connected}
              hiddenPaneSessionIds={hiddenPaneSessionIds}
              onOpenRemoteHost={onOpenRemoteHost}
              onOpenMobileHost={onOpenMobileHost}
              onUnhidePane={unhidePane}
              treeCls="pl-3.5"
            />
          )}
          </div>
        ))}
      </div>

      {/* Past agent-CLI conversations for wherever the active terminal is standing —
          pinned above the footer so it keeps its place as the session list scrolls.
          The bus follows the focused pane's host: a foreign terminal asks its own
          machine for the directory's history, never the main host's. */}
      {onResumeAgentSession && (
        <AgentHistoryPanel
          busRef={historyConn.busRef}
          scope={historyConn.scope}
          cwd={activeCwd}
          onResume={onResumeAgentSession}
          onSelectSession={onSelectSession}
          liveSessionIds={liveSessionIds}
          activeSessionId={activeSessionId}
          connected={connected}
        />
      )}

      {(showInstall || onOpenSettings) && (
        <div className="p-1.5 border-t border-border-subtle flex-shrink-0 relative z-10">
          {showInstall && (
            <button
              onClick={() => { vibrate(); install(); }}
              className="w-full flex items-center gap-2 pl-3 pr-2 py-1.5 text-xs text-text-muted hover:text-text hover:bg-surface-2 rounded-[3px] transition-colors"
              title={t("menu.installApp")}
            >
              <Download size={14} />
              <span>{t("menu.installApp")}</span>
            </button>
          )}
          {onOpenSettings && (
          <button
            onClick={() => { vibrate(); onOpenSettings(); }}
            className="w-full flex items-center gap-2 pl-3 pr-2 py-1.5 text-xs text-text-muted hover:text-text hover:bg-surface-2 rounded-[3px] transition-colors"
            title={t("menu.settings")}
          >
            <Settings size={14} />
            <span>{t("menu.settings")}</span>
          </button>
          )}
        </div>
      )}

      {/* Add-host modal, opened from the brand row */}
      {addHostOpen && <AddHostModal onClose={() => setAddHostOpen(false)} />}

      {/* Right-edge resize handle */}
      <div
        onPointerDown={startResize}
        className="absolute top-0 right-0 bottom-0 w-1 splitter-x cursor-col-resize hover:bg-brand-500/40 transition-colors z-20"
      />

      {/* Context menu */}
      {ctxMenu && (
        <div
          ref={ctxRef}
          className="fixed z-[70] menu-popover p-1 min-w-[160px] pop-in"
          style={{ left: ctxPos.left, top: ctxPos.top }}
        >
          {/* Only a yellow terminal has something to mark read; typing/giving it a prompt
              does the same thing, this is the explicit door. First, amber: it clears the
              badge the user came here for. */}
          {sessionStatus[ctxMenu.sessionId]?.state === "done" && (
            <button
              onClick={() => {
                vibrate();
                useNotificationStore.getState().clearNotification(ctxMenu.sessionId);
                setCtxMenu(null);
              }}
              className="w-full text-left px-2.5 py-1.5 text-xs text-amber-500 hover:bg-amber-500/10 rounded-[6px] flex items-center gap-2"
            >
              <Check size={13} /> {t("sessions.markRead")}
            </button>
          )}
          <button
            onClick={() => startRename(ctxMenu.sessionId)}
            className="w-full text-left px-2.5 py-1.5 text-xs text-text hover:bg-surface-2/80 rounded-[6px] flex items-center gap-2"
          >
            <Pencil size={13} /> {t("sessions.editName")}
          </button>
          <div className="relative group/split">
            <button
              type="button"
              onClick={() => {
                vibrate();
                const id = ctxMenu.sessionId;
                if (!ctxFullMode && id && id !== activeSessionId) {
                  onSelectSession?.(id);
                }
                toggleFullMode(ctxWsId);
                setCtxMenu(null);
              }}
              className="w-full text-left px-2.5 py-1.5 text-xs text-text hover:bg-surface-2/80 rounded-[6px] flex items-center justify-between"
            >
              <span className="flex items-center gap-2">
                <Columns2 size={13} />
                <span>{t("sessions.split") || "Split"}</span>
              </span>
              <ChevronRight size={12} className="text-text-muted" />
            </button>

            {/* Flyout submenu on hover */}
            <div
              className={`hidden group-hover/split:block absolute top-0 menu-popover p-1 min-w-[130px] shadow-xl z-20 ${
                ctxPos.left > (typeof window !== "undefined" ? window.innerWidth - 280 : 500)
                  ? "right-full -mr-0.5"
                  : "left-full -ml-0.5"
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  vibrate();
                  const id = ctxMenu.sessionId;
                  if (!ctxFullMode && id && id !== activeSessionId) {
                    onSelectSession?.(id);
                  }
                  toggleFullMode(ctxWsId);
                  setCtxMenu(null);
                }}
                className="w-full text-left px-2 py-1.5 text-xs text-text hover:bg-surface-2/80 rounded-[6px] flex items-center justify-between"
              >
                <span className="flex items-center gap-1.5">
                  {ctxFullMode ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
                  <span className="whitespace-nowrap">{ctxFullMode ? "Restore" : "Maximize"}</span>
                </span>
                <span className="text-[10px] text-text-muted">100%</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  vibrate();
                  if (ctxMenu.sessionId && ctxMenu.sessionId !== activeSessionId) {
                    onSelectSession?.(ctxMenu.sessionId);
                  }
                  if (ctxFullMode) setFullMode(ctxWsId, false);
                  window.dispatchEvent(new CustomEvent("terminal:splitPreset", { detail: { fraction: 2 } }));
                  setCtxMenu(null);
                }}
                className="w-full text-left px-2 py-1.5 text-xs text-text hover:bg-surface-2/80 rounded-[6px] flex items-center justify-between"
              >
                <span>1/2</span>
                <span className="text-[10px] text-text-muted">50%</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  vibrate();
                  if (ctxMenu.sessionId && ctxMenu.sessionId !== activeSessionId) {
                    onSelectSession?.(ctxMenu.sessionId);
                  }
                  if (ctxFullMode) setFullMode(ctxWsId, false);
                  window.dispatchEvent(new CustomEvent("terminal:splitPreset", { detail: { fraction: 3 } }));
                  setCtxMenu(null);
                }}
                className="w-full text-left px-2 py-1.5 text-xs text-text hover:bg-surface-2/80 rounded-[6px] flex items-center justify-between"
              >
                <span>1/3</span>
                <span className="text-[10px] text-text-muted">33%</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  vibrate();
                  if (ctxMenu.sessionId && ctxMenu.sessionId !== activeSessionId) {
                    onSelectSession?.(ctxMenu.sessionId);
                  }
                  if (ctxFullMode) setFullMode(ctxWsId, false);
                  window.dispatchEvent(new CustomEvent("terminal:splitPreset", { detail: { fraction: 4 } }));
                  setCtxMenu(null);
                }}
                className="w-full text-left px-2 py-1.5 text-xs text-text hover:bg-surface-2/80 rounded-[6px] flex items-center justify-between"
              >
                <span>1/4</span>
                <span className="text-[10px] text-text-muted">25%</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  vibrate();
                  if (ctxMenu.sessionId && ctxMenu.sessionId !== activeSessionId) {
                    onSelectSession?.(ctxMenu.sessionId);
                  }
                  if (ctxFullMode) setFullMode(ctxWsId, false);
                  window.dispatchEvent(new CustomEvent("terminal:splitPreset", { detail: { fraction: "auto" } }));
                  setCtxMenu(null);
                }}
                className="w-full text-left px-2 py-1.5 text-xs text-text hover:bg-surface-2/80 rounded-[6px] flex items-center justify-between"
              >
                <span>Auto Fit</span>
                <span className="text-[10px] text-text-muted">Auto</span>
              </button>
              <div className="h-px bg-border-subtle my-1" />
              <button
                type="button"
                onClick={() => {
                  vibrate();
                  toggleHidePane(ctxMenu.sessionId);
                  setCtxMenu(null);
                }}
                className="w-full text-left px-2 py-1.5 text-xs text-text hover:bg-surface-2/80 rounded-[6px] flex items-center justify-between"
              >
                <span className="flex items-center gap-1.5">
                  {hiddenPaneSessionIds.includes(ctxMenu.sessionId) ? <Eye size={12} /> : <EyeOff size={12} />}
                  <span>{hiddenPaneSessionIds.includes(ctxMenu.sessionId) ? (t("sessions.showPanel") || "Show") : (t("sessions.hidePanel") || "Hide")}</span>
                </span>
              </button>
            </div>
          </div>
          {/* Per-session background, same door as the tab menu */}
          <button
            onClick={() => {
              vibrate();
              const id = ctxMenu.sessionId;
              setBgSessionId(id);
              setCtxMenu(null);
            }}
            className="w-full text-left px-2.5 py-1.5 text-xs text-text hover:bg-surface-2/80 rounded-[6px] flex items-center gap-2"
          >
            <ImageIcon size={13} className="flex-shrink-0" /> {t("menu.terminalBackground")}
          </button>
          {/* Same door as the tab menu: a UI pane may always restart its AI; a
              terminal only offers resume once a conversation id exists. */}
          {(agentBySession[ctxMenu.sessionId]?.endsWith("-ui") || sessionStatus[ctxMenu.sessionId]?.conversationId) && (
            <button
              onClick={() => {
                vibrate();
                const id = ctxMenu.sessionId;
                // Bus follows the row's host — same door as the tab menu.
                const ctxBus = connForSession(id).bus;
                if (agentBySession[id]?.endsWith("-ui")) {
                  ctxBus?.emit("ai:restart", { sessionId: id });
                } else {
                  ctxBus?.emit("session-resume", { sessionId: id });
                }
                setCtxMenu(null);
              }}
              className="w-full text-left px-2.5 py-1.5 text-xs text-text hover:bg-surface-2/80 rounded-[6px] flex items-center gap-2"
            >
              <RotateCw size={13} /> {agentBySession[ctxMenu.sessionId]?.endsWith("-ui") ? (t("sessions.restartAi") || "Restart AI") : t("sessions.resumeSession")}
            </button>
          )}
          {/* Swap this terminal between the chat UI and the agent CLI — the host owns the
              switch, so the door is only lit on a settled terminal, never mid-turn. */}
          {ctxSwitchable && (
            <button
              disabled={!ctxSwitchReady}
              onClick={() => {
                vibrate();
                const id = ctxMenu.sessionId;
                connForSession(id).bus?.emit(
                  "setSessionMode",
                  { sessionId: id, mode: ctxAsUi ? "terminal" : "ui" },
                  (res: any) => { if (!res?.success) alert(res?.error || t("sessions.modeSwitchFailed")); }
                );
                setCtxMenu(null);
              }}
              className={`w-full text-left px-2.5 py-1.5 text-xs rounded-[6px] flex items-center gap-2 ${
                ctxSwitchReady ? "text-text hover:bg-surface-2/80" : "text-text-subtle cursor-not-allowed"
              }`}
            >
              <Sparkles size={13} /> {ctxAsUi ? t("sessions.openAsTerminal") : t("sessions.openAsUi")}
            </button>
          )}

          <div className="h-px bg-border-subtle my-1" />
          <button
            onClick={() => { setDelConfirm({ sessionId: ctxMenu.sessionId, name: ctxMenu.name }); setCtxMenu(null); }}
            className="w-full text-left px-2.5 py-1.5 text-xs text-red-500 hover:bg-red-500/10 rounded-[6px] flex items-center gap-2"
          >
            <Trash2 size={13} /> {t("sessions.deleteTitle")}
          </button>
        </div>
      )}

      {/* Per-session background picker */}
      {bgSessionId && (
        <SessionBackgroundModal
          sessionId={bgSessionId}
          title={sessionById(bgSessionId)?.name}
          busRef={busRef}
          onClose={() => setBgSessionId(null)}
        />
      )}

      {/* Rename prompt (shared modal) */}
      {renameDialog.sessionId && (
        <PromptDialog
          title={t("sessions.editName")}
          placeholder={renameDialog.name}
          value={renameDialog.value}
          onChange={(value) => setRenameDialog({ ...renameDialog, value })}
          onSubmit={saveRename}
          onClose={() => setRenameDialog({ sessionId: null, name: "", value: "" })}
        />
      )}

      {/* Delete session confirm */}
      <ConfirmDialog
        isOpen={Boolean(delConfirm)}
        onClose={() => setDelConfirm(null)}
        onConfirm={() => {
          if (delConfirm?.sessionId) onDeleteSession?.(delConfirm.sessionId);
        }}
        title={t("sessions.deleteTitle")}
        message={t("sessions.deleteMessage", { name: delConfirm?.name || "" })}
        confirmText={t("common.delete")}
      />
    </div>
  );
}

// Props are stabilized upstream (memoized panel descriptors, `nav`, store actions), so
// this only re-renders when something it actually shows changed.
export default memo(TerminalSidebar);
