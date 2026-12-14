import {
  cloneElement,
  isValidElement,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  SECTION_KINDS,
  SECTION_DISPLAY,
  type Persona,
  type SectionKind,
} from "@/lib/career";
import { listResumeTemplates } from "@/lib/resume-templates";
import { templateDisplayName } from "@/lib/resume-synthesis";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const PRIORITY_PRESETS: Array<{
  value: string;
  label: string;
  weight: number;
}> = [
  { value: "0.8", label: "Low (0.8×)", weight: 0.8 },
  { value: "1", label: "Normal (1.0×)", weight: 1 },
  { value: "1.2", label: "High (1.2×)", weight: 1.2 },
  { value: "1.5", label: "Top (1.5×)", weight: 1.5 },
];

interface SkillPriorityRow {
  rowId: string;
  skill: string;
  weight: string;
}

function toSkillRows(weights: Record<string, number>): SkillPriorityRow[] {
  return Object.entries(weights).map(([skill, weight], idx) => ({
    rowId: `skill-${idx}`,
    skill,
    weight: String(Number.isFinite(weight) ? weight : 1),
  }));
}

function toSkillWeightsRecord(
  rows: SkillPriorityRow[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of rows) {
    const key = row.skill.trim();
    if (!key) continue;
    const parsed = Number(row.weight);
    out[key] = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  }
  return out;
}

export function PersonaEditor({
  persona,
  saving,
  onSave,
}: {
  persona: Persona;
  saving: boolean;
  onSave: (persona: Persona) => void | Promise<void>;
}) {
  const [draft, setDraft] = useState<Persona>(persona);
  const [skillRows, setSkillRows] = useState<SkillPriorityRow[]>(() =>
    toSkillRows(persona.skillWeights),
  );
  const nextRowId = useRef(skillRows.length);
  const skillPrioritiesLabelId = useId();
  const sectionOrderLabelId = useId();

  const update = <K extends keyof Persona>(key: K, value: Persona[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const addSkillRow = () => {
    const rowId = `skill-${nextRowId.current++}`;
    setSkillRows((prev) => [...prev, { rowId, skill: "", weight: "1.2" }]);
  };

  const updateSkillRow = (
    rowId: string,
    patch: Partial<Omit<SkillPriorityRow, "rowId">>,
  ) => {
    setSkillRows((prev) =>
      prev.map((row) => (row.rowId === rowId ? { ...row, ...patch } : row)),
    );
  };

  const removeSkillRow = (rowId: string) => {
    setSkillRows((prev) => prev.filter((row) => row.rowId !== rowId));
  };

  const addSection = (section: SectionKind) => {
    if (draft.sectionOrder.includes(section)) return;
    update("sectionOrder", [...draft.sectionOrder, section]);
  };

  const removeSection = (section: SectionKind) => {
    update(
      "sectionOrder",
      draft.sectionOrder.filter((s) => s !== section),
    );
  };

  const moveSection = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= draft.sectionOrder.length) return;
    const next = [...draft.sectionOrder];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    update("sectionOrder", next);
  };

  const unorderedSections = SECTION_KINDS.filter(
    (s) => !draft.sectionOrder.includes(s),
  );

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        const skillWeights = toSkillWeightsRecord(skillRows);
        void onSave({ ...draft, skillWeights });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Label">
          <Input
            value={draft.label}
            onChange={(e) => update("label", e.target.value)}
            placeholder="AI / ML"
            required
          />
        </Field>
        <Field label="Default template">
          {(id) => (
            <Select
              value={draft.defaultTemplateId}
              onValueChange={(v) => update("defaultTemplateId", v)}
            >
              <SelectTrigger id={id}>
                <SelectValue placeholder="Select template" />
              </SelectTrigger>
              <SelectContent>
                {listResumeTemplates().map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {templateDisplayName(t.id)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
      </div>

      <Field label="Tone directive">
        <Textarea
          value={draft.toneDirective}
          onChange={(e) => update("toneDirective", e.target.value)}
          placeholder="Emphasize technical depth and measurable outcomes…"
          rows={3}
        />
      </Field>

      <div
        role="group"
        aria-labelledby={skillPrioritiesLabelId}
        className="space-y-2"
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <Label id={skillPrioritiesLabelId}>Skill priorities</Label>
            <p className="text-[11px] text-muted-foreground">
              Boost skills that matter most when tailoring resumes for this
              persona.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-2 text-xs"
            onClick={addSkillRow}
          >
            <PlusIcon className="size-3.5" />
            Add skill
          </Button>
        </div>

        {skillRows.length === 0 ? (
          <p className="rounded-md border border-border/50 border-dashed px-3 py-2 text-muted-foreground text-xs">
            No custom skill priorities yet. All skills are weighted equally.
          </p>
        ) : (
          <ul className="space-y-2">
            {skillRows.map((row, idx) => {
              const hasCustomWeight = !PRIORITY_PRESETS.some(
                (p) => p.value === row.weight,
              );
              return (
                <li
                  key={row.rowId}
                  className="flex flex-wrap items-center gap-2 sm:flex-nowrap"
                >
                  <Input
                    aria-label={`Skill ${idx + 1} name`}
                    value={row.skill}
                    onChange={(e) =>
                      updateSkillRow(row.rowId, { skill: e.target.value })
                    }
                    placeholder="e.g. Python"
                    className="min-w-0 flex-1"
                  />
                  <Select
                    value={row.weight}
                    onValueChange={(value) =>
                      updateSkillRow(row.rowId, { weight: value })
                    }
                  >
                    <SelectTrigger
                      aria-label={`Skill ${idx + 1} priority`}
                      className="w-36 shrink-0"
                    >
                      <SelectValue placeholder="Priority" />
                    </SelectTrigger>
                    <SelectContent>
                      {PRIORITY_PRESETS.map((preset) => (
                        <SelectItem key={preset.value} value={preset.value}>
                          {preset.label}
                        </SelectItem>
                      ))}
                      {hasCustomWeight && (
                        <SelectItem value={row.weight}>
                          Custom ({row.weight}×)
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-8 shrink-0 text-muted-foreground hover:text-destructive-text"
                    aria-label={`Remove skill ${row.skill.trim() || idx + 1}`}
                    onClick={() => removeSkillRow(row.rowId)}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div
        role="group"
        aria-labelledby={sectionOrderLabelId}
        className="space-y-2"
      >
        <Label id={sectionOrderLabelId}>Section order</Label>
        <p className="text-[11px] text-muted-foreground">
          Arrange sections in your preferred top-to-bottom order. Unlisted
          sections with content still appear in their default position.
        </p>

        {draft.sectionOrder.length > 0 && (
          <ol className="space-y-1.5">
            {draft.sectionOrder.map((section, index) => (
              <li
                key={section}
                className="flex items-center gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-sm"
              >
                <span className="w-5 shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                  {index + 1}.
                </span>
                <span className="min-w-0 flex-1 truncate font-medium text-xs">
                  {SECTION_DISPLAY[section]}
                </span>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-6"
                    disabled={index === 0}
                    aria-label={`Move ${SECTION_DISPLAY[section]} up`}
                    onClick={() => moveSection(index, -1)}
                  >
                    <ArrowUpIcon className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-6"
                    disabled={index === draft.sectionOrder.length - 1}
                    aria-label={`Move ${SECTION_DISPLAY[section]} down`}
                    onClick={() => moveSection(index, 1)}
                  >
                    <ArrowDownIcon className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-6 text-muted-foreground hover:text-destructive-text"
                    aria-label={`Remove ${SECTION_DISPLAY[section]} from section order`}
                    onClick={() => removeSection(section)}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </div>
              </li>
            ))}
          </ol>
        )}

        {unorderedSections.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {unorderedSections.map((section) => (
              <Button
                key={section}
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 px-2 text-xs"
                onClick={() => addSection(section)}
              >
                <PlusIcon className="size-3" />
                {SECTION_DISPLAY[section]}
              </Button>
            ))}
          </div>
        )}
      </div>

      <div className="flex justify-end pt-2">
        <Button
          type="submit"
          disabled={saving || !draft.id.trim() || !draft.label.trim()}
        >
          {saving ? "Saving…" : "Save persona"}
        </Button>
      </div>
    </form>
  );
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor?: string;
  children: ReactNode | ((id: string) => ReactNode);
}) {
  const generatedId = useId();
  const id = htmlFor ?? generatedId;
  const content =
    typeof children === "function"
      ? children(id)
      : !htmlFor && isValidElement<{ id?: string }>(children)
        ? cloneElement(children, { id: children.props.id ?? id })
        : children;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {content}
    </div>
  );
}
