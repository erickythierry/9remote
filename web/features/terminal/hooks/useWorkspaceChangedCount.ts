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
  inflight: boolean;
  queued: { force: boolean; fetch: boolean } | null;
}

// The only changed-file count lane: one ref-counted, single-flight poll per workspace
// root. The pane badge, the git panel and the status bars all derive their number from
// this one snapshot, so no two surfaces can poll separately and disagree.
const entries = new WeakMap<object, Map<string, WorkspaceChangedEntry>>(); // fileBus → Map(rootPath → entry)

// GIT_REFRESH_EVENT has its own forced listener below.
const FILE_EVENTS = GIT_AUTO_REFRESH_EVENTS.filter((ev) => ev !== GIT_REFRESH_EVENT);

const EMPTY: WorkspaceChangedState = { count: 0, perRepo: {}, syncPerRepo: {} };

// One quick retry after a transient failure (bus reconnect) — otherwise the badge
// stays hidden a full poll cycle.
const RETRY_MS = 1500;
// A request whose ack never lands must not wedge the lane forever. A `git fetch` request
// waits on the host's 20s fetch timeout, so it gets a longer budget.
const REQUEST_TIMEOUT_MS = 8000;
const FETCH_REQUEST_TIMEOUT_MS = 30000;

const samePerRepo = (a: Record<string, number>, b: Record<string, number>) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};

function mapFor(fileBus: object): Map<string, WorkspaceChangedEntry> {
  let map = entries.get(fileBus);
  if (!map) {
    map = new Map();
    entries.set(fileBus, map);
  }
  return map;
}

// Count for a path from the shared snapshot: the deepest repo containing it, so a
// nested repo's pane shows its own number, not the whole workspace's. Falls back to
// the workspace total when the path is not inside any counted repo.
export function countAt(perRepo: Record<string, number> | null | undefined, targetPath: string | null | undefined, fallback = 0): number {
  if (!targetPath) return fallback;
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const target = norm(targetPath);
  let best: number | null = null;
  let bestLen = -1;
  for (const [repoPath, count] of Object.entries(perRepo || {})) {
    const key = norm(repoPath);
    if (!key) continue;
    if ((target === key || target.startsWith(`${key}/`)) && key.length > bestLen) {
      best = count;
      bestLen = key.length;
    }
  }
  return best === null ? fallback : best;
}

function fetchOnce(entry: WorkspaceChangedEntry, rootPath: string, force?: boolean, fetch?: boolean, retries = 1): void {
  if (entry.refs <= 0) return;
  // One request in flight per entry; a forced or fetching request arriving meanwhile
  // runs right after it instead of stacking a second `git status`.
  if (entry.inflight) {
    if (force || fetch) entry.queued = { force: !!force || !!entry.queued?.force, fetch: !!fetch || !!entry.queued?.fetch };
    return;
  }
  const request = entry.fileBus?.gitWorkspaceChangedCount?.(rootPath, REPO_SCAN.maxDepth, force, fetch);
  if (!request?.then) return;
  const seq = ++entry.seq;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), fetch ? FETCH_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
  });
  entry.inflight = true;
  Promise.race([request.catch(() => null), timeout]).then((res: any) => {
    clearTimeout(timer);
    entry.inflight = false;
    if (entry.refs <= 0) return;
    // A slower, older reply must not overwrite a newer one (poll racing a forced refresh).
    const stale = seq !== entry.seq;
    const queued = entry.queued;
    if (queued) {
      entry.queued = null;
      fetchOnce(entry, rootPath, queued.force, queued.fetch);
    }
    if (stale) return;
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
  const map = mapFor(fileBus);
  let entry = map.get(rootPath);
  if (!entry) {
    entry = { state: EMPTY, stop: null, seq: 0, refs: 0, subs: new Set(), fileBus, inflight: false, queued: null };
    map.set(rootPath, entry);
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

function release(rootPath: string, fileBus: any): void {
  const map = entries.get(fileBus);
  const entry = map?.get(rootPath);
  if (!entry) return;
  entry.refs--;
  if (entry.refs > 0) return;
  entry.stop?.();
  entry.stopFetch?.();
  clearTimeout(entry.refreshTimer);
  if (entry.onRefresh) window.removeEventListener(GIT_REFRESH_EVENT, entry.onRefresh);
  if (entry.refreshNow) FILE_EVENTS.forEach((ev) => window.removeEventListener(ev, entry.refreshNow!));
  map!.delete(rootPath);
}

// Force a refresh for a workspace (after commit / discard / refresh button) without
// waiting for the poll. Shares the single-flight lane, so it cannot stack a second
// `git status` on top of the one already running. Forces past the host TTL cache and
// also runs `git fetch`.
export function refreshWorkspaceChangedCount(rootPath: string, fileBus: any): void {
  if (!fileBus) return;
  const entry = entries.get(fileBus)?.get(rootPath);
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
      release(rootPath, fileBus);
    };
  }, [rootPath, fileBus, enabled]);

  if (!hiddenRepos?.length) return state;
  const hiddenCount = hiddenRepos.reduce((n, repo) => n + (state.perRepo[repo] ?? 0), 0);
  return hiddenCount ? { ...state, count: state.count - hiddenCount } : state;
}
