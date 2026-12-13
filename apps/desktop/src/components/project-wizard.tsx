import { ArrowLeftIcon, FileTextIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { getTemplateById } from "@/lib/template-registry";
import { TemplateGallery } from "@/components/template-gallery";
import { useSpacesStore } from "@/stores/spaces-store";
import {
  inferSpaceKind,
  spaceKindLabel,
  bundledSkillsForKind,
} from "@/lib/space-features";
import { masterFileNameForKind } from "@/lib/space-master";
import { cn } from "@/lib/utils";
import { useProjectCreationForm } from "@/hooks/use-project-creation-form";
import { ProjectCreationForm } from "./project-creation-form";
import { WizardSetupChecklist } from "./wizard-setup-checklist";

function WizardOnboardingStep({ step }: { step: 1 | 2 }) {
  const launchedFromOnboarding = useSetupFlowStore(
    (s) => s.launchedFromOnboarding,
  );
  if (!launchedFromOnboarding) return null;
  return (
    <div
      className="shrink-0 border-primary/20 border-b bg-primary/5 px-4 py-2 text-center text-muted-foreground text-xs"
      role="status"
    >
      <span className="font-medium text-foreground">Step {step} of 2</span>
      {" — "}
      {step === 1 ? "Choose how to start" : "Create your project"}
    </div>
  );
}

// ─── Helpers ───

function NewProjectSpaceHint({ className }: { className?: string }) {
  const activeSpaceId = useSpacesStore((s) => s.activeSpaceId);
  const spaces = useSpacesStore((s) => s.spaces);
  const space = spaces.find((s) => s.id === activeSpaceId) ?? null;
  if (!space) return null;

  const kind = inferSpaceKind(space);
  const skills = bundledSkillsForKind(kind);
  const master = kind !== "general" ? masterFileNameForKind(kind) : null;

  const details: string[] = [`added to ${space.name}`];
  if (skills?.length) {
    details.push(`install ${skills.join(", ")} skills`);
  }
  if (master) {
    details.push(`create ${master}`);
  }

  return (
    <div
      className={cn(
        "rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-muted-foreground text-xs leading-relaxed",
        className,
      )}
    >
      <span className="font-medium text-foreground">
        {spaceKindLabel(kind)} space active —{" "}
      </span>
      New projects will be {details.join(" · ")}.
    </div>
  );
}

// ─── Wizard Component ───

export type CreationMode = "template" | "scratch";
export type WizardMode = CreationMode;

interface ProjectWizardProps {
  mode: WizardMode;
  onBack: () => void;
  onSelectMode?: (mode: CreationMode) => void;
  onOpenSettings?: () => void;
}

export function ProjectWizard({
  mode,
  onBack,
  onSelectMode,
  onOpenSettings,
}: ProjectWizardProps) {
  // ── Template mode: the primary creation surface ──
  // The gallery is inline; picking a template opens a single TemplatePreview
  // dialog that hosts preview + name + location together (no extra steps).
  // "Start blank" keeps the scratch path one click away without an
  // intermediate chooser screen.
  if (mode === "template") {
    return (
      <div className="flex h-full flex-col bg-background">
        <div className="flex h-[calc(48px+var(--titlebar-height))] shrink-0 items-center gap-3 border-border/60 border-b px-4 pt-[var(--titlebar-height)]">
          <Button
            variant="ghost"
            size="icon"
            className="size-7 rounded-lg"
            onClick={onBack}
            aria-label="Back to projects"
          >
            <ArrowLeftIcon className="size-4" />
          </Button>
          <span className="font-semibold text-sm">Create New Project</span>
          {onSelectMode && (
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto gap-1.5 text-muted-foreground hover:text-foreground"
              onClick={() => onSelectMode("scratch")}
            >
              <FileTextIcon className="size-3.5" />
              Start blank instead
            </Button>
          )}
        </div>
        <WizardOnboardingStep step={2} />
        <NewProjectSpaceHint className="mx-4 mt-3 shrink-0" />
        <WizardSetupChecklist
          className="mx-4 mt-3 shrink-0"
          onOpenSettings={onOpenSettings}
        />
        <div className="flex-1 overflow-hidden">
          <TemplateGallery onOpenSettings={onOpenSettings} />
        </div>
      </div>
    );
  }

  // ── Scratch mode: inline details form ──
  return <ScratchForm onBack={onBack} onOpenSettings={onOpenSettings} />;
}

// ─── Scratch mode form (no template preview) ───

function ScratchForm({
  onBack,
  onOpenSettings,
}: {
  onBack: () => void;
  onOpenSettings?: () => void;
}) {
  const template = getTemplateById("blank") ?? null;
  const form = useProjectCreationForm({
    template,
    autoFocusDelayMs: 100,
    applySpaceCompileProfile: true,
    formatSuccessLabel: () => "Project created",
  });

  return (
    <div className="flex h-full flex-col bg-background">
      {/* Header */}
      <div className="flex h-[calc(48px+var(--titlebar-height))] shrink-0 items-center gap-3 border-border/60 border-b px-4 pt-[var(--titlebar-height)]">
        <Button
          variant="ghost"
          size="icon"
          className="size-7 rounded-lg"
          onClick={onBack}
          aria-label="Back"
        >
          <ArrowLeftIcon className="size-4" />
        </Button>
        <span className="font-semibold text-sm">New Document</span>
      </div>
      <WizardOnboardingStep step={2} />

      <ProjectCreationForm
        form={form}
        variant="page"
        namePlaceholder="e.g., flashvid-paper"
        idPrefix="wizard"
        checklist={<WizardSetupChecklist onOpenSettings={onOpenSettings} />}
      />
    </div>
  );
}
