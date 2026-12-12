import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTRAST_PAIRS,
  DARK_TOKENS,
  generateThemeCssBlocks,
  LIGHT_TOKENS,
  THEME_CSS_END_MARKER,
  THEME_CSS_START_MARKER,
  type TokenMap,
} from "@/styles/tokens";

interface LinearRgb {
  r: number;
  g: number;
  b: number;
  a: number;
}

/**
 * Parses a CSS `oklch(L C H [/ alpha])` color string and converts it to
 * linear sRGB using the CSS Color 4 / Björn Ottosson OKLab matrices.
 */
function parseOklchToLinearRgb(value: string): LinearRgb {
  const match = value
    .trim()
    .match(
      /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+)(%?))?\s*\)$/,
    );
  if (!match) {
    throw new Error(`Expected oklch(...) color string, got: "${value}"`);
  }

  let L = Number(match[1]);
  if (match[2] === "%") L /= 100;
  const C = Number(match[3]);
  const Hdeg = Number(match[4]);
  let a = 1;
  if (match[5] !== undefined) {
    a = Number(match[5]);
    if (match[6] === "%") a /= 100;
  }

  const hRad = (Hdeg * Math.PI) / 180;
  const okA = C * Math.cos(hRad);
  const okB = C * Math.sin(hRad);

  const l_ = L + 0.3963377774 * okA + 0.2158037573 * okB;
  const m_ = L - 0.1055613458 * okA - 0.0638541728 * okB;
  const s_ = L - 0.0894841775 * okA - 1.291485548 * okB;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const b = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return {
    r: Math.min(1, Math.max(0, r)),
    g: Math.min(1, Math.max(0, g)),
    b: Math.min(1, Math.max(0, b)),
    a,
  };
}

function relativeLuminance(rgb: LinearRgb): number {
  return 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
}

function compositeOver(fg: LinearRgb, bg: LinearRgb): LinearRgb {
  if (fg.a >= 1) return fg;
  const inv = 1 - fg.a;
  return {
    r: fg.r * fg.a + bg.r * inv,
    g: fg.g * fg.a + bg.g * inv,
    b: fg.b * fg.a + bg.b * inv,
    a: 1,
  };
}

function contrastRatio(fgValue: string, bgValue: string): number {
  const bg = parseOklchToLinearRgb(bgValue);
  const fg = compositeOver(parseOklchToLinearRgb(fgValue), bg);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function assertThemeContrast(mode: string, tokens: TokenMap) {
  for (const pair of CONTRAST_PAIRS) {
    const fg = tokens[pair.foreground];
    const bg = tokens[pair.background];
    const ratio = contrastRatio(fg, bg);
    expect(
      ratio,
      `[${mode}] ${pair.name} (${pair.foreground}=${fg} on ${pair.background}=${bg}) contrast ${ratio.toFixed(2)}:1 < ${pair.minRatio}:1`,
    ).toBeGreaterThanOrEqual(pair.minRatio);
  }
}

describe("theme token WCAG 2.1 AA contrast", () => {
  it("satisfies WCAG AA for all :root (light) token pairs", () => {
    assertThemeContrast("light", LIGHT_TOKENS);
  });

  it("satisfies WCAG AA for all .dark token pairs", () => {
    assertThemeContrast("dark", DARK_TOKENS);
  });

  it("keeps globals.css synchronized with tokens.ts and locks down Tailwind palette", () => {
    const globalsPath = path.resolve(
      __dirname,
      "..",
      "..",
      "styles",
      "globals.css",
    );
    const css = readFileSync(globalsPath, "utf8");
    const startIdx = css.indexOf(THEME_CSS_START_MARKER);
    const endIdx = css.indexOf(THEME_CSS_END_MARKER);
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(endIdx).toBeGreaterThan(startIdx);

    const actualBlock = css.slice(
      startIdx,
      endIdx + THEME_CSS_END_MARKER.length,
    );
    expect(actualBlock).toBe(generateThemeCssBlocks());
    expect(actualBlock).toContain("--color-*: initial;");
  });
});
