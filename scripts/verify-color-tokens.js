#!/usr/bin/env node
/**
 * Color token contract: every desktop component must consume semantic tokens
 * from `apps/desktop/src/styles/globals.css` rather than raw Tailwind palette
 * classes, raw white/black classes, or inline hex/rgb()/rgba()/hsl()/hsla()
 * literals.
 *
 * Raw palette utilities (especially unpaired dark-first shades like
 * `text-emerald-200` or `text-red-400`) silently break Light Mode contrast.
 * Centralizing colors in `globals.css` keeps Light and Dark themes legible and
 * verifiable by the WCAG AA contrast test suite.
 *
 * Explicit exemptions are permitted only for syntax highlighting or external
 * data visualization where raw colors are required, and any stale exemption
 * that no longer matches fails this check so the list cannot rot.
 *
 * Run: bun run tokens:verify     (add --verbose to print scanned file counts)
 */

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const COMPONENTS_DIR = "apps/desktop/src/components";
const VERBOSE = process.argv.includes("--verbose");

const PALETTE_NAMES = [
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
].join("|");

const UTILITY_PREFIXES = [
  "bg",
  "text",
  "border",
  "ring",
  "fill",
  "stroke",
  "from",
  "to",
  "via",
  "divide",
  "outline",
  "decoration",
  "accent",
  "caret",
  "shadow",
].join("|");

const VARIANT_PREFIX =
  "(?:(?:dark|hover|focus|active|group-hover|focus-visible|focus-within|disabled|before|after|placeholder|selection|open|closed|checked|selected|data-\\[[^\\]]+\\]|aria-\\[[^\\]]+\\]|peer-[a-z-]+|group-[a-z-]+):)*";

const RAW_PALETTE_RE = new RegExp(
  `(?:^|[\\s"'\`{,(])(${VARIANT_PREFIX}(?:${UTILITY_PREFIXES})-(?:${PALETTE_NAMES})-(?:50|100|200|300|400|500|600|700|800|900|950)(?:\\/\\d+)?)(?=$|[\\s"'\`}),;])`,
  "g",
);

const RAW_BW_RE = new RegExp(
  `(?:^|[\\s"'\`{,(])(${VARIANT_PREFIX}(?:${UTILITY_PREFIXES})-(?:white|black)(?:\\/\\d+)?)(?=$|[\\s"'\`}),;])`,
  "g",
);

const INLINE_COLOR_RE =
  /(?:#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b|rgba?\s*\([^)]+\)|hsla?\s*\([^)]+\))/g;

/**
 * Explicit, documented exemptions (only for syntax highlighting or external
 * data visualization where raw colors are strictly required).
 * Each entry: { file: "apps/desktop/src/components/...", match: "...", reason: "..." }
 */
const EXEMPTIONS = [];

/**
 * Replace JS/TS line and block comments with spaces (preserving newlines) so
 * comments such as `// React error #185` do not trigger false positives while
 * keeping string literals intact.
 */
function stripCommentsPreserveLines(source) {
  let out = "";
  let i = 0;
  let quote = null;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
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
        i += 1;
      }
      if (i < source.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function collectComponentFiles(dirRel) {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(ROOT, rel);
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = path.posix.join(rel, entry.name);
      if (entry.isDirectory()) {
        walk(childRel);
      } else if (/\.(tsx?|jsx?)$/.test(entry.name)) {
        out.push(childRel);
      }
    }
  };
  walk(dirRel);
  out.sort();
  return out;
}

function main() {
  const files = collectComponentFiles(COMPONENTS_DIR);
  if (files.length === 0) {
    console.error(
      `Color token contract failed: no files found in ${COMPONENTS_DIR}`,
    );
    process.exit(1);
  }

  const usedExemptions = new Set();
  const violations = [];

  const isExempt = (file, token) => {
    const idx = EXEMPTIONS.findIndex(
      (ex) => ex.file === file && ex.match === token,
    );
    if (idx !== -1) {
      usedExemptions.add(idx);
      return true;
    }
    return false;
  };

  for (const file of files) {
    const raw = fs.readFileSync(path.join(ROOT, file), "utf8");
    const stripped = stripCommentsPreserveLines(raw);
    const lines = stripped.split("\n");

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNo = i + 1;

      for (const m of line.matchAll(RAW_PALETTE_RE)) {
        const token = m[1];
        if (!isExempt(file, token)) {
          violations.push({
            file,
            line: lineNo,
            kind: "raw Tailwind palette class",
            token,
          });
        }
      }

      for (const m of line.matchAll(RAW_BW_RE)) {
        const token = m[1];
        if (!isExempt(file, token)) {
          violations.push({
            file,
            line: lineNo,
            kind: "raw white/black utility class",
            token,
          });
        }
      }

      for (const m of line.matchAll(INLINE_COLOR_RE)) {
        const token = m[0];
        if (!isExempt(file, token)) {
          violations.push({
            file,
            line: lineNo,
            kind: "inline color literal",
            token,
          });
        }
      }
    }
  }

  const staleExemptions = [];
  for (let i = 0; i < EXEMPTIONS.length; i += 1) {
    if (!usedExemptions.has(i)) {
      staleExemptions.push(EXEMPTIONS[i]);
    }
  }

  if (violations.length > 0 || staleExemptions.length > 0) {
    if (violations.length > 0) {
      console.error(
        `\nColor token contract failed (${violations.length} violations):`,
      );
      for (const v of violations) {
        console.error(`- ${v.file}:${v.line}: ${v.kind} \`${v.token}\``);
      }
      console.error(
        "\nReplace raw palette classes and inline color literals with semantic tokens defined in apps/desktop/src/styles/globals.css.",
      );
    }
    if (staleExemptions.length > 0) {
      console.error(
        `\nStale color token exemptions (${staleExemptions.length}):`,
      );
      for (const ex of staleExemptions) {
        console.error(
          `- ${ex.file}: \`${ex.match}\` (${ex.reason}) no longer matches — remove it`,
        );
      }
    }
    process.exit(1);
  }

  if (VERBOSE) {
    console.log(
      `note: scanned ${files.length} component files under ${COMPONENTS_DIR} (${EXEMPTIONS.length} exemptions)`,
    );
  }
  console.log(
    `color token contract: ${files.length} component files — 0 raw palette classes, 0 inline color literals`,
  );
}

main();
