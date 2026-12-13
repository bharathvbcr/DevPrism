import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  Loader2Icon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useDocumentStore } from "@/stores/document-store";
import { resolveActiveCompileTarget } from "@/lib/compile-root-preference";
import { classifyLogLine, type LogLineSeverity } from "@/lib/latex-log-buffer";

export type RawLogFilter = "all" | "error" | "warning" | "bad_box";

interface RawLogDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  className?: string;
}

interface IndexedLogLine {
  lineNumber: number;
  text: string;
  severity: LogLineSeverity;
}

export const RawLogDrawer: React.FC<RawLogDrawerProps> = ({
  isOpen,
  onClose,
  className,
}) => {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<RawLogFilter>("all");
  const [copied, setCopied] = useState(false);

  const projectRoot = useDocumentStore((s) => s.projectRoot);
  const activeFileId = useDocumentStore((s) => s.activeFileId);
  const files = useDocumentStore((s) => s.files);
  const isCompiling = useDocumentStore((s) => s.isCompiling);
  const latexRawLogByRoot = useDocumentStore((s) => s.latexRawLogByRoot);
  const latexBuildReportByRoot = useDocumentStore(
    (s) => s.latexBuildReportByRoot,
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  const resolvedTarget = useMemo(() => {
    if (!projectRoot) return null;
    return resolveActiveCompileTarget(projectRoot, activeFileId, files);
  }, [projectRoot, activeFileId, files]);

  const activeRootId = resolvedTarget?.rootId ?? activeFileId;

  const rawLog = useMemo(() => {
    if (activeRootId && latexRawLogByRoot.has(activeRootId)) {
      return latexRawLogByRoot.get(activeRootId) ?? "";
    }
    // Fallback to the first available log if root resolution hasn't matched yet.
    for (const val of latexRawLogByRoot.values()) {
      if (val) return val;
    }
    return "";
  }, [activeRootId, latexRawLogByRoot]);

  const buildReport = useMemo(() => {
    if (activeRootId && latexBuildReportByRoot.has(activeRootId)) {
      return latexBuildReportByRoot.get(activeRootId) ?? null;
    }
    for (const val of latexBuildReportByRoot.values()) {
      if (val) return val;
    }
    return null;
  }, [activeRootId, latexBuildReportByRoot]);

  const allLines = useMemo<IndexedLogLine[]>(() => {
    if (!rawLog) return [];
    const split = rawLog.split(/\r?\n/);
    // Drop a single trailing empty element produced by a trailing newline.
    if (split.length > 0 && split[split.length - 1] === "") {
      split.pop();
    }
    return split.map((text, idx) => ({
      lineNumber: idx + 1,
      text,
      severity: classifyLogLine(text),
    }));
  }, [rawLog]);

  const filteredLines = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allLines.filter((line) => {
      if (filter !== "all" && line.severity !== filter) return false;
      if (q && !line.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [allLines, filter, search]);

  // Auto-scroll to bottom while streaming live chunks if user hasn't scrolled up.
  useEffect(() => {
    if (!isOpen || !isCompiling) return;
    const el = scrollRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [isOpen, isCompiling, rawLog]);

  // Close drawer on Escape key when open.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 48;
  };

  const handleCopy = async () => {
    if (!rawLog) return;
    try {
      await navigator.clipboard.writeText(rawLog);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable in some environments.
    }
  };

  const handleDownload = () => {
    if (!rawLog) return;
    const stem =
      (resolvedTarget?.targetPath ?? "compile")
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.tex$/i, "") || "compile";
    const blob = new Blob([rawLog], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${stem}.log`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  if (!isOpen) return null;

  const engineLabel = buildReport?.engine ?? "LaTeX Engine";
  const lineCountLabel = `${allLines.length.toLocaleString()} ${allLines.length === 1 ? "line" : "lines"}`;

  return (
    <aside
      role="region"
      aria-label="Raw Compile Log"
      data-testid="raw-log-drawer"
      className={cn(
        "absolute top-0 right-0 bottom-0 z-30 flex w-[490px] max-w-[85vw] flex-col border-border border-l bg-background shadow-lg",
        className,
      )}
    >
      {/* Drawer Header */}
      <div className="flex shrink-0 flex-col gap-2 border-border border-b bg-muted/40 px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate font-semibold text-foreground text-xs">
              Raw Compile Log
            </h2>
            <span className="truncate text-[11px] text-muted-foreground">
              {engineLabel} · {lineCountLabel}
            </span>
            {isCompiling && (
              <span
                data-testid="raw-log-streaming-badge"
                className="inline-flex shrink-0 items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 font-medium text-[10px] text-primary"
              >
                <Loader2Icon className="size-2.5 animate-spin" />
                Live
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void handleCopy()}
              disabled={!rawLog}
              className="size-6 p-0 text-muted-foreground hover:text-foreground"
              title={copied ? "Copied!" : "Copy log"}
              aria-label="Copy log"
            >
              {copied ? (
                <CheckIcon className="size-3.5 text-primary" />
              ) : (
                <CopyIcon className="size-3.5" />
              )}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={handleDownload}
              disabled={!rawLog}
              className="size-6 p-0 text-muted-foreground hover:text-foreground"
              title="Download .log"
              aria-label="Download .log"
            >
              <DownloadIcon className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={onClose}
              className="size-6 p-0 text-muted-foreground hover:text-foreground"
              title="Close Raw Compile Log"
              aria-label="Close Raw Compile Log"
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
        </div>

        {/* Search & Severity Filter Toggles */}
        <div className="flex items-center justify-between gap-2">
          <div className="relative flex flex-1 items-center">
            <SearchIcon className="pointer-events-none absolute left-2 size-3 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search log..."
              aria-label="Search log"
              className="h-6 bg-background pl-6 text-xs"
            />
            {search && (
              <button
                type="button"
                aria-label="Clear log search"
                onClick={() => setSearch("")}
                className="absolute right-1.5 rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <XIcon className="size-3" />
              </button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {(
              [
                { id: "all", label: "All" },
                { id: "error", label: "Errors" },
                { id: "warning", label: "Warnings" },
                { id: "bad_box", label: "Bad Boxes" },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={filter === item.id}
                onClick={() => setFilter(item.id)}
                className={cn(
                  "rounded px-2 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  filter === item.id
                    ? "border border-border bg-background font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Scrollable Monospace Log Body */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="raw-log-body"
        className="flex-1 select-text overflow-y-auto bg-background py-2 font-mono text-xs"
      >
        {allLines.length === 0 ? (
          <div className="flex h-full items-center justify-center p-6 text-center text-muted-foreground text-xs">
            {isCompiling
              ? "Waiting for compiler output…"
              : "No compile log yet. Run a LaTeX build to view engine output."}
          </div>
        ) : filteredLines.length === 0 ? (
          <div className="flex h-full items-center justify-center p-6 text-center text-muted-foreground text-xs">
            No log lines match the current filter.
          </div>
        ) : (
          filteredLines.map((line) => (
            <div
              key={line.lineNumber}
              data-log-severity={line.severity}
              className={cn(
                "flex px-3 py-0.5 leading-5",
                line.severity === "error" &&
                  "bg-destructive/15 font-medium text-destructive-tint-foreground",
                line.severity === "warning" &&
                  "bg-warning/15 text-warning-tint-foreground",
                line.severity === "bad_box" && "bg-muted/70 text-foreground",
                line.severity === "info" &&
                  "text-muted-foreground hover:bg-muted/30",
              )}
            >
              <span
                className={cn(
                  "w-11 shrink-0 select-none pr-3 text-right tabular-nums",
                  line.severity === "error"
                    ? "text-destructive-tint-foreground"
                    : line.severity === "warning"
                      ? "text-warning-tint-foreground"
                      : "text-muted-foreground",
                )}
              >
                {line.lineNumber}
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                {line.text || " "}
              </span>
            </div>
          ))
        )}
      </div>
    </aside>
  );
};
