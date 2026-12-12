import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LIGHT_TOKENS } from "../styles/tokens";

interface Srgb {
  r: number;
  g: number;
  b: number;
}

/** Parse a CSS `oklch(L C H)` value into sRGB channels in [0, 1]. */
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

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function compositeOver(fg: Srgb, alpha: number, bg: Srgb): Srgb {
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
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

/** Extract CSS custom property declarations from a top-level block selector. */
function extractBlockTokens(
  css: string,
  selector: string,
): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockRegex = new RegExp(`(^|\\n)${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`);
  const match = css.match(blockRegex);
  if (!match) {
    throw new Error(`Could not find top-level CSS block for "${selector}"`);
  }

  const tokens: Record<string, string> = {};
  const declRegex = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let decl: RegExpExecArray | null = declRegex.exec(match[2]);
  while (decl !== null) {
    tokens[decl[1]] = decl[2].trim();
    decl = declRegex.exec(match[2]);
  }
  return tokens;
}

/** Resolve CSS `var(--token)` alias references within a theme token block. */
function resolveTokenValue(
  tokens: Record<string, string>,
  tokenName: string,
  depth = 0,
): string {
  if (depth > 5) {
    throw new Error(`Circular CSS variable alias for "${tokenName}"`);
  }
  const value = tokens[tokenName];
  if (!value) {
    throw new Error(`Missing CSS token "${tokenName}"`);
  }
  const varMatch = value.match(/^var\(\s*(--[a-z0-9-]+)\s*\)$/i);
  if (varMatch) {
    return resolveTokenValue(tokens, varMatch[1], depth + 1);
  }
  return value;
}

describe("status color tokens WCAG 2.1 contrast", () => {
  const globalsPath = resolve(__dirname, "../styles/globals.css");
  const globalsCss = readFileSync(globalsPath, "utf-8");

  const themeInline = extractBlockTokens(globalsCss, "@theme inline");
  const lightTokens = extractBlockTokens(globalsCss, ":root");
  const darkTokens = extractBlockTokens(globalsCss, ".dark");

  it("registers all solid and surface-text status tokens in @theme inline", () => {
    const requiredMappings: Record<string, string> = {
      "--color-destructive": "var(--destructive)",
      "--color-destructive-foreground": "var(--destructive-foreground)",
      "--color-destructive-text": "var(--destructive-text)",
      "--color-warning": "var(--warning)",
      "--color-warning-foreground": "var(--warning-foreground)",
      "--color-warning-text": "var(--warning-text)",
      "--color-success": "var(--success)",
      "--color-success-foreground": "var(--success-foreground)",
      "--color-success-text": "var(--success-text)",
    };

    for (const [themeVar, expectedValue] of Object.entries(requiredMappings)) {
      expect(themeInline[themeVar]).toBe(expectedValue);
    }
  });

  it("aligns light-mode status tokens in globals.css with LIGHT_TOKENS in tokens.ts and preserves backward-compatible aliases", () => {
    expect(lightTokens["--destructive"]).toBe(LIGHT_TOKENS.destructive);
    expect(lightTokens["--destructive-foreground"]).toBe(
      LIGHT_TOKENS["destructive-foreground"],
    );
    expect(lightTokens["--warning"]).toBe(LIGHT_TOKENS.warning);
    expect(lightTokens["--warning-foreground"]).toBe(
      LIGHT_TOKENS["warning-foreground"],
    );
    expect(lightTokens["--success"]).toBe(LIGHT_TOKENS.success);
    expect(lightTokens["--success-foreground"]).toBe(
      LIGHT_TOKENS["success-foreground"],
    );

    expect(lightTokens["--destructive-text"]).toBe("var(--destructive)");
    expect(lightTokens["--warning-text"]).toBe("var(--warning)");
    expect(lightTokens["--success-text"]).toBe("var(--success)");
    expect(lightTokens["--destructive-tint-foreground"]).toBe(
      "var(--destructive)",
    );
    expect(lightTokens["--warning-tint-foreground"]).toBe("var(--warning)");
  });

  it("defines all status tokens in OKLCH syntax for both Light and Dark themes", () => {
    const coreStatusVars = [
      "--destructive",
      "--destructive-foreground",
      "--warning",
      "--warning-foreground",
      "--success",
      "--success-foreground",
    ];
    const aliasStatusVars = [
      "--destructive-text",
      "--warning-text",
      "--success-text",
      "--destructive-tint-foreground",
      "--warning-tint-foreground",
    ];

    for (const token of coreStatusVars) {
      expect(lightTokens[token]).toMatch(/^oklch\(/);
      expect(darkTokens[token]).toMatch(/^oklch\(/);
    }

    for (const token of aliasStatusVars) {
      expect(resolveTokenValue(lightTokens, token)).toMatch(/^oklch\(/);
      expect(resolveTokenValue(darkTokens, token)).toMatch(/^oklch\(/);
    }
  });

  it("meets WCAG AA for solid destructive, warning, and success --*-foreground pairs", () => {
    const solidPairs: Array<{
      theme: "light" | "dark";
      tokens: Record<string, string>;
      bg: string;
      fg: string;
      minRatio: number;
    }> = [
      {
        theme: "light",
        tokens: lightTokens,
        bg: "--warning",
        fg: "--warning-foreground",
        minRatio: 4.5,
      },
      {
        theme: "light",
        tokens: lightTokens,
        bg: "--destructive",
        fg: "--destructive-foreground",
        minRatio: 4.5,
      },
      {
        theme: "light",
        tokens: lightTokens,
        bg: "--success",
        fg: "--success-foreground",
        minRatio: 4.5,
      },
      {
        theme: "dark",
        tokens: darkTokens,
        bg: "--warning",
        fg: "--warning-foreground",
        minRatio: 4.5,
      },
      {
        theme: "dark",
        tokens: darkTokens,
        bg: "--destructive",
        fg: "--destructive-foreground",
        minRatio: 4.5,
      },
      {
        theme: "dark",
        tokens: darkTokens,
        bg: "--success",
        fg: "--success-foreground",
        minRatio: 4.5,
      },
    ];

    for (const { theme, tokens, bg, fg, minRatio } of solidPairs) {
      const ratio = contrastRatio(
        parseOklchToSrgb(resolveTokenValue(tokens, fg)),
        parseOklchToSrgb(resolveTokenValue(tokens, bg)),
      );
      expect(
        ratio,
        `${theme} ${fg} on ${bg} contrast (${ratio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(minRatio);
    }
  });

  it("meets WCAG AA (>= 4.5:1) for bare --warning, --success, and --destructive on solid and tinted surfaces in Light and Dark modes", () => {
    const statusTokens = ["--warning", "--success", "--destructive"] as const;
    const solidSurfaces = ["--background", "--card", "--muted"] as const;
    const tintAlphas = [0.1, 0.15] as const;

    for (const [theme, tokens] of [
      ["light", lightTokens],
      ["dark", darkTokens],
    ] as const) {
      for (const statusToken of statusTokens) {
        const fg = parseOklchToSrgb(resolveTokenValue(tokens, statusToken));

        for (const surfaceToken of solidSurfaces) {
          const bg = parseOklchToSrgb(resolveTokenValue(tokens, surfaceToken));
          const ratio = contrastRatio(fg, bg);
          expect(
            ratio,
            `${theme} ${statusToken} on ${surfaceToken} contrast (${ratio.toFixed(2)}:1)`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        for (const backdropToken of ["--background", "--card"] as const) {
          const backdrop = parseOklchToSrgb(
            resolveTokenValue(tokens, backdropToken),
          );
          for (const tintAlpha of tintAlphas) {
            const tintedSurface = compositeOver(fg, tintAlpha, backdrop);
            const ratio = contrastRatio(fg, tintedSurface);
            expect(
              ratio,
              `${theme} ${statusToken} on ${statusToken}/${Math.round(tintAlpha * 100)} over ${backdropToken} (${ratio.toFixed(2)}:1)`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });

  it("keeps backward-compatible --*-text and --*-tint-foreground aliases WCAG AA compliant on tinted surfaces", () => {
    const aliasPairs: ReadonlyArray<{
      tintToken: string;
      textToken: string;
    }> = [
      { tintToken: "--warning", textToken: "--warning-text" },
      { tintToken: "--warning", textToken: "--warning-tint-foreground" },
      { tintToken: "--destructive", textToken: "--destructive-text" },
      {
        tintToken: "--destructive",
        textToken: "--destructive-tint-foreground",
      },
      { tintToken: "--success", textToken: "--success-text" },
    ];

    for (const [theme, tokens, backdropToken] of [
      ["light", lightTokens, "--background"],
      ["dark", darkTokens, "--card"],
    ] as const) {
      const backdrop = parseOklchToSrgb(
        resolveTokenValue(tokens, backdropToken),
      );
      for (const { tintToken, textToken } of aliasPairs) {
        const tintColor = parseOklchToSrgb(
          resolveTokenValue(tokens, tintToken),
        );
        const textColor = parseOklchToSrgb(
          resolveTokenValue(tokens, textToken),
        );
        for (const tintAlpha of [0.1, 0.15]) {
          const surface = compositeOver(tintColor, tintAlpha, backdrop);
          const ratio = contrastRatio(textColor, surface);
          expect(
            ratio,
            `${theme} ${textToken} on ${tintToken}/${Math.round(tintAlpha * 100)} over ${backdropToken} (${ratio.toFixed(2)}:1)`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("meets WCAG AA (>= 4.5:1) for --muted-foreground across all Light and Dark surfaces", () => {
    const surfaces = [
      "--background",
      "--card",
      "--muted",
      "--accent",
      "--secondary",
      "--sidebar",
    ] as const;

    for (const [theme, tokens] of [
      ["light", lightTokens],
      ["dark", darkTokens],
    ] as const) {
      const mutedFg = parseOklchToSrgb(tokens["--muted-foreground"]);
      for (const surfaceToken of surfaces) {
        const bg = parseOklchToSrgb(tokens[surfaceToken]);
        const ratio = contrastRatio(mutedFg, bg);
        expect(
          ratio,
          `${theme} --muted-foreground on ${surfaceToken} contrast (${ratio.toFixed(2)}:1)`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      const warningSurface = compositeOver(
        parseOklchToSrgb(tokens["--warning"]),
        0.1,
        parseOklchToSrgb(tokens["--background"]),
      );
      const warningRatio = contrastRatio(mutedFg, warningSurface);
      expect(
        warningRatio,
        `${theme} --muted-foreground on --warning/10 over --background (${warningRatio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});
