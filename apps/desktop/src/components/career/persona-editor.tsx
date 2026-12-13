import {
  cloneElement,
  isValidElement,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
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

interface SkillPriorityRow {
  rowId: string;
  skill: string;
  weight: string;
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
  const nextRowId = useRef(0);
  const [skillRows, setSkillRows] = useState<SkillPriorityRow[]>(() =>
    Object.entries(persona.skillWeights).map(([skill, weight]) => ({
      rowId: `skill-row-${nextRowId.current++}`,
      skill,
      weight: String(weight),
    })),
  );
  const skillPrioritiesLabelId = useId();
  const sectionOrderLabelId = useId();

  const update = <K extends keyof Persona>(key: K, value: Persona[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const toggleSection = (section: SectionKind, on: boolean) => {
    if (on) {
      if (draft.sectionOrder.includes(section)) return;
      update("sectionOrder", [...draft.sectionOrder, section]);
    } else {
      update(
        "sectionOrder",
        draft.sectionOrder.filter((s) => s !== section),
      );
    }
  };

  const moveSection = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= draft.sectionOrder.length) return;
    const next = [...draft.sectionOrder];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    update("sectionOrder", next);
  };

  const addSkillRow = () => {
    setSkillRows((prev) => [
      ...prev,
      {
        rowId: `skill-row-${nextRowId.current++}`,
        skill: "",
        weight: "1.2",
      },
    ]);
  };

  const updateSkillRow = (
    rowId: string,
    patch: Partial<Pick<SkillPriorityRow, "skill" | "weight">>,
  ) => {
    setSkillRows((prev) =>
      prev.map((row) => (row.rowId === rowId ? { ...row, ...patch } : row)),
    );
  };

  const removeSkillRow = (rowId: string) => {
    setSkillRows((prev) => prev.filter((row) => row.rowId !== rowId));
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        const skillWeights = buildSkillWeights(skillRows);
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
          <Label id={skillPrioritiesLabelId}>Skill priorities</Label>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1 text-xs"
            onClick={addSkillRow}
          >
            <PlusIcon className="size-3.5" />
            Add skill
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground">
          Boost specific skills when ranking experience blocks (for example, 1.2
          for higher priority).
        </p>
        {skillRows.length === 0 ? (
          <p className="rounded-md border border-border/50 border-dashed px-3 py-2 text-muted-foreground text-xs">
            No boosted skills yet.
          </p>
        ) : (
          <ul className="space-y-2">
            {skillRows.map((row, index) => (
              <li key={row.rowId} className="flex items-center gap-2">
                <Input
                  value={row.skill}
                  onChange={(e) =>
                    updateSkillRow(row.rowId, { skill: e.target.value })
                  }
                  placeholder="Skill name (e.g. Python)"
                  aria-label={`Skill ${index + 1}`}
                  className="min-w-0 flex-1"
                />
                <Input
                  type="number"
                  step="0.1"
                  min="0.1"
                  max="5"
                  value={row.weight}
                  onChange={(e) =>
                    updateSkillRow(row.rowId, { weight: e.target.value })
                  }
                  aria-label={`Priority for ${row.skill.trim() || `skill ${index + 1}`}`}
                  className="w-24 shrink-0"
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
                  aria-label={`Remove skill ${row.skill.trim() || index + 1}`}
                  onClick={() => removeSkillRow(row.rowId)}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              </li>
            ))}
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
          Order is a sort key, not a filter. Sections with content still print
          if unchecked, inserted at their default relative position.
        </p>
        <div className="flex flex-wrap gap-3">
          {SECTION_KINDS.map((section) => (
            <label key={section} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={draft.sectionOrder.includes(section)}
                onCheckedChange={(v) => toggleSection(section, v === true)}
              />
              {SECTION_DISPLAY[section]}
            </label>
          ))}
        </div>
        {draft.sectionOrder.length > 0 && (
          <ol className="space-y-1.5 pt-1">
            {draft.sectionOrder.map((section, index) => (
              <li
                key={section}
                className="flex items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2.5 py-1.5 text-xs"
              >
                <div className="flex items-center gap-2">
                  <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-[10px] text-muted-foreground tabular-nums">
                    {index + 1}
                  </span>
                  <span className="font-medium">
                    {SECTION_DISPLAY[section]}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-7"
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
                    className="size-7"
                    disabled={index === draft.sectionOrder.length - 1}
                    aria-label={`Move ${SECTION_DISPLAY[section]} down`}
                    onClick={() => moveSection(index, 1)}
                  >
                    <ArrowDownIcon className="size-3.5" />
                  </Button>
                </div>
              </li>
            ))}
          </ol>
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

function buildSkillWeights(rows: SkillPriorityRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of rows) {
    const key = row.skill.trim();
    if (!key) continue;
    const n = Number(row.weight);
    out[key] = Number.isFinite(n) && n > 0 ? n : 1;
  }
  return out;
}
