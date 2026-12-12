import { describe, expect, it } from "vitest";
import {
  type TypstCompileResult,
  typstPdfBytes,
} from "@/lib/resume-synthesis/typst-compile";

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
