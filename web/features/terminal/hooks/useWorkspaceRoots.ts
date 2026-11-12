"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { requestWithBusRetry } from "../lib/busRetry";
import { useFileBusStore } from "@/shared/stores/fileBusStore";

export interface WorkspaceRootItem {
  path: string;
  branch: string | null;
  name: string;
  isMain?: boolean;
}

export interface UseWorkspaceRootsResult {
  roots: WorkspaceRootItem[];
  refresh: () => Promise<void>;
}

const basename = (p: string) => (p || "").split("/").filter(Boolean).pop() || p;

// Roots the file tree shows: the workspace plus each of its worktrees. They are separate
// directories on disk, so one tree cannot contain them — each gets its own root section.
export function useWorkspaceRoots(workspacePath?: string | null, propFileBus?: any): UseWorkspaceRootsResult {
  const [roots, setRoots] = useState<WorkspaceRootItem[]>([]);
  const fileBus = propFileBus || useFileBusStore.getState();

  // Sequence-stamped so a slow retry from a previous workspace cannot overwrite the current roots.
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    if (!workspacePath || !fileBus?.gitWorktreeList) {
      setRoots([]);
      return;
    }
    const seq = ++seqRef.current;
    const res = await requestWithBusRetry(
      () => fileBus.gitWorktreeList(workspacePath),
      () => seqRef.current === seq
    );
    if (seqRef.current !== seq) return;
    if (!res?.success || !res.worktrees?.length) {
      // Not a repo, or git unavailable — the workspace folder is still a valid root.
      setRoots([{ path: workspacePath, branch: null, name: basename(workspacePath) }]);
      return;
    }
    setRoots(res.worktrees.map((wt: any) => ({
      path: wt.path,
      branch: wt.branch,
      name: basename(wt.path),
      isMain: wt.isMain
    })));
  }, [workspacePath, fileBus]);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    // Abandons an in-flight retry loop so it cannot land on a later mount or workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the live value is the point
    return () => { clearTimeout(id); seqRef.current++; };
  }, [load]);

  return { roots, refresh: load };
}
