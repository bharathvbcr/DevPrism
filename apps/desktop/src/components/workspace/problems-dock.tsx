import React, { useState, useMemo, useEffect, useCallback } from "react";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  InfoIcon,
  SearchIcon,
  XIcon,
  ChevronDownIcon,
  SparklesIcon,
  FileCodeIcon,
  CopyIcon,
  CheckIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useActiveFileMeta } from "@/stores/document-selectors";
import { useDocumentStore } from "@/stores/document-store";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import { getLatexRawLog, parseCompileErrors } from "@/lib/latex-compiler";
import { jumpToFileLine } from "@/lib/editor/jump-to-file-line";
import {
  getAllTypstDiagnostics,
  typstDiagnosticsRegistry,
  type TypstDiagnostic,
} from "@/lib/typst-diagnostics";
import {
  getAllLatexDiagnostics,
  latexDiagnosticsRegistry,
  type LatexDiagnostic,
} from "@/lib/latex-diagnostics";

export const PROBLEMS_DOCK_MIN_HEIGHT = 60;
export const PROBLEMS_DOCK_MAX_HEIGHT = 500;
export const PROBLEMS_DOCK_DEFAULT_HEIGHT = 180;

export function clampProblemsDockHeight(height: number): number {
  return Math.min(
    Math.max(height, PROBLEMS_DOCK_MIN_HEIGHT),
    PROBLEMS_DOCK_MAX_HEIGHT,
  );
}

export function renderProblemsCount(list: unknown[]): string {
  if (list.length === 0) return "No problems detected in workspace.";
  return `${list.length} problems`;
}

export interface WorkspaceDiagnostic {
  id?: string | number;
  file: string;
  line: number;
  column?: number;
  message: string;
  severity: "error" | "warning" | "bad_box" | "info";
  source?: "typst" | "latex" | "linter";
}

interface ProblemsDockProps {
  isOpen: boolean;
  onToggle: () => void;
  height?: number;
  onHeightChange?: (h: number) => void;
  className?: string;
}

export const ProblemsDock: React.FC<ProblemsDockProps> = ({
  isOpen,
  onToggle,
  height = PROBLEMS_DOCK_DEFAULT_HEIGHT,
  onHeightChange: _onHeightChange,
  className,
}) => {
  const [activeTab, setActiveTab] = useState<"problems" | "raw_log">(
    "problems",
  );
  const [filter, setFilter] = useState<"all" | "error" | "warning" | "bad_box">(
    "all",
  );
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const pageSize = 100;

  const [typstDiags, setTypstDiags] = useState<TypstDiagnostic[]>([]);
  const [latexDiags, setLatexDiags] = useState<LatexDiagnostic[]>([]);
  const [latexRevision, setLatexRevision] = useState(0);
  const [rawLog, setRawLog] = useState<string | null>(null);
  const [rawLogLoading, setRawLogLoading] = useState(false);
  const [copiedLog, setCopiedLog] = useState(false);

  const compileError = useDocumentStore((s) => s.compileError);
  const activeFileId = useDocumentStore((s) => s.activeFileId);
  const activeFile = useActiveFileMeta();
  const projectRoot = useDocumentStore((s) => s.projectRoot);

  useEffect(() => {
    setTypstDiags(getAllTypstDiagnostics());
    return typstDiagnosticsRegistry.subscribe(() => {
      setTypstDiags(getAllTypstDiagnostics());
    });
  }, []);

  useEffect(() => {
    setLatexDiags(getAllLatexDiagnostics());
    return latexDiagnosticsRegistry.subscribe(() => {
      setLatexDiags(getAllLatexDiagnostics());
      setLatexRevision((r) => r + 1);
    });
  }, []);

  // Fetch bounded raw `.log` on demand only when the Raw Log tab is visible.
  useEffect(() => {
    if (!isOpen || activeTab !== "raw_log") return;
    if (!projectRoot) {
      setRawLog(null);
      return;
    }
    let cancelled = false;
    setRawLogLoading(true);
    void getLatexRawLog(projectRoot)
      .then((text) => {
        if (!cancelled) setRawLog(text);
      })
      .finally(() => {
        if (!cancelled) setRawLogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, activeTab, projectRoot, latexRevision]);

  useEffect(() => {
    setPage(1);
  }, [filter, search]);

  const allDiagnostics = useMemo<WorkspaceDiagnostic[]>(() => {
    const list: WorkspaceDiagnostic[] = [];
    const defaultTexFile =
      activeFile?.relativePath || activeFileId || "main.tex";

    // Typst compiler diagnostics
    typstDiags.forEach((d, idx) => {
      list.push({
        id: `typst_${idx}_${d.file}_${d.line}`,
        file: d.file || activeFileId || "document.typ",
        line: d.line ?? 1,
        column: d.column ?? 1,
        message:
          d.message + (d.hints?.length ? ` (${d.hints.join("; ")})` : ""),
        severity: d.severity,
        source: "typst",
      });
    });

    // Structured LaTeX compiler diagnostics (errors, warnings, bad boxes)
    if (list.length === 0 && latexDiags.length > 0) {
      latexDiags.forEach((d, idx) => {
        list.push({
          id: `latex_diag_${idx}_${d.file ?? defaultTexFile}_${d.line ?? 1}`,
          file: d.file || defaultTexFile,
          line: d.line ?? 1,
          column: 1,
          message: d.message,
          severity: d.severity,
          source: "latex",
        });
      });
    }

    // Fallback: parse raw compileError string when no structured diagnostics exist
    if (compileError && list.length === 0) {
      const parsed = parseCompileErrors(compileError, defaultTexFile);
      parsed.forEach((err, idx) => {
        list.push({
          id: `latex_${idx}_${err.file ?? defaultTexFile}_${err.line ?? 1}`,
          file: err.file || defaultTexFile,
          line: err.line ?? 1,
          column: 1,
          message: err.message,
          severity: "error",
          source: "latex",
        });
      });
    }

    return list;
  }, [typstDiags, latexDiags, compileError, activeFileId, activeFile]);

  const filteredDiagnostics = useMemo(() => {
    return allDiagnostics.filter((d) => {
      if (filter !== "all" && d.severity !== filter) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        return (
          d.message.toLowerCase().includes(q) ||
          d.file.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [allDiagnostics, filter, search]);

  const rawLogMatches = useMemo(() => {
    if (!rawLog) return null;
    const query = search.trim().toLowerCase();
    if (!query) return null;
    const lines = rawLog.split("\n");
    const matched: { lineNumber: number; text: string }[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(query)) {
        matched.push({ lineNumber: i + 1, text: lines[i] });
      }
    }
    return matched;
  }, [rawLog, search]);

  const totalPages = Math.max(
    1,
    Math.ceil(filteredDiagnostics.length / pageSize),
  );
  const currentPage = Math.min(page, totalPages);
  const pagedDiagnostics = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return filteredDiagnostics.slice(start, start + pageSize);
  }, [filteredDiagnostics, currentPage, pageSize]);

  const errorCount = allDiagnostics.filter(
    (d) => d.severity === "error",
  ).length;
  const warningCount = allDiagnostics.filter(
    (d) => d.severity === "warning",
  ).length;
  const badBoxCount = allDiagnostics.filter(
    (d) => d.severity === "bad_box",
  ).length;

  const handleRowClick = (diag: WorkspaceDiagnostic) => {
    jumpToFileLine(diag.file, diag.line, diag.column);
  };

  const handleFixWithAI = () => {
    if (filteredDiagnostics.length === 0) return;
    const summary = filteredDiagnostics
      .slice(0, 5)
      .map((d) => `[${d.file}:${d.line}] ${d.message}`)
      .join("\n");
    useClaudeChatStore
      .getState()
      .sendPrompt(
        `Please fix the following problems in the workspace:\n\n${summary}`,
      );
  };

  const handleCopyRawLog = useCallback(async () => {
    if (!rawLog) return;
    try {
      await navigator.clipboard.writeText(rawLog);
      setCopiedLog(true);
      setTimeout(() => setCopiedLog(false), 2000);
    } catch {
      // Clipboard write may fail in restricted environments
    }
  }, [rawLog]);

  if (!isOpen) return null;

  return (
    <div
      role="region"
      aria-label="Problems Dock"
      data-testid="problems-dock"
      style={{ height: `${clampProblemsDockHeight(height)}px` }}
      className={cn(
        "relative flex w-full shrink-0 select-none flex-col overflow-hidden border-border border-t bg-background transition-all",
        className,
      )}
    >
      {/* Dock Header */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-border border-b bg-muted/40 px-3 text-xs">
        <div className="flex min-w-0 items-center gap-2.5">
          {/* Segmented Problems / Raw Log Switcher */}
          <div
            role="tablist"
            aria-label="Problems Dock views"
            className="flex shrink-0 items-center rounded border border-border/80 bg-muted/70 p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "problems"}
              onClick={() => setActiveTab("problems")}
              className={cn(
                "flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                activeTab === "problems"
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span>Problems</span>
              <span className="rounded bg-muted px-1 text-[10px] text-muted-foreground">
                {allDiagnostics.length}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "raw_log"}
              onClick={() => setActiveTab("raw_log")}
              className={cn(
                "rounded px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                activeTab === "raw_log"
                  ? "bg-background font-medium text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Raw Log
            </button>
          </div>

          {/* Filter Pills (Problems tab) */}
          {activeTab === "problems" && (
            <div className="flex items-center gap-1 overflow-x-auto">
              <button
                type="button"
                aria-pressed={filter === "all"}
                onClick={() => setFilter("all")}
                className={cn(
                  "shrink-0 rounded px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  filter === "all"
                    ? "bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                All
              </button>
              <button
                type="button"
                aria-pressed={filter === "error"}
                onClick={() => setFilter("error")}
                className={cn(
                  "flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  filter === "error"
                    ? "bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span className="size-1.5 rounded-full bg-destructive" />
                Errors ({errorCount})
              </button>
              <button
                type="button"
                aria-pressed={filter === "warning"}
                onClick={() => setFilter("warning")}
                className={cn(
                  "flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  filter === "warning"
                    ? "bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span className="size-1.5 rounded-full bg-warning" />
                Warnings ({warningCount})
              </button>
              <button
                type="button"
                aria-pressed={filter === "bad_box"}
                onClick={() => setFilter("bad_box")}
                className={cn(
                  "flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  filter === "bad_box"
                    ? "bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span className="size-1.5 rounded-full bg-info" />
                Bad Boxes ({badBoxCount})
              </button>
            </div>
          )}

          {activeTab === "raw_log" && rawLogMatches !== null && (
            <span className="shrink-0 text-[11px] text-muted-foreground">
              {rawLogMatches.length}{" "}
              {rawLogMatches.length === 1 ? "match" : "matches"}
            </span>
          )}
        </div>

        {/* Search & Actions */}
        <div className="flex shrink-0 items-center gap-2">
          <div className="relative flex items-center">
            <SearchIcon className="pointer-events-none absolute left-2 size-3 text-muted-foreground" />
            <Input
              aria-label="Filter problems"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={
                activeTab === "raw_log"
                  ? "Search raw log..."
                  : "Filter problems..."
              }
              className="h-6 w-36 bg-background/80 pl-6 text-xs"
            />
            {search && (
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => setSearch("")}
                className="absolute right-1 rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <XIcon className="size-3" />
              </button>
            )}
          </div>

          {activeTab === "raw_log" && rawLog && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void handleCopyRawLog()}
              className="h-6 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
              title="Copy raw build log"
            >
              {copiedLog ? (
                <>
                  <CheckIcon className="size-3 text-success-text" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <CopyIcon className="size-3" />
                  <span>Copy</span>
                </>
              )}
            </Button>
          )}

          {activeTab === "problems" && allDiagnostics.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={handleFixWithAI}
              className="h-6 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
              title="Fix problems with AI assistant"
            >
              <SparklesIcon className="size-3 text-warning-text" />
              <span>Fix with AI</span>
            </Button>
          )}

          <Button
            variant="ghost"
            size="sm"
            onClick={onToggle}
            className="size-6 p-0 text-muted-foreground hover:text-foreground"
            title="Close Problems Dock"
            aria-label="Close Problems Dock"
          >
            <ChevronDownIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Dock Content */}
      {activeTab === "raw_log" ? (
        <div
          data-testid="problems-dock-raw-log"
          className="flex-1 select-text overflow-x-auto overflow-y-auto bg-background p-3 font-mono text-foreground text-xs"
        >
          {rawLogLoading ? (
            <div className="flex h-full min-h-[50px] items-center justify-center text-muted-foreground">
              Loading build log...
            </div>
          ) : !rawLog ? (
            <div className="flex h-full min-h-[50px] items-center justify-center text-muted-foreground">
              No raw LaTeX log available. Compile a LaTeX document first.
            </div>
          ) : rawLogMatches !== null ? (
            rawLogMatches.length === 0 ? (
              <div className="flex h-full min-h-[50px] items-center justify-center text-muted-foreground">
                No log lines match &ldquo;{search}&rdquo;.
              </div>
            ) : (
              <div className="space-y-0.5 whitespace-pre-wrap">
                {rawLogMatches.map((m) => (
                  <div key={m.lineNumber} className="flex gap-3">
                    <span className="w-10 shrink-0 select-none text-right text-muted-foreground">
                      {m.lineNumber}
                    </span>
                    <span className="min-w-0 flex-1 break-words">{m.text}</span>
                  </div>
                ))}
              </div>
            )
          ) : (
            <pre className="whitespace-pre-wrap break-words text-xs leading-relaxed">
              {rawLog}
            </pre>
          )}
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto overflow-x-hidden">
          {filteredDiagnostics.length === 0 ? (
            <div className="flex h-full min-h-[50px] items-center justify-center p-4 text-muted-foreground text-xs">
              No problems detected in workspace.
            </div>
          ) : (
            <div className="divide-y divide-border/40 font-mono text-xs">
              {pagedDiagnostics.map((diag, idx) => (
                <button
                  type="button"
                  key={diag.id ?? idx}
                  onClick={() => handleRowClick(diag)}
                  className="flex w-full cursor-pointer items-start gap-2.5 px-3 py-1.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
                >
                  <span className="mt-0.5 shrink-0">
                    {diag.severity === "error" ? (
                      <AlertCircleIcon className="size-3.5 text-destructive-text" />
                    ) : diag.severity === "warning" ? (
                      <AlertTriangleIcon className="size-3.5 text-warning-text" />
                    ) : (
                      <InfoIcon className="size-3.5 text-info" />
                    )}
                  </span>

                  <span className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                    <span
                      className="truncate text-foreground"
                      title={diag.message}
                    >
                      {diag.message}
                    </span>
                    <span className="flex shrink-0 items-center gap-1 font-sans text-[11px] text-muted-foreground">
                      <FileCodeIcon className="size-3" />
                      <span>{diag.file}</span>
                      <span>
                        [{diag.line}:{diag.column ?? 1}]
                      </span>
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Bounded Pagination if > 100 items */}
      {activeTab === "problems" && totalPages > 1 && (
        <div className="flex h-7 shrink-0 items-center justify-between border-border border-t bg-muted/20 px-3 text-[11px] text-muted-foreground">
          <span>
            Showing {(currentPage - 1) * pageSize + 1}–
            {Math.min(currentPage * pageSize, filteredDiagnostics.length)} of{" "}
            {filteredDiagnostics.length}
          </span>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              disabled={currentPage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="h-5 px-1.5 text-[11px]"
            >
              Previous
            </Button>
            <span>
              Page {currentPage} of {totalPages}
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={currentPage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="h-5 px-1.5 text-[11px]"
            >
              Next
            </Button>
          </div>
        </div>
      )}
    </div>
  );
};
