import type { ReactNode } from "react";
import { Loader2Icon, SparklesIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CAREER_COPY } from "@/lib/career/copy";
import { templateDisplayName } from "@/lib/resume-synthesis";
import type { ResumeMasterOption } from "@/lib/resume-synthesis";
import type { Persona } from "@/lib/career/types";
import type { ResumeTemplate } from "@/lib/resume-templates/types";

export const CREATE_NEW_MASTER = "__create_new__";

export interface SynthesizeFormProps {
  jdText: string;
  onJdTextChange: (value: string) => void;
  personaId: string;
  onPersonaIdChange: (value: string) => void;
  templateId: string;
  onTemplateIdChange: (value: string) => void;
  masterPath: string;
  onMasterPathChange: (value: string) => void;
  versionName: string;
  onVersionNameChange: (value: string) => void;
  onVersionNameTouched: () => void;
  personas: Persona[];
  templates: ResumeTemplate[];
  masters: ResumeMasterOption[];
  running: boolean;
  canRun: boolean;
  onRun: () => void;
  onCancel: () => void;
  showClear: boolean;
  onClear: () => void;
  /** Compact inline note shown below the primary action when `canRun` is false. */
  blockerNote?: ReactNode;
  /** Compact inline link shown when required Resume profile contact fields are missing. */
  profileNote?: ReactNode;
}

export function SynthesizeForm({
  jdText,
  onJdTextChange,
  personaId,
  onPersonaIdChange,
  templateId,
  onTemplateIdChange,
  masterPath,
  onMasterPathChange,
  versionName,
  onVersionNameChange,
  onVersionNameTouched,
  personas,
  templates,
  masters,
  running,
  canRun,
  onRun,
  onCancel,
  showClear,
  onClear,
  blockerNote,
  profileNote,
}: SynthesizeFormProps) {
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-border/60 bg-card/30 p-4">
      <section className="space-y-2">
        <Label htmlFor="synth-jd">Job description</Label>
        <Textarea
          id="synth-jd"
          value={jdText}
          onChange={(e) => onJdTextChange(e.target.value)}
          placeholder="Paste the full job description here…"
          className="min-h-[180px] resize-y font-mono text-xs leading-relaxed"
          disabled={running}
        />
        <p className="text-[11px] text-muted-foreground">
          {jdText.trim().length < 40
            ? `Need at least 40 characters (${jdText.trim().length}/40)`
            : `${jdText.trim().length} characters`}
        </p>
      </section>

      <div className="grid gap-3 sm:grid-cols-2">
        <section className="space-y-1.5">
          <Label htmlFor="synth-persona">Persona</Label>
          <Select
            value={personaId || undefined}
            onValueChange={onPersonaIdChange}
            disabled={running || personas.length === 0}
          >
            <SelectTrigger id="synth-persona" className="w-full">
              <SelectValue placeholder="Select persona" />
            </SelectTrigger>
            <SelectContent>
              {personas.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {personas.length === 0 && (
            <p className="text-[11px] text-muted-foreground">
              Create a persona in the Database tab.
            </p>
          )}
        </section>

        <section className="space-y-1.5">
          <Label htmlFor="synth-template">Template</Label>
          <Select
            value={templateId}
            onValueChange={onTemplateIdChange}
            disabled={running}
          >
            <SelectTrigger id="synth-template" className="w-full">
              <SelectValue placeholder="Select template" />
            </SelectTrigger>
            <SelectContent>
              {templates.map((t) => (
                <SelectItem key={t.id} value={t.id}>
                  {templateDisplayName(t.id)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </section>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <section className="space-y-1.5">
          <Label htmlFor="synth-save-as">Save as</Label>
          <Select
            value={masterPath}
            onValueChange={onMasterPathChange}
            disabled={running}
          >
            <SelectTrigger id="synth-save-as" className="w-full">
              <SelectValue placeholder="Destination" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={CREATE_NEW_MASTER}>
                New resume project…
              </SelectItem>
              {masters.map((m) => (
                <SelectItem key={m.path} value={m.path}>
                  {m.isOpen ? `${m.name} (open)` : m.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-[11px] text-muted-foreground">
            {masterPath === CREATE_NEW_MASTER
              ? "Creates a folder with resume.tex under your last project location."
              : "Creates a tailored variant under the master — master stays untouched."}
          </p>
        </section>

        <section className="space-y-1.5">
          <Label htmlFor="synth-version-name">Version name</Label>
          <Input
            id="synth-version-name"
            value={versionName}
            onChange={(e) => {
              onVersionNameTouched();
              onVersionNameChange(e.target.value);
            }}
            placeholder="e.g. Acme — Senior ML Eng"
            disabled={running}
          />
        </section>
      </div>

      <div className="space-y-2 pt-1">
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={onRun} disabled={!canRun} className="gap-1.5">
            {running ? (
              <Loader2Icon className="size-3.5 animate-spin" />
            ) : (
              <SparklesIcon className="size-3.5" />
            )}
            {running
              ? CAREER_COPY.synthesizingAction
              : CAREER_COPY.runSynthesisAction}
          </Button>
          {running && (
            <Button
              variant="outline"
              size="sm"
              className="gap-1.5"
              onClick={onCancel}
            >
              <XIcon className="size-3.5" />
              Cancel
            </Button>
          )}
          {showClear && !running && (
            <Button variant="ghost" size="sm" onClick={onClear}>
              Clear result
            </Button>
          )}
        </div>
        {blockerNote}
        {profileNote}
      </div>
    </div>
  );
}
