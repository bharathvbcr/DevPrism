import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

interface OklchColor {
  L: number;
  C: number;
  H: number;
  alpha: number;
}

type Rgb = [number, number, number];

const GLOBALS_CSS_PATH = path.resolve(__dirname, "../styles/globals.css");

/**
 * Extract top-level CSS custom properties from a `:root { ... }` or `.dark { ... }`
 * block, ignoring nested blocks inside `@media (...)`.
 */
function parseTopLevelBlock(
  css: string,
  selector: ":root" | ".dark",
): Record<string, string> {
  const vars: Record<string, string> = {};
  let depth = 0;
  let i = 0;

  while (i < css.length) {
    // Skip CSS block comments
    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }

    if (depth === 0 && css.startsWith(selector, i)) {
      const prev = i > 0 ? css[i - 1] : "\n";
      const afterIdx = i + selector.length;
      const rest = css.slice(afterIdx);
      const braceMatch = rest.match(/^\s*\{/);
      if (/[\s}]/.test(prev) && braceMatch) {
        const blockStart = afterIdx + braceMatch[0].length;
        let blockEnd = blockStart;
        let innerDepth = 1;
        while (blockEnd < css.length && innerDepth > 0) {
          if (css[blockEnd] === "{") innerDepth++;
          else if (css[blockEnd] === "}") innerDepth--;
          blockEnd++;
        }
        const block = css.slice(blockStart, blockEnd - 1);
        for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
          vars[match[1]] = match[2].trim();
        }
        i = blockEnd;
        continue;
      }
    }

    if (css[i] === "{") depth++;
    else if (css[i] === "}") depth = Math.max(0, depth - 1);
    i++;
  }

  return vars;
}

function parseOklch(value: string, vars: Record<string, string>): OklchColor {
  const varMatch = value.match(/^var\((--[a-z0-9-]+)\)$/i);
  if (varMatch) {
    const resolved = vars[varMatch[1]];
    if (!resolved) {
      throw new Error(`Unresolved CSS variable reference: ${value}`);
    }
    return parseOklch(resolved, vars);
  }

  const match = value.match(
    /^oklch\(\s*([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+)(%)?)?\s*\)$/i,
  );
  if (!match) {
    throw new Error(`Expected oklch(...) color, got: ${value}`);
  }
  const L = Number(match[1]);
  const C = Number(match[2]);
  const H = Number(match[3]);
  let alpha = 1;
  if (match[4] !== undefined) {
    alpha = match[5] === "%" ? Number(match[4]) / 100 : Number(match[4]);
  }
  return { L, C, H, alpha };
}

function oklchToSrgb({ L, C, H }: OklchColor): Rgb {
  const hRad = (H * Math.PI) / 180;
  const a = C * Math.cos(hRad);
  const b = C * Math.sin(hRad);

  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  const toGamma = (c: number) => {
    const clamped = Math.max(0, Math.min(1, c));
    return clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * clamped ** (1 / 2.4) - 0.055;
  };

  return [toGamma(rLin), toGamma(gLin), toGamma(bLin)];
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(rgb: Rgb): number {
  return (
    0.2126 * srgbToLinear(rgb[0]) +
    0.7152 * srgbToLinear(rgb[1]) +
    0.0722 * srgbToLinear(rgb[2])
  );
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function compositeOver(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

describe("globals.css semantic color tokens & WCAG AA contrast", () => {
  const css = readFileSync(GLOBALS_CSS_PATH, "utf8");
  const lightVars = parseTopLevelBlock(css, ":root");
  const darkVars = parseTopLevelBlock(css, ".dark");

  const REQUIRED_TOKENS = [
    "--background",
    "--foreground",
    "--card",
    "--muted",
    "--destructive",
    "--destructive-foreground",
    "--warning",
    "--warning-foreground",
    "--success",
    "--success-foreground",
    "--info",
    "--info-foreground",
    "--ai",
    "--ai-foreground",
    "--diff-add-bg",
    "--diff-add-text",
    "--diff-del-bg",
    "--diff-del-text",
    "--diff-word-bg",
    "--editor-selection-bg",
    "--editor-diff-changed-bg",
    "--editor-diff-inserted-bg",
    "--editor-diff-deleted-bg",
    "--comment-open-bg",
    "--comment-sug-bg",
    "--comment-resolved-bg",
    "--comment-orphan-bg",
  ] as const;

  const STATUS_TOKENS = [
    "--destructive",
    "--warning",
    "--success",
    "--info",
    "--ai",
  ] as const;

  const SURFACES = ["--background", "--card", "--muted"] as const;

  it("removes the stale dark-forced comment from globals.css", () => {
    expect(css).not.toMatch(/App is dark-forced/i);
  });

  it("defines all required semantic tokens in both :root and .dark", () => {
    for (const token of REQUIRED_TOKENS) {
      expect(lightVars[token], `:root missing ${token}`).toBeDefined();
      expect(darkVars[token], `.dark missing ${token}`).toBeDefined();
    }
  });

  for (const [mode, vars] of [
    ["light (:root)", lightVars],
    ["dark (.dark)", darkVars],
  ] as const) {
    describe(mode, () => {
      it("meets >= 4.5:1 text contrast (and >= 3.0:1 icon contrast) for all status tokens on base surfaces and /10, /15 tinted fills", () => {
        for (const token of STATUS_TOKENS) {
          const fg = oklchToSrgb(parseOklch(vars[token], vars));
          for (const surface of SURFACES) {
            const bg = oklchToSrgb(parseOklch(vars[surface], vars));
            const baseRatio = contrastRatio(fg, bg);
            expect(
              baseRatio,
              `${mode}: ${token} on ${surface} = ${baseRatio.toFixed(2)}:1`,
            ).toBeGreaterThanOrEqual(4.5);

            for (const alpha of [0.1, 0.15]) {
              const tintedBg = compositeOver(fg, alpha, bg);
              const tintedRatio = contrastRatio(fg, tintedBg);
              expect(
                tintedRatio,
                `${mode}: ${token} on ${token}/${alpha * 100} over ${surface} = ${tintedRatio.toFixed(2)}:1`,
              ).toBeGreaterThanOrEqual(4.5);
            }
          }
        }
      });

      it("meets >= 4.5:1 contrast for status foreground tokens on solid status fills", () => {
        for (const token of STATUS_TOKENS) {
          const bg = oklchToSrgb(parseOklch(vars[token], vars));
          const fg = oklchToSrgb(parseOklch(vars[`${token}-foreground`], vars));
          const ratio = contrastRatio(fg, bg);
          expect(
            ratio,
            `${mode}: ${token}-foreground on ${token} = ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      });

      it("meets >= 4.5:1 contrast for diff-add-text and diff-del-text on their diff backgrounds", () => {
        const diffPairs = [
          ["--diff-add-text", "--diff-add-bg"],
          ["--diff-del-text", "--diff-del-bg"],
        ] as const;

        for (const [textToken, bgToken] of diffPairs) {
          const fg = oklchToSrgb(parseOklch(vars[textToken], vars));
          const tint = parseOklch(vars[bgToken], vars);
          const tintRgb = oklchToSrgb(tint);

          for (const surface of SURFACES) {
            const surfaceRgb = oklchToSrgb(parseOklch(vars[surface], vars));
            const compositedBg = compositeOver(tintRgb, tint.alpha, surfaceRgb);
            const ratio = contrastRatio(fg, compositedBg);
            expect(
              ratio,
              `${mode}: ${textToken} on ${bgToken} over ${surface} = ${ratio.toFixed(2)}:1`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      });
    });
  }
});
