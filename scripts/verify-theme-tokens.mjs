#!/usr/bin/env bun
/**
 * Synchronizes and verifies the DevPrism typed theme token contract:
 *  1. `apps/desktop/src/styles/globals.css` matches `generateThemeCssBlocks()`
 *     from `apps/desktop/src/styles/tokens.ts` and contains `--color-*: initial;`.
 *  2. Zero raw Tailwind palette classes (e.g. `text-emerald-200`, `bg-red-500`,
 *     `bg-white`, `bg-black/45`) remain in `apps/desktop/src/`.
 *  3. Zero inline `#hex`, `rgb()`, `rgba()`, `hsl()`, or `hsla()` color literals
 *     remain in `apps/desktop/src/components/`.
 *
 * Usage:
 *   bun scripts/verify-theme-tokens.mjs          # verify only (CI / ci:local)
 *   bun scripts/verify-theme-tokens.mjs --write  # sync globals.css from tokens.ts
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  generateThemeCssBlocks,
  THEME_CSS_END_MARKER,
  THEME_CSS_START_MARKER,
} from "../apps/desktop/src/styles/tokens.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DESKTOP_SRC = path.join(REPO_ROOT, "apps/desktop/src");
const COMPONENTS_DIR = path.join(DESKTOP_SRC, "components");
const GLOBALS_CSS = path.join(DESKTOP_SRC, "styles/globals.css");

const writeMode = process.argv.includes("--write");

const RAW_PALETTE_HUES = [
  "slate",
  "gray",
  "zinc",
  "neutral",
  "stone",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
];

const COLOR_UTILITY_PREFIXES =
  "(?:bg|text|border|ring|outline|fill|stroke|from|via|to|decoration|accent|caret|divide|placeholder|shadow|inset-ring)";

const RAW_PALETTE_RE = new RegExp(
  `(?<![\\w-])(?:[a-z0-9\\[\\]()\\-_*&:]+:)*${COLOR_UTILITY_PREFIXES}-(?:${RAW_PALETTE_HUES.join("|")})-(?:50|100|200|300|400|500|600|700|800|900|950)(?:\\/[\\d.]+|\\[[^\\]]+\\])?(?![\\w-])`,
  "g",
);

const RAW_BW_RE = new RegExp(
  `(?<![\\w-])(?:[a-z0-9\\[\\]()\\-_*&:]+:)*${COLOR_UTILITY_PREFIXES}-(?:white|black)(?:\\/[\\d.]+|\\[[^\\]]+\\])?(?![\\w-])`,
  "g",
);

const INLINE_COLOR_RE =
  /(?<![\w-])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F\w])|\b(?:rgba?|hsla?)\(\s*[^)]+\)/g;

/** Strip JS/TS comments while preserving line numbers for accurate reporting. */
function stripCommentsPreserveLines(source) {
  let out = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (inSingle) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }

    if (inDouble) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }

    if (inTemplate) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "`") inTemplate = false;
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (
        i < source.length &&
        !(source[i] === "*" && source[i + 1] === "/")
      ) {
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < source.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }

    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;

    out += ch;
    i++;
  }

  return out;
}

function walkFiles(dir, extensions) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      results.push(...walkFiles(full, extensions));
    } else if (
      extensions.some((ext) => entry.name.endsWith(ext)) &&
      !entry.name.includes(".test.") &&
      !entry.name.includes(".spec.")
    ) {
      results.push(full);
    }
  }
  return results;
}

function syncOrVerifyGlobalsCss() {
  const css = readFileSync(GLOBALS_CSS, "utf8");
  const startIdx = css.indexOf(THEME_CSS_START_MARKER);
  const endIdx = css.indexOf(THEME_CSS_END_MARKER);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return [
      `globals.css is missing theme token markers (${THEME_CSS_START_MARKER} ... ${THEME_CSS_END_MARKER}).`,
    ];
  }

  const expected = generateThemeCssBlocks();
  const actual = css.slice(startIdx, endIdx + THEME_CSS_END_MARKER.length);

  if (actual !== expected) {
    if (writeMode) {
      const updated =
        css.slice(0, startIdx) +
        expected +
        css.slice(endIdx + THEME_CSS_END_MARKER.length);
      writeFileSync(GLOBALS_CSS, updated, "utf8");
      console.log(
        `Updated ${path.relative(REPO_ROOT, GLOBALS_CSS)} from tokens.ts`,
      );
      return [];
    }
    return [
      `${path.relative(REPO_ROOT, GLOBALS_CSS)} is out of sync with apps/desktop/src/styles/tokens.ts. Run \`bun run theme:sync\`.`,
    ];
  }

  if (!actual.includes("--color-*: initial;")) {
    return [
      `${path.relative(REPO_ROOT, GLOBALS_CSS)} must contain \`--color-*: initial;\` inside @theme.`,
    ];
  }

  return [];
}

function findViolations() {
  const errors = [];

  // 1. Check raw Tailwind palette & white/black utilities across desktop src
  const srcFiles = walkFiles(DESKTOP_SRC, [".ts", ".tsx", ".css"]);
  for (const file of srcFiles) {
    const raw = readFileSync(file, "utf8");
    const stripped = file.endsWith(".css")
      ? raw
      : stripCommentsPreserveLines(raw);
    const lines = stripped.split("\n");
    const rel = path.relative(REPO_ROOT, file);

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const paletteMatches = line.match(RAW_PALETTE_RE);
      if (paletteMatches) {
        errors.push(
          `${rel}:${idx + 1}: disallowed raw Tailwind palette class(es): ${paletteMatches.join(", ")}`,
        );
      }
      const bwMatches = line.match(RAW_BW_RE);
      if (bwMatches) {
        errors.push(
          `${rel}:${idx + 1}: disallowed raw white/black color class(es): ${bwMatches.join(", ")}`,
        );
      }
    }
  }

  // 2. Check inline color literals in desktop components
  const componentFiles = walkFiles(COMPONENTS_DIR, [".ts", ".tsx"]);
  for (const file of componentFiles) {
    const raw = readFileSync(file, "utf8");
    const stripped = stripCommentsPreserveLines(raw);
    const lines = stripped.split("\n");
    const rel = path.relative(REPO_ROOT, file);

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const matches = line.match(INLINE_COLOR_RE);
      if (matches) {
        errors.push(
          `${rel}:${idx + 1}: disallowed inline color literal(s): ${matches.join(", ")} (use tokenVar() from @/styles/tokens)`,
        );
      }
    }
  }

  return errors;
}

const cssErrors = syncOrVerifyGlobalsCss();
if (writeMode) {
  if (cssErrors.length > 0) {
    console.error(cssErrors.join("\n"));
    process.exit(1);
  }
  process.exit(0);
}

const violations = [...cssErrors, ...findViolations()];
if (violations.length > 0) {
  console.error(
    `Theme token verification failed with ${violations.length} violation(s):\n`,
  );
  for (const v of violations.slice(0, 60)) {
    console.error(`  - ${v}`);
  }
  if (violations.length > 60) {
    console.error(`  ... and ${violations.length - 60} more.`);
  }
  process.exit(1);
}

console.log(
  "theme token contract: globals.css synced with tokens.ts, --color-*: initial enabled, 0 raw palette classes, 0 inline color literals in components.",
);
