// Nested-repo discovery and `git worktree` parsing. Kept free of socket wiring so it
// can be unit-tested against a real temp repo.
import fs from "fs";
import path from "path";

// Directories never worth descending into. node_modules alone can hold thousands of
// entries and occasionally a vendored .git, which would make the scan both slow and wrong.
export const SCAN_SKIP_DIRS: Set<string> = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".open-next", ".venv", "venv",
  "target", "vendor", ".cache", "out", "coverage", ".turbo", "__pycache__", ".gradle"
]);

// Depth 1 by default: a workspace often sits above a pile of read-only clones, and
// listing every one of them buries the repo actually being worked on. "Scan deeper" in
// the panel raises this for monorepos whose real repos live at packages/*/.
export const SCAN_DEFAULTS = { maxDepth: 1, deepMaxDepth: 3, timeoutMs: 5000, cacheTtlMs: 30000 };

// Each call may answer sync or async, so in-memory fakes in tests stay plain functions.
export interface ScanRepoFs {
  exists(p: string): boolean | Promise<boolean>;
  readdir(p: string): fs.Dirent[] | Promise<fs.Dirent[]>;
}

export interface RepoEntry { path: string; relPath: string; depth: number }
export interface ScanOptions { maxDepth?: number; timeoutMs?: number; cacheTtlMs?: number; now?: () => number; io?: ScanRepoFs }

const fsIo: ScanRepoFs = {
  exists: (p) => fs.promises.access(p).then(() => true, () => false),
  readdir: (p) => fs.promises.readdir(p, { withFileTypes: true })
};

const _scanCache = new Map<string, { ts: number; repos: RepoEntry[] }>(); // rootPath → { ts, repos }
const _scanPending = new Map<string, Promise<RepoEntry[]>>();

export const isRepo = async (dir: string, io: ScanRepoFs = fsIo) => {
  try { return await io.exists(path.join(dir, ".git")); } catch { return false; }
};

/**
 * Find git repos at or under rootPath, breadth-first, bounded by depth and wall clock.
 * The root itself is included when it is a repo. Descends INTO a repo too — a monorepo
 * can hold nested repos or submodules the user still wants listed.
 *
 * @returns {Array<{path, relPath, depth}>}
 */
export async function scanRepos(rootPath: string | null | undefined, {
  maxDepth = SCAN_DEFAULTS.maxDepth,
  timeoutMs = SCAN_DEFAULTS.timeoutMs,
  now = () => Date.now(),
  io = fsIo
}: ScanOptions = {}): Promise<RepoEntry[]> {
  if (!rootPath) return [];
  const root = path.resolve(rootPath);
  const deadline = now() + timeoutMs;
  const found: RepoEntry[] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];

  while (queue.length) {
    if (now() > deadline) break;
    const { dir, depth } = queue.shift()!;
    if (await isRepo(dir, io)) {
      found.push({ path: dir, relPath: dir === root ? "" : path.relative(root, dir), depth });
    }
    if (depth >= maxDepth) continue;

    let entries;
    try { entries = await io.readdir(dir); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (SCAN_SKIP_DIRS.has(entry.name)) continue;
      queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
    }
  }
  return found;
}

// Depth is part of the key: a deep scan must not be served from a shallow one's result.
const cacheKey = (rootPath: string | null | undefined, maxDepth: number | undefined) =>
  `${path.resolve(rootPath || "")}::${maxDepth ?? SCAN_DEFAULTS.maxDepth}`;

// Same as scanRepos, memoized per root+depth and de-duplicated while a walk is in flight.
export function scanReposCached(rootPath: string | null | undefined, opts: ScanOptions = {}): Promise<RepoEntry[]> {
  const now = opts.now || (() => Date.now());
  const ttl = opts.cacheTtlMs ?? SCAN_DEFAULTS.cacheTtlMs;
  const key = cacheKey(rootPath, opts.maxDepth);
  const pending = _scanPending.get(key);
  if (pending) return pending;
  const hit = _scanCache.get(key);
  if (hit && now() - hit.ts < ttl) return Promise.resolve(hit.repos);
  const run = scanRepos(rootPath, opts).then((repos) => {
    // An invalidate during the walk drops this run, so its result must not land in the cache.
    if (_scanPending.get(key) === run) _scanCache.set(key, { ts: now(), repos });
    return repos;
  }).finally(() => {
    if (_scanPending.get(key) === run) _scanPending.delete(key);
  });
  _scanPending.set(key, run);
  return run;
}

// Drops every depth cached for that root, so "refresh" means refresh at any depth.
export function invalidateRepoScan(rootPath?: string | null) {
  if (!rootPath) {
    _scanCache.clear();
    _scanPending.clear();
    return;
  }
  const prefix = `${path.resolve(rootPath)}::`;
  for (const cache of [_scanCache, _scanPending]) {
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  }
}

/**
 * Parse `git worktree list --porcelain`. Records are blank-line separated; the main
 * worktree comes first. A detached worktree has no branch, a locked one is flagged.
 */
export interface Worktree {
  path: string; branch: string | null; head: string | null;
  detached: boolean; locked: boolean; bare: boolean; isMain: boolean;
}

export function parseWorktreeList(stdout = ""): Worktree[] {
  const trees: Omit<Worktree, "isMain">[] = [];
  let cur: Omit<Worktree, "isMain"> | null = null;
  for (const raw of stdout.split("\n")) {
    const line = raw.trimEnd();
    if (!line) { if (cur) { trees.push(cur); cur = null; } continue; }
    const [key, ...rest] = line.split(" ");
    const value = rest.join(" ");
    if (key === "worktree") cur = { path: value, branch: null, head: null, detached: false, locked: false, bare: false };
    else if (!cur) continue;
    else if (key === "HEAD") cur.head = value;
    else if (key === "branch") cur.branch = value.replace(/^refs\/heads\//, "");
    else if (key === "detached") cur.detached = true;
    else if (key === "locked") cur.locked = true;
    else if (key === "bare") cur.bare = true;
  }
  if (cur) trees.push(cur);
  return trees.map((tree, i) => ({ ...tree, isMain: i === 0 }));
}

/**
 * Parse `git branch -a --format=%(refname)%09%(refname:short)%09%(upstream:short)%09%(HEAD)`.
 * The full refname tells local from remote without guessing at slashes — a local branch
 * may legitimately be named `feature/x`. Marks branches a worktree already occupies,
 * since git refuses to check the same branch out twice.
 */
export function parseBranchList(stdout = "", worktrees: Pick<Worktree, "branch">[] = []) {
  const taken = new Set(worktrees.map((w) => w.branch).filter((b): b is string => Boolean(b)));
  const seen = new Set<string>();
  const branches: { name: string; upstream: string | null; isRemote: boolean; isCurrent: boolean; checkedOut: boolean }[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line || line.includes("->")) continue; // skip the origin/HEAD -> origin/main alias
    const [refname, name, upstream, headMark] = line.split("\t");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    branches.push({
      name,
      upstream: upstream || null,
      isRemote: (refname || "").startsWith("refs/remotes/"),
      isCurrent: headMark === "*",
      checkedOut: taken.has(name)
    });
  }
  return branches;
}

// Terminals whose fixed workspacePath sits inside a worktree. Removing that worktree
// would pull the ground out from under them, so the caller must warn first.
export function terminalsInWorktree<T extends { workspacePath?: string | null; cwd?: string | null }>(worktreePath: string, sessions: T[] = []): T[] {
  const root = path.resolve(worktreePath);
  return sessions.filter((s) => {
    const base = s?.workspacePath || s?.cwd;
    if (!base) return false;
    const resolved = path.resolve(base);
    return resolved === root || resolved.startsWith(root + path.sep);
  });
}
