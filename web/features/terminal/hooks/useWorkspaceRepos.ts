"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { REPO_SCAN } from "../constants/terminalConfig";
import { requestWithBusRetry } from "../lib/busRetry";
import { useFileBusStore } from "@/shared/stores/fileBusStore";
import { GIT_REFRESH_EVENT, GIT_STATUS_DEBOUNCE_MS } from "@/features/fileExplorer/constants/fileExplorer.js";

export interface WorkspaceRepoItem {
  path: string;
  name?: string;
  [key: string]: any;
}

export interface UseWorkspaceReposResult {
  repos: WorkspaceRepoItem[];
  refresh: () => Promise<void>;
  scanning: boolean;
  deep: boolean;
  scanDeeper: () => void;
}

// Repos found at or under a workspace root. The agent memoizes the disk walk; this hook
// only holds the result and exposes an explicit refresh, so switching tabs never rescans.
export function useWorkspaceRepos(rootPath?: string | null, propFileBus?: any): UseWorkspaceReposResult {
  const [repos, setRepos] = useState<WorkspaceRepoItem[]>([]);
  const [scanning, setScanning] = useState(false);
  const fileBus = propFileBus || useFileBusStore.getState();
  // Deep by default: monorepos whose real repos live at packages/*/ are found immediately.
  const [deep, setDeep] = useState(true);

  // Sequence-stamped so a slow retry from a previous root cannot overwrite the current scan.
  const seqRef = useRef(0);

  const scan = useCallback(async (force?: boolean, deepScan?: boolean, quiet?: boolean): Promise<boolean> => {
    if (!rootPath || !fileBus?.gitScanRepos) return true;
    const seq = ++seqRef.current;
    if (!quiet) setScanning(true);
    if (force) await fileBus.gitRefreshRepos?.(rootPath);
    const depth = deepScan ? REPO_SCAN.deepMaxDepth : REPO_SCAN.maxDepth;
    const res = await requestWithBusRetry(
      () => fileBus.gitScanRepos(rootPath, depth, force),
      () => seqRef.current === seq
    );
    if (seqRef.current !== seq) return true;
    setScanning(false);
    const next: WorkspaceRepoItem[] = res?.success ? res.repos || [] : [];
    // Same content keeps the old array, so a rescan does not re-render every consumer.
    setRepos((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    return !!res?.success;
  }, [rootPath, fileBus]);

  // Deferred: the scan flips `scanning` immediately, which must not run synchronously
  // inside the effect body.
  // A scan that failed (a new terminal's bus not connected yet) is retried, or the list stays empty until a manual refresh.
  useEffect(() => {
    let dead = false;
    let timer: ReturnType<typeof setTimeout>;
    const attempt = async (left: number) => {
      const ok = await scan(false, deep);
      if (ok || dead || left <= 0) return;
      timer = setTimeout(() => void attempt(left - 1), REPO_SCAN.retryMs);
    };
    timer = setTimeout(() => void attempt(REPO_SCAN.retries), 0);
    // Abandons an in-flight retry loop so it cannot land on a later mount or root.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the live value is the point
    return () => { dead = true; clearTimeout(timer); seqRef.current++; };
  }, [scan, deep]);

  // Rescan on external git refresh events (e.g. branch checkout, commits). Debounced and
  // quiet: watcher bursts fire this event many times per second.
  useEffect(() => {
    if (typeof window === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const handler = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void scan(false, deep, true), GIT_STATUS_DEBOUNCE_MS);
    };
    window.addEventListener(GIT_REFRESH_EVENT, handler);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(GIT_REFRESH_EVENT, handler);
    };
  }, [scan, deep]);

  const refresh = useCallback(async () => { await scan(true, deep); }, [scan, deep]);
  const scanDeeper = useCallback(() => setDeep(true), []);

  return useMemo(() => ({ repos, refresh, scanning, deep, scanDeeper }), [repos, refresh, scanning, deep, scanDeeper]);
}
