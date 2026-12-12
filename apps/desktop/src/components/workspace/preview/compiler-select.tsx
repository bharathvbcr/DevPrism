import { useCallback, useEffect, useState } from "react";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { detectTexlive, type TexliveStatus } from "@/lib/latex-compiler";
import { useSettingsStore, type TexEngine } from "@/stores/settings-store";

const TECTONIC = "tectonic";
const AUTO_YEAR = "auto";

const ENGINES: { value: TexEngine; label: string }[] = [
  { value: "pdflatex", label: "pdfLaTeX" },
  { value: "xelatex", label: "XeLaTeX" },
  { value: "lualatex", label: "LuaLaTeX" },
];

/** Years offered in the TeX Live picker: everything installed, plus a pinned
 *  year that has since been removed (so the user can see why it fails). */
export function texliveYearOptions(
  status: TexliveStatus | null,
  pinnedYear: number | null,
): number[] {
  const years = new Set(status?.installs.map((i) => i.year) ?? []);
  if (pinnedYear !== null) years.add(pinnedYear);
  return [...years].sort((a, b) => b - a);
}

/**
 * Compiler picker for the PDF toolbar, modelled on Overleaf's
 * compiler and TeX Live version settings.
 */
export function CompilerSelect({
  fullWidth = false,
}: {
  fullWidth?: boolean;
} = {}) {
  const compilerBackend = useSettingsStore((s) => s.compilerBackend);
  const texEngine = useSettingsStore((s) => s.texEngine);
  const texliveYear = useSettingsStore((s) => s.texliveYear);
  const setCompilerBackend = useSettingsStore((s) => s.setCompilerBackend);
  const setTexEngine = useSettingsStore((s) => s.setTexEngine);
  const setTexliveYear = useSettingsStore((s) => s.setTexliveYear);

  const [status, setStatus] = useState<TexliveStatus | null>(null);
  const isTexlive = compilerBackend === "texlive";

  const refreshStatus = useCallback(() => {
    detectTexlive()
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  // Re-probe whenever TeX Live becomes the backend, so a fresh install
  // shows up without a restart.
  useEffect(() => {
    if (isTexlive) refreshStatus();
  }, [isTexlive, refreshStatus]);

  const handleCompilerChange = (value: string) => {
    if (value === TECTONIC) {
      setCompilerBackend("tectonic");
    } else if (
      value === "pdflatex" ||
      value === "xelatex" ||
      value === "lualatex"
    ) {
      setCompilerBackend("texlive");
      setTexEngine(value);
    }
  };

  const years = texliveYearOptions(status, texliveYear);
  const activeYear = texliveYear ?? status?.year ?? null;
  const notFound =
    status !== null && !status.available && status.installs.length === 0;
  // A picker is useful when more than one year is installed, or the only
  // year-versioned install differs from the system default.
  const canPickYear =
    years.length > 1 || (years.length === 1 && years[0] !== status?.year);

  return (
    <div
      className={fullWidth ? "flex flex-col gap-2" : "flex items-center gap-1"}
    >
      <Select
        value={isTexlive ? texEngine : TECTONIC}
        onValueChange={handleCompilerChange}
      >
        <SelectTrigger
          size="sm"
          aria-label="Compiler engine"
          className={
            fullWidth
              ? "h-8! w-full border border-border bg-muted/40 text-xs shadow-none hover:bg-accent"
              : "h-7! @[44rem]/pv:w-[8rem] w-[6.25rem] border-0 bg-muted/40 text-xs shadow-none hover:bg-accent"
          }
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectLabel>TeX Live</SelectLabel>
            {ENGINES.map((e) => (
              <SelectItem key={e.value} value={e.value} className="text-xs">
                {e.label}
              </SelectItem>
            ))}
          </SelectGroup>
          <SelectSeparator />
          <SelectItem value={TECTONIC} className="text-xs">
            Tectonic
          </SelectItem>
        </SelectContent>
      </Select>

      {isTexlive && notFound && (
        <span className="px-1 text-destructive text-xs">
          TeX Live not found
        </span>
      )}

      {isTexlive && !notFound && canPickYear && (
        <Select
          value={texliveYear === null ? AUTO_YEAR : String(texliveYear)}
          onValueChange={(v) =>
            setTexliveYear(v === AUTO_YEAR ? null : Number(v))
          }
          onOpenChange={(open) => open && refreshStatus()}
        >
          <SelectTrigger
            size="sm"
            aria-label="TeX Live version"
            className={
              fullWidth
                ? "h-8! w-full border border-border bg-muted/40 text-xs shadow-none hover:bg-accent"
                : "h-7! w-auto border-0 bg-muted/40 text-xs shadow-none hover:bg-accent"
            }
            title={status?.version ?? undefined}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={AUTO_YEAR} className="text-xs">
              {status?.year
                ? `TeX Live ${status.year} (default)`
                : "System default"}
            </SelectItem>
            {years.map((y) => (
              <SelectItem key={y} value={String(y)} className="text-xs">
                TeX Live {y}
                {status && !status.installs.some((i) => i.year === y)
                  ? " (not installed)"
                  : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}

      {isTexlive && !notFound && !canPickYear && activeYear && (
        <span
          className={
            fullWidth
              ? "whitespace-nowrap px-1 text-muted-foreground text-xs"
              : "@[38rem]/pv:inline hidden whitespace-nowrap px-1 text-muted-foreground text-xs"
          }
          title={status?.version ?? undefined}
        >
          TeX Live {activeYear}
        </span>
      )}
    </div>
  );
}
