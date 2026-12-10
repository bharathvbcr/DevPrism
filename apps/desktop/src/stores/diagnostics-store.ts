import { create } from "zustand";
import {
  type TypstDiagnostic,
  typstDiagnosticsRegistry,
} from "@/lib/typst-diagnostics";

export type DiagnosticSeverity = "error" | "warning" | "info";
export type DiagnosticSource = "latex" | "typst";

export interface CompileDiagnostic {
  id: string;
  rootId: string;
  /** Normalized project-relative path (forward slashes, no leading `./` or `/`). */
  file: string;
  /** 1-based line number, or null when unknown. */
  line: number | null;
  /** 1-based column number, or null when unknown. */
  column: number | null;
  severity: DiagnosticSeverity;
  message: string;
  source: DiagnosticSource;
  hints: string[];
}

export interface CompileDiagnosticInput {
  id?: string;
  file?: string | null;
  line?: number | null;
  column?: number | null;
  severity?: DiagnosticSeverity | string;
  message?: string | null;
  source: DiagnosticSource;
  hints?: unknown;
}

/**
 * Normalize a diagnostic file path to a project-relative POSIX path.
 * Strips backslashes, leading `./`, and leading `/`.
 */
export function normalizeDiagnosticPath(
  path: string | null | undefined,
  fallback = "",
): string {
  const raw =
    typeof path === "string" && path.trim().length > 0 ? path : fallback;
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
}

function normalizeSeverity(severity: unknown): DiagnosticSeverity {
  if (severity === "warning" || severity === "info" || severity === "error") {
    return severity;
  }
  return "error";
}

function normalizePositiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.trunc(value);
  return rounded >= 1 ? rounded : 1;
}

function normalizeHints(hints: unknown): string[] {
  if (!Array.isArray(hints)) return [];
  return hints.filter(
    (h): h is string => typeof h === "string" && h.trim().length > 0,
  );
}

function sanitizeDiagnostic(
  rootId: string,
  input: CompileDiagnosticInput,
  index: number,
  fallbackFile?: string,
): CompileDiagnostic {
  const file = normalizeDiagnosticPath(input.file, fallbackFile ?? rootId);
  const line = normalizePositiveInt(input.line);
  const column = normalizePositiveInt(input.column);
  const severity = normalizeSeverity(input.severity);
  const message =
    typeof input.message === "string" && input.message.trim().length > 0
      ? input.message.trim()
      : "Compilation error";
  const hints = normalizeHints(input.hints);
  const id =
    input.id ??
    `${input.source}:${rootId}:${file}:${line ?? 0}:${column ?? 0}:${index}`;

  return {
    id,
    rootId,
    file,
    line,
    column,
    severity,
    message,
    source: input.source,
    hints,
  };
}

function rebuildDerived(byRoot: Record<string, CompileDiagnostic[]>): {
  byFile: Record<string, CompileDiagnostic[]>;
  all: CompileDiagnostic[];
} {
  const byFile: Record<string, CompileDiagnostic[]> = {};
  const all: CompileDiagnostic[] = [];

  for (const diags of Object.values(byRoot)) {
    for (const d of diags) {
      all.push(d);
      const key = d.file;
      if (!byFile[key]) {
        byFile[key] = [d];
      } else {
        byFile[key].push(d);
      }
    }
  }

  return { byFile, all };
}

function syncTypstRegistry(byRoot: Record<string, CompileDiagnostic[]>): void {
  const entries = new Map<string, TypstDiagnostic[]>();
  for (const [rootId, diags] of Object.entries(byRoot)) {
    const typstDiags = diags.filter((d) => d.source === "typst");
    if (typstDiags.length === 0) continue;

    for (const d of typstDiags) {
      const key = d.file || normalizeDiagnosticPath(rootId);
      const bucket = entries.get(key);
      const mapped: TypstDiagnostic = {
        severity: d.severity === "warning" ? "warning" : "error",
        message: d.message,
        file: d.file || null,
        line: d.line,
        column: d.column,
        hints: d.hints,
      };
      if (bucket) {
        bucket.push(mapped);
      } else {
        entries.set(key, [mapped]);
      }
    }
  }
  typstDiagnosticsRegistry.syncFromStore(entries);
}

const REGISTRY_ROOT_PREFIX = "__typst_registry__:";

export interface DiagnosticsState {
  byRoot: Record<string, CompileDiagnostic[]>;
  byFile: Record<string, CompileDiagnostic[]>;
  all: CompileDiagnostic[];
  revision: number;

  setRootDiagnostics: (
    rootId: string,
    diagnostics: CompileDiagnosticInput[],
    fallbackFile?: string,
  ) => void;
  clearRoot: (rootId: string) => void;
  clearAll: () => void;
  getForFile: (filePath: string) => CompileDiagnostic[];
  getForRoot: (rootId: string) => CompileDiagnostic[];
}

export const useDiagnosticsStore = create<DiagnosticsState>((set, get) => ({
  byRoot: {},
  byFile: {},
  all: [],
  revision: 0,

  setRootDiagnostics: (rootId, diagnostics, fallbackFile) => {
    const normalized = diagnostics.map((d, idx) =>
      sanitizeDiagnostic(rootId, d, idx, fallbackFile),
    );
    set((state) => {
      const nextByRoot = { ...state.byRoot };
      if (normalized.length === 0) {
        delete nextByRoot[rootId];
      } else {
        nextByRoot[rootId] = normalized;
      }
      const { byFile, all } = rebuildDerived(nextByRoot);
      syncTypstRegistry(nextByRoot);
      return {
        byRoot: nextByRoot,
        byFile,
        all,
        revision: state.revision + 1,
      };
    });
  },

  clearRoot: (rootId) => {
    set((state) => {
      if (!(rootId in state.byRoot)) return state;
      const nextByRoot = { ...state.byRoot };
      delete nextByRoot[rootId];
      const { byFile, all } = rebuildDerived(nextByRoot);
      syncTypstRegistry(nextByRoot);
      return {
        byRoot: nextByRoot,
        byFile,
        all,
        revision: state.revision + 1,
      };
    });
  },

  clearAll: () => {
    set((state) => {
      syncTypstRegistry({});
      if (state.all.length === 0 && Object.keys(state.byRoot).length === 0) {
        return state;
      }
      return {
        byRoot: {},
        byFile: {},
        all: [],
        revision: state.revision + 1,
      };
    });
  },

  getForFile: (filePath) => {
    const key = normalizeDiagnosticPath(filePath);
    return get().byFile[key] ?? [];
  },

  getForRoot: (rootId) => {
    return get().byRoot[rootId] ?? [];
  },
}));

// Compatibility bridge: mirror direct calls to setTypstDiagnostics / clearTypstDiagnostics
// (used by legacy callers and stress tests) into useDiagnosticsStore.
function applyExternalRegistrySet(
  file: string,
  diags: TypstDiagnostic[],
): void {
  const rootKey = `${REGISTRY_ROOT_PREFIX}${normalizeDiagnosticPath(file)}`;
  const normalized = diags.map((d, idx) =>
    sanitizeDiagnostic(
      rootKey,
      {
        file: d?.file ?? file,
        line: d?.line ?? null,
        column: d?.column ?? null,
        severity: d?.severity ?? "error",
        message: d?.message ?? "",
        source: "typst",
        hints: d?.hints,
      },
      idx,
      file,
    ),
  );
  useDiagnosticsStore.setState((state) => {
    const nextByRoot = { ...state.byRoot };
    if (normalized.length === 0) {
      delete nextByRoot[rootKey];
    } else {
      nextByRoot[rootKey] = normalized;
    }
    const { byFile, all } = rebuildDerived(nextByRoot);
    return {
      byRoot: nextByRoot,
      byFile,
      all,
      revision: state.revision + 1,
    };
  });
}

function applyExternalRegistryClear(file?: string): void {
  useDiagnosticsStore.setState((state) => {
    if (!file) {
      if (state.all.length === 0 && Object.keys(state.byRoot).length === 0) {
        return state;
      }
      return {
        byRoot: {},
        byFile: {},
        all: [],
        revision: state.revision + 1,
      };
    }

    const normFile = normalizeDiagnosticPath(file);
    const rootKey = `${REGISTRY_ROOT_PREFIX}${normFile}`;
    const nextByRoot: Record<string, CompileDiagnostic[]> = {};
    let changed = false;

    for (const [key, list] of Object.entries(state.byRoot)) {
      if (key === rootKey || key === normFile) {
        changed = true;
        continue;
      }
      const filtered = list.filter(
        (d) => !(d.source === "typst" && d.file === normFile),
      );
      if (filtered.length !== list.length) changed = true;
      if (filtered.length > 0) {
        nextByRoot[key] = filtered;
      }
    }

    if (!changed) return state;
    const { byFile, all } = rebuildDerived(nextByRoot);
    return {
      byRoot: nextByRoot,
      byFile,
      all,
      revision: state.revision + 1,
    };
  });
}

// Hydrate any entries added to typstDiagnosticsRegistry before this module loaded.
for (const [file, diags] of typstDiagnosticsRegistry.getEntries()) {
  applyExternalRegistrySet(file, diags);
}

typstDiagnosticsRegistry.onExternalChange((event) => {
  if (event.type === "set") {
    applyExternalRegistrySet(event.file, event.diags);
  } else {
    applyExternalRegistryClear(event.file);
  }
});
