import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invoke(...a),
}));

import {
  type TypstCompileResult,
  typstCompile,
  typstPdfBytes,
} from "@/lib/resume-synthesis/typst-compile";

beforeEach(() => {
  invoke.mockReset();
});

describe("typstCompile", () => {
  it("receives raw ArrayBuffer, wraps it zero-copy in Uint8Array, and fetches keyed build report", async () => {
    const rawBuffer = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]).buffer;
    invoke.mockResolvedValueOnce(rawBuffer).mockResolvedValueOnce({
      page_count: 2,
      duration_ms: 7,
      warnings: [
        {
          severity: "warning",
          message: "font fallback",
          file: "resume.typ",
          line: 3,
          column: 1,
          hints: [],
        },
      ],
    });

    const result = await typstCompile("= Resume");

    expect(invoke).toHaveBeenCalledTimes(2);
    const [compileCmd, compileArgs] = invoke.mock.calls[0] as [
      string,
      { source: string; compileId: string },
    ];
    expect(compileCmd).toBe("career_typst_compile");
    expect(compileArgs.source).toBe("= Resume");
    expect(typeof compileArgs.compileId).toBe("string");
    expect(compileArgs.compileId.length).toBeGreaterThan(0);

    expect(invoke.mock.calls[1]).toEqual([
      "career_typst_build_report",
      { compileId: compileArgs.compileId },
    ]);

    expect(result.success).toBe(true);
    expect(result.page_count).toBe(2);
    expect(result.duration_ms).toBe(7);
    expect(result.warnings).toHaveLength(1);
    expect(result.errors).toEqual([]);
    expect(result.pdf_bytes).toBeInstanceOf(Uint8Array);
    expect((result.pdf_bytes as Uint8Array).buffer).toBe(rawBuffer);

    const bytes = typstPdfBytes(result);
    expect(bytes).toBe(result.pdf_bytes);
  });

  it("handles missing or failing build report without failing a successful PDF compile", async () => {
    const rawBuffer = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]).buffer;
    invoke
      .mockResolvedValueOnce(rawBuffer)
      .mockRejectedValueOnce(new Error("report evicted"));

    const result = await typstCompile("= Resume");

    expect(result.success).toBe(true);
    expect(result.page_count).toBe(0);
    expect(result.warnings).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(typstPdfBytes(result)?.buffer).toBe(rawBuffer);
  });

  it("maps structured TypstCompileErrorResponse rejections to a failed TypstCompileResult", async () => {
    invoke.mockRejectedValueOnce({
      message: "main.typ:2: unclosed delimiter",
      duration_ms: 3,
      errors: [
        {
          severity: "error",
          message: "unclosed delimiter",
          file: "main.typ",
          line: 2,
          column: 1,
          hints: [],
        },
      ],
      warnings: [],
    });

    const result = await typstCompile("#strong(");

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.page_count).toBe(0);
    expect(result.duration_ms).toBe(3);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].message).toBe("unclosed delimiter");
    expect(result.pdf_bytes).toBeNull();
    expect(typstPdfBytes(result)).toBeNull();
  });

  it("generates distinct compileId values across concurrent calls", async () => {
    const buf1 = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x31]).buffer;
    const buf2 = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x32]).buffer;

    invoke.mockImplementation((cmd: string, args: { compileId?: string }) => {
      if (cmd === "career_typst_compile") {
        return Promise.resolve(
          args.compileId && invoke.mock.calls.length === 1 ? buf1 : buf2,
        );
      }
      return Promise.resolve({ page_count: 1, duration_ms: 1, warnings: [] });
    });

    await Promise.all([typstCompile("= One"), typstCompile("= Two")]);

    const compileIds = invoke.mock.calls
      .filter(([cmd]) => cmd === "career_typst_compile")
      .map(([, args]) => (args as { compileId: string }).compileId);
    expect(compileIds).toHaveLength(2);
    expect(compileIds[0]).not.toBe(compileIds[1]);
  });
});

function makeResult(
  pdf_bytes: TypstCompileResult["pdf_bytes"],
): TypstCompileResult {
  return {
    success: true,
    page_count: 1,
    errors: [],
    warnings: [],
    duration_ms: 1,
    pdf_bytes,
  };
}

describe("typstPdfBytes", () => {
  it("decodes a Base64-encoded %PDF- string into a Uint8Array", () => {
    const raw = new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
    ]);
    const base64 = btoa(String.fromCharCode(...raw));

    const decoded = typstPdfBytes(makeResult(base64));
    expect(decoded).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded ?? [])).toEqual(Array.from(raw));
    expect(new TextDecoder().decode(decoded ?? new Uint8Array())).toBe(
      "%PDF-1.7",
    );
  });

  it("decodes binary bytes above 0x7f without UTF-8 corruption", () => {
    const raw = new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0x80, 0xff,
    ]);
    const base64 = btoa(String.fromCharCode(...raw));

    const decoded = typstPdfBytes(makeResult(base64));
    expect(Array.from(decoded ?? [])).toEqual(Array.from(raw));
  });

  it("returns null for empty Base64 string, null, or undefined", () => {
    expect(typstPdfBytes(makeResult(""))).toBeNull();
    expect(typstPdfBytes(makeResult(null))).toBeNull();
    expect(typstPdfBytes(makeResult(undefined))).toBeNull();
  });

  it("accepts Uint8Array and number[] test fixtures", () => {
    const u8 = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    expect(typstPdfBytes(makeResult(u8))).toBe(u8);
    expect(typstPdfBytes(makeResult(new Uint8Array()))).toBeNull();

    const arr = typstPdfBytes(makeResult([0x25, 0x50, 0x44, 0x46, 0x2d]));
    expect(arr).toBeInstanceOf(Uint8Array);
    expect(Array.from(arr ?? [])).toEqual([0x25, 0x50, 0x44, 0x46, 0x2d]);
    expect(typstPdfBytes(makeResult([]))).toBeNull();
  });
});
