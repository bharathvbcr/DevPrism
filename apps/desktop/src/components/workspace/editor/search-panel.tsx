import { useEffect, useRef, useState } from "react";
import {
  XIcon,
  ChevronUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  SparklesIcon,
  Loader2Icon,
  ReplaceIcon,
  ReplaceAllIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { canUseAiAssist, expandSearchTerms } from "@/lib/ai-assist";
import { useSettingsStore } from "@/stores/settings-store";
import { FALLBACK_EMBED_MODEL, RECOMMENDED_EMBED_MODEL } from "@/lib/ollama";
import { cn } from "@/lib/utils";
import { useEmbeddingReady } from "@/hooks/use-embedding-ready";

export interface SearchPanelProps {
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  replaceQuery: string;
  onReplaceQueryChange: (query: string) => void;
  isReplaceOpen: boolean;
  onToggleReplace: () => void;
  caseSensitive: boolean;
  onToggleCaseSensitive: () => void;
  wholeWord: boolean;
  onToggleWholeWord: () => void;
  useRegex: boolean;
  onToggleUseRegex: () => void;
  regexError: string | null;
  onClose: () => void;
  onFindNext: (options?: { focusEditor?: boolean }) => void;
  onFindPrevious: (options?: { focusEditor?: boolean }) => void;
  onReplaceNext: () => void;
  onReplaceAll: () => void;
  matchCount: number;
  currentMatch: number;
  focusRequest?: { target: "search" | "replace"; seq: number };
}

export function SearchPanel({
  searchQuery,
  onSearchQueryChange,
  replaceQuery,
  onReplaceQueryChange,
  isReplaceOpen,
  onToggleReplace,
  caseSensitive,
  onToggleCaseSensitive,
  wholeWord,
  onToggleWholeWord,
  useRegex,
  onToggleUseRegex,
  regexError,
  onClose,
  onFindNext,
  onFindPrevious,
  onReplaceNext,
  onReplaceAll,
  matchCount,
  currentMatch,
  focusRequest,
}: SearchPanelProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);

  const aiSemanticSearch = useSettingsStore((s) => s.aiSemanticSearch);
  const embedding = useEmbeddingReady();
  const [relatedTerms, setRelatedTerms] = useState<string[]>([]);
  const [relatedLoading, setRelatedLoading] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestIdRef = useRef(0);
  // Track the last query we expanded so we don't re-fire for the same 0-result.
  const lastExpandedRef = useRef<string | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    if (!focusRequest || focusRequest.seq === 0) return;
    if (focusRequest.target === "replace" && isReplaceOpen) {
      replaceInputRef.current?.focus();
      replaceInputRef.current?.select();
    } else {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [focusRequest, isReplaceOpen]);

  // Natural-language fallback: when a settled non-regex search yields 0 matches,
  // offer AI-suggested related terms. Passive/background — fails silently.
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);

    const query = searchQuery.trim();
    const noResults =
      !useRegex && !regexError && query.length > 0 && matchCount === 0;

    // Clear suggestions whenever there ARE matches, regex mode is active, the box
    // is empty, or the feature is unavailable — never interfere with literal/regex search.
    if (!noResults || !aiSemanticSearch || !canUseAiAssist()) {
      lastExpandedRef.current = null;
      requestIdRef.current++;
      if (relatedTerms.length > 0) setRelatedTerms([]);
      if (relatedLoading) setRelatedLoading(false);
      return;
    }

    // Already expanded (or expanding) this exact query — leave chips in place.
    if (lastExpandedRef.current === query) return;

    debounceRef.current = setTimeout(() => {
      lastExpandedRef.current = query;
      const id = ++requestIdRef.current;
      setRelatedLoading(true);
      void expandSearchTerms(query)
        .then((terms) => {
          if (id !== requestIdRef.current) return;
          // Drop echoes of the original query; keep it compact.
          const next = terms
            .filter(
              (t) => t.trim() && t.trim().toLowerCase() !== query.toLowerCase(),
            )
            .slice(0, 6);
          setRelatedTerms(next);
        })
        .catch(() => {
          if (id === requestIdRef.current) setRelatedTerms([]);
        })
        .finally(() => {
          if (id === requestIdRef.current) setRelatedLoading(false);
        });
    }, 600);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [searchQuery, matchCount, aiSemanticSearch, useRegex, regexError]);

  const keepInputFocused = () => {
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (matchCount === 0 || regexError) return;
      if (e.shiftKey) {
        onFindPrevious({ focusEditor: false });
      } else {
        onFindNext({ focusEditor: false });
      }
      keepInputFocused();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  const handleReplaceKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (!searchQuery || regexError || matchCount === 0) return;
      onReplaceNext();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  const showRelated =
    !useRegex &&
    !regexError &&
    aiSemanticSearch &&
    searchQuery.trim().length > 0 &&
    matchCount === 0 &&
    (relatedLoading || relatedTerms.length > 0);

  const canActOnMatches = Boolean(searchQuery) && !regexError && matchCount > 0;

  return (
    <div className="flex flex-col border-border border-b bg-background px-2 py-1">
      <div className="flex h-7 items-center gap-1.5">
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0 text-muted-foreground hover:bg-muted hover:text-foreground"
          onClick={onToggleReplace}
          aria-expanded={isReplaceOpen}
          aria-label="Toggle replace"
          title="Toggle replace"
        >
          {isReplaceOpen ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
        </Button>
        <Input
          ref={inputRef}
          type="text"
          value={searchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder="Search..."
          aria-label="Search in file"
          aria-invalid={Boolean(regexError)}
          className={cn(
            "h-7 w-56 border-border bg-muted/40 text-foreground text-sm placeholder:text-muted-foreground",
            regexError && "border-destructive focus-visible:ring-destructive",
          )}
        />
        <div className="flex items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(
              "h-6 w-7 font-mono text-[11px]",
              caseSensitive
                ? "bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
            onClick={onToggleCaseSensitive}
            aria-pressed={caseSensitive}
            aria-label="Match case"
            title="Match case"
          >
            Aa
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(
              "h-6 w-7 font-mono text-[11px]",
              wholeWord
                ? "bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
            onClick={onToggleWholeWord}
            aria-pressed={wholeWord}
            aria-label="Match whole word"
            title="Match whole word"
          >
            W
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(
              "h-6 w-7 font-mono text-[11px]",
              useRegex
                ? "bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
            onClick={onToggleUseRegex}
            aria-pressed={useRegex}
            aria-label="Use regular expression"
            title="Use regular expression"
          >
            .*
          </Button>
        </div>
        <div className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon"
            className="size-6 text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => onFindPrevious()}
            disabled={!canActOnMatches}
            aria-label="Previous match (Shift+Enter)"
            title="Previous match (Shift+Enter)"
          >
            <ChevronUpIcon className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-6 text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => onFindNext()}
            disabled={!canActOnMatches}
            aria-label="Next match (Enter)"
            title="Next match (Enter)"
          >
            <ChevronDownIcon className="size-4" />
          </Button>
        </div>
        {regexError ? (
          <span
            role="alert"
            className="max-w-56 truncate text-destructive-text text-xs"
            title={regexError}
          >
            {regexError}
          </span>
        ) : (
          searchQuery && (
            <span
              className="text-muted-foreground text-xs tabular-nums"
              aria-live="polite"
              aria-atomic="true"
            >
              {matchCount === 0
                ? "No results"
                : `${currentMatch} of ${matchCount}`}
            </span>
          )
        )}
        {!useRegex &&
          !regexError &&
          embedding.enabled &&
          !embedding.ready &&
          !embedding.loading &&
          searchQuery.trim().length > 0 &&
          matchCount === 0 && (
            <span
              className="max-w-[10rem] truncate text-[10px] text-amber-700 dark:text-amber-300"
              title={`Run tessl-embed (${RECOMMENDED_EMBED_MODEL.id}) or ${FALLBACK_EMBED_MODEL.pull} for semantic suggestions`}
            >
              No embed model
            </span>
          )}
        {showRelated && (
          <div
            className="flex min-w-0 items-center gap-1 overflow-hidden"
            role="status"
            aria-live="polite"
          >
            <span className="flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground uppercase tracking-wider">
              {relatedLoading ? (
                <Loader2Icon className="size-3 animate-spin" />
              ) : (
                <SparklesIcon className="size-3" />
              )}
              {relatedLoading ? "Related" : "Try"}
            </span>
            {relatedTerms.map((term) => (
              <button
                key={term}
                type="button"
                title={`Search for "${term}"`}
                onClick={() => {
                  onSearchQueryChange(term);
                  keepInputFocused();
                }}
                className={cn(
                  "shrink-0 rounded-full border border-border/60 bg-background/80 px-2 py-0.5 text-[11px] transition-colors",
                  "text-muted-foreground hover:border-primary/40 hover:text-foreground",
                )}
              >
                {term}
              </button>
            ))}
          </div>
        )}
        <div className="flex-1" />
        <Button
          variant="ghost"
          size="icon"
          className="size-6 text-muted-foreground hover:bg-muted hover:text-foreground"
          onClick={onClose}
          aria-label="Close search (Esc)"
          title="Close search (Esc)"
        >
          <XIcon className="size-4" />
        </Button>
      </div>
      {isReplaceOpen && (
        <div className="mt-1 flex h-7 items-center gap-1.5 pl-7">
          <Input
            ref={replaceInputRef}
            type="text"
            value={replaceQuery}
            onChange={(e) => onReplaceQueryChange(e.target.value)}
            onKeyDown={handleReplaceKeyDown}
            placeholder="Replace..."
            aria-label="Replace with"
            className="h-7 w-56 border-border bg-muted/40 text-foreground text-sm placeholder:text-muted-foreground"
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-muted-foreground text-xs hover:bg-muted hover:text-foreground"
            onClick={onReplaceNext}
            disabled={!canActOnMatches}
            aria-label="Replace"
            title="Replace (Enter)"
          >
            <ReplaceIcon className="size-3.5" />
            Replace
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-muted-foreground text-xs hover:bg-muted hover:text-foreground"
            onClick={onReplaceAll}
            disabled={!canActOnMatches}
            aria-label="Replace all"
            title="Replace all"
          >
            <ReplaceAllIcon className="size-3.5" />
            Replace All
          </Button>
        </div>
      )}
    </div>
  );
}
