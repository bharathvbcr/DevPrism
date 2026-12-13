import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTRAST_PAIRS,
  DARK_TOKENS,
  generateThemeCssBlocks,
  HIGH_CONTRAST_DARK_OVERRIDES,
  HIGH_CONTRAST_LIGHT_OVERRIDES,
  LIGHT_TOKENS,
  THEME_CSS_END_MARKER,
  THEME_CSS_START_MARKER,
  type TokenMap,
} from "@/styles/tokens";

interface Srgb {
  r: number;
  g: number;
  b: number;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function parseOklchToSrgb(raw: string): Srgb {
  const match = raw
    .trim()
    .match(
      /^oklch\(\s*([0-9.]+)(%?)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*[0-9.]+%?)?\s*\)$/,
    );
  if (!match) {
    throw new Error(`Expected oklch() color value, got: "${raw}"`);
  }

  const L = match[2] === "%" ? Number(match[1]) / 100 : Number(match[1]);
  const C = Number(match[3]);
  const H = Number(match[4]);

  const hRad = (H * Math.PI) / 180;
  const a = C * Math.cos(hRad);
  const b = C * Math.sin(hRad);

  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return {
    r: linearToSrgb(clamp01(rLin)),
    g: linearToSrgb(clamp01(gLin)),
    b: linearToSrgb(clamp01(bLin)),
  };
}

function relativeLuminance(color: Srgb): number {
  return (
    0.2126 * srgbToLinear(color.r) +
    0.7152 * srgbToLinear(color.g) +
    0.0722 * srgbToLinear(color.b)
  );
}

function contrastRatio(fg: Srgb, bg: Srgb): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("typed theme tokens contract", () => {
  it("validates every pair in CONTRAST_PAIRS meets WCAG 2.1 AA in Light and Dark modes", () => {
    const themes: Array<[string, TokenMap]> = [
      ["light", LIGHT_TOKENS],
      ["dark", DARK_TOKENS],
    ];

    for (const [themeName, tokens] of themes) {
      for (const pair of CONTRAST_PAIRS) {
        const fg = parseOklchToSrgb(tokens[pair.foreground]);
        const bg = parseOklchToSrgb(tokens[pair.background]);
        const ratio = contrastRatio(fg, bg);
        expect(
          ratio,
          `[${themeName}] ${pair.name} (${pair.foreground} on ${pair.background}): ${ratio.toFixed(2)}:1 < ${pair.minRatio}:1`,
        ).toBeGreaterThanOrEqual(pair.minRatio);
      }
    }
  });

  it("validates high-contrast (prefers-contrast: more) overrides meet WCAG 2.1 AA in Light and Dark modes", () => {
    const hcLight: TokenMap = {
      ...LIGHT_TOKENS,
      ...HIGH_CONTRAST_LIGHT_OVERRIDES,
    };
    const hcDark: TokenMap = {
      ...DARK_TOKENS,
      ...HIGH_CONTRAST_DARK_OVERRIDES,
    };

    for (const [themeName, tokens] of [
      ["high-contrast light", hcLight],
      ["high-contrast dark", hcDark],
    ] as const) {
      for (const pair of CONTRAST_PAIRS) {
        const fg = parseOklchToSrgb(tokens[pair.foreground]);
        const bg = parseOklchToSrgb(tokens[pair.background]);
        const ratio = contrastRatio(fg, bg);
        expect(
          ratio,
          `[${themeName}] ${pair.name}: ${ratio.toFixed(2)}:1 < ${pair.minRatio}:1`,
        ).toBeGreaterThanOrEqual(pair.minRatio);
      }
    }
  });

  it("keeps globals.css synchronized with generateThemeCssBlocks() and --color-*: initial", () => {
    const globalsPath = resolve(__dirname, "../../styles/globals.css");
    const globalsCss = readFileSync(globalsPath, "utf8");
    const startIdx = globalsCss.indexOf(THEME_CSS_START_MARKER);
    const endIdx = globalsCss.indexOf(THEME_CSS_END_MARKER);

    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(endIdx).toBeGreaterThan(startIdx);

    const actual = globalsCss.slice(
      startIdx,
      endIdx + THEME_CSS_END_MARKER.length,
    );
    expect(actual).toBe(generateThemeCssBlocks());
    expect(actual).toContain("--color-*: initial;");
    expect(actual).toContain("@media (prefers-contrast: more)");
  });
});
