import React, { useState, useMemo, useEffect } from "react";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  InfoIcon,
  SearchIcon,
  XIcon,
  ChevronDownIcon,
  SparklesIcon,
  FileCodeIcon,
  TerminalIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useDocumentStore } from "@/stores/document-store";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import { useWorkspaceNavigationStore } from "@/stores/workspace-navigation-store";
import { parseCompileErrors } from "@/lib/latex-compiler";
import { resolveActiveCompileTarget } from "@/lib/compile-root-preference";
import { jumpToFileLine } from "@/lib/editor/jump-to-file-line";
import {
  getAllTypstDiagnostics,
  typstDiagnosticsRegistry,
  type TypstDiagnostic,
} from "@/lib/typst-diagnostics";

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
  rawLogOpen?: boolean;
  onToggleRawLog?: () => void;
  className?: string;
}

export const ProblemsDock: React.FC<ProblemsDockProps> = ({
  isOpen,
  onToggle,
  height = PROBLEMS_DOCK_DEFAULT_HEIGHT,
  onHeightChange: _onHeightChange,
  rawLogOpen: rawLogOpenProp,
  onToggleRawLog: onToggleRawLogProp,
  className,
}) => {
  const [filter, setFilter] = useState<"all" | "error" | "warning" | "bad_box">(
    "all",
  );
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const pageSize = 100;

  const [typstDiags, setTypstDiags] = useState<TypstDiagnostic[]>([]);
  const projectRoot = useDocumentStore((s) => s.projectRoot);
  const compileError = useDocumentStore((s) => s.compileError);
  const activeFileId = useDocumentStore((s) => s.activeFileId);
  const files = useDocumentStore((s) => s.files);
  const latexDiagnosticsByRoot = useDocumentStore(
    (s) => s.latexDiagnosticsByRoot,
  );
  const storeRawLogOpen = useWorkspaceNavigationStore(
    (s) => s.rawLogDrawerOpen,
  );
  const storeToggleRawLog = useWorkspaceNavigationStore(
    (s) => s.toggleRawLogDrawer,
  );

  const rawLogOpen = rawLogOpenProp ?? storeRawLogOpen;
  const handleToggleRawLog = onToggleRawLogProp ?? storeToggleRawLog;

  useEffect(() => {
    setTypstDiags(getAllTypstDiagnostics());
    return typstDiagnosticsRegistry.subscribe(() => {
      setTypstDiags(getAllTypstDiagnostics());
    });
  }, []);

  useEffect(() => {
    setPage(1);
  }, [filter, search]);

  const allDiagnostics = useMemo<WorkspaceDiagnostic[]>(() => {
    const list: WorkspaceDiagnostic[] = [];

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

    const activeFile = files.find((f) => f.id === activeFileId);
    const defaultFile = activeFile?.relativePath || activeFileId || "main.tex";

    // Structured LaTeX compiler diagnostics from LatexCompileEnvelope
    if (list.length === 0) {
      const resolved = projectRoot
        ? resolveActiveCompileTarget(projectRoot, activeFileId, files)
        : null;
      const rootKey = resolved?.rootId ?? activeFileId;
      let structured = rootKey
        ? latexDiagnosticsByRoot.get(rootKey)
        : undefined;
      if (
        (!structured || structured.length === 0) &&
        latexDiagnosticsByRoot.size > 0
      ) {
        const merged = [];
        for (const items of latexDiagnosticsByRoot.values()) {
          merged.push(...items);
        }
        structured = merged;
      }

      if (structured && structured.length > 0) {
        structured.forEach((diag, idx) => {
          list.push({
            id: `latex_${idx}_${diag.severity}_${diag.file ?? defaultFile}_${diag.line ?? 1}`,
            file: diag.file || defaultFile,
            line: diag.line ?? 1,
            column: diag.column ?? 1,
            message: diag.message,
            severity: diag.severity,
            source: "latex",
          });
        });
      } else if (compileError) {
        // Fallback when only a plain compileError string is set (e.g. pre-flight error)
        const parsed = parseCompileErrors(compileError, defaultFile);
        parsed.forEach((err, idx) => {
          list.push({
            id: `latex_${idx}_${err.file ?? defaultFile}_${err.line ?? 1}`,
            file: err.file || defaultFile,
            line: err.line ?? 1,
            column: 1,
            message: err.message,
            severity: "error",
            source: "latex",
          });
        });
      }
    }

    return list;
  }, [
    typstDiags,
    projectRoot,
    compileError,
    activeFileId,
    files,
    latexDiagnosticsByRoot,
  ]);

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
      <div className="flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-border border-b bg-muted/40 px-3 py-1 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap font-medium text-foreground">
            <AlertCircleIcon className="size-3.5 text-destructive" />
            <span>Problems</span>
            <span className="rounded-full bg-muted px-1.5 py-0.2 text-[10px] text-muted-foreground">
              {allDiagnostics.length}
            </span>
          </div>

          {/* Filter Pills */}
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
              className={cn(
                "shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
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
                "flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                filter === "error"
                  ? "bg-accent font-medium text-accent-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span className="size-1.5 shrink-0 rounded-full bg-destructive" />
              Errors ({errorCount})
            </button>
            <button
              type="button"
              aria-pressed={filter === "warning"}
              onClick={() => setFilter("warning")}
              className={cn(
                "flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                filter === "warning"
                  ? "bg-accent font-medium text-accent-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span className="size-1.5 shrink-0 rounded-full bg-warning" />
              Warnings ({warningCount})
            </button>
            <button
              type="button"
              aria-pressed={filter === "bad_box"}
              onClick={() => setFilter("bad_box")}
              className={cn(
                "flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                filter === "bad_box"
                  ? "bg-accent font-medium text-accent-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span className="size-1.5 shrink-0 rounded-full bg-info" />
              Bad Boxes ({badBoxCount})
            </button>
          </div>
        </div>

        {/* Search & Actions */}
        <div className="flex shrink-0 items-center gap-1.5">
          <div className="relative flex items-center">
            <SearchIcon className="pointer-events-none absolute left-2 size-3 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter problems..."
              className="h-6 w-28 bg-background/80 pl-6 text-xs"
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

          {allDiagnostics.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={handleFixWithAI}
              className="h-6 shrink-0 gap-1 whitespace-nowrap px-2 text-[11px] text-muted-foreground hover:text-foreground"
              title="Fix problems with AI assistant"
            >
              <SparklesIcon className="size-3 text-warning" />
              <span>Fix with AI</span>
            </Button>
          )}

          <button
            type="button"
            aria-pressed={rawLogOpen}
            data-testid="toggle-raw-log-button"
            onClick={handleToggleRawLog}
            className={cn(
              "flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded border px-2 font-medium text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
              rawLogOpen
                ? "border-primary/40 bg-primary/15 text-primary"
                : "border-border bg-background text-foreground hover:bg-muted",
            )}
            title="Toggle Raw Compile Log drawer"
          >
            <TerminalIcon className="size-3 shrink-0" />
            <span>Raw Log</span>
          </button>

          <Button
            variant="ghost"
            size="sm"
            onClick={onToggle}
            className="size-6 shrink-0 p-0 text-muted-foreground hover:text-foreground"
            title="Close Problems Dock"
            aria-label="Close Problems Dock"
          >
            <ChevronDownIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Dock Content */}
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
                    <AlertCircleIcon className="size-3.5 text-destructive" />
                  ) : diag.severity === "warning" ? (
                    <AlertTriangleIcon className="size-3.5 text-warning" />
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

      {/* Bounded Pagination if > 100 items */}
      {totalPages > 1 && (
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
