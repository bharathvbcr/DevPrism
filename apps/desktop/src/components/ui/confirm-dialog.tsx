import { AlertTriangleIcon, Loader2Icon } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  targetName?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
  destructive?: boolean;
  loading?: boolean;
  onConfirm: () => void | Promise<void>;
}

/**
 * Reusable accessible confirmation dialog built on Dialog primitives.
 * Inherits focus management and Escape-to-cancel behavior from Dialog.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  targetName,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  secondaryActionLabel,
  onSecondaryAction,
  destructive = false,
  loading = false,
  onConfirm,
}: ConfirmDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-md"
        onClick={(e) => e.stopPropagation()}
      >
        <DialogHeader>
          <div className="flex items-start gap-3">
            {destructive && (
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-destructive/10 text-destructive-tint-foreground">
                <AlertTriangleIcon className="size-4" />
              </div>
            )}
            <div className="min-w-0 flex-1 space-y-1.5 text-left">
              <DialogTitle className="text-base">{title}</DialogTitle>
              <DialogDescription className="text-xs leading-relaxed">
                {description}
              </DialogDescription>
              {targetName && (
                <p className="truncate rounded-md border border-border/60 bg-muted/40 px-2.5 py-1 font-medium text-foreground text-xs">
                  {targetName}
                </p>
              )}
            </div>
          </div>
        </DialogHeader>

        <DialogFooter className="mt-2">
          {secondaryActionLabel && onSecondaryAction && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="sm:mr-auto"
              disabled={loading}
              onClick={onSecondaryAction}
            >
              {secondaryActionLabel}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading}
            onClick={() => onOpenChange(false)}
          >
            {cancelLabel}
          </Button>
          <Button
            type="button"
            variant={destructive ? "destructive" : "default"}
            size="sm"
            disabled={loading}
            onClick={() => void onConfirm()}
          >
            {loading && (
              <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
            )}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
