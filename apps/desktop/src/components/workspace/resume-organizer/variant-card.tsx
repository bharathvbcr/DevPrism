import { useState } from "react";
import { useVariantsStore } from "@/stores/variants-store";
import type { VariantInfo } from "@/lib/tauri/variants";
import { cn } from "@/lib/utils";
import {
  BuildingIcon,
  UserIcon,
  CheckCircle2Icon,
  MoreVerticalIcon,
  SparklesIcon,
  Link2Icon,
  PencilIcon,
  Trash2Icon,
  GitCompareIcon,
  FileTextIcon,
} from "lucide-react";
import { Badge, badgeVariants } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "sonner";

interface VariantCardProps {
  variant: VariantInfo;
  onBindJd: (variant: VariantInfo) => void;
  onEdit: (variant: VariantInfo) => void;
  onTailor: (variant: VariantInfo) => void;
  onCompare: (variant: VariantInfo) => void;
}

export function VariantCard({
  variant,
  onBindJd,
  onEdit,
  onTailor,
  onCompare,
}: VariantCardProps) {
  const activeVariantId = useVariantsStore((s) => s.activeVariantId);
  const switchTo = useVariantsStore((s) => s.switchTo);
  const remove = useVariantsStore((s) => s.remove);
  const [deleting, setDeleting] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const isActive = activeVariantId === variant.id;

  const getStatusBadgeClass = (status: string) => {
    switch (status.toLowerCase()) {
      case "applied":
        return "border-info/20 bg-info/10 text-info";
      case "interview":
      case "interviewing":
        return "border-ai/20 bg-ai/10 text-ai";
      case "offer":
        return badgeVariants({ variant: "success-tint" });
      case "rejected":
        return badgeVariants({ variant: "destructive-tint" });
      case "archived":
        return "border-border/20 bg-muted/10 text-muted-foreground";
      default:
        return badgeVariants({ variant: "warning-tint" });
    }
  };

  const getAtsBadgeClass = (score: number) => {
    if (score >= 80) {
      return cn(
        badgeVariants({ variant: "success-tint" }),
        "border-success/30",
      );
    }
    if (score >= 60) {
      return cn(
        badgeVariants({ variant: "warning-tint" }),
        "border-warning/30",
      );
    }
    return cn(
      badgeVariants({ variant: "destructive-tint" }),
      "border-destructive/30",
    );
  };

  const formattedDate = new Date(
    variant.updatedAt || variant.createdAt,
  ).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });

  const jdWordCount = variant.jd?.trim()
    ? variant.jd.trim().split(/\s+/).length
    : 0;

  const handleDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await remove(variant.id);
      setConfirmDeleteOpen(false);
      toast.success(`Deleted variant: ${variant.name}`);
    } catch (err) {
      toast.error(`Failed to delete: ${String(err)}`);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      className={cn(
        "group relative flex flex-col gap-2 rounded-lg border p-3 transition-all",
        isActive
          ? "border-primary bg-primary/5 shadow-xs"
          : "border-border bg-card hover:border-primary/50 hover:bg-muted/40",
      )}
    >
      {/* Header: Name, slug, status & menu */}
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          aria-pressed={isActive}
          onClick={() => {
            if (!isActive) {
              switchTo(variant.id, { resetTabs: true });
            }
          }}
          className="min-w-0 flex-1 cursor-pointer rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-xs leading-none tracking-tight">
              {variant.name}
            </span>
            <Badge
              variant="outline"
              className={cn(
                getStatusBadgeClass(variant.status),
                "rounded px-1.5 py-0.5 font-medium text-[10px] uppercase tracking-wider",
              )}
            >
              {variant.status}
            </Badge>
            {variant.seniority && (
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground uppercase">
                {variant.seniority}
              </span>
            )}
          </span>
          <span className="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground">
            {variant.id}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {isActive ? (
            <span className="flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 font-medium text-[10px] text-primary">
              <CheckCircle2Icon className="size-3" />
              Active
            </span>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={(e) => {
                e.stopPropagation();
                switchTo(variant.id, { resetTabs: true });
              }}
            >
              Switch
            </Button>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Actions for ${variant.name}`}
                className="size-6 text-muted-foreground"
                onClick={(e) => e.stopPropagation()}
              >
                <MoreVerticalIcon className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              <DropdownMenuItem
                onClick={(e) => {
                  e.stopPropagation();
                  onBindJd(variant);
                }}
              >
                <Link2Icon className="mr-2 size-3.5 text-primary" />
                Bind Job Description
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={(e) => {
                  e.stopPropagation();
                  onTailor(variant);
                }}
              >
                <SparklesIcon className="mr-2 size-3.5 text-primary" />
                Tailor in Studio
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={(e) => {
                  e.stopPropagation();
                  onCompare(variant);
                }}
              >
                <GitCompareIcon className="mr-2 size-3.5" />
                Compare with Master
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={(e) => {
                  e.stopPropagation();
                  onEdit(variant);
                }}
              >
                <PencilIcon className="mr-2 size-3.5" />
                Edit Metadata
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={(e) => {
                  e.stopPropagation();
                  setConfirmDeleteOpen(true);
                }}
                className="text-destructive-text focus:text-destructive-text"
              >
                <Trash2Icon className="mr-2 size-3.5" />
                Delete Variant
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Target Info: Company and Role */}
      {(variant.company || variant.role) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs">
          {variant.company && (
            <div className="flex items-center gap-1">
              <BuildingIcon className="size-3 text-muted-foreground" />
              <span className="truncate">{variant.company}</span>
            </div>
          )}
          {variant.role && (
            <div className="flex items-center gap-1">
              <UserIcon className="size-3 text-muted-foreground" />
              <span className="truncate">{variant.role}</span>
            </div>
          )}
        </div>
      )}

      {/* Footer: ATS Score, JD status, and Date */}
      <div className="flex items-center justify-between border-border/50 border-t pt-2 text-xs">
        <div className="flex items-center gap-2">
          {variant.atsScore !== undefined && variant.atsScore !== null ? (
            <Badge
              variant="outline"
              className={cn(
                getAtsBadgeClass(variant.atsScore),
                "rounded px-1.5 py-0.5 font-semibold text-[10px]",
              )}
            >
              {variant.atsScore}% ATS
            </Badge>
          ) : (
            <span className="text-[10px] text-muted-foreground">Unscored</span>
          )}

          <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
            <FileTextIcon className="size-2.5" />
            {jdWordCount > 0 ? `${jdWordCount}w JD` : "No JD"}
          </span>
        </div>

        <span className="text-[10px] text-muted-foreground">
          {formattedDate}
        </span>
      </div>

      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title="Delete Resume Variant?"
        description="This permanently removes this variant and its tailored files from disk. Your Master Resume will not be affected."
        targetName={variant.name}
        confirmLabel="Delete Variant"
        cancelLabel="Cancel"
        destructive
        loading={deleting}
        onConfirm={handleDelete}
      />
    </div>
  );
}
