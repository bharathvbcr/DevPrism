import { describe, it, expect, vi, beforeEach } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

import {
  parseCompileErrors,
  formatCompileErrorsForPrompt,
  getLatexBuildReport,
  getLatexRawLog,
} from "@/lib/latex-compiler";
describe("parseCompileErrors", () => {
  it("extracts line numbers from LaTeX log chunks", () => {
    const errs = parseCompileErrors(
      "! Undefined control sequence.\nl.42 \\foo",
      "main.tex",
    );
    expect(errs[0]?.line).toBe(42);
    expect(errs[0]?.file).toBe("main.tex");
    expect(errs[0]?.message).toContain("Undefined control sequence");
  });

  it("formats structured handoff prompts", () => {
    const prompt = formatCompileErrorsForPrompt(
      [{ message: "Undefined control sequence", file: "main.tex", line: 42 }],
      "main.tex",
    );
    expect(prompt).toContain("[Compilation errors in main.tex]");
    expect(prompt).toContain("- main.tex:42 — Undefined control sequence");
    expect(prompt).toContain("Fix these LaTeX compilation errors");
  });
});

describe("getLatexBuildReport", () => {
  // `mockClear`, not `mockReset`: resetting the implementation makes vitest
  // report a mocked rejection as unhandled even when the code under test awaits
  // it inside a try/catch. Every test below sets its own implementation.
  beforeEach(() => invoke.mockClear());

  it("maps the Rust snake_case payload onto the client shape", async () => {
    invoke.mockResolvedValue({
      engine: "Tectonic (XeTeX)",
      requested_engine: "pdflatex",
      pages: 4,
      fidelity: [
        { code: "engine-substituted", message: "typeset with XeTeX" },
        { code: "microtype-expansion-unavailable", message: "no expansion" },
      ],
      diagnostics: [
        {
          severity: "warning",
          file: "main.tex",
          line: 37,
          message: "Citation `smith2024' on page 2 undefined on input line 37.",
        },
        {
          severity: "bad_box",
          file: "sections/methods.tex",
          line: 44,
          message:
            "Overfull \\hbox (14.2pt too wide) in paragraph at lines 44--45",
        },
      ],
      has_raw_log: true,
    });

    const report = await getLatexBuildReport("/p");

    expect(invoke).toHaveBeenCalledWith("latex_build_report", {
      projectDir: "/p",
    });
    expect(report).toEqual({
      engine: "Tectonic (XeTeX)",
      requestedEngine: "pdflatex",
      pages: 4,
      fidelity: [
        { code: "engine-substituted", message: "typeset with XeTeX" },
        { code: "microtype-expansion-unavailable", message: "no expansion" },
      ],
      diagnostics: [
        {
          severity: "warning",
          file: "main.tex",
          line: 37,
          message: "Citation `smith2024' on page 2 undefined on input line 37.",
        },
        {
          severity: "bad_box",
          file: "sections/methods.tex",
          line: 44,
          message:
            "Overfull \\hbox (14.2pt too wide) in paragraph at lines 44--45",
        },
      ],
      hasRawLog: true,
    });
  });

  it("returns null when the project has never been compiled", async () => {
    invoke.mockResolvedValue(null);
    expect(await getLatexBuildReport("/p")).toBeNull();
  });

  it("never lets a diagnostics failure break a successful compile", async () => {
    // Only the command under test fails. The failure path logs, and the logger
    // forwards warnings through `invoke("js_log")` — failing every command
    // would break the logger rather than exercise this guarantee.
    invoke.mockImplementation((cmd: string) =>
      cmd === "latex_build_report"
        ? Promise.reject(new Error("command not found"))
        : Promise.resolve(undefined),
    );
    expect(await getLatexBuildReport("/p")).toBeNull();
  });

  it("tolerates a payload with no fidelity or diagnostics arrays", async () => {
    invoke.mockResolvedValue({
      engine: "TeX Live pdfLaTeX",
      requested_engine: null,
      pages: 3,
    });
    const report = await getLatexBuildReport("/p");
    expect(report?.fidelity).toEqual([]);
    expect(report?.diagnostics).toEqual([]);
    expect(report?.hasRawLog).toBe(false);
    expect(report?.requestedEngine).toBeNull();
  });
});

describe("getLatexRawLog", () => {
  beforeEach(() => invoke.mockClear());

  it("invokes latex_raw_log with projectDir and returns log text", async () => {
    invoke.mockResolvedValue(
      "This is XeTeX\nLaTeX Warning: Citation undefined",
    );
    const logText = await getLatexRawLog("/p");
    expect(invoke).toHaveBeenCalledWith("latex_raw_log", { projectDir: "/p" });
    expect(logText).toContain("LaTeX Warning");
  });

  it("returns null when latex_raw_log fails", async () => {
    invoke.mockImplementation((cmd: string) =>
      cmd === "latex_raw_log"
        ? Promise.reject(new Error("read failed"))
        : Promise.resolve(undefined),
    );
    expect(await getLatexRawLog("/p")).toBeNull();
  });
});
