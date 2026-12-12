import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invoke(...a),
}));

import {
  decodeTypstCompileFrame,
  typstCompile,
  typstPdfBytes,
} from "@/lib/resume-synthesis/typst-compile";
import type { TypstCompileErrorResponse } from "@/lib/typst-diagnostics";

function buildFrame(meta: unknown, pdfBytes: Uint8Array): ArrayBuffer {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const buffer = new ArrayBuffer(
    4 + metaBytes.byteLength + pdfBytes.byteLength,
  );
  const view = new DataView(buffer);
  view.setUint32(0, metaBytes.byteLength, true);
  new Uint8Array(buffer, 4, metaBytes.byteLength).set(metaBytes);
  new Uint8Array(buffer, 4 + metaBytes.byteLength).set(pdfBytes);
  return buffer;
}

beforeEach(() => {
  invoke.mockReset();
});

describe("typstCompile framed binary IPC", () => {
  it("decodes metadata and creates a zero-copy Uint8Array view without Uint8Array.from", async () => {
    const pdf = new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
    ]);
    const frame = buildFrame(
      {
        page_count: 2,
        duration_ms: 14,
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
      },
      pdf,
    );
    invoke.mockResolvedValueOnce(frame);

    const fromSpy = vi.spyOn(Uint8Array, "from");
    try {
      const result = await typstCompile("= Hello");
      expect(invoke).toHaveBeenCalledWith("career_typst_compile", {
        source: "= Hello",
      });
      expect(result.success).toBe(true);
      expect(result.page_count).toBe(2);
      expect(result.duration_ms).toBe(14);
      expect(result.errors).toEqual([]);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]?.message).toBe("font fallback");

      const bytes = typstPdfBytes(result);
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes?.buffer).toBe(frame);
      expect(Array.from(bytes ?? [])).toEqual(Array.from(pdf));
      expect(fromSpy).not.toHaveBeenCalled();
    } finally {
      fromSpy.mockRestore();
    }
  });

  it("maps rejected TypstCompileErrorResponse into a failed TypstCompileResult", async () => {
    const errPayload: TypstCompileErrorResponse = {
      message: "resume.typ:4: unclosed delimiter",
      errors: [
        {
          severity: "error",
          message: "unclosed delimiter",
          file: "resume.typ",
          line: 4,
          column: 2,
          hints: ["add a closing `)`"],
        },
      ],
      warnings: [],
      duration_ms: 5,
    };
    invoke.mockRejectedValueOnce(errPayload);

    const result = await typstCompile("#strong(");
    expect(result).toEqual({
      success: false,
      page_count: 0,
      errors: errPayload.errors,
      warnings: [],
      duration_ms: 5,
      pdf_bytes: null,
    });
    expect(typstPdfBytes(result)).toBeNull();
  });

  it("rethrows unexpected non-TypstCompileErrorResponse rejections", async () => {
    invoke.mockRejectedValueOnce(new Error("IPC channel closed"));
    await expect(typstCompile("= Hello")).rejects.toThrow("IPC channel closed");
  });
});

describe("decodeTypstCompileFrame bounds validation", () => {
  it("fails cleanly when frame is shorter than the 4-byte length header", () => {
    expect(() => decodeTypstCompileFrame(new ArrayBuffer(3))).toThrow(
      /at least 4 header bytes/i,
    );
  });

  it("fails cleanly when metadata length exceeds remaining payload bytes", () => {
    const buffer = new ArrayBuffer(8);
    new DataView(buffer).setUint32(0, 100, true);
    expect(() => decodeTypstCompileFrame(buffer)).toThrow(
      /metadata length 100 exceeds payload size 4/i,
    );
  });

  it("fails cleanly on invalid JSON in the metadata header", () => {
    const invalid = new TextEncoder().encode("{not-json");
    const buffer = new ArrayBuffer(4 + invalid.byteLength);
    new DataView(buffer).setUint32(0, invalid.byteLength, true);
    new Uint8Array(buffer, 4).set(invalid);
    expect(() => decodeTypstCompileFrame(buffer)).toThrow(
      /invalid metadata header/i,
    );
  });

  it("fails cleanly when required metadata fields are missing", () => {
    const frame = buildFrame({ page_count: 1 }, new Uint8Array([0x25]));
    expect(() => decodeTypstCompileFrame(frame)).toThrow(
      /missing required fields/i,
    );
  });
});
