"use client";

import { memo, useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useI18n } from "@/shared/i18n";
import { Copy, Check } from "@/shared/components/ui/Icon";
import { vibrate } from "@/shared/utils/vibration";
import { pollWhileVisible } from "@/shared/utils/visibilityPoll";
import { formatRelativeTime } from "@/shared/utils/formatters";
import {
  GIT_AUTO_REFRESH_EVENTS,
  GIT_POLL_MS,
  GIT_STATUS_DEBOUNCE_MS,
  SCM_GRAPH_LIMIT,
  SCM_GRAPH_ROW_HEIGHT as ROW_H,
  SCM_GRAPH_LANE_WIDTH as LANE_W,
  SCM_GRAPH_COLORS
} from "../constants/fileExplorer";
import { layoutCommitGraph, type GraphCommit, type GraphRow } from "../lib/commitGraph";

const laneX = (i: number) => i * LANE_W + LANE_W / 2;
const laneColor = (i: number) => SCM_GRAPH_COLORS[i % SCM_GRAPH_COLORS.length];
const MID = ROW_H / 2;

// Curve between two lanes, vertical at both ends like VS Code's graph.
const edge = (x1: number, y1: number, x2: number, y2: number) =>
  x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}`;

const GraphCell = memo(function GraphCell({ row, width }: { row: GraphRow; width: number }) {
  const { commit, lane, before, after } = row;
  const paths: { d: string; color: string }[] = [];
  before.forEach((h, i) => {
    if (h === null) return;
    if (h === commit.hash) paths.push({ d: edge(laneX(i), 0, laneX(lane), MID), color: laneColor(i) });
    else paths.push({ d: `M${laneX(i)} 0V${ROW_H}`, color: laneColor(i) });
  });
  commit.parents.forEach((p) => {
    const j = after.indexOf(p);
    if (j !== -1) paths.push({ d: edge(laneX(lane), MID, laneX(j), ROW_H), color: laneColor(j) });
  });
  const isHead = commit.refs.some((r) => r.startsWith("HEAD"));
  return (
    <svg width={width * LANE_W} height={ROW_H} className="shrink-0">
      {paths.map((p, i) => (
        <path key={i} d={p.d} stroke={p.color} strokeWidth={1.5} fill="none" />
      ))}
      <circle
        cx={laneX(lane)}
        cy={MID}
        r={isHead ? 4 : 3.5}
        fill={isHead ? "var(--color-surface)" : laneColor(lane)}
        stroke={laneColor(lane)}
        strokeWidth={isHead ? 2 : 0}
      />
    </svg>
  );
});

// "HEAD -> main" shows as "main"; "tag: v1" as "v1".
const refLabel = (ref: string) => ref.replace(/^HEAD -> /, "").replace(/^tag: /, "");

function CommitDetails({ commit }: { commit: GraphCommit }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copyHash = async () => {
    await navigator.clipboard.writeText(commit.hash);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="mx-2 mb-1 px-3 py-2 rounded-brand bg-surface-2 border border-border-subtle text-xs select-text space-y-1.5">
      <div className="font-semibold text-text break-words">{commit.message}</div>
      {commit.body && <pre className="whitespace-pre-wrap break-words font-sans text-text-muted">{commit.body}</pre>}
      <div className="text-text-muted">
        {commit.author}
        {commit.email && <span className="text-text-subtle"> &lt;{commit.email}&gt;</span>}
      </div>
      <div className="text-text-subtle">
        {new Date(commit.date).toLocaleString()} · {formatRelativeTime(commit.date)}
      </div>
      <button
        type="button"
        onClick={() => void copyHash()}
        title={t("common.copy")}
        className="flex items-center gap-1.5 font-mono text-[11px] text-text-muted hover:text-text"
      >
        {copied ? <Check size={11} className="text-brand-500" /> : <Copy size={11} />}
        <span className="break-all">{commit.hash}</span>
      </button>
      {commit.parents.length > 1 && (
        <div className="font-mono text-[11px] text-text-subtle">
          merge: {commit.parents.map((p) => p.slice(0, 8)).join(" + ")}
        </div>
      )}
    </div>
  );
}

interface CommitGraphProps {
  repoPath: string;
  fileBus: any;
}

export default function CommitGraph({ repoPath, fileBus }: CommitGraphProps) {
  const { t } = useI18n();
  const [commits, setCommits] = useState<GraphCommit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openHash, setOpenHash] = useState<string | null>(null);

  const inFlightRef = useRef(false);
  const reload = useCallback(async () => {
    if (!repoPath || !fileBus?.gitLog) return;
    inFlightRef.current = true;
    let res: { success?: boolean; error?: string; commits?: GraphCommit[] } | undefined;
    try {
      res = await fileBus.gitLog(repoPath, SCM_GRAPH_LIMIT);
    } finally {
      inFlightRef.current = false;
    }
    if (!res?.success) {
      setError(res?.error || "git log failed");
      return;
    }
    setError(null);
    // Older hosts reply with only hash + message; no parents means no graph to draw.
    const next: GraphCommit[] = (res.commits || []).filter((c: GraphCommit) => Array.isArray(c.parents));
    setCommits((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, [repoPath, fileBus]);

  useEffect(() => {
    const id = setTimeout(() => void reload(), 0);
    return () => clearTimeout(id);
  }, [reload]);

  useEffect(() => pollWhileVisible(() => { if (!inFlightRef.current) void reload(); }, GIT_POLL_MS), [reload]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const handler = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void reload(), GIT_STATUS_DEBOUNCE_MS);
    };
    GIT_AUTO_REFRESH_EVENTS.forEach((ev) => window.addEventListener(ev, handler));
    return () => {
      clearTimeout(timer);
      GIT_AUTO_REFRESH_EVENTS.forEach((ev) => window.removeEventListener(ev, handler));
    };
  }, [reload]);

  const { rows, width } = useMemo(() => layoutCommitGraph(commits || []), [commits]);

  if (error) return <div className="px-3 py-2 text-xs text-text-subtle italic">{error}</div>;
  if (commits && !commits.length) {
    return <div className="px-3 py-2 text-xs text-text-subtle italic">{t("git.noCommits")}</div>;
  }

  return (
    <div className="flex flex-col py-0.5">
      {rows.map((row) => {
        const { commit } = row;
        const isHead = commit.refs.some((r) => r.startsWith("HEAD"));
        const refs = commit.refs.filter((r) => r !== "HEAD" && !r.endsWith("/HEAD"));
        return (
          <div key={commit.hash}>
            <div
              role="button"
              tabIndex={0}
              onClick={() => {
                vibrate(10);
                setOpenHash((h) => (h === commit.hash ? null : commit.hash));
              }}
              style={{ height: ROW_H }}
              className={`flex items-center gap-1.5 pl-2 pr-2 text-xs cursor-pointer ${openHash === commit.hash ? "bg-surface-2" : "hover:bg-surface-2/60"}`}
            >
              <GraphCell row={row} width={width} />
              <span className={`truncate min-w-0 ${isHead ? "font-semibold text-text" : "text-text"}`}>{commit.message}</span>
              <span className="truncate shrink-[2] min-w-0 text-text-subtle text-[11px]">
                {commit.author} · {formatRelativeTime(commit.date)}
              </span>
              <span className="ml-auto flex items-center gap-1 shrink-0">
                {refs.map((r) => (
                  <span
                    key={r}
                    className="px-1.5 rounded-full text-[10px] leading-4 max-w-[110px] truncate text-white"
                    style={{ background: laneColor(row.lane) }}
                    title={r}
                  >
                    {refLabel(r)}
                  </span>
                ))}
              </span>
            </div>
            {openHash === commit.hash && <CommitDetails commit={commit} />}
          </div>
        );
      })}
    </div>
  );
}
