import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { InlineBanner } from "@/components/ui/inline-banner";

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

/** Parse a CSS `oklch(L C H [/ A])` value into sRGB channels in [0, 1]. */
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

describe("theme semantic token WCAG 2.2 contrast", () => {
  const globalsPath = resolve(__dirname, "../styles/globals.css");
  const globalsCss = readFileSync(globalsPath, "utf-8");

  const themeInline = extractBlockTokens(globalsCss, "@theme inline");
  const lightTokens = extractBlockTokens(globalsCss, ":root");
  const darkTokens = extractBlockTokens(globalsCss, ".dark");

  const themes: Array<{
    name: "light" | "dark";
    tokens: Record<string, string>;
  }> = [
    { name: "light", tokens: lightTokens },
    { name: "dark", tokens: darkTokens },
  ];

  it("registers tinted-surface foreground tokens in @theme inline, :root, and .dark", () => {
    expect(themeInline["--color-warning-tint-foreground"]).toBe(
      "var(--warning-tint-foreground)",
    );
    expect(themeInline["--color-destructive-tint-foreground"]).toBe(
      "var(--destructive-tint-foreground)",
    );

    for (const { name, tokens } of themes) {
      expect(
        tokens["--warning-tint-foreground"],
        `${name} --warning-tint-foreground`,
      ).toMatch(/^oklch\(/);
      expect(
        tokens["--destructive-tint-foreground"],
        `${name} --destructive-tint-foreground`,
      ).toMatch(/^oklch\(/);
    }
  });

  it("meets WCAG 2.2 AA (>= 4.5:1) for all semantic foreground-on-surface pairs in both themes", () => {
    const surfacePairs: Array<[fg: string, bg: string]> = [
      ["--foreground", "--background"],
      ["--foreground", "--card"],
      ["--foreground", "--popover"],
      ["--foreground", "--muted"],
      ["--foreground", "--secondary"],
      ["--foreground", "--accent"],
      ["--card-foreground", "--card"],
      ["--popover-foreground", "--popover"],
      ["--primary-foreground", "--primary"],
      ["--secondary-foreground", "--secondary"],
      ["--accent-foreground", "--accent"],
      ["--muted-foreground", "--background"],
      ["--muted-foreground", "--card"],
      ["--muted-foreground", "--popover"],
      ["--muted-foreground", "--muted"],
      ["--muted-foreground", "--secondary"],
      ["--muted-foreground", "--accent"],
      ["--muted-foreground", "--sidebar"],
      ["--sidebar-foreground", "--sidebar"],
      ["--sidebar-primary-foreground", "--sidebar-primary"],
      ["--sidebar-accent-foreground", "--sidebar-accent"],
      ["--destructive-foreground", "--destructive"],
      ["--warning-foreground", "--warning"],
      ["--success-foreground", "--success"],
    ];

    for (const { name, tokens } of themes) {
      for (const [fgToken, bgToken] of surfacePairs) {
        const ratio = contrastRatio(
          parseOklchToSrgb(tokens[fgToken]),
          parseOklchToSrgb(tokens[bgToken]),
        );
        expect(
          ratio,
          `${name} ${fgToken} on ${bgToken} contrast (${ratio.toFixed(2)}:1)`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("meets WCAG 2.2 AA (>= 4.5:1) for composited tinted-surface foreground tokens in both themes", () => {
    const tintedSurfaces: Array<{
      fgToken: string;
      tintToken: string;
      tintAlpha: number;
      backdropToken: string;
    }> = [
      {
        fgToken: "--warning-tint-foreground",
        tintToken: "--warning",
        tintAlpha: 0.1,
        backdropToken: "--background",
      },
      {
        fgToken: "--warning-tint-foreground",
        tintToken: "--warning",
        tintAlpha: 0.1,
        backdropToken: "--card",
      },
      {
        fgToken: "--warning-tint-foreground",
        tintToken: "--warning",
        tintAlpha: 0.15,
        backdropToken: "--background",
      },
      {
        fgToken: "--warning-tint-foreground",
        tintToken: "--warning",
        tintAlpha: 0.15,
        backdropToken: "--card",
      },
      {
        fgToken: "--destructive-tint-foreground",
        tintToken: "--destructive",
        tintAlpha: 0.1,
        backdropToken: "--background",
      },
      {
        fgToken: "--destructive-tint-foreground",
        tintToken: "--destructive",
        tintAlpha: 0.1,
        backdropToken: "--card",
      },
      {
        fgToken: "--destructive-tint-foreground",
        tintToken: "--destructive",
        tintAlpha: 0.08,
        backdropToken: "--background",
      },
      {
        fgToken: "--destructive-tint-foreground",
        tintToken: "--destructive",
        tintAlpha: 0.08,
        backdropToken: "--card",
      },
      {
        fgToken: "--success-text",
        tintToken: "--success",
        tintAlpha: 0.15,
        backdropToken: "--background",
      },
      {
        fgToken: "--success-text",
        tintToken: "--success",
        tintAlpha: 0.15,
        backdropToken: "--card",
      },
      {
        fgToken: "--foreground",
        tintToken: "--muted",
        tintAlpha: 0.4,
        backdropToken: "--background",
      },
      {
        fgToken: "--foreground",
        tintToken: "--muted",
        tintAlpha: 0.4,
        backdropToken: "--card",
      },
    ];

    for (const { name, tokens } of themes) {
      for (const {
        fgToken,
        tintToken,
        tintAlpha,
        backdropToken,
      } of tintedSurfaces) {
        const surface = compositeOver(
          parseOklchToSrgb(tokens[tintToken]),
          tintAlpha,
          parseOklchToSrgb(tokens[backdropToken]),
        );
        const ratio = contrastRatio(parseOklchToSrgb(tokens[fgToken]), surface);
        expect(
          ratio,
          `${name} ${fgToken} on ${tintToken}/${Math.round(tintAlpha * 100)} over ${backdropToken} (${ratio.toFixed(2)}:1)`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("meets WCAG 2.2 SC 1.4.11 (>= 3:1) for meaningful UI icons across themes", () => {
    const iconPairs: Array<[iconToken: string, bgToken: string]> = [
      ["--muted-foreground", "--background"],
      ["--muted-foreground", "--card"],
      ["--muted-foreground", "--muted"],
      ["--muted-foreground", "--sidebar"],
      ["--foreground", "--background"],
      ["--foreground", "--card"],
      ["--destructive", "--background"],
      ["--destructive", "--card"],
      ["--destructive-tint-foreground", "--background"],
      ["--warning-tint-foreground", "--background"],
      ["--success-text", "--background"],
    ];

    for (const { name, tokens } of themes) {
      for (const [iconToken, bgToken] of iconPairs) {
        const ratio = contrastRatio(
          parseOklchToSrgb(tokens[iconToken]),
          parseOklchToSrgb(tokens[bgToken]),
        );
        expect(
          ratio,
          `${name} icon ${iconToken} on ${bgToken} contrast (${ratio.toFixed(2)}:1)`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("renders InlineBanner warning and error variants with tinted foreground tokens and no opacity fade", () => {
    const { rerender } = render(
      <InlineBanner
        kind="warning"
        title="Warning title"
        message="Warning details"
      />,
    );

    const warningBanner = screen.getByRole("status");
    expect(warningBanner.className).toContain("bg-warning/10");
    expect(warningBanner.className).toContain("text-warning-tint-foreground");
    expect(warningBanner.className).not.toContain("text-warning-foreground");
    expect(screen.getByText("Warning details").className).not.toContain(
      "opacity-90",
    );

    rerender(
      <InlineBanner kind="error" title="Error title" message="Error details" />,
    );

    const errorBanner = screen.getByRole("alert");
    expect(errorBanner.className).toContain("bg-destructive/10");
    expect(errorBanner.className).toContain("text-destructive-tint-foreground");
    expect(screen.getByText("Error details").className).not.toContain(
      "opacity-90",
    );
  });
});
