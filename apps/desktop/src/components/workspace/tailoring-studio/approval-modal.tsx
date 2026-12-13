import { useState, useEffect, useRef } from "react";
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
import { TAILORING_STUDIO_COPY } from "./copy";
import type { VaniApprovalRequiredPayload } from "./types";
import {
  ShieldAlertIcon,
  CheckCircle2Icon,
  XCircleIcon,
  Loader2Icon,
  BanIcon,
  AlertTriangleIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";

interface ApprovalModalProps {
  approval: VaniApprovalRequiredPayload | null;
  approvalError?: string | null;
  cancelling?: boolean;
  onApprove: (
    approvalId: string,
    chosen: string,
    writeIn?: string,
    reason?: string,
  ) => Promise<void>;
  onReject: (approvalId: string, reason?: string) => Promise<void>;
  onCancelRun?: () => Promise<void> | void;
}

export function ApprovalModal({
  approval,
  approvalError = null,
  cancelling = false,
  onApprove,
  onReject,
  onCancelRun,
}: ApprovalModalProps) {
  const [selectedOption, setSelectedOption] = useState<string>("");
  const [writeIn, setWriteIn] = useState<string>("");
  const [reason, setReason] = useState<string>("");
  const [submitting, setSubmitting] = useState<boolean>(false);
  const submittingRef = useRef<boolean>(false);

  useEffect(() => {
    if (approval) {
      setSelectedOption(approval.defaultChoice || approval.options[0] || "");
      setWriteIn("");
      setReason("");
      setSubmitting(false);
      submittingRef.current = false;
    }
  }, [approval]);

  if (!approval) return null;

  const isBusy = submitting || cancelling;

  const handleApprove = async () => {
    if (submittingRef.current || isBusy) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await onApprove(
        approval.approvalId,
        selectedOption,
        writeIn.trim() || undefined,
        reason.trim() || undefined,
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleReject = async () => {
    if (submittingRef.current || isBusy) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await onReject(approval.approvalId, reason.trim() || undefined);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleCancelRun = async () => {
    if (!onCancelRun || isBusy) return;
    await onCancelRun();
  };

  return (
    <Dialog open={Boolean(approval)} onOpenChange={() => {}}>
      <DialogContent
        className="max-w-lg"
        onPointerDownOutside={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-warning-text">
            <ShieldAlertIcon className="size-5 shrink-0" />
            {TAILORING_STUDIO_COPY.approval.title}
          </DialogTitle>
          <DialogDescription className="text-foreground">
            {approval.prompt}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 pt-1">
          {approvalError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-destructive-tint-foreground text-xs"
            >
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
              <div className="space-y-1">
                <p className="font-medium">{approvalError}</p>
                <p>{TAILORING_STUDIO_COPY.approval.errorGuidance}</p>
              </div>
            </div>
          )}

          {/* Options Radio Cards */}
          <div className="space-y-2">
            <span className="block font-semibold text-[11px] text-muted-foreground uppercase tracking-wider">
              {TAILORING_STUDIO_COPY.approval.optionsLabel}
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
            <span className="block font-medium text-muted-foreground text-xs">
              {TAILORING_STUDIO_COPY.approval.writeInLabel}
            </span>
            <Input
              value={writeIn}
              onChange={(e) => setWriteIn(e.target.value)}
              placeholder={TAILORING_STUDIO_COPY.approval.writeInPlaceholder}
              className="mt-1 h-8 text-xs"
            />
          </div>

          {/* Reason */}
          <div>
            <span className="block font-medium text-muted-foreground text-xs">
              {TAILORING_STUDIO_COPY.approval.reasonLabel}
            </span>
            <Input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={TAILORING_STUDIO_COPY.approval.reasonPlaceholder}
              className="mt-1 h-8 text-xs"
            />
          </div>
        </div>

        <DialogFooter className="flex-wrap gap-2 sm:justify-between">
          {onCancelRun ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleCancelRun}
              disabled={isBusy}
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              <BanIcon className="mr-1.5 size-3.5" />
              {cancelling
                ? TAILORING_STUDIO_COPY.progress.cancellingButton
                : TAILORING_STUDIO_COPY.approval.cancelRunButton}
            </Button>
          ) : (
            <span />
          )}

          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={handleReject}
              disabled={isBusy}
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              <XCircleIcon className="mr-1.5 size-3.5" />
              {TAILORING_STUDIO_COPY.approval.rejectButton}
            </Button>

            <Button
              size="sm"
              onClick={handleApprove}
              disabled={isBusy || !selectedOption}
            >
              {submitting ? (
                <>
                  <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
                  {TAILORING_STUDIO_COPY.approval.submittingButton}
                </>
              ) : (
                <>
                  <CheckCircle2Icon className="mr-1.5 size-3.5" />
                  {TAILORING_STUDIO_COPY.approval.approveButton}
                </>
              )}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
