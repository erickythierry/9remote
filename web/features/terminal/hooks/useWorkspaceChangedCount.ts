"use client";

import { useEffect, useState } from "react";
import { WORKSPACE_GIT_POLL_MS, WORKSPACE_GIT_FETCH_MS, REPO_SCAN } from "../constants/terminalConfig";
import { pollWhileVisible } from "@/shared/utils/visibilityPoll";
import { GIT_REFRESH_EVENT, GIT_AUTO_REFRESH_EVENTS, GIT_STATUS_DEBOUNCE_MS } from "@/features/fileExplorer/constants/fileExplorer.js";

export interface WorkspaceChangedState {
  count: number;
  perRepo: Record<string, number>;
  syncPerRepo: Record<string, any>;
}

interface WorkspaceChangedEntry {
  state: WorkspaceChangedState;
  stop: (() => void) | null;
  stopFetch?: (() => void) | null;
  seq: number;
  refs: number;
  subs: Set<(state: WorkspaceChangedState) => void>;
  fileBus: any;
  onRefresh?: () => void;
  refreshNow?: () => void;
  refreshTimer?: ReturnType<typeof setTimeout>;
}

// One changed-file count per workspace root, covering the root repo and every repo under
// it. Ref-counted and shared, so the terminal badge and the git panel read the same
// number from a single poll instead of counting separately and disagreeing.
const entries = new Map<string, WorkspaceChangedEntry>(); // rootPath → { state, stop, refs, subs, fileBus, refreshNow }

// GIT_REFRESH_EVENT has its own forced listener below.
const FILE_EVENTS = GIT_AUTO_REFRESH_EVENTS.filter((ev) => ev !== GIT_REFRESH_EVENT);

const EMPTY: WorkspaceChangedState = { count: 0, perRepo: {}, syncPerRepo: {} };

// One quick retry after a transient failure (bus reconnect) — otherwise the badge
// stays hidden a full poll cycle.
const RETRY_MS = 1500;

const samePerRepo = (a: Record<string, number>, b: Record<string, number>) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};

function fetchOnce(entry: WorkspaceChangedEntry, rootPath: string, force?: boolean, fetch?: boolean, retries = 1): void {
  if (entry.refs <= 0) return;
  const seq = ++entry.seq;
  entry.fileBus?.gitWorkspaceChangedCount?.(rootPath, REPO_SCAN.maxDepth, force, fetch).then((res: any) => {
    // A slower, older reply must not overwrite a newer one (poll racing a forced refresh).
    if (seq !== entry.seq) return;
    if (!res?.success) {
      if (retries > 0) setTimeout(() => fetchOnce(entry, rootPath, force, fetch, retries - 1), RETRY_MS);
      return;
    }
    const count = res.count || 0;
    const perRepo = res.perRepo || {};
    const syncPerRepo = res.syncPerRepo || {};
    // Unchanged numbers must not re-render every subscribed pane.
    if (entry.state.count === count && samePerRepo(entry.state.perRepo, perRepo)
      && JSON.stringify(entry.state.syncPerRepo) === JSON.stringify(syncPerRepo)) return;
    entry.state = { count, perRepo, syncPerRepo };
    entry.subs.forEach((fn) => fn(entry.state));
  });
}

function acquire(rootPath: string, fileBus: any): WorkspaceChangedEntry {
  let entry = entries.get(rootPath);
  if (!entry) {
    entry = { state: EMPTY, stop: null, seq: 0, refs: 0, subs: new Set(), fileBus };
    entries.set(rootPath, entry);
    // Ref counted up front so the initial fetch below passes the refs guard in fetchOnce.
    entry.refs++;
    const e = entry;
    // Save/create/delete/rename events mean the count moved — refetch FORCED (the host's TTL
    // would happily answer with the pre-event number) and debounced, so an agent's burst
    // of writes costs one round-trip. One listener per root, not per subscriber.
    e.refreshNow = () => {
      clearTimeout(e.refreshTimer);
      e.refreshTimer = setTimeout(() => fetchOnce(e, rootPath, true), GIT_STATUS_DEBOUNCE_MS);
    };
    FILE_EVENTS.forEach((ev) => window.addEventListener(ev, e.refreshNow!));
    fetchOnce(e, rootPath);
    e.stop = pollWhileVisible(() => fetchOnce(e, rootPath), WORKSPACE_GIT_POLL_MS);
    e.stopFetch = pollWhileVisible(() => fetchOnce(e, rootPath, false, true), WORKSPACE_GIT_FETCH_MS);
    // Commits, discards, manual refresh and watcher flushes announce themselves here;
    // debounced like file events, and forced past the TTL so the count moves at once.
    e.onRefresh = e.refreshNow;
    window.addEventListener(GIT_REFRESH_EVENT, e.onRefresh);
    return e;
  }
  entry.refs++;
  return entry;
}

function release(rootPath: string): void {
  const entry = entries.get(rootPath);
  if (!entry) return;
  entry.refs--;
  if (entry.refs > 0) return;
  entry.stop?.();
  entry.stopFetch?.();
  clearTimeout(entry.refreshTimer);
  if (entry.onRefresh) window.removeEventListener(GIT_REFRESH_EVENT, entry.onRefresh);
  if (entry.refreshNow) FILE_EVENTS.forEach((ev) => window.removeEventListener(ev, entry.refreshNow!));
  entries.delete(rootPath);
}

// Force a refresh for a workspace (after commit / discard / refresh button) without
// waiting for the poll. Forces past the agent-side TTL cache and also runs `git fetch`.
export function refreshWorkspaceChangedCount(rootPath: string): void {
  const entry = entries.get(rootPath);
  if (entry) fetchOnce(entry, rootPath, true, true);
}

export function useWorkspaceChangedCount(
  rootPath?: string | null,
  fileBus?: any,
  { enabled = true, hiddenRepos }: { enabled?: boolean; hiddenRepos?: string[] } = {}
): WorkspaceChangedState {
  const [state, setState] = useState<WorkspaceChangedState>(EMPTY);

  useEffect(() => {
    if (!rootPath || !fileBus || !enabled) return;
    const entry = acquire(rootPath, fileBus);
    entry.subs.add(setState);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- latch shared entry state on subscribe; identity-guarded
    setState((prev) => (prev === entry.state ? prev : entry.state));
    return () => {
      entry.subs.delete(setState);
      release(rootPath);
    };
  }, [rootPath, fileBus, enabled]);

  if (!hiddenRepos?.length) return state;
  const hiddenCount = hiddenRepos.reduce((n, repo) => n + (state.perRepo[repo] ?? 0), 0);
  return hiddenCount ? { ...state, count: state.count - hiddenCount } : state;
}
