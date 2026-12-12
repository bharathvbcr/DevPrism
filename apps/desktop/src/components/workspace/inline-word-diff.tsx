import { wordDiff } from "@/lib/word-diff";
import { cn } from "@/lib/utils";

/** Inline word-level diff for UI (strikethrough deletions, green additions). */
export function InlineWordDiff({
  oldLine,
  newLine,
  className,
}: {
  oldLine: string;
  newLine: string;
  className?: string;
}) {
  const parts = wordDiff(oldLine, newLine);
  return (
    <span className={cn("whitespace-pre-wrap break-words", className)}>
      {parts.map((part, idx) => (
        <span
          key={idx}
          className={cn(
            part.type === "del" &&
              "bg-diff-remove-highlight text-diff-remove-foreground line-through",
            part.type === "add" &&
              "bg-diff-add-highlight text-diff-add-foreground",
          )}
        >
          {part.text || " "}
        </span>
      ))}
    </span>
  );
}
