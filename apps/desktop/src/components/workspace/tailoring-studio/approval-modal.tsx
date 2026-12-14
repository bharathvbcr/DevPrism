import { useState, useEffect, useId, useRef } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { VaniApprovalRequiredPayload } from "./types";
import {
  ShieldAlertIcon,
  CheckCircle2Icon,
  XCircleIcon,
  Loader2Icon,
  BanIcon,
  RotateCcwIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";

interface ApprovalModalProps {
  approval: VaniApprovalRequiredPayload | null;
  onApprove: (
    approvalId: string,
    chosen: string,
    writeIn?: string,
    reason?: string,
  ) => Promise<void>;
  onReject: (approvalId: string, reason?: string) => Promise<void>;
  onCancelRun?: () => Promise<void> | void;
  cancelling?: boolean;
}

export function ApprovalModal({
  approval,
  onApprove,
  onReject,
  onCancelRun,
  cancelling = false,
}: ApprovalModalProps) {
  const [selectedOption, setSelectedOption] = useState<string>("");
  const [writeIn, setWriteIn] = useState<string>("");
  const [reason, setReason] = useState<string>("");
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [lastAction, setLastAction] = useState<"approve" | "reject" | null>(
    null,
  );
  const submittingRef = useRef<boolean>(false);
  const writeInId = useId();
  const reasonId = useId();

  useEffect(() => {
    if (approval) {
      setSelectedOption(approval.defaultChoice || approval.options[0] || "");
      setWriteIn("");
      setReason("");
      setSubmitting(false);
      setSubmitError(null);
      setLastAction(null);
      submittingRef.current = false;
    }
  }, [approval]);

  if (!approval) return null;

  const handleApprove = async () => {
    if (submittingRef.current || submitting || cancelling) return;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    setLastAction("approve");
    try {
      await onApprove(
        approval.approvalId,
        selectedOption,
        writeIn.trim() || undefined,
        reason.trim() || undefined,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSubmitError(
        message ||
          "Could not submit your choice. Retry or cancel the tailoring run.",
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleReject = async () => {
    if (submittingRef.current || submitting || cancelling) return;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    setLastAction("reject");
    try {
      await onReject(approval.approvalId, reason.trim() || undefined);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSubmitError(
        message ||
          "Could not skip this suggestion. Retry or cancel the tailoring run.",
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleRetry = async () => {
    if (lastAction === "reject") {
      await handleReject();
    } else {
      await handleApprove();
    }
  };

  const handleCancelRun = async () => {
    if (submittingRef.current || submitting || cancelling || !onCancelRun) {
      return;
    }
    await onCancelRun();
  };

  return (
    <Dialog
      open={Boolean(approval)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && onCancelRun && !submitting && !cancelling) {
          void handleCancelRun();
        }
      }}
    >
      <DialogContent
        className="max-w-lg"
        onPointerDownOutside={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => {
          e.preventDefault();
          if (onCancelRun && !submitting && !cancelling) {
            void handleCancelRun();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-warning-text">
            <ShieldAlertIcon className="size-5 shrink-0" />
            Review Required
          </DialogTitle>
          <DialogDescription className="text-foreground">
            {approval.prompt}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 pt-1">
          {submitError && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-destructive-text text-xs"
            >
              <div>
                <p className="font-semibold">Could not submit decision</p>
                <p className="mt-0.5 break-words">{submitError}</p>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={handleRetry}
                  disabled={submitting || cancelling}
                  className="h-7 gap-1.5 text-xs"
                >
                  <RotateCcwIcon className="size-3" />
                  Retry
                </Button>
              </div>
            </div>
          )}

          {/* Options Radio Cards */}
          <div className="space-y-2">
            <span className="block font-semibold text-[11px] text-muted-foreground uppercase tracking-wider">
              Proposed Options
            </span>
            <div className="space-y-2">
              {approval.options.map((opt, idx) => {
                const isSelected = selectedOption === opt;
                return (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setSelectedOption(opt)}
                    className={cn(
                      "flex w-full items-start gap-3 rounded-lg border p-3 text-left text-xs transition-colors",
                      isSelected
                        ? "border-primary bg-primary/10 font-medium text-foreground ring-1 ring-primary/30"
                        : "border-border text-muted-foreground hover:bg-muted/40",
                    )}
                  >
                    <div
                      className={cn(
                        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                        isSelected
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-muted-foreground/40",
                      )}
                    >
                      {isSelected && (
                        <span className="size-1.5 rounded-full bg-primary-foreground" />
                      )}
                    </div>
                    <span className="flex-1">{opt}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Optional Write-in override */}
          <div>
            <Label
              htmlFor={writeInId}
              className="block font-medium text-muted-foreground text-xs leading-normal"
            >
              Write-in Override (Optional)
            </Label>
            <Input
              id={writeInId}
              value={writeIn}
              onChange={(e) => setWriteIn(e.target.value)}
              placeholder="Custom bullet phrasing or modification..."
              className="mt-1 h-8 text-xs"
            />
          </div>

          {/* Reason */}
          <div>
            <Label
              htmlFor={reasonId}
              className="block font-medium text-muted-foreground text-xs leading-normal"
            >
              Decision Reason (Optional)
            </Label>
            <Input
              id={reasonId}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Aligns better with role's primary latency objective"
              className="mt-1 h-8 text-xs"
            />
          </div>
        </div>

        <DialogFooter className="gap-2 sm:justify-between">
          {onCancelRun ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleCancelRun}
              disabled={submitting || cancelling}
              className="text-destructive-text hover:bg-destructive/10 hover:text-destructive-text"
            >
              {cancelling ? (
                <>
                  <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
                  Cancelling...
                </>
              ) : (
                <>
                  <BanIcon className="mr-1.5 size-3.5" />
                  Cancel Run
                </>
              )}
            </Button>
          ) : (
            <span />
          )}

          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleReject}
              disabled={submitting || cancelling}
              className="text-destructive-text hover:bg-destructive/10 hover:text-destructive-text"
            >
              <XCircleIcon className="mr-1.5 size-3.5" />
              Skip Suggestion
            </Button>

            <Button
              type="button"
              size="sm"
              onClick={handleApprove}
              disabled={submitting || cancelling || !selectedOption}
            >
              {submitting ? (
                <>
                  <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
                  Submitting...
                </>
              ) : (
                <>
                  <CheckCircle2Icon className="mr-1.5 size-3.5" />
                  Approve & Continue
                </>
              )}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
