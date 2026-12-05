"use client";

import { ChevronRight, Folder, Pencil, Plus, Trash2 } from "@/shared/components/ui/Icon";
import { vibrate } from "@/shared/utils/vibration";
import { useI18n } from "@/shared/i18n";
import IconMenu from "@/shared/components/ui/IconMenu";
import { useWorkspaceGit } from "../hooks/useWorkspaceGit";
import { useWorkspaceChangedCount } from "../hooks/useWorkspaceChangedCount";
import { workspaceGitPath } from "../lib/workspaceGrouping";
import { isDefaultBranch } from "../constants/terminalConfig";
import BranchBadge from "./BranchBadge";
import { statusCounts, statusVisual } from "@/shared/utils/statusVisual";

// Hidden until the row is hovered on pointer devices; dimmed but visible on touch.
// The row must carry the plain `group` class for this to fire. Shared by the
// sidebar's trees — the main host's and every other host's.
export const REVEAL_CLS = "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-60 transition-opacity";

export interface WorkspaceHeaderProps {
  workspace: any;
  isActive?: boolean;
  connected?: boolean;
  collapsed?: boolean;
  fileBus?: any;
  onToggleCollapse?: () => void;
  onSelect?: () => void;
  onNewTerminal?: () => void;
  onDelete?: () => void;
  onRename?: () => void;
  onAddWorkspace?: (() => void) | null;
  statusMap?: Record<string, { state?: string } | undefined> | null;
  mobile?: boolean;
  onDragPointerDown?: (e: React.PointerEvent) => void;
  onDragPointerMove?: (e: React.PointerEvent) => void;
  onDragPointerEnd?: (e: React.PointerEvent) => void;
}

// One workspace folder row: chevron + folder + name (+ off-default branch badge)
// and the new-terminal / rename / delete actions a caller wires. Null callbacks
// hide their action, so a read-only tree (another host's) renders the same shape.
export default function WorkspaceHeader({
  workspace, isActive, connected, collapsed, fileBus,
  onToggleCollapse, onSelect, onNewTerminal, onDelete, onRename,
  onAddWorkspace = null,
  statusMap = null,
  mobile = false,
  onDragPointerDown, onDragPointerMove, onDragPointerEnd
}: WorkspaceHeaderProps) {
  const { t } = useI18n();
  const gitPath = workspaceGitPath(workspace);
  // No fileBus (another host's tree) must NOT fall back to the main host's bus —
  // that would scan this workspace's path on the wrong machine.
  const { branch } = useWorkspaceGit(gitPath, fileBus, { enabled: !!fileBus });
  // Dirty dot is derived from the same count snapshot as the pane and git panel badges.
  const { count } = useWorkspaceChangedCount(gitPath, fileBus, { enabled: !!fileBus });
  const dirty = count > 0;
  // A closed workspace still has to answer "what's running in here?" — one dot per
  // present state, in the same language as a session row's dot.
  const rolled = !collapsed
    ? []
    : statusCounts((workspace?.items || []).map((s: { id: string }) => statusMap?.[s.id]?.state));

  // The row itself toggles expand/collapse, matching the chevron behavior.
  const rowClick = onToggleCollapse ? () => { vibrate(); onToggleCollapse(); } : onSelect;

  return (
    <div
      onClick={rowClick}
      onPointerDown={onDragPointerDown}
      onPointerMove={onDragPointerMove}
      onPointerUp={onDragPointerEnd}
      onPointerCancel={onDragPointerEnd}
      onPointerLeave={onDragPointerEnd}
      className={`group flex select-none items-center justify-between px-2 py-1.5 rounded-[4px] cursor-pointer ${
        isActive ? "bg-surface-2 text-text font-medium" : "text-text-muted hover:bg-surface-2 hover:text-text"
      }`}
    >
      <div className="flex items-center gap-1.5 min-w-0 flex-1">
        {onToggleCollapse && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); vibrate(); onToggleCollapse(); }}
            className="p-0.5 text-text-muted hover:text-text rounded"
          >
            <ChevronRight size={14} className={`transform transition-transform ${collapsed ? "" : "rotate-90"}`} />
          </button>
        )}
        <Folder size={14} className="shrink-0 text-text-muted" />
        <span className="truncate text-xs">{workspace?.name || t("workspaces.unnamed")}</span>
        {rolled.map(({ state, count }) => {
          const v = statusVisual(state);
          return (
            <span
              key={state}
              className="flex items-center gap-0.5 flex-shrink-0"
              title={`${t(v.label)}${count > 1 ? ` ×${count}` : ""}`}
            >
              <span className={`w-2 h-2 rounded-full term-dot ${v.cls}${v.pulse ? ` pulse-${v.pulse}` : ""}`} style={{ background: v.dot }} />
              {count > 1 && <span className="text-[10px] text-text-subtle leading-none">{count}</span>}
            </span>
          );
        })}
        {branch && !isDefaultBranch(branch) && (
          <BranchBadge branch={branch} dirty={dirty} className="shrink-0 text-[10px]" />
        )}
      </div>

      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
        <IconMenu
          size={mobile ? 18 : 13.5}
          label={t("sessions.sessionActions")}
          revealCls=""
          items={[
            onNewTerminal && connected && {
              icon: Plus, label: t("terminal.newTerminal"),
              onClick: () => onNewTerminal()
            },
            onAddWorkspace && connected && {
              icon: Folder, label: t("workspaces.newWorkspace"),
              onClick: () => onAddWorkspace?.()
            },
            onRename && {
              icon: Pencil, label: t("workspaces.rename"),
              onClick: () => onRename()
            },
            onDelete && connected && {
              icon: Trash2, label: t("workspaces.delete"), danger: true,
              onClick: () => onDelete()
            }
          ]}
        />
      </div>
    </div>
  );
}
