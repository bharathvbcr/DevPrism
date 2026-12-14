import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, Loader2Icon } from "lucide-react";
import { cn } from "@/lib/utils";
import { useDocumentStore } from "@/stores/document-store";
import {
  FILE_SCOPE_CHIPS,
  useProjectSearchStore,
} from "@/stores/project-search-store";
import type { SearchMatch } from "@/lib/tauri/fs";
import { jumpToFileLine } from "@/lib/editor/jump-to-file-line";

const SEARCH_DEBOUNCE_MS = 150;

interface LineMatchGroup {
  line: number;
  lineText: string;
  firstColumn: number;
  spans: Array<{ start: number; end: number }>;
}

function groupMatchesByLine(matches: readonly SearchMatch[]): LineMatchGroup[] {
  const byLine = new Map<number, LineMatchGroup>();
  for (const m of matches) {
    const existing = byLine.get(m.line);
    if (existing) {
      existing.spans.push({ start: m.matchStart, end: m.matchEnd });
    } else {
      byLine.set(m.line, {
        line: m.line,
        lineText: m.lineText,
        firstColumn: m.column,
        spans: [{ start: m.matchStart, end: m.matchEnd }],
      });
    }
  }
  return Array.from(byLine.values());
}

function renderHighlightedLine(
  lineText: string,
  spans: readonly { start: number; end: number }[],
): React.ReactNode {
  if (spans.length === 0) return lineText;
  const parts: React.ReactNode[] = [];
  const firstStart = spans[0]?.start ?? 0;
  const trimOffset = firstStart > 16 ? Math.max(0, firstStart - 10) : 0;
  let cursor = trimOffset;
  if (trimOffset > 0) {
    parts.push(<span key="lead-ellipsis">…</span>);
  }
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    const start = Math.max(cursor, Math.min(span.start, lineText.length));
    const end = Math.max(start, Math.min(span.end, lineText.length));
    if (start > cursor) {
      parts.push(
        <span key={`t-${i}-${cursor}`}>{lineText.slice(cursor, start)}</span>,
      );
    }
    if (end > start) {
      parts.push(
        <mark
          key={`m-${i}-${start}`}
          className="rounded-[2px] border border-amber-400/60 bg-amber-200/70 px-0.5 text-foreground dark:border-amber-500/50 dark:bg-amber-500/30"
        >
          {lineText.slice(start, end)}
        </mark>,
      );
    }
    cursor = end;
  }
  if (cursor < lineText.length) {
    parts.push(<span key="tail">{lineText.slice(cursor)}</span>);
  }
  return parts;
}

export const ProjectSearchPanel: React.FC<{ className?: string }> = ({
  className,
}) => {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);

  const projectRoot = useDocumentStore((s) => s.projectRoot);
  const activeFileId = useDocumentStore((s) => s.activeFileId);
  const contentGeneration = useDocumentStore((s) => s.contentGeneration);
  const filesCount = useDocumentStore((s) => s.files.length);

  const query = useProjectSearchStore((s) => s.query);
  const replacement = useProjectSearchStore((s) => s.replacement);
  const caseSensitive = useProjectSearchStore((s) => s.caseSensitive);
  const wholeWord = useProjectSearchStore((s) => s.wholeWord);
  const isRegex = useProjectSearchStore((s) => s.isRegex);
  const selectedExtensions = useProjectSearchStore((s) => s.selectedExtensions);
  const groups = useProjectSearchStore((s) => s.groups);
  const totalMatches = useProjectSearchStore((s) => s.totalMatches);
  const totalFilesMatched = useProjectSearchStore((s) => s.totalFilesMatched);
  const indexedFileCount = useProjectSearchStore((s) => s.indexedFileCount);
  const truncated = useProjectSearchStore((s) => s.truncated);
  const isSearching = useProjectSearchStore((s) => s.isSearching);
  const searchError = useProjectSearchStore((s) => s.searchError);
  const isPreviewLoading = useProjectSearchStore((s) => s.isPreviewLoading);
  const focusSearchNonce = useProjectSearchStore((s) => s.focusSearchNonce);
  const focusReplaceNonce = useProjectSearchStore((s) => s.focusReplaceNonce);

  const setQuery = useProjectSearchStore((s) => s.setQuery);
  const setReplacement = useProjectSearchStore((s) => s.setReplacement);
  const toggleCaseSensitive = useProjectSearchStore(
    (s) => s.toggleCaseSensitive,
  );
  const toggleWholeWord = useProjectSearchStore((s) => s.toggleWholeWord);
  const toggleRegex = useProjectSearchStore((s) => s.toggleRegex);
  const toggleExtension = useProjectSearchStore((s) => s.toggleExtension);
  const runSearch = useProjectSearchStore((s) => s.runSearch);
  const openReplacePreview = useProjectSearchStore((s) => s.openReplacePreview);

  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(new Set());
  const [selectedMatchKey, setSelectedMatchKey] = useState<string | null>(null);

  useEffect(() => {
    if (focusSearchNonce > 0) {
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    }
  }, [focusSearchNonce]);

  useEffect(() => {
    if (focusReplaceNonce > 0) {
      window.requestAnimationFrame(() => {
        replaceInputRef.current?.focus();
        replaceInputRef.current?.select();
      });
    }
  }, [focusReplaceNonce]);

  // Trigger debounced search whenever inputs, filters, or project content change.
  const extKey = selectedExtensions.join(",");
  useEffect(() => {
    if (!projectRoot) return;
    const timer = window.setTimeout(() => {
      void runSearch();
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [
    projectRoot,
    query,
    caseSensitive,
    wholeWord,
    isRegex,
    extKey,
    contentGeneration,
    runSearch,
  ]);

  const toggleFileCollapse = (relativePath: string) => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(relativePath)) {
        next.delete(relativePath);
      } else {
        next.add(relativePath);
      }
      return next;
    });
  };

  const displayIndexedCount =
    indexedFileCount > 0 ? indexedFileCount : filesCount;

  const groupedView = useMemo(
    () =>
      groups.map((g) => ({
        relativePath: g.relativePath,
        totalCount: g.matches.length,
        lines: groupMatchesByLine(g.matches),
      })),
    [groups],
  );

  return (
    <div
      role="region"
      aria-label="Project Search"
      className={cn(
        "flex h-full w-full select-none flex-col overflow-hidden bg-sidebar",
        className,
      )}
    >
      {/* Header */}
      <div className="flex h-9 shrink-0 items-center justify-between border-border border-b px-3">
        <h2 className="font-semibold text-foreground text-xs tracking-tight">
          Search
        </h2>
        <span className="text-[11px] text-muted-foreground tabular-nums">
          Indexed: {displayIndexedCount}{" "}
          {displayIndexedCount === 1 ? "file" : "files"}
        </span>
      </div>

      {/* Controls */}
      <div className="shrink-0 space-y-2 border-border border-b p-3">
        {/* Search query input + inline flags */}
        <div className="flex h-8 items-center rounded-md border border-border bg-background px-2 focus-within:border-primary">
          <input
            ref={searchInputRef}
            type="text"
            aria-label="Search in project"
            placeholder="Search in project…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void runSearch();
              }
            }}
            className="w-full min-w-0 bg-transparent font-mono text-foreground text-xs placeholder:text-muted-foreground focus:outline-none"
          />
          <div className="ml-1 flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              aria-label="Match Case"
              aria-pressed={caseSensitive}
              title="Match Case"
              onClick={toggleCaseSensitive}
              className={cn(
                "rounded px-1.5 py-0.5 font-mono text-[11px] leading-none transition-colors",
                caseSensitive
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              Aa
            </button>
            <button
              type="button"
              aria-label="Match Whole Word"
              aria-pressed={wholeWord}
              title="Match Whole Word"
              onClick={toggleWholeWord}
              className={cn(
                "rounded px-1.5 py-0.5 font-mono text-[11px] leading-none transition-colors",
                wholeWord
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              W
            </button>
            <button
              type="button"
              aria-label="Use Regular Expression"
              aria-pressed={isRegex}
              title="Use Regular Expression"
              onClick={toggleRegex}
              className={cn(
                "rounded px-1.5 py-0.5 font-mono text-[11px] leading-none transition-colors",
                isRegex
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              .*
            </button>
          </div>
        </div>

        {/* Replace input + Preview Replace button */}
        <div className="flex items-center gap-1.5">
          <div className="flex h-8 flex-1 items-center rounded-md border border-border bg-background px-2 focus-within:border-primary">
            <input
              ref={replaceInputRef}
              type="text"
              aria-label="Replace with"
              placeholder="Replace…"
              value={replacement}
              onChange={(e) => setReplacement(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && query) {
                  e.preventDefault();
                  void openReplacePreview();
                }
              }}
              className="w-full min-w-0 bg-transparent font-mono text-foreground text-xs placeholder:text-muted-foreground focus:outline-none"
            />
          </div>
          <button
            type="button"
            disabled={!query || isPreviewLoading || totalMatches === 0}
            onClick={() => void openReplacePreview()}
            className="h-8 shrink-0 whitespace-nowrap rounded-md border border-border bg-background px-2.5 font-medium text-foreground text-xs transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isPreviewLoading ? "Previewing…" : "Preview Replace"}
          </button>
        </div>

        {/* File-type scope chips */}
        <div
          role="group"
          aria-label="Filter by file extension"
          className="flex flex-wrap items-center gap-1.5 pt-0.5"
        >
          {FILE_SCOPE_CHIPS.map((ext) => {
            const active = selectedExtensions.includes(ext);
            return (
              <button
                key={ext}
                type="button"
                aria-pressed={active}
                onClick={() => toggleExtension(ext)}
                className={cn(
                  "rounded-full px-2 py-0.5 font-mono text-[11px] transition-colors",
                  active
                    ? "bg-primary text-primary-foreground"
                    : "border border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {ext}
              </button>
            );
          })}
        </div>

        {/* Match counter / error */}
        <div className="flex items-center justify-between pt-0.5 text-muted-foreground text-xs">
          {searchError ? (
            <span
              className="truncate text-destructive-text"
              title={searchError}
            >
              {searchError}
            </span>
          ) : isSearching ? (
            <span className="inline-flex items-center gap-1.5">
              <Loader2Icon className="size-3 animate-spin" />
              Searching…
            </span>
          ) : query ? (
            <span className="tabular-nums">
              {totalMatches} {totalMatches === 1 ? "result" : "results"} in{" "}
              {totalFilesMatched} {totalFilesMatched === 1 ? "file" : "files"}
              {truncated ? " (limit reached)" : ""}
            </span>
          ) : (
            <span>Enter a query to search across project files</span>
          )}
        </div>
      </div>

      {/* Grouped match results */}
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {query && !isSearching && !searchError && groupedView.length === 0 ? (
          <div className="px-3 py-6 text-center text-muted-foreground text-xs">
            No matches found in project.
          </div>
        ) : (
          groupedView.map((group) => {
            const isCollapsed = collapsedFiles.has(group.relativePath);
            const isActiveFile = activeFileId === group.relativePath;
            return (
              <div key={group.relativePath} className="mb-1">
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleFileCollapse(group.relativePath)}
                  className={cn(
                    "flex h-7 w-full items-center gap-1.5 px-2.5 text-left transition-colors",
                    isActiveFile
                      ? "bg-accent/70 text-accent-foreground"
                      : "hover:bg-muted/70",
                  )}
                >
                  {isCollapsed ? (
                    <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span
                    className="truncate font-medium text-foreground text-xs"
                    title={group.relativePath}
                  >
                    {group.relativePath}
                  </span>
                  <span className="ml-auto shrink-0 font-medium text-[11px] text-muted-foreground tabular-nums">
                    {group.totalCount}
                  </span>
                </button>

                {!isCollapsed && (
                  <div className="mt-0.5 space-y-0.5 pr-2 pl-6">
                    {group.lines.map((lineGroup) => {
                      const rowKey = `${group.relativePath}:${lineGroup.line}`;
                      const isRowSelected = selectedMatchKey === rowKey;
                      return (
                        <button
                          key={rowKey}
                          type="button"
                          onClick={() => {
                            setSelectedMatchKey(rowKey);
                            jumpToFileLine(
                              group.relativePath,
                              lineGroup.line,
                              lineGroup.firstColumn,
                            );
                          }}
                          className={cn(
                            "block w-full truncate rounded px-1.5 py-1 text-left font-mono text-xs transition-colors",
                            isRowSelected
                              ? "bg-muted text-foreground"
                              : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                          )}
                          title={`${group.relativePath}:${lineGroup.line}`}
                        >
                          <span className="mr-1.5 text-muted-foreground tabular-nums">
                            {lineGroup.line}
                          </span>
                          {renderHighlightedLine(
                            lineGroup.lineText,
                            lineGroup.spans,
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
