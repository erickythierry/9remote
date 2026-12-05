export interface GraphCommit {
  hash: string;
  parents: string[];
  author: string;
  email?: string;
  date: number;
  refs: string[];
  message: string;
  body?: string;
}

export interface GraphRow {
  commit: GraphCommit;
  lane: number;
  // Hash each lane waits for, above and below this row's node (null = free lane).
  before: (string | null)[];
  after: (string | null)[];
}

const trimLanes = (lanes: (string | null)[]) => {
  while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
  return lanes;
};

// Assign each commit (in topo order) a lane, the way VS Code / git log --graph lay them out.
export function layoutCommitGraph(commits: GraphCommit[]): { rows: GraphRow[]; width: number } {
  let lanes: (string | null)[] = [];
  let width = 1;
  const rows = commits.map((commit) => {
    const before = lanes;
    let lane = before.indexOf(commit.hash);
    if (lane === -1) {
      lane = before.indexOf(null);
      if (lane === -1) lane = before.length;
    }
    const after = before.map((h) => (h === commit.hash ? null : h));
    const [first, ...rest] = commit.parents;
    after[lane] = first ?? null;
    for (const parent of rest) {
      if (after.includes(parent)) continue;
      const free = after.indexOf(null);
      if (free === -1) after.push(parent);
      else after[free] = parent;
    }
    lanes = trimLanes(after);
    width = Math.max(width, before.length, lane + 1, lanes.length);
    return { commit, lane, before, after: lanes };
  });
  return { rows, width };
}
