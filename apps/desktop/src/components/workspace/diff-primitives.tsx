import type { ReactNode } from "react";
import { InlineWordDiff } from "@/components/workspace/inline-word-diff";
import { cn } from "@/lib/utils";

export type DiffRowKind = "context" | "word" | "add" | "del";

export const DIFF_ROW_CLASSES: Record<DiffRowKind, string> = {
  context: "hover:bg-muted/30 text-muted-foreground",
  word: "bg-diff-change-bg text-foreground",
  add: "bg-diff-add-bg text-diff-add-foreground",
  del: "bg-diff-remove-bg text-diff-remove-foreground",
};

export const DIFF_GUTTER_CLASSES: Record<DiffRowKind, string> = {
  context: "bg-muted/30 text-muted-foreground",
  word: "bg-diff-change-bg text-diff-change",
  add: "bg-diff-add-bg text-diff-add-foreground",
  del: "bg-diff-remove-bg text-diff-remove-foreground",
};

export function diffKindSymbol(kind: DiffRowKind): string {
  switch (kind) {
    case "add":
      return "+";
    case "del":
      return "−";
    case "word":
      return "~";
    default:
      return " ";
  }
}

export interface DiffGutterProps {
  kind: DiffRowKind;
  children?: ReactNode;
  variant?: "line" | "symbol";
  className?: string;
}

/** Aligned line-number or symbol gutter cell backed by semantic diff tokens. */
export function DiffGutter({
  kind,
  children,
  variant = "line",
  className,
}: DiffGutterProps) {
  return (
    <span
      className={cn(
        "shrink-0 select-none border-border/50 border-r font-mono",
        variant === "line"
          ? "w-10 px-2 py-0.5 text-right text-[10px]"
          : "w-6 py-0.5 text-center font-semibold text-xs",
        DIFF_GUTTER_CLASSES[kind],
        className,
      )}
    >
      {children}
    </span>
  );
}

export interface DiffRowProps {
  kind: DiffRowKind;
  text?: string;
  oldText?: string;
  newText?: string;
  oldLineNumber?: number | string | null;
  newLineNumber?: number | string | null;
  showDualLineNumbers?: boolean;
  showLineNumber?: boolean;
  compact?: boolean;
  asTableRow?: boolean;
  className?: string;
}

/** Shared unified diff row primitive with aligned gutters, symbol column, and semantic diff tokens. */
export function DiffRow({
  kind,
  text,
  oldText,
  newText,
  oldLineNumber,
  newLineNumber,
  showDualLineNumbers = false,
  showLineNumber = false,
  compact = false,
  asTableRow = false,
  className,
}: DiffRowProps) {
  const lineWidth = compact ? "w-8 pr-1.5" : "w-10 pr-2";
  const symbolWidth = compact ? "w-5" : "w-6";
  const content =
    kind === "word" && oldText !== undefined && newText !== undefined ? (
      <InlineWordDiff oldLine={oldText} newLine={newText} />
    ) : (
      text || " "
    );

  if (asTableRow) {
    return (
      <tr
        data-diff-kind={kind}
        className={cn(DIFF_ROW_CLASSES[kind], className)}
      >
        {showDualLineNumbers && (
          <>
            <td
              className={cn(
                "select-none border-border/50 border-r px-2 py-0.5 text-right font-mono text-[10px]",
                lineWidth,
                DIFF_GUTTER_CLASSES[kind],
              )}
            >
              {oldLineNumber ?? ""}
            </td>
            <td
              className={cn(
                "select-none border-border/50 border-r px-2 py-0.5 text-right font-mono text-[10px]",
                lineWidth,
                DIFF_GUTTER_CLASSES[kind],
              )}
            >
              {newLineNumber ?? ""}
            </td>
          </>
        )}
        {!showDualLineNumbers && showLineNumber && (
          <td
            className={cn(
              "select-none border-border/50 border-r px-2 py-0.5 text-right font-mono text-[10px]",
              lineWidth,
              DIFF_GUTTER_CLASSES[kind],
            )}
          >
            {newLineNumber ?? oldLineNumber ?? ""}
          </td>
        )}
        <td
          className={cn(
            "select-none py-0.5 text-center font-mono font-semibold text-xs",
            symbolWidth,
            DIFF_GUTTER_CLASSES[kind],
          )}
        >
          {diffKindSymbol(kind)}
        </td>
        <td
          className={cn(
            "min-w-0 whitespace-pre-wrap break-words py-0.5",
            compact ? "px-2" : "px-3",
            kind === "del" && "line-through",
          )}
        >
          {content}
        </td>
      </tr>
    );
  }

  return (
    <div
      data-diff-kind={kind}
      className={cn("flex items-stretch", DIFF_ROW_CLASSES[kind], className)}
    >
      {showDualLineNumbers && (
        <>
          <DiffGutter kind={kind} variant="line" className={lineWidth}>
            {oldLineNumber ?? ""}
          </DiffGutter>
          <DiffGutter kind={kind} variant="line" className={lineWidth}>
            {newLineNumber ?? ""}
          </DiffGutter>
        </>
      )}
      {!showDualLineNumbers && showLineNumber && (
        <DiffGutter kind={kind} variant="line" className={lineWidth}>
          {newLineNumber ?? oldLineNumber ?? ""}
        </DiffGutter>
      )}
      <DiffGutter
        kind={kind}
        variant="symbol"
        className={cn(symbolWidth, "border-r-0")}
      >
        {diffKindSymbol(kind)}
      </DiffGutter>
      <div
        className={cn(
          "min-w-0 flex-1 whitespace-pre-wrap break-words py-0.5",
          compact ? "px-2" : "px-3",
          kind === "del" && "line-through",
        )}
      >
        {content}
      </div>
    </div>
  );
}

export interface DiffStatBadgeProps {
  added: number;
  removed: number;
  variant?: "pill" | "inline";
  className?: string;
}

/** Compact WCAG AA diff counter (+N / −N) using semantic diff tokens. */
export function DiffStatBadge({
  added,
  removed,
  variant = "pill",
  className,
}: DiffStatBadgeProps) {
  if (added === 0 && removed === 0) return null;

  return (
    <span
      data-slot="diff-stat-badge"
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 font-mono",
        className,
      )}
    >
      {added > 0 && (
        <span
          className={cn(
            variant === "pill"
              ? "rounded-full bg-diff-add-bg px-2 py-0.5 font-medium text-[11px] text-diff-add-foreground"
              : "font-medium text-diff-add text-xs",
          )}
        >
          +{added}
        </span>
      )}
      {removed > 0 && (
        <span
          className={cn(
            variant === "pill"
              ? "rounded-full bg-diff-remove-bg px-2 py-0.5 font-medium text-[11px] text-diff-remove-foreground"
              : "font-medium text-diff-remove text-xs",
          )}
        >
          −{removed}
        </span>
      )}
    </span>
  );
}

export interface DiffActionBarProps {
  acceptLabel: string;
  rejectLabel: string;
  onAccept: () => void;
  onReject: () => void;
  acceptShortcut?: string;
  rejectShortcut?: string;
  acceptTitle?: string;
  rejectTitle?: string;
  acceptIcon?: ReactNode;
  rejectIcon?: ReactNode;
  variant?: "solid" | "tinted";
  disabled?: boolean;
  leading?: ReactNode;
  className?: string;
}

/** High-contrast Accept/Keep and Reject/Undo action bar backed by semantic tokens. */
export function DiffActionBar({
  acceptLabel,
  rejectLabel,
  onAccept,
  onReject,
  acceptShortcut,
  rejectShortcut,
  acceptTitle,
  rejectTitle,
  acceptIcon,
  rejectIcon,
  variant = "tinted",
  disabled = false,
  leading,
  className,
}: DiffActionBarProps) {
  const acceptClasses =
    variant === "solid"
      ? "bg-success text-success-foreground hover:opacity-90"
      : "border border-diff-add/30 bg-diff-add-bg text-diff-add-foreground hover:bg-diff-add-highlight";

  const rejectClasses =
    variant === "solid"
      ? "bg-destructive text-destructive-foreground hover:opacity-90"
      : "border border-diff-remove/30 bg-diff-remove-bg text-diff-remove-foreground hover:bg-diff-remove-highlight";

  const acceptKbdClasses =
    variant === "solid"
      ? "bg-success-foreground/15 text-success-foreground"
      : "bg-diff-add-highlight text-diff-add-foreground";

  const rejectKbdClasses =
    variant === "solid"
      ? "bg-destructive-foreground/15 text-destructive-foreground"
      : "bg-diff-remove-highlight text-diff-remove-foreground";

  return (
    <div
      data-slot="diff-action-bar"
      className={cn("flex shrink-0 items-center gap-1.5", className)}
    >
      {leading}
      <button
        type="button"
        onClick={onAccept}
        disabled={disabled}
        className={cn(
          "flex items-center justify-center gap-1 rounded-md px-2.5 py-1 font-medium text-xs transition-colors disabled:pointer-events-none disabled:opacity-50",
          acceptClasses,
        )}
        title={acceptTitle}
      >
        {acceptIcon}
        <span className="whitespace-nowrap">{acceptLabel}</span>
        {acceptShortcut && (
          /* biome-ignore lint/a11y/noAriaHiddenOnFocusable: <kbd> is a non-focusable shortcut hint excluded from the button accessible name */
          <kbd
            aria-hidden="true"
            className={cn(
              "ml-1 @[26rem]:inline hidden rounded px-1 py-0.5 font-mono text-[10px]",
              acceptKbdClasses,
            )}
          >
            {acceptShortcut}
          </kbd>
        )}
      </button>
      <button
        type="button"
        onClick={onReject}
        disabled={disabled}
        className={cn(
          "flex items-center justify-center gap-1 rounded-md px-2.5 py-1 font-medium text-xs transition-colors disabled:pointer-events-none disabled:opacity-50",
          rejectClasses,
        )}
        title={rejectTitle}
      >
        {rejectIcon}
        <span className="whitespace-nowrap">{rejectLabel}</span>
        {rejectShortcut && (
          /* biome-ignore lint/a11y/noAriaHiddenOnFocusable: <kbd> is a non-focusable shortcut hint excluded from the button accessible name */
          <kbd
            aria-hidden="true"
            className={cn(
              "ml-1 @[26rem]:inline hidden rounded px-1 py-0.5 font-mono text-[10px]",
              rejectKbdClasses,
            )}
          >
            {rejectShortcut}
          </kbd>
        )}
      </button>
    </div>
  );
}
