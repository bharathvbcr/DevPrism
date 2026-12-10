import { beforeEach, describe, expect, it } from "vitest";
import {
  clearTypstDiagnostics,
  getAllTypstDiagnostics,
  getTypstDiagnostics,
  setTypstDiagnostics,
} from "@/lib/typst-diagnostics";
import {
  normalizeDiagnosticPath,
  useDiagnosticsStore,
} from "@/stores/diagnostics-store";

describe("useDiagnosticsStore", () => {
  beforeEach(() => {
    useDiagnosticsStore.getState().clearAll();
  });

  it("normalizes POSIX, Windows, leading-dot, and leading-slash paths", () => {
    expect(normalizeDiagnosticPath("./chapters\\intro.tex")).toBe(
      "chapters/intro.tex",
    );
    expect(normalizeDiagnosticPath("/main.typ")).toBe("main.typ");
    expect(normalizeDiagnosticPath(null, "./fallback.tex")).toBe(
      "fallback.tex",
    );
    expect(normalizeDiagnosticPath("   ", "main.tex")).toBe("main.tex");
  });

  it("stores diagnostics keyed by root and normalized file path and isolates clearRoot", () => {
    const store = useDiagnosticsStore.getState();
    store.setRootDiagnostics("main.tex", [
      {
        file: "./chapters/ch1.tex",
        line: 14,
        column: null,
        severity: "error",
        message: "Undefined control sequence",
        source: "latex",
      },
    ]);
    store.setRootDiagnostics("resume.typ", [
      {
        file: "/resume.typ",
        line: 5,
        column: 3,
        severity: "warning",
        message: "Unused variable",
        source: "typst",
        hints: ["remove `x`"],
      },
    ]);

    expect(useDiagnosticsStore.getState().all).toHaveLength(2);
    expect(
      useDiagnosticsStore.getState().getForFile("chapters/ch1.tex"),
    ).toHaveLength(1);
    expect(
      useDiagnosticsStore.getState().getForFile("resume.typ"),
    ).toHaveLength(1);

    // Clearing main.tex must leave resume.typ diagnostics intact
    useDiagnosticsStore.getState().clearRoot("main.tex");
    expect(useDiagnosticsStore.getState().all).toHaveLength(1);
    expect(
      useDiagnosticsStore.getState().getForFile("chapters/ch1.tex"),
    ).toHaveLength(0);
    expect(
      useDiagnosticsStore.getState().getForRoot("resume.typ"),
    ).toHaveLength(1);
  });

  it("defensively sanitizes missing files, invalid line/column, empty messages, and corrupt hints", () => {
    useDiagnosticsStore.getState().setRootDiagnostics(
      "main.tex",
      [
        {
          file: null,
          line: Number.NaN,
          column: -5,
          severity: "unknown" as "error",
          message: "   ",
          source: "latex",
          hints: undefined,
        },
      ],
      "main.tex",
    );

    const [diag] = useDiagnosticsStore.getState().all;
    expect(diag).toBeDefined();
    expect(diag.file).toBe("main.tex");
    expect(diag.line).toBeNull();
    expect(diag.column).toBe(1);
    expect(diag.severity).toBe("error");
    expect(diag.message).toBe("Compilation error");
    expect(diag.hints).toEqual([]);
  });

  it("synchronizes bidirectionally with typstDiagnosticsRegistry", () => {
    // Store -> Registry
    useDiagnosticsStore.getState().setRootDiagnostics("main.typ", [
      {
        file: "sections/edu.typ",
        line: 8,
        column: 2,
        severity: "error",
        message: "unclosed delimiter",
        source: "typst",
        hints: ["add closing `)`"],
      },
    ]);

    expect(getAllTypstDiagnostics()).toHaveLength(1);
    expect(getTypstDiagnostics("sections/edu.typ")[0]?.message).toBe(
      "unclosed delimiter",
    );

    // Registry -> Store (legacy / stress-test path)
    clearTypstDiagnostics();
    expect(useDiagnosticsStore.getState().all).toHaveLength(0);

    setTypstDiagnostics("legacy.typ", [
      {
        severity: "warning",
        message: "deprecated syntax",
        file: "legacy.typ",
        line: 3,
        column: 1,
        hints: [],
      },
    ]);
    expect(useDiagnosticsStore.getState().all).toHaveLength(1);
    expect(
      useDiagnosticsStore.getState().getForFile("legacy.typ")[0]?.message,
    ).toBe("deprecated syntax");
  });
});
