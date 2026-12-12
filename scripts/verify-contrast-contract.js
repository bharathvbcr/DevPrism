#!/usr/bin/env node
/**
 * Static contrast contract check for the desktop UI.
 *
 * Enforces WCAG 2.2 SC 1.4.3 / SC 1.4.11 token hygiene across TSX/TS components:
 *   1. Disallows `text-muted-foreground/<N>` opacity modifiers (including
 *      `placeholder:text-muted-foreground/<N>` and pseudo-element variants)
 *      unless explicitly allowlisted for decorative or disabled states.
 *   2. Disallows pairing `bg-warning/<N>` tinted backgrounds with
 *      `text-warning-foreground` (which is tuned for solid `bg-warning` fills).
 *   3. Disallows bare `text-warning`, `text-success`, and `text-destructive`
 *      foreground classes (including variant prefixes, `!` modifiers, and `/<N>`
 *      opacity modifiers) regardless of whether the background class is on the
 *      same line or a parent container — use `text-warning-text`,
 *      `text-success-text`, and `text-destructive-text` instead.
 *   4. Disallows opacity modifiers on `text-*-text/<N>` status foreground tokens
 *      and removed `text-*-tint-foreground` aliases.
 *
 * Run: bun run contrast:verify     (add --verbose to print scan statistics)
 */

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const VERBOSE = process.argv.includes("--verbose");

/**
 * Explicit allowlist for decorative or disabled-only exceptions.
 * Format: "<repo-relative-path>:<line>" -> reason.
 * Any entry that no longer matches a real occurrence fails the contract so
 * stale exceptions cannot linger.
 */
const ALLOWED_EXCEPTIONS = {};

const errors = [];
const notes = [];
const matchedAllowlistKeys = new Set();

function fail(where, message) {
  errors.push(`${where}: ${message}`);
}

function note(message) {
  notes.push(message);
}

function collectSourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name === "__tests__"
      ) {
        continue;
      }
      collectSourceFiles(abs, out);
      continue;
    }
    if (!/\.(tsx|ts)$/.test(entry.name)) continue;
    if (/\.test\.(tsx|ts)$/.test(entry.name)) continue;
    out.push(abs);
  }
  return out;
}

/**
 * Split a line into standalone Tailwind class tokens by whitespace/quotes/backticks.
 * Returns null if the line is a single-line comment.
 */
function isCommentLine(trimmed) {
  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("{/*")
  );
}

function checkFile(absPath) {
  const rel = path.relative(ROOT, absPath).split(path.sep).join("/");
  const lines = fs.readFileSync(absPath, "utf8").split("\n");

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || isCommentLine(trimmed)) continue;

    const location = `${rel}:${i + 1}`;

    // Rule 1: Disallow text-muted-foreground/<N> opacity modifiers.
    const mutedOpacityMatch = line.match(
      /(?:^|[\s"'`:])((?:[a-z-]+:)*text-muted-foreground\/\d+)\b/,
    );
    if (mutedOpacityMatch) {
      if (location in ALLOWED_EXCEPTIONS) {
        matchedAllowlistKeys.add(location);
      } else {
        fail(
          location,
          `disallowed muted-foreground opacity modifier \`${mutedOpacityMatch[1]}\` — use full-opacity \`text-muted-foreground\` (or allowlist in scripts/verify-contrast-contract.js if strictly decorative/disabled)`,
        );
      }
    }

    // Rule 2: Disallow bg-warning/<N> paired with text-warning-foreground.
    if (
      /(?:^|[\s"'`])bg-warning\/\d+\b/.test(line) &&
      /(?:^|[\s"'`])text-warning-foreground\b/.test(line)
    ) {
      if (location in ALLOWED_EXCEPTIONS) {
        matchedAllowlistKeys.add(location);
      } else {
        fail(
          location,
          "pairs tinted `bg-warning/<N>` with `text-warning-foreground` (solid-fill token) — use `text-warning-text`",
        );
      }
    }

    // Rule 3: Disallow bare `text-warning`, `text-success`, and `text-destructive`
    // classes (including variant prefixes, `!` modifiers, and `/<N>` opacity
    // modifiers) regardless of where the background class is declared.
    const bareStatusTextRe =
      /(?:^|[\s"'`])((?:[^\s"'`]*:)?!?text-(warning|success|destructive)(?:\/\d+)?!?)(?=$|[\s"'`])/g;
    for (const match of line.matchAll(bareStatusTextRe)) {
      if (location in ALLOWED_EXCEPTIONS) {
        matchedAllowlistKeys.add(location);
      } else {
        const token = match[1];
        const status = match[2];
        fail(
          location,
          `disallowed status foreground token \`${token}\` — use \`text-${status}-text\` (full opacity) so light and dark surfaces meet WCAG 2.2 AA`,
        );
      }
    }

    // Rule 4: Disallow opacity modifiers on `text-(warning|success|destructive)-text/<N>`
    // and removed `text-(warning|destructive)-tint-foreground` aliases.
    const statusTextOpacityRe =
      /(?:^|[\s"'`])((?:[^\s"'`]*:)?!?text-(warning|success|destructive)-text\/\d+!?)(?=$|[\s"'`])/g;
    for (const match of line.matchAll(statusTextOpacityRe)) {
      if (location in ALLOWED_EXCEPTIONS) {
        matchedAllowlistKeys.add(location);
      } else {
        const token = match[1];
        const status = match[2];
        fail(
          location,
          `disallowed status text opacity modifier \`${token}\` — use full-opacity \`text-${status}-text\``,
        );
      }
    }

    const legacyTintAliasRe =
      /(?:^|[\s"'`])((?:[^\s"'`]*:)?!?text-(warning|destructive)-tint-foreground(?:\/\d+)?!?)(?=$|[\s"'`])/g;
    for (const match of line.matchAll(legacyTintAliasRe)) {
      if (location in ALLOWED_EXCEPTIONS) {
        matchedAllowlistKeys.add(location);
      } else {
        const token = match[1];
        const status = match[2];
        fail(
          location,
          `removed legacy alias \`${token}\` — use \`text-${status}-text\``,
        );
      }
    }
  }
}

function main() {
  const srcRoot = path.join(ROOT, "apps/desktop/src");
  if (!fs.existsSync(srcRoot)) {
    fail("contract", `source directory not found: ${srcRoot}`);
  } else {
    const files = collectSourceFiles(srcRoot).sort();
    if (files.length < 20) {
      fail(
        "contract",
        `found only ${files.length} source files under apps/desktop/src; this check examined almost nothing`,
      );
    }
    for (const file of files) {
      checkFile(file);
    }
    if (VERBOSE) {
      note(
        `scanned ${files.length} TS/TSX files under apps/desktop/src (${Object.keys(ALLOWED_EXCEPTIONS).length} allowlisted)`,
      );
    }
  }

  for (const [key, reason] of Object.entries(ALLOWED_EXCEPTIONS)) {
    if (!matchedAllowlistKeys.has(key)) {
      fail(
        "contract",
        `${key} is allowlisted ("${reason}") but no longer matches; remove the stale entry`,
      );
    }
  }

  for (const n of notes) console.log(`note: ${n}`);

  if (errors.length > 0) {
    console.error(`\nContrast contract failed (${errors.length}):`);
    for (const e of errors) console.error(`- ${e}`);
    console.error(
      "\nUse calibrated semantic tokens (`text-muted-foreground`, `text-warning-text`, `text-success-text`, `text-destructive-text`) so both Light and Dark themes pass WCAG 2.2 AA.",
    );
    process.exit(1);
  }

  console.log("contrast contract: all checked TS/TSX files pass");
}

main();
