import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/plugin-fs", () => ({
  writeTextFile: vi.fn(async () => {}),
  readTextFile: vi.fn(async () => ""),
  readDir: vi.fn(async () => []),
  exists: vi.fn(async () => true),
  stat: vi.fn(async () => ({ size: 10 })),
}));

vi.mock("@/lib/mupdf/pdf-doc-cache", () => ({
  clearDocCache: vi.fn(async () => {}),
}));

vi.mock("@/lib/mupdf/mupdf-client", () => ({
  resetMupdfClient: vi.fn(),
}));

import { runCompile } from "@/lib/compile-orchestrator";
import { getAllTypstDiagnostics } from "@/lib/typst-diagnostics";
import { useDiagnosticsStore } from "@/stores/diagnostics-store";
import {
  clearPdfBytesCache,
  getPdfBytes,
  useDocumentStore,
} from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";

describe("Unified compile diagnostics flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearPdfBytesCache();
    useDiagnosticsStore.getState().clearAll();
    useSettingsStore.setState({
      compilerBackend: "tectonic",
      compileRootByProject: {},
    });
  });

  it("parses multi-file LaTeX compile errors into useDiagnosticsStore without line 1 fallback", async () => {
    useDocumentStore.setState({
      projectRoot: "/proj",
      activeFileId: "main.tex",
      files: [
        {
          id: "main.tex",
          name: "main.tex",
          relativePath: "main.tex",
          absolutePath: "/proj/main.tex",
          type: "tex",
          isDirty: false,
          content:
            "\\documentclass{article}\n\\begin{document}\n\\input{chapters/intro}\n\\end{document}",
        },
        {
          id: "chapters/intro.tex",
          name: "intro.tex",
          relativePath: "chapters/intro.tex",
          absolutePath: "/proj/chapters/intro.tex",
          type: "tex",
          isDirty: false,
          content: "Line 1\nLine 2\n\\badcmd\nLine 4",
        },
      ],
      isCompiling: false,
      compileError: null,
      compileErrorCache: new Map(),
      lastCompiledGenerations: new Map(),
      contentGeneration: 1,
    });

    invokeMock.mockRejectedValueOnce(
      "Compilation failed (tectonic)\n\n! Undefined control sequence.\n./chapters/intro.tex:3: \\badcmd\n! Missing $ inserted.\n./main.tex:4: \\end{document}",
    );

    await runCompile({ force: true, reason: "manual" });

    const diags = useDiagnosticsStore.getState().getForRoot("main.tex");
    expect(diags).toHaveLength(2);
    expect(diags[0]).toMatchObject({
      file: "chapters/intro.tex",
      line: 3,
      severity: "error",
      source: "latex",
    });
    expect(diags[1]).toMatchObject({
      file: "main.tex",
      line: 4,
      severity: "error",
      source: "latex",
    });
  });

  it("populates structured Typst errors and hints on failure and retains warnings on success", async () => {
    useDocumentStore.setState({
      projectRoot: "/proj",
      activeFileId: "main.typ",
      files: [
        {
          id: "main.typ",
          name: "main.typ",
          relativePath: "main.typ",
          absolutePath: "/proj/main.typ",
          type: "typst",
          isDirty: false,
          content: "= Title\n#let x = (1\n",
        },
      ],
      isCompiling: false,
      compileError: null,
      compileErrorCache: new Map(),
      lastCompiledGenerations: new Map(),
      contentGeneration: 1,
    });

    // 1. Failing Typst build with error + hint
    invokeMock.mockResolvedValueOnce({
      success: false,
      page_count: 0,
      duration_ms: 4,
      pdf_bytes: null,
      errors: [
        {
          severity: "error",
          message: "unclosed delimiter",
          file: "main.typ",
          line: 2,
          column: 10,
          hints: ["add closing `)`"],
        },
      ],
      warnings: [],
    });

    await runCompile({ force: true, reason: "manual" });

    let diags = useDiagnosticsStore.getState().getForRoot("main.typ");
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({
      file: "main.typ",
      line: 2,
      column: 10,
      severity: "error",
      message: "unclosed delimiter",
      hints: ["add closing `)`"],
      source: "typst",
    });
    expect(getAllTypstDiagnostics()).toHaveLength(1);

    // 2. Typst build succeeds with warnings: PDF updates AND warnings remain
    invokeMock.mockResolvedValueOnce({
      success: true,
      page_count: 1,
      duration_ms: 3,
      pdf_bytes: [0x25, 0x50, 0x44, 0x46],
      errors: [],
      warnings: [
        {
          severity: "warning",
          message: "unused binding `x`",
          file: "main.typ",
          line: 2,
          column: 6,
          hints: ["prefix with `_`"],
        },
      ],
    });

    await runCompile({ force: true, reason: "manual" });

    expect(getPdfBytes("main.typ")).not.toBeNull();
    diags = useDiagnosticsStore.getState().getForRoot("main.typ");
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({
      severity: "warning",
      message: "unused binding `x`",
      line: 2,
      column: 6,
    });

    // 3. Clean Typst build clears root diagnostics without clearing another root
    useDiagnosticsStore.getState().setRootDiagnostics("other.tex", [
      {
        file: "other.tex",
        line: 5,
        column: null,
        severity: "error",
        message: "Other root error",
        source: "latex",
      },
    ]);

    invokeMock.mockResolvedValueOnce({
      success: true,
      page_count: 1,
      duration_ms: 2,
      pdf_bytes: [0x25, 0x50, 0x44, 0x46],
      errors: [],
      warnings: [],
    });

    await runCompile({ force: true, reason: "manual" });

    expect(useDiagnosticsStore.getState().getForRoot("main.typ")).toHaveLength(
      0,
    );
    expect(useDiagnosticsStore.getState().getForRoot("other.tex")).toHaveLength(
      1,
    );

    // 4. Closing project clears all diagnostics
    useDocumentStore.getState().closeProject();
    expect(useDiagnosticsStore.getState().all).toHaveLength(0);
    expect(getAllTypstDiagnostics()).toHaveLength(0);
  });
});
