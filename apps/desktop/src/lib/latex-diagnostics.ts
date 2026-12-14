export type LatexDiagnosticSeverity = "error" | "warning" | "bad_box";

export interface LatexDiagnostic {
  severity: LatexDiagnosticSeverity;
  message: string;
  file: string | null;
  line: number | null;
}

type DiagnosticsListener = (file: string) => void;

class LatexDiagnosticsRegistry {
  private store = new Map<string, LatexDiagnostic[]>();
  private listeners = new Set<DiagnosticsListener>();
  private rawLogAvailable = false;

  public set(file: string, diags: LatexDiagnostic[]): void {
    const normalized = this.normalize(file);
    this.store.set(normalized, diags);
    this.notify(normalized);
  }

  public setBuildDiagnostics(
    defaultFile: string,
    diags: LatexDiagnostic[],
    hasRawLog = false,
  ): void {
    this.store.clear();
    this.rawLogAvailable = hasRawLog;
    const byFile = new Map<string, LatexDiagnostic[]>();
    for (const diag of diags) {
      const key = this.normalize(diag.file || defaultFile);
      const list = byFile.get(key);
      if (list) {
        list.push(diag);
      } else {
        byFile.set(key, [diag]);
      }
    }
    for (const [file, items] of byFile) {
      this.store.set(file, items);
    }
    this.notify("*");
  }

  public get(file: string): LatexDiagnostic[] {
    return this.store.get(this.normalize(file)) ?? [];
  }

  public getAll(): LatexDiagnostic[] {
    const all: LatexDiagnostic[] = [];
    for (const diags of this.store.values()) {
      all.push(...diags);
    }
    return all;
  }

  public hasRawLog(): boolean {
    return this.rawLogAvailable;
  }

  public clear(file?: string): void {
    if (file) {
      const normalized = this.normalize(file);
      this.store.delete(normalized);
      this.notify(normalized);
    } else {
      this.store.clear();
      this.rawLogAvailable = false;
      this.notify("*");
    }
  }

  public subscribe(listener: DiagnosticsListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private normalize(file: string): string {
    return file
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/^\/+/, "");
  }

  private notify(file: string): void {
    for (const listener of this.listeners) listener(file);
  }
}

export const latexDiagnosticsRegistry = new LatexDiagnosticsRegistry();
export const setLatexDiagnostics = (file: string, diags: LatexDiagnostic[]) =>
  latexDiagnosticsRegistry.set(file, diags);
export const setLatexBuildDiagnostics = (
  defaultFile: string,
  diags: LatexDiagnostic[],
  hasRawLog = false,
) =>
  latexDiagnosticsRegistry.setBuildDiagnostics(defaultFile, diags, hasRawLog);
export const getLatexDiagnostics = (file: string) =>
  latexDiagnosticsRegistry.get(file);
export const getAllLatexDiagnostics = () => latexDiagnosticsRegistry.getAll();
export const clearLatexDiagnostics = (file?: string) =>
  latexDiagnosticsRegistry.clear(file);
export const hasLatexRawLog = () => latexDiagnosticsRegistry.hasRawLog();
