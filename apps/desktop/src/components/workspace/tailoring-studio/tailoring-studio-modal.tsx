import { useState, useEffect, useMemo } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useDocumentStore } from "@/stores/document-store";
import { useVariantsStore } from "@/stores/variants-store";
import { listPersonas, type Persona } from "@/lib/career";
import type { VariantInfo, SeniorityLevel } from "@/lib/tauri/variants";
import { PhaseProgressRail } from "./phase-progress-rail";
import { ApprovalModal } from "./approval-modal";
import { TailoringDiffReview } from "./tailoring-diff-review";
import { TAILORING_STUDIO_COPY } from "./copy";
import { useTailoringSession } from "./use-tailoring-session";
import type { VaniTailorRequest } from "./types";
import { toast } from "sonner";
import {
  SparklesIcon,
  PlayIcon,
  FileTextIcon,
  ShieldCheckIcon,
  AlertTriangleIcon,
} from "lucide-react";

interface TailoringStudioModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetVariant?: VariantInfo | null;
}

export function TailoringStudioModal({
  open,
  onOpenChange,
  targetVariant,
}: TailoringStudioModalProps) {
  const projectRoot = useDocumentStore((s) => s.projectRoot);
  const files = useDocumentStore((s) => s.files);

  // Preflight form state
  const [variantName, setVariantName] = useState(targetVariant?.name || "");
  const [targetCompany, setTargetCompany] = useState(
    targetVariant?.company || "",
  );
  const [targetRole, setRole] = useState(targetVariant?.role || "");
  const [seniority, setSeniority] = useState<SeniorityLevel>(
    (targetVariant?.seniority as SeniorityLevel) || "senior",
  );
  const [pageBudget, setPageBudget] = useState<number>(1);
  const [strictMetrics, setStrictMetrics] = useState<boolean>(true);
  const [jobDescription, setJobDescription] = useState(targetVariant?.jd || "");
  const [personaId, setPersonaId] = useState<string>("ai");
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [personaLoadWarning, setPersonaLoadWarning] = useState<string | null>(
    null,
  );

  // Modal UI state
  const [accepting, setAccepting] = useState<boolean>(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState<boolean>(false);

  // Extracted workflow state machine
  const {
    state: session,
    isActive,
    startRun,
    approveAction,
    rejectAction,
    cancelRun,
    reset,
  } = useTailoringSession({ open });

  // Sync inputs when targetVariant changes
  useEffect(() => {
    if (targetVariant) {
      setVariantName(targetVariant.name || "");
      setTargetCompany(targetVariant.company || "");
      setRole(targetVariant.role || "");
      setSeniority((targetVariant.seniority as SeniorityLevel) || "senior");
      setJobDescription(targetVariant.jd || "");
      if (targetVariant.persona) setPersonaId(targetVariant.persona);
    } else {
      setVariantName("");
      setTargetCompany("");
      setRole("");
      setSeniority("senior");
      setJobDescription("");
    }
  }, [targetVariant]);

  // Load personas once on modal open without depending on personaId
  useEffect(() => {
    if (!open) return;

    let active = true;
    setPersonaLoadWarning(null);

    listPersonas()
      .then((items) => {
        if (!active) return;
        if (items && items.length > 0) {
          setPersonas(items);
          setPersonaId((current) => current || items[0].id);
        }
      })
      .catch(() => {
        if (!active) return;
        setPersonaLoadWarning(TAILORING_STUDIO_COPY.warnings.personaLoadFailed);
      });

    return () => {
      active = false;
    };
  }, [open]);

  // Close confirmation prompt automatically if run reaches a terminal state
  useEffect(() => {
    if (!isActive && confirmCloseOpen) {
      setConfirmCloseOpen(false);
    }
  }, [isActive, confirmCloseOpen]);

  // Resolve Master Document file path and content (no placeholder fallback)
  const masterFile = useMemo(() => {
    const mainTyp = files.find(
      (f) => f.name === "main.typ" || f.name === "resume.typ",
    );
    if (mainTyp) return mainTyp;
    const mainTex = files.find(
      (f) => f.name === "main.tex" || f.name === "document.tex",
    );
    if (mainTex) return mainTex;
    return files[0] ?? null;
  }, [files]);

  const masterPath = useMemo(() => {
    if (!projectRoot) return "";
    const rel = masterFile ? masterFile.relativePath : "main.typ";
    return `${projectRoot}/${rel}`;
  }, [projectRoot, masterFile]);

  const masterContent = useMemo(() => masterFile?.content ?? "", [masterFile]);
  const hasMasterContent = masterContent.trim().length > 0;

  // Start or retry tailoring run
  const handleStart = async () => {
    const request: VaniTailorRequest = {
      masterPath,
      jobDescription,
      targetPageBudget: pageBudget,
      strictMetrics,
      personaId: personaId || null,
    };

    await startRun(request, masterContent);
  };

  // Accept and Open in Editor (no silent fallback to masterContent)
  const handleAccept = async () => {
    if (!session.result) return;

    const contentToPersist = session.result.rewrittenContent?.trim();
    if (!contentToPersist) {
      toast.error(TAILORING_STUDIO_COPY.toasts.emptyRewrittenContent);
      return;
    }

    setAccepting(true);
    try {
      const finalName =
        variantName.trim() ||
        (targetCompany
          ? `${targetCompany} Tailored`
          : TAILORING_STUDIO_COPY.modal.defaultVariantFallbackName);

      let targetId = targetVariant?.id;

      if (targetVariant) {
        // Update existing variant
        await useVariantsStore.getState().update(targetVariant.id, {
          name: finalName,
          company: targetCompany.trim() || undefined,
          role: targetRole.trim() || undefined,
          seniority,
          atsScore: session.result.atsScore,
          jd: jobDescription.trim(),
        });
      } else {
        // Create new variant from master
        const created = await useVariantsStore
          .getState()
          .create(finalName, jobDescription.trim(), "applied", {
            company: targetCompany.trim() || undefined,
            role: targetRole.trim() || undefined,
            seniority,
            atsScore: session.result.atsScore,
          });
        targetId = created.id;
      }

      if (targetId) {
        await useVariantsStore.getState().switchTo(targetId, {
          resetTabs: true,
        });

        const docState = useDocumentStore.getState();
        const targetFile =
          docState.files.find(
            (f) =>
              f.name === "main.typ" ||
              f.name === "resume.typ" ||
              f.name === "main.tex" ||
              f.name === "document.tex",
          ) ||
          docState.files.find((f) => f.id === docState.activeFileId) ||
          docState.files[0];

        if (targetFile) {
          docState.updateFileContent(
            targetFile.id,
            session.result.rewrittenContent,
          );
          await docState.saveFile(targetFile.id);
        }
      }

      toast.success(TAILORING_STUDIO_COPY.toasts.variantAccepted);
      onOpenChange(false);
    } catch (err) {
      toast.error(
        TAILORING_STUDIO_COPY.toasts.variantAcceptFailed(String(err)),
      );
    } finally {
      setAccepting(false);
    }
  };

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isActive) {
      setConfirmCloseOpen(true);
      return;
    }
    setConfirmCloseOpen(false);
    onOpenChange(nextOpen);
  };

  const handleConfirmCancelAndClose = async () => {
    await cancelRun();
    setConfirmCloseOpen(false);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        className="flex h-[85vh] max-w-4xl flex-col overflow-hidden p-6"
        onEscapeKeyDown={(e) => {
          if (isActive) {
            e.preventDefault();
            setConfirmCloseOpen(true);
          }
        }}
        onPointerDownOutside={(e) => {
          if (isActive) {
            e.preventDefault();
            setConfirmCloseOpen(true);
          }
        }}
        onInteractOutside={(e) => {
          if (isActive) {
            e.preventDefault();
            setConfirmCloseOpen(true);
          }
        }}
      >
        <DialogHeader className="shrink-0 border-b pb-3">
          <DialogTitle className="flex items-center gap-2">
            <SparklesIcon className="size-5 text-primary" />
            {TAILORING_STUDIO_COPY.modal.title}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {TAILORING_STUDIO_COPY.modal.description}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto py-2">
          {session.status === "completed" && session.result ? (
            /* Diff Review and Accept View */
            <TailoringDiffReview
              masterContent={masterContent}
              tailoredContent={session.result.rewrittenContent}
              atsScore={session.result.atsScore}
              metricsPreserved={session.result.metricsPreserved}
              phasesCompleted={session.result.phasesCompleted}
              onAccept={handleAccept}
              onDiscard={reset}
              accepting={accepting}
            />
          ) : session.status === "running" ||
            session.status === "awaiting_approval" ||
            session.status === "cancelled" ||
            session.status === "error" ? (
            /* Active Progress and Stepper View */
            <div className="space-y-4">
              <PhaseProgressRail
                currentPhase={session.currentPhase}
                progressPercent={session.progressPercent}
                stepDescription={session.stepDescription}
                elapsedSeconds={session.elapsedSeconds}
                status={session.status}
                onCancel={cancelRun}
                cancelling={session.cancelling}
              />

              {session.status === "cancelled" && (
                <div className="rounded-xl border border-border bg-muted p-6 text-center">
                  <p className="font-medium text-foreground text-xs">
                    {TAILORING_STUDIO_COPY.progress.cancelledNotice}
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-4"
                    onClick={reset}
                  >
                    {TAILORING_STUDIO_COPY.progress.configureNewRunButton}
                  </Button>
                </div>
              )}

              {session.status === "error" && (
                <div
                  role="alert"
                  className="rounded-xl border border-destructive/20 bg-destructive/5 p-6 text-center"
                >
                  <p className="font-semibold text-destructive-tint-foreground text-xs">
                    {TAILORING_STUDIO_COPY.progress.errorHeading}
                  </p>
                  {session.runError && (
                    <p className="mt-1.5 text-destructive-tint-foreground text-xs">
                      {session.runError}
                    </p>
                  )}
                  <div className="mt-4 flex items-center justify-center gap-2">
                    <Button size="sm" variant="outline" onClick={reset}>
                      {TAILORING_STUDIO_COPY.progress.backToFormButton}
                    </Button>
                    <Button
                      size="sm"
                      onClick={handleStart}
                      disabled={!jobDescription.trim() || !hasMasterContent}
                    >
                      {TAILORING_STUDIO_COPY.progress.retryRunButton}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            /* Preflight Configuration Form */
            <div className="space-y-4">
              {!hasMasterContent && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-warning-text text-xs"
                >
                  <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
                  <span>
                    {TAILORING_STUDIO_COPY.warnings.missingMasterContent}
                  </span>
                </div>
              )}

              {personaLoadWarning && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-warning-text text-xs"
                >
                  <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
                  <span>{personaLoadWarning}</span>
                </div>
              )}

              <div className="space-y-3 rounded-xl border bg-muted/20 p-4">
                <div className="flex items-center gap-2 font-semibold text-muted-foreground text-xs uppercase tracking-wider">
                  <FileTextIcon className="size-4 text-primary" />
                  {TAILORING_STUDIO_COPY.modal.sectionTitle}
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <span className="block font-medium text-muted-foreground text-xs">
                      {TAILORING_STUDIO_COPY.modal.variantNameLabel}
                    </span>
                    <Input
                      value={variantName}
                      onChange={(e) => setVariantName(e.target.value)}
                      placeholder={
                        TAILORING_STUDIO_COPY.modal.variantNamePlaceholder
                      }
                      className="mt-1 h-8 text-xs"
                    />
                  </div>

                  <div>
                    <span className="block font-medium text-muted-foreground text-xs">
                      {TAILORING_STUDIO_COPY.modal.targetCompanyLabel}
                    </span>
                    <Input
                      value={targetCompany}
                      onChange={(e) => setTargetCompany(e.target.value)}
                      placeholder={
                        TAILORING_STUDIO_COPY.modal.targetCompanyPlaceholder
                      }
                      className="mt-1 h-8 text-xs"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div>
                    <span className="block font-medium text-muted-foreground text-xs">
                      {TAILORING_STUDIO_COPY.modal.targetRoleLabel}
                    </span>
                    <Input
                      value={targetRole}
                      onChange={(e) => setRole(e.target.value)}
                      placeholder={
                        TAILORING_STUDIO_COPY.modal.targetRolePlaceholder
                      }
                      className="mt-1 h-8 text-xs"
                    />
                  </div>

                  <div>
                    <span className="block font-medium text-muted-foreground text-xs">
                      {TAILORING_STUDIO_COPY.modal.seniorityLabel}
                    </span>
                    <Select
                      value={seniority}
                      onValueChange={(val) =>
                        setSeniority(val as SeniorityLevel)
                      }
                    >
                      <SelectTrigger className="mt-1 h-8 text-xs">
                        <SelectValue
                          placeholder={
                            TAILORING_STUDIO_COPY.modal.seniorityPlaceholder
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="ic">IC</SelectItem>
                        <SelectItem value="senior">Senior</SelectItem>
                        <SelectItem value="lead">Staff / Lead</SelectItem>
                        <SelectItem value="manager">Manager</SelectItem>
                        <SelectItem value="director">Director</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div>
                    <span className="block font-medium text-muted-foreground text-xs">
                      {TAILORING_STUDIO_COPY.modal.careerFocusLabel}
                    </span>
                    <Select value={personaId} onValueChange={setPersonaId}>
                      <SelectTrigger className="mt-1 h-8 text-xs">
                        <SelectValue
                          placeholder={
                            TAILORING_STUDIO_COPY.modal.careerFocusPlaceholder
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {personas.length > 0 ? (
                          personas.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.label}
                            </SelectItem>
                          ))
                        ) : (
                          <>
                            <SelectItem value="ai">AI / ML Engineer</SelectItem>
                            <SelectItem value="lead">Staff / Lead</SelectItem>
                            <SelectItem value="backend">
                              Backend Systems
                            </SelectItem>
                          </>
                        )}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 border-t pt-1 sm:grid-cols-2">
                  <div>
                    <span className="block font-medium text-muted-foreground text-xs">
                      {TAILORING_STUDIO_COPY.modal.pageBudgetLabel}
                    </span>
                    <Select
                      value={String(pageBudget)}
                      onValueChange={(val) =>
                        setPageBudget(Number.parseInt(val, 10))
                      }
                    >
                      <SelectTrigger className="mt-1 h-8 text-xs">
                        <SelectValue
                          placeholder={
                            TAILORING_STUDIO_COPY.modal.pageBudgetPlaceholder
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="1">1 Page (~36 lines)</SelectItem>
                        <SelectItem value="2">2 Pages (~72 lines)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex items-center gap-2 pt-5">
                    <input
                      type="checkbox"
                      id="strictMetrics"
                      checked={strictMetrics}
                      onChange={(e) => setStrictMetrics(e.target.checked)}
                      className="size-4 rounded border-border text-primary focus:ring-primary"
                    />
                    <label
                      htmlFor="strictMetrics"
                      className="flex cursor-pointer items-center gap-1.5 font-medium text-foreground text-xs"
                    >
                      <ShieldCheckIcon className="size-3.5 text-primary" />
                      {TAILORING_STUDIO_COPY.modal.strictMetricsLabel}
                    </label>
                  </div>
                </div>
              </div>

              <div>
                <span className="block font-medium text-muted-foreground text-xs">
                  {TAILORING_STUDIO_COPY.modal.jobDescriptionLabel}
                </span>
                <Textarea
                  value={jobDescription}
                  onChange={(e) => setJobDescription(e.target.value)}
                  placeholder={
                    TAILORING_STUDIO_COPY.modal.jobDescriptionPlaceholder
                  }
                  rows={8}
                  className="mt-1 font-mono text-xs"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenChange(false)}
                >
                  {TAILORING_STUDIO_COPY.modal.cancelButton}
                </Button>
                <Button
                  size="sm"
                  onClick={handleStart}
                  disabled={!jobDescription.trim() || !hasMasterContent}
                  className="gap-1.5 bg-primary"
                >
                  <PlayIcon className="size-3.5" />
                  {TAILORING_STUDIO_COPY.modal.launchButton}
                </Button>
              </div>
            </div>
          )}
        </div>

        {/* Human-in-the-Loop Approval Interceptor Modal */}
        <ApprovalModal
          approval={session.pendingApproval}
          approvalError={session.approvalError}
          cancelling={session.cancelling}
          onApprove={approveAction}
          onReject={rejectAction}
          onCancelRun={cancelRun}
        />

        {/* Guarded Close Confirmation Dialog during Active Run */}
        <ConfirmDialog
          open={confirmCloseOpen}
          onOpenChange={setConfirmCloseOpen}
          title={TAILORING_STUDIO_COPY.modal.confirmCloseTitle}
          description={TAILORING_STUDIO_COPY.modal.confirmCloseDescription}
          cancelLabel={TAILORING_STUDIO_COPY.modal.confirmCloseCancelLabel}
          confirmLabel={TAILORING_STUDIO_COPY.modal.confirmCloseConfirmLabel}
          destructive
          loading={session.cancelling}
          onConfirm={handleConfirmCancelAndClose}
        />
      </DialogContent>
    </Dialog>
  );
}
