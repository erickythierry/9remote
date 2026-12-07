"use client";

import { useEffect, useState } from "react";
import { WORKSPACE_GIT_POLL_MS } from "../constants/terminalConfig";
import { pollWhileVisible } from "@/shared/utils/visibilityPoll";
import { useFileBusStore } from "@/shared/stores/fileBusStore";
import { GIT_REFRESH_EVENT, GIT_STATUS_DEBOUNCE_MS } from "@/features/fileExplorer/constants/fileExplorer.js";

export interface WorkspaceGitState {
  branch: string | null;
}

interface WorkspaceGitEntry {
  state: WorkspaceGitState;
  stop: (() => void) | null;
  refs: number;
  subs: Set<(state: WorkspaceGitState) => void>;
  fileBus: any;
  inflight: boolean;
  onRefresh?: () => void;
  refreshTimer?: ReturnType<typeof setTimeout>;
}

// Shared, ref-counted git branch per workspace path — one poll per unique path no
// matter how many terminals sit in that workspace. Change counts are NOT read here:
// they belong to useWorkspaceChangedCount's single lane, so every badge and status bar
// reads the same snapshot.
const entries = new WeakMap<object, Map<string, WorkspaceGitEntry>>(); // fileBus → Map(path → entry)

const EMPTY: WorkspaceGitState = { branch: null };
// An ack that never lands must not wedge the branch poll forever.
const REQUEST_TIMEOUT_MS = 8000;

function mapFor(fileBus: object): Map<string, WorkspaceGitEntry> {
  let map = entries.get(fileBus);
  if (!map) {
    map = new Map();
    entries.set(fileBus, map);
  }
  return map;
}

function fetchOnce(entry: WorkspaceGitEntry, wsPath: string): void {
  if (entry.refs <= 0 || entry.inflight) return;
  const request = entry.fileBus?.gitBranch?.(wsPath);
  if (!request?.then) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), REQUEST_TIMEOUT_MS);
  });
  entry.inflight = true;
  Promise.race([request.catch(() => null), timeout]).then((res: any) => {
    clearTimeout(timer);
    entry.inflight = false;
    if (entry.refs <= 0) return;
    const branch = res?.success ? res.branch || null : null;
    if (entry.state.branch === branch) return;
    entry.state = { branch };
    entry.subs.forEach((fn) => fn(entry.state));
  });
}

function acquire(wsPath: string, fileBus: any): WorkspaceGitEntry {
  const map = mapFor(fileBus);
  let entry = map.get(wsPath);
  if (!entry) {
    entry = { state: EMPTY, stop: null, refs: 0, subs: new Set(), fileBus, inflight: false };
    map.set(wsPath, entry);
    // Ref counted up front so the initial fetch below passes the refs guard in fetchOnce.
    entry.refs++;
    const e = entry;
    fetchOnce(e, wsPath);
    e.stop = pollWhileVisible(() => fetchOnce(e, wsPath), WORKSPACE_GIT_POLL_MS);
    // Checkout/commit announce themselves here, so the branch label moves at once.
    e.onRefresh = () => {
      clearTimeout(e.refreshTimer);
      e.refreshTimer = setTimeout(() => fetchOnce(e, wsPath), GIT_STATUS_DEBOUNCE_MS);
    };
    window.addEventListener(GIT_REFRESH_EVENT, e.onRefresh);
    return e;
  }
  entry.refs++;
  return entry;
}

function release(wsPath: string, fileBus: any): void {
  const map = entries.get(fileBus);
  const entry = map?.get(wsPath);
  if (!entry) return;
  entry.refs--;
  if (entry.refs > 0) return;
  entry.stop?.();
  clearTimeout(entry.refreshTimer);
  if (entry.onRefresh) window.removeEventListener(GIT_REFRESH_EVENT, entry.onRefresh);
  map!.delete(wsPath);
}

// Force a refresh for a path (after checkout) without waiting for the poll.
export function refreshWorkspaceGit(wsPath: string, fileBus: any = useFileBusStore.getState()): void {
  const entry = entries.get(fileBus)?.get(wsPath);
  if (entry) fetchOnce(entry, wsPath);
}

export function useWorkspaceGit(
  wsPath?: string | null,
  propFileBus?: any,
  { enabled = true }: { enabled?: boolean } = {}
): WorkspaceGitState {
  const [state, setState] = useState<WorkspaceGitState>(EMPTY);
  const fileBus = propFileBus || useFileBusStore.getState();

  useEffect(() => {
    if (!wsPath || !fileBus || !enabled) return;
    const entry = acquire(wsPath, fileBus);
    entry.subs.add(setState);
    // Adopt whatever the shared entry already knows, without a redundant render when
    // this is the subscriber that just created it.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- latch shared entry state on subscribe; identity-guarded
    setState((prev) => (prev === entry.state ? prev : entry.state));
    return () => {
      entry.subs.delete(setState);
      release(wsPath, fileBus);
    };
  }, [wsPath, fileBus, enabled]);

  return state;
}
