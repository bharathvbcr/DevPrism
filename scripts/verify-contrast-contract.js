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
 *   3. Disallows pairing non-interactive tinted `bg-destructive/<N>` (<= 20%)
 *      with bare `text-destructive` instead of `text-destructive-tint-foreground`
 *      (or `text-destructive-text`).
 *   4. Disallows opacity modifiers on status foreground text
 *      (`text-warning/<N>`, `text-success/<N>`, `text-destructive/<N>`), which
 *      can reduce effective contrast below WCAG AA 4.5:1.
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
          "pairs tinted `bg-warning/<N>` with `text-warning-foreground` (solid-fill token) — use `text-warning-tint-foreground` (or `text-warning-text`)",
        );
      }
    }

    // Rule 3: Disallow non-hover/non-focus tinted bg-destructive/<N> (<=20%)
    // paired with bare text-destructive on the same element.
    const destructiveTintMatch = line.match(
      /(?:^|[\s"'`])bg-destructive\/(\d+)\b/,
    );
    if (
      destructiveTintMatch &&
      Number(destructiveTintMatch[1]) <= 20 &&
      /(?:^|[\s"'`])text-destructive(?=$|[\s"'`])/.test(line)
    ) {
      if (location in ALLOWED_EXCEPTIONS) {
        matchedAllowlistKeys.add(location);
      } else {
        fail(
          location,
          `pairs tinted \`bg-destructive/${destructiveTintMatch[1]}\` with bare \`text-destructive\` — use \`text-destructive-tint-foreground\` (or \`text-destructive-text\`) for WCAG AA contrast`,
        );
      }
    }

    // Rule 4: Disallow opacity modifiers on status foreground text
    // (`text-warning/<N>`, `text-success/<N>`, `text-destructive/<N>`).
    const statusOpacityMatch = line.match(
      /(?:^|[\s"'`:])((?:[a-z-]+:)*text-(?:warning|success|destructive)\/\d+)\b/,
    );
    if (statusOpacityMatch) {
      if (location in ALLOWED_EXCEPTIONS) {
        matchedAllowlistKeys.add(location);
      } else {
        fail(
          location,
          `disallowed status text opacity modifier \`${statusOpacityMatch[1]}\` — use full-opacity \`text-warning\`, \`text-success\`, or \`text-destructive\` so effective contrast stays >= 4.5:1`,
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
      "\nUse full-opacity calibrated semantic tokens (`text-muted-foreground`, `text-warning`, `text-success`, `text-destructive`) so both Light and Dark themes pass WCAG 2.2 AA.",
    );
    process.exit(1);
  }

  console.log("contrast contract: all checked TS/TSX files pass");
}

main();
