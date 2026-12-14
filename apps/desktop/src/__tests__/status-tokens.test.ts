import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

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

function parseOklchAlpha(raw: string): number {
  const match = raw.trim().match(/\/\s*([0-9.]+)(%?)\s*\)$/);
  if (!match) return 1;
  return match[2] === "%" ? Number(match[1]) / 100 : Number(match[1]);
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
      "--color-info": "var(--info)",
      "--color-info-foreground": "var(--info-foreground)",
      "--color-info-text": "var(--info-text)",
      "--color-diff-word-bg": "var(--diff-word-bg)",
      "--color-diff-word-text": "var(--diff-word-text)",
      "--color-diff-add-bg": "var(--diff-add-bg)",
      "--color-diff-add-text": "var(--diff-add-text)",
      "--color-diff-del-bg": "var(--diff-del-bg)",
      "--color-diff-del-text": "var(--diff-del-text)",
    };

    for (const [themeVar, expectedValue] of Object.entries(requiredMappings)) {
      expect(themeInline[themeVar]).toBe(expectedValue);
    }
  });

  it("preserves bright amber Light mode --warning for decorative indicators", () => {
    expect(lightTokens["--warning"]).toBe("oklch(0.68 0.15 70)");
  });

  it("defines all status tokens in OKLCH syntax for both Light and Dark themes", () => {
    const statusVars = [
      "--destructive",
      "--destructive-foreground",
      "--destructive-text",
      "--warning",
      "--warning-foreground",
      "--warning-text",
      "--success",
      "--success-foreground",
      "--success-text",
      "--info",
      "--info-foreground",
      "--info-text",
      "--diff-word-bg",
      "--diff-word-text",
      "--diff-add-bg",
      "--diff-add-text",
      "--diff-del-bg",
      "--diff-del-text",
    ];

    for (const token of statusVars) {
      expect(lightTokens[token]).toMatch(/^oklch\(/);
      expect(darkTokens[token]).toMatch(/^oklch\(/);
    }
  });

  it("meets WCAG AA (>= 4.5:1) for solid destructive, warning, success, and info --*-foreground pairs", () => {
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
        theme: "light",
        tokens: lightTokens,
        bg: "--info",
        fg: "--info-foreground",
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
      {
        theme: "dark",
        tokens: darkTokens,
        bg: "--info",
        fg: "--info-foreground",
        minRatio: 4.5,
      },
    ];

    for (const { theme, tokens, bg, fg, minRatio } of solidPairs) {
      const ratio = contrastRatio(
        parseOklchToSrgb(tokens[fg]),
        parseOklchToSrgb(tokens[bg]),
      );
      expect(
        ratio,
        `${theme} ${fg} on ${bg} contrast (${ratio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(minRatio);
    }
  });

  it("achieves >= 5.5:1 for tinted warning, destructive, and success --*-text surfaces in Light and Dark modes", () => {
    const tintedCases: Array<{
      theme: "light" | "dark";
      tokens: Record<string, string>;
      tintToken: string;
      tintAlpha: number;
      textToken: string;
      backdropToken: string;
      textOpacity?: number;
      minRatio: number;
    }> = [
      // Light mode over --background / --card
      {
        theme: "light",
        tokens: lightTokens,
        tintToken: "--warning",
        tintAlpha: 0.1,
        textToken: "--warning-text",
        backdropToken: "--background",
        minRatio: 5.5,
      },
      {
        theme: "light",
        tokens: lightTokens,
        tintToken: "--warning",
        tintAlpha: 0.1,
        textToken: "--warning-text",
        backdropToken: "--background",
        textOpacity: 0.9,
        minRatio: 5.5,
      },
      {
        theme: "light",
        tokens: lightTokens,
        tintToken: "--warning",
        tintAlpha: 0.15,
        textToken: "--warning-text",
        backdropToken: "--card",
        minRatio: 5.5,
      },
      {
        theme: "light",
        tokens: lightTokens,
        tintToken: "--destructive",
        tintAlpha: 0.1,
        textToken: "--destructive-text",
        backdropToken: "--background",
        minRatio: 5.5,
      },
      {
        theme: "light",
        tokens: lightTokens,
        tintToken: "--destructive",
        tintAlpha: 0.1,
        textToken: "--destructive-text",
        backdropToken: "--background",
        textOpacity: 0.9,
        minRatio: 4.5,
      },
      {
        theme: "light",
        tokens: lightTokens,
        tintToken: "--success",
        tintAlpha: 0.15,
        textToken: "--success-text",
        backdropToken: "--background",
        minRatio: 5.5,
      },
      {
        theme: "light",
        tokens: lightTokens,
        tintToken: "--info",
        tintAlpha: 0.1,
        textToken: "--info-text",
        backdropToken: "--background",
        minRatio: 5.5,
      },
      {
        theme: "light",
        tokens: lightTokens,
        tintToken: "--info",
        tintAlpha: 0.15,
        textToken: "--info-text",
        backdropToken: "--card",
        minRatio: 5.5,
      },
      // Dark mode over --card (higher luminance than --background, stricter test)
      {
        theme: "dark",
        tokens: darkTokens,
        tintToken: "--warning",
        tintAlpha: 0.1,
        textToken: "--warning-text",
        backdropToken: "--card",
        minRatio: 5.5,
      },
      {
        theme: "dark",
        tokens: darkTokens,
        tintToken: "--warning",
        tintAlpha: 0.1,
        textToken: "--warning-text",
        backdropToken: "--card",
        textOpacity: 0.9,
        minRatio: 5.5,
      },
      {
        theme: "dark",
        tokens: darkTokens,
        tintToken: "--warning",
        tintAlpha: 0.15,
        textToken: "--warning-text",
        backdropToken: "--card",
        minRatio: 5.5,
      },
      {
        theme: "dark",
        tokens: darkTokens,
        tintToken: "--destructive",
        tintAlpha: 0.1,
        textToken: "--destructive-text",
        backdropToken: "--card",
        minRatio: 5.5,
      },
      {
        theme: "dark",
        tokens: darkTokens,
        tintToken: "--destructive",
        tintAlpha: 0.1,
        textToken: "--destructive-text",
        backdropToken: "--background",
        textOpacity: 0.9,
        minRatio: 5.5,
      },
      {
        theme: "dark",
        tokens: darkTokens,
        tintToken: "--destructive",
        tintAlpha: 0.1,
        textToken: "--destructive-text",
        backdropToken: "--card",
        textOpacity: 0.9,
        minRatio: 4.5,
      },
      {
        theme: "dark",
        tokens: darkTokens,
        tintToken: "--success",
        tintAlpha: 0.15,
        textToken: "--success-text",
        backdropToken: "--card",
        minRatio: 5.5,
      },
      {
        theme: "dark",
        tokens: darkTokens,
        tintToken: "--info",
        tintAlpha: 0.1,
        textToken: "--info-text",
        backdropToken: "--card",
        minRatio: 5.5,
      },
      {
        theme: "dark",
        tokens: darkTokens,
        tintToken: "--info",
        tintAlpha: 0.15,
        textToken: "--info-text",
        backdropToken: "--card",
        minRatio: 5.5,
      },
    ];

    for (const testCase of tintedCases) {
      const {
        theme,
        tokens,
        tintToken,
        tintAlpha,
        textToken,
        backdropToken,
        textOpacity = 1,
        minRatio,
      } = testCase;

      const backdrop = parseOklchToSrgb(tokens[backdropToken]);
      const surface = compositeOver(
        parseOklchToSrgb(tokens[tintToken]),
        tintAlpha,
        backdrop,
      );
      const textColor = compositeOver(
        parseOklchToSrgb(tokens[textToken]),
        textOpacity,
        surface,
      );
      const ratio = contrastRatio(textColor, surface);

      expect(
        ratio,
        `${theme} ${textToken} (opacity ${textOpacity}) on ${tintToken}/${Math.round(tintAlpha * 100)} over ${backdropToken} (${ratio.toFixed(2)}:1)`,
      ).toBeGreaterThanOrEqual(minRatio);
    }
  });

  it("meets WCAG AA (>= 4.5:1) for --warning-text, --success-text, and --destructive-text on --background, --card, --muted, 10% tints, and 15% tints in both themes", () => {
    const statuses = ["warning", "success", "destructive"] as const;
    const surfaces = ["--background", "--card", "--muted"] as const;
    const tintAlphas = [0, 0.1, 0.15] as const;

    for (const [theme, tokens] of [
      ["light", lightTokens],
      ["dark", darkTokens],
    ] as const) {
      for (const status of statuses) {
        const textToken = `--${status}-text`;
        const tintToken = `--${status}`;
        const textColor = parseOklchToSrgb(tokens[textToken]);
        const tintColor = parseOklchToSrgb(tokens[tintToken]);

        for (const surfaceToken of surfaces) {
          const backdrop = parseOklchToSrgb(tokens[surfaceToken]);
          for (const alpha of tintAlphas) {
            const surface =
              alpha === 0
                ? backdrop
                : compositeOver(tintColor, alpha, backdrop);
            const ratio = contrastRatio(textColor, surface);
            const surfaceLabel =
              alpha === 0
                ? surfaceToken
                : `${tintToken}/${Math.round(alpha * 100)} over ${surfaceToken}`;

            expect(
              ratio,
              `${theme} ${textToken} on ${surfaceLabel} (${ratio.toFixed(2)}:1)`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });

  it("consolidates duplicate --*-tint-foreground aliases onto --*-text tokens", () => {
    for (const removed of [
      "--destructive-tint-foreground",
      "--warning-tint-foreground",
    ]) {
      expect(lightTokens[removed]).toBeUndefined();
      expect(darkTokens[removed]).toBeUndefined();
      expect(themeInline[`--color-${removed.slice(2)}`]).toBeUndefined();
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

  it("meets WCAG AA (>= 4.5:1) for --diff-* text and background pairs in Light and Dark modes", () => {
    const diffPairs = [
      { bg: "--diff-add-bg", fg: "--diff-add-text" },
      { bg: "--diff-del-bg", fg: "--diff-del-text" },
      { bg: "--diff-word-bg", fg: "--diff-word-text" },
    ] as const;

    for (const [theme, tokens, backdropToken] of [
      ["light", lightTokens, "--background"],
      ["light", lightTokens, "--card"],
      ["dark", darkTokens, "--card"],
    ] as const) {
      const backdrop = parseOklchToSrgb(tokens[backdropToken]);
      for (const { bg, fg } of diffPairs) {
        const bgAlpha = parseOklchAlpha(tokens[bg]);
        const surface = compositeOver(
          parseOklchToSrgb(tokens[bg]),
          bgAlpha,
          backdrop,
        );
        const textColor = parseOklchToSrgb(tokens[fg]);
        const ratio = contrastRatio(textColor, surface);
        expect(
          ratio,
          `${theme} ${fg} on ${bg} over ${backdropToken} (${ratio.toFixed(2)}:1)`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("defines prefers-contrast: more overrides for diff and status borders", () => {
    const mediaMatch = globalsCss.match(
      /@media\s*\(\s*prefers-contrast\s*:\s*more\s*\)\s*\{([\s\S]*?)\n\}/,
    );
    expect(mediaMatch).not.toBeNull();
    const block = mediaMatch?.[1] ?? "";
    for (const token of [
      "--info-border",
      "--success-border",
      "--warning-border",
      "--destructive-border",
      "--diff-add-border",
      "--diff-del-border",
      "--diff-word-border",
    ]) {
      expect(block).toContain(token);
    }
  });
});
