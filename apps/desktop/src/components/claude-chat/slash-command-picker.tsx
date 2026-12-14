import {
  type FC,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import {
  CommandIcon,
  FolderOpenIcon,
  GlobeIcon,
  TerminalIcon,
  FileCodeIcon,
  ZapIcon,
  XIcon,
  SearchIcon,
  FlaskConicalIcon,
  ChevronRightIcon,
  ChevronLeftIcon,
  SparklesIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/stores/settings-store";
import {
  canUseAiAssist,
  semanticRank,
  summarizeSection,
} from "@/lib/ai-assist";
import { scoreCommand } from "@/lib/fuzzy-search";

/**
 * Module-level cache of AI-generated one-line descriptions, keyed by command id.
 * A value of "" marks an in-flight/failed request so we never fire twice per id.
 */
const aiDescriptionCache = new Map<string, string>();

export interface SlashCommand {
  id: string;
  name: string;
  full_command: string;
  scope: string;
  namespace: string | null;
  file_path: string;
  content: string;
  description: string | null;
  allowed_tools: string[];
  has_bash_commands: boolean;
  has_file_references: boolean;
  accepts_arguments: boolean;
}

interface SlashCommandPickerProps {
  projectPath: string | null;
  query: string;
  anchorRef: RefObject<HTMLDivElement | null>;
  onSelect: (command: SlashCommand) => void;
  onClose: () => void;
  onActiveOptionChange?: (optionId: string | null) => void;
}

type Tab = "skills" | "default" | "custom";

const SCOPE_LABEL: Record<string, string> = {
  skill: "Skill",
  default: "Default",
  project: "Project",
  user: "User",
};

function scopeToTab(scope: string): Tab {
  if (scope === "skill") return "skills";
  if (scope === "default") return "default";
  return "custom";
}

function getCommandIcon(command: SlashCommand) {
  if (command.scope === "skill")
    return (
      <FlaskConicalIcon className="size-3.5 shrink-0 text-muted-foreground" />
    );
  if (command.has_bash_commands)
    return <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  if (command.has_file_references)
    return <FileCodeIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  if (command.scope === "project")
    return (
      <FolderOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
    );
  if (command.scope === "user")
    return <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  if (command.scope === "default")
    return <CommandIcon className="size-3.5 shrink-0 text-muted-foreground" />;
  return <ZapIcon className="size-3.5 shrink-0 text-muted-foreground" />;
}

function filterAndSort(list: SlashCommand[], q: string): SlashCommand[] {
  if (!q) return list;

  const scored: { cmd: SlashCommand; score: number }[] = [];

  for (const cmd of list) {
    const score = scoreCommand(cmd, q);
    if (score > -Infinity) {
      scored.push({ cmd, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  return scored.map((s) => s.cmd);
}

/** Render SKILL.md body as lightweight styled content */
function SkillPreview({ content }: { content: string }) {
  // Strip frontmatter
  let body = content;
  if (body.startsWith("---")) {
    const endIdx = body.indexOf("---", 3);
    if (endIdx !== -1) {
      body = body.slice(endIdx + 3).trim();
    }
  }

  return (
    <div className="prose prose-sm prose-invert max-w-none text-muted-foreground text-xs leading-relaxed">
      {body.split("\n").map((line, i) => {
        const trimmed = line.trimEnd();
        if (trimmed.startsWith("# ")) {
          return (
            <h3
              key={i}
              className="mt-3 mb-1 font-semibold text-foreground text-sm"
            >
              {trimmed.slice(2)}
            </h3>
          );
        }
        if (trimmed.startsWith("## ")) {
          return (
            <h4
              key={i}
              className="mt-2.5 mb-0.5 font-semibold text-foreground text-xs"
            >
              {trimmed.slice(3)}
            </h4>
          );
        }
        if (trimmed.startsWith("### ")) {
          return (
            <h5
              key={i}
              className="mt-2 mb-0.5 font-medium text-foreground text-xs"
            >
              {trimmed.slice(4)}
            </h5>
          );
        }
        if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
          return (
            <div
              key={i}
              className="pl-3 before:mr-1.5 before:text-muted-foreground before:content-['·']"
            >
              {trimmed.slice(2)}
            </div>
          );
        }
        if (trimmed.startsWith("```")) {
          return (
            <div
              key={i}
              className="font-mono text-[10px] text-muted-foreground"
            >
              {trimmed}
            </div>
          );
        }
        if (trimmed === "") {
          return <div key={i} className="h-1.5" />;
        }
        return <div key={i}>{trimmed}</div>;
      })}
    </div>
  );
}

export const SlashCommandPicker: FC<SlashCommandPickerProps> = ({
  projectPath,
  query,
  anchorRef,
  onSelect,
  onClose,
  onActiveOptionChange,
}) => {
  const aiCommandAssist = useSettingsStore((s) => s.aiCommandAssist);
  const [commands, setCommands] = useState<SlashCommand[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [activeTab, setActiveTab] = useState<Tab>("skills");
  const [showPreview, setShowPreview] = useState(false);
  // AI-generated fallback descriptions, keyed by command id (mirrors the cache).
  const [aiDescriptions, setAiDescriptions] = useState<Record<string, string>>(
    {},
  );
  // Latest aiDescriptions kept in a ref so the semantic-rank effect can read
  // fresh descriptions without listing them as a dependency (which would
  // re-embed the whole list on every description arrival).
  const aiDescriptionsRef = useRef(aiDescriptions);
  aiDescriptionsRef.current = aiDescriptions;
  // Semantic ranking of command ids (best first); empty = use lexical order.
  const [semanticOrder, setSemanticOrder] = useState<string[]>([]);
  const semanticReqId = useRef(0);
  const semanticDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const onActiveOptionChangeRef = useRef(onActiveOptionChange);
  onActiveOptionChangeRef.current = onActiveOptionChange;
  const [pos, setPos] = useState<{
    left: number;
    right: number;
    bottom: number;
  }>({ left: 0, right: 0, bottom: 0 });

  const isSearching = query.length > 0;

  // Compute fixed position from anchor element
  useLayoutEffect(() => {
    if (!anchorRef.current) return;
    const rect = anchorRef.current.getBoundingClientRect();
    setPos({
      left: rect.left,
      right: window.innerWidth - rect.right,
      bottom: window.innerHeight - rect.top + 4,
    });
  }, [anchorRef]);

  // Load commands on mount
  useEffect(() => {
    setIsLoading(true);
    invoke<SlashCommand[]>("slash_commands_list", {
      projectPath: projectPath ?? undefined,
    })
      .then((cmds) => {
        setCommands(cmds);
        setIsLoading(false);
      })
      .catch(() => {
        setCommands([]);
        setIsLoading(false);
      });
  }, [projectPath]);

  // Rehydrate AI descriptions from the module-level cache when commands load.
  // The cache survives remounts but `aiDescriptions` state resets to {} each
  // mount, so without this previously-generated descriptions would vanish on
  // reopen (the generation effect skips ids already present in the cache).
  useEffect(() => {
    if (commands.length === 0) return;
    const cached: Record<string, string> = {};
    for (const cmd of commands) {
      const value = aiDescriptionCache.get(cmd.id);
      if (value) cached[cmd.id] = value;
    }
    if (Object.keys(cached).length === 0) return;
    setAiDescriptions((prev) => ({ ...cached, ...prev }));
  }, [commands]);

  // Lazily generate one-line descriptions for commands that load without one.
  // Fires at most once per command id (cached module-level); fails silently.
  useEffect(() => {
    if (!aiCommandAssist || !canUseAiAssist() || commands.length === 0) return;

    let cancelled = false;
    const missing = commands.filter(
      (cmd) =>
        !cmd.description?.trim() &&
        !aiDescriptionCache.has(cmd.id) &&
        cmd.content.trim().length >= 20,
    );
    if (missing.length === 0) return;

    for (const cmd of missing) {
      aiDescriptionCache.set(cmd.id, ""); // claim the id so we never refire
      void summarizeSection(cmd.content.slice(0, 2500))
        .then((summary) => {
          const oneLine = summary.replace(/\s+/g, " ").trim().slice(0, 120);
          if (!oneLine) return;
          aiDescriptionCache.set(cmd.id, oneLine);
          if (!cancelled) {
            setAiDescriptions((prev) => ({ ...prev, [cmd.id]: oneLine }));
          }
        })
        .catch(() => {
          // Leave the "" placeholder so we don't retry; degrade silently.
        });
    }

    return () => {
      cancelled = true;
    };
  }, [commands, aiCommandAssist]);

  // Semantic reorder of the command list against the user's typed query.
  // Debounced + requestId-guarded; failures fall back to lexical ordering.
  useEffect(() => {
    const q = query.trim();
    if (!aiCommandAssist || !canUseAiAssist() || q.length < 3) {
      setSemanticOrder([]);
      return;
    }

    if (semanticDebounce.current) clearTimeout(semanticDebounce.current);
    semanticDebounce.current = setTimeout(() => {
      const id = ++semanticReqId.current;
      const list = commands;
      const descriptions = aiDescriptionsRef.current;
      const candidates = list.map(
        (c) => `${c.name} ${c.description ?? descriptions[c.id] ?? ""}`,
      );
      void semanticRank(q, candidates)
        .then((ranked) => {
          if (id !== semanticReqId.current) return;
          setSemanticOrder(
            ranked.map((r) => list[r.index]?.id).filter(Boolean),
          );
        })
        .catch(() => {
          if (id === semanticReqId.current) setSemanticOrder([]);
        });
    }, 400);

    return () => {
      if (semanticDebounce.current) clearTimeout(semanticDebounce.current);
    };
  }, [query, commands, aiCommandAssist]);

  // Counts per tab (for badges)
  const tabCounts = useMemo(() => {
    const counts: Record<Tab, number> = { skills: 0, default: 0, custom: 0 };
    for (const cmd of commands) {
      counts[scopeToTab(cmd.scope)]++;
    }
    return counts;
  }, [commands]);

  // Filtered results: unified search or tab-scoped
  const filtered = useMemo(() => {
    const q = query.toLowerCase();

    if (isSearching) {
      const lexical = filterAndSort(commands, q);

      // Layer semantic ranking on top of the lexical base: stable-sort the
      // already-filtered results by their position in semanticOrder, keeping
      // lexical order as the tiebreak/fallback. Items the embedding didn't
      // rank fall to the back in their original lexical order.
      if (semanticOrder.length > 0) {
        const rank = new Map<string, number>();
        semanticOrder.forEach((id, i) => rank.set(id, i));
        return lexical
          .map((cmd, i) => ({
            cmd,
            i,
            r: rank.has(cmd.id) ? (rank.get(cmd.id) as number) : Infinity,
          }))
          .sort((a, b) => a.r - b.r || a.i - b.i)
          .map((x) => x.cmd);
      }

      return lexical;
    }

    const byTab = commands.filter((cmd) => scopeToTab(cmd.scope) === activeTab);
    return byTab;
  }, [query, commands, activeTab, isSearching, semanticOrder]);

  // The currently highlighted command
  const selectedCommand = filtered.length > 0 ? filtered[selectedIndex] : null;
  const canPreview = selectedCommand?.scope === "skill";

  // Group by scope for unified search display
  const searchGroups = useMemo(() => {
    if (!isSearching) return null;

    const groups: {
      label: string;
      items: { cmd: SlashCommand; globalIndex: number }[];
    }[] = [];
    const order: Tab[] = ["skills", "default", "custom"];
    const labels: Record<Tab, string> = {
      skills: "Skills",
      default: "Default",
      custom: "Custom",
    };

    for (const tab of order) {
      const items: { cmd: SlashCommand; globalIndex: number }[] = [];
      filtered.forEach((cmd, i) => {
        if (scopeToTab(cmd.scope) === tab) {
          items.push({ cmd, globalIndex: i });
        }
      });
      if (items.length > 0) {
        groups.push({ label: labels[tab], items });
      }
    }

    return groups;
  }, [filtered, isSearching]);

  // Reset selected index when filtered list changes
  useEffect(() => {
    setSelectedIndex(0);
  }, [query, activeTab]);

  // Close preview when switching away from a skill
  useEffect(() => {
    if (!canPreview) setShowPreview(false);
  }, [canPreview]);

  // Report active option ID for combobox aria-activedescendant
  useEffect(() => {
    if (
      isLoading ||
      filtered.length === 0 ||
      selectedIndex < 0 ||
      selectedIndex >= filtered.length
    ) {
      onActiveOptionChange?.(null);
    } else {
      onActiveOptionChange?.(`slash-opt-${selectedIndex}`);
    }
  }, [isLoading, filtered.length, selectedIndex, onActiveOptionChange]);

  // Clear active option ID on unmount
  useEffect(() => {
    return () => {
      onActiveOptionChangeRef.current?.(null);
    };
  }, []);

  // Keyboard navigation via window listener
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = (
        e.target instanceof HTMLElement ? e.target : document.activeElement
      ) as HTMLElement | null;
      const isPickerInteractive = !!(
        pickerRef.current &&
        target &&
        pickerRef.current.contains(target) &&
        target.closest('[role="tab"], button')
      );

      switch (e.key) {
        case "Escape":
          e.preventDefault();
          if (showPreview) {
            setShowPreview(false);
          } else {
            onClose();
          }
          break;
        case "Enter":
          if (isPickerInteractive) return;
          e.preventDefault();
          if (filtered.length > 0 && selectedIndex < filtered.length) {
            onSelect(filtered[selectedIndex]);
          }
          break;
        case "ArrowUp":
          e.preventDefault();
          setSelectedIndex((prev) => Math.max(0, prev - 1));
          break;
        case "ArrowDown":
          e.preventDefault();
          setSelectedIndex((prev) =>
            Math.max(0, Math.min(filtered.length - 1, prev + 1)),
          );
          break;
        case "ArrowRight":
          if (isPickerInteractive) return;
          if (canPreview) {
            e.preventDefault();
            setShowPreview(true);
          }
          break;
        case "ArrowLeft":
          if (isPickerInteractive) return;
          if (showPreview) {
            e.preventDefault();
            setShowPreview(false);
          }
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [filtered, selectedIndex, onSelect, onClose, showPreview, canPreview]);

  // Scroll selected item into view
  useEffect(() => {
    if (listRef.current) {
      const selected = listRef.current.querySelector(
        `[data-index="${selectedIndex}"]`,
      );
      selected?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    }
  }, [selectedIndex]);

  const renderItem = (cmd: SlashCommand, index: number) => {
    const isSelected = index === selectedIndex;
    const isSkill = cmd.scope === "skill";
    const hasOwnDescription = !!cmd.description?.trim();
    const aiDescription = hasOwnDescription ? null : aiDescriptions[cmd.id];
    const description = hasOwnDescription ? cmd.description : aiDescription;
    return (
      <div
        key={cmd.id}
        data-index={index}
        className={cn(
          "flex w-full items-center gap-1 rounded-md transition-colors",
          isSelected ? "bg-accent text-accent-foreground" : "hover:bg-muted",
        )}
        onMouseEnter={() => setSelectedIndex(index)}
      >
        <button
          type="button"
          role="option"
          aria-selected={isSelected}
          id={`slash-opt-${index}`}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-3 py-1.5 text-left focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          onClick={() => onSelect(cmd)}
        >
          {getCommandIcon(cmd)}
          <span className="truncate font-mono text-sm">{cmd.full_command}</span>
          {description && (
            <span className="flex min-w-0 flex-1 items-center gap-1 truncate text-muted-foreground text-xs">
              {aiDescription && (
                <SparklesIcon
                  className="size-3 shrink-0 text-muted-foreground"
                  aria-label="AI-generated description"
                />
              )}
              <span className="truncate">{description}</span>
            </span>
          )}
          {isSearching && (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {SCOPE_LABEL[cmd.scope] ?? cmd.scope}
            </span>
          )}
        </button>
        {isSkill && isSelected && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="mr-1 shrink-0"
            aria-label={
              showPreview
                ? `Hide preview for ${cmd.full_command}`
                : `Preview ${cmd.full_command}`
            }
            aria-expanded={showPreview}
            onClick={() => setShowPreview((v) => !v)}
          >
            <ChevronRightIcon
              className="size-3.5 text-muted-foreground"
              aria-hidden="true"
            />
          </Button>
        )}
      </div>
    );
  };

  const renderEmptyState = () => {
    if (isSearching) {
      return (
        <div className="flex flex-col items-center justify-center py-8">
          <SearchIcon className="mb-2 size-6 text-muted-foreground" />
          <span className="text-muted-foreground text-sm">
            No results for "{query}"
          </span>
        </div>
      );
    }

    const hints: Record<Tab, React.ReactNode> = {
      skills: (
        <p className="mt-1 px-4 text-center text-muted-foreground text-xs">
          Install scientific skills from the sidebar menu.
        </p>
      ),
      default: null,
      custom: (
        <p className="mt-1 px-4 text-center text-muted-foreground text-xs">
          Add commands in <code className="px-1">.claude/commands/</code> or{" "}
          <code className="px-1">~/.claude/commands/</code>
        </p>
      ),
    };

    return (
      <div className="flex flex-col items-center justify-center py-8">
        <span className="text-muted-foreground text-sm">
          No commands available
        </span>
        {hints[activeTab]}
      </div>
    );
  };

  const renderList = () => (
    <div
      className="flex-1 overflow-y-auto"
      ref={listRef}
      role="listbox"
      id="slash-command-listbox"
      aria-label="Slash commands"
    >
      {isLoading && (
        <div className="flex items-center justify-center py-8">
          <span className="text-muted-foreground text-sm">Loading...</span>
        </div>
      )}

      {!isLoading && filtered.length === 0 && renderEmptyState()}

      {!isLoading && filtered.length > 0 && (
        <div className="p-1.5">
          {isSearching && searchGroups ? (
            <div className="space-y-2">
              {searchGroups.map((group) => {
                const headingId = `slash-group-${group.label.toLowerCase()}`;
                return (
                  <div
                    key={group.label}
                    role="group"
                    aria-labelledby={headingId}
                  >
                    <h3
                      id={headingId}
                      className="px-3 py-1 font-semibold text-[10px] text-muted-foreground uppercase tracking-wider"
                    >
                      {group.label}
                    </h3>
                    <div className="space-y-0.5">
                      {group.items.map(({ cmd, globalIndex }) =>
                        renderItem(cmd, globalIndex),
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="space-y-0.5">
              {filtered.map((cmd, i) => renderItem(cmd, i))}
            </div>
          )}
        </div>
      )}
    </div>
  );

  return createPortal(
    <div
      ref={pickerRef}
      className="fixed flex overflow-hidden rounded-lg border border-border bg-background shadow-lg"
      style={{
        left: pos.left,
        right: pos.right,
        bottom: pos.bottom,
        maxHeight: "400px",
        zIndex: 9999,
      }}
    >
      {/* Left side: list */}
      <div
        className={cn(
          "flex flex-col overflow-hidden transition-all",
          showPreview ? "w-[45%] min-w-[200px]" : "w-full",
        )}
      >
        {/* Header */}
        <div className="shrink-0 border-border border-b px-3 pt-2.5 pb-2">
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <CommandIcon className="size-4 text-muted-foreground" />
              <span className="font-medium text-sm">
                {isSearching ? `Search: "${query}"` : "Commands"}
              </span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Close command picker"
              onClick={onClose}
            >
              <XIcon className="size-3.5" aria-hidden="true" />
            </Button>
          </div>

          {!isSearching && (
            <Tabs
              value={activeTab}
              onValueChange={(value) => setActiveTab(value as Tab)}
              className="gap-0"
            >
              <TabsList
                aria-label="Command categories"
                className="h-auto w-fit justify-start gap-1 bg-transparent p-0"
              >
                {(["skills", "default", "custom"] as const).map((tab) => (
                  <TabsTrigger
                    key={tab}
                    value={tab}
                    className={cn(
                      "h-7 gap-1.5 rounded-md px-2.5 py-1 font-medium text-xs shadow-none transition-colors",
                      "bg-muted text-muted-foreground hover:bg-muted/80",
                      "data-[state=active]:bg-primary data-[state=active]:text-primary-foreground data-[state=active]:shadow-none",
                    )}
                  >
                    {tab === "skills"
                      ? "Skills"
                      : tab === "default"
                        ? "Default"
                        : "Custom"}
                    {tabCounts[tab] > 0 && (
                      <span
                        className={cn(
                          "rounded-full px-1.5 text-[10px] tabular-nums leading-4",
                          activeTab === tab
                            ? "bg-primary-foreground/20 text-primary-foreground"
                            : "bg-muted-foreground/15 text-muted-foreground",
                        )}
                      >
                        {tabCounts[tab]}
                      </span>
                    )}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          )}
        </div>

        {renderList()}

        {/* Footer */}
        <div className="shrink-0 border-border border-t px-3 py-1">
          <span className="text-[10px] text-muted-foreground">
            ↑↓ Navigate · Enter Select · {canPreview ? "→ Preview · " : ""}Esc
            Close
          </span>
        </div>
      </div>

      {/* Right side: preview panel */}
      {showPreview && selectedCommand && (
        <div className="flex w-[55%] flex-col border-border border-l">
          {/* Preview header */}
          <div className="flex shrink-0 items-center gap-2 border-border border-b px-3 py-2">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Close preview"
              onClick={() => setShowPreview(false)}
            >
              <ChevronLeftIcon
                className="size-3.5 text-muted-foreground"
                aria-hidden="true"
              />
            </Button>
            <FlaskConicalIcon className="size-3.5 text-muted-foreground" />
            <span className="truncate font-medium font-mono text-sm">
              {selectedCommand.full_command}
            </span>
          </div>

          {/* Preview body */}
          <div className="flex-1 overflow-y-auto px-3 py-2">
            <SkillPreview content={selectedCommand.content} />
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
};
