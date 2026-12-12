import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const CONTROL_TAGS = new Set([
  "input",
  "textarea",
  "select",
  "Input",
  "Textarea",
  "SelectTrigger",
  "Checkbox",
]);

const LABEL_WRAPPER_TAGS = new Set([
  "label",
  "Label",
  "Field",
  "SettingsField",
]);

const LABEL_TAGS = new Set(["label", "Label"]);

interface ParsedTag {
  kind: "open" | "self-closing" | "close";
  name: string;
  line: number;
  attrs: Map<string, string | true>;
  spreads: string[];
}

interface UnlabeledControl {
  file: string;
  line: number;
  tag: string;
}

/** Collect all non-test `.tsx` files under `dir`. */
function collectTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      results.push(...collectTsxFiles(full));
    } else if (entry.name.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results.sort();
}

/** Skip a quoted string (`"..."` or `'...'`) starting at `index`. */
function skipString(src: string, index: number): number {
  const quote = src[index];
  let i = index + 1;
  while (i < src.length) {
    if (src[i] === "\\") {
      i += 2;
      continue;
    }
    if (src[i] === quote) return i + 1;
    i++;
  }
  return i;
}

/** Skip a template literal (`` `...` ``) starting at `index`, handling `${...}`. */
function skipTemplateLiteral(src: string, index: number): number {
  let i = index + 1;
  while (i < src.length) {
    if (src[i] === "\\") {
      i += 2;
      continue;
    }
    if (src[i] === "`") return i + 1;
    if (src[i] === "$" && src[i + 1] === "{") {
      i = skipBalancedBraces(src, i + 1);
      continue;
    }
    i++;
  }
  return i;
}

/** Skip balanced `{ ... }` starting at `{`. */
function skipBalancedBraces(src: string, index: number): number {
  let depth = 0;
  let i = index;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      i = skipString(src, i);
      continue;
    }
    if (ch === "`") {
      i = skipTemplateLiteral(src, i);
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return i;
}

function isIdentStart(ch: string): boolean {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

function isIdentPart(ch: string): boolean {
  return (
    isIdentStart(ch) ||
    (ch >= "0" && ch <= "9") ||
    ch === "-" ||
    ch === "." ||
    ch === ":"
  );
}

function normalizeExpr(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * Lightweight JSX tag scanner that skips comments, strings, and balanced `{...}`
 * expressions so `>` inside arrow functions or comparisons inside attributes does
 * not terminate a JSX tag prematurely.
 */
function scanJsxTags(src: string): ParsedTag[] {
  const tags: ParsedTag[] = [];
  const lineOffsets: number[] = [0];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "\n") lineOffsets.push(i + 1);
  }

  function lineOf(offset: number): number {
    let lo = 0;
    let hi = lineOffsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineOffsets[mid] <= offset) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return hi + 1;
  }

  let i = 0;
  while (i < src.length) {
    const ch = src[i];

    // Skip JS comments
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }

    // Skip JS string & template literals outside JSX
    if (ch === '"' || ch === "'") {
      i = skipString(src, i);
      continue;
    }
    if (ch === "`") {
      i = skipTemplateLiteral(src, i);
      continue;
    }

    if (ch !== "<") {
      i++;
      continue;
    }

    const startOffset = i;

    // Closing tag: </TagName>
    if (src[i + 1] === "/" && isIdentStart(src[i + 2] ?? "")) {
      let j = i + 2;
      while (j < src.length && isIdentPart(src[j])) j++;
      const name = src.slice(i + 2, j);
      while (j < src.length && /\s/.test(src[j])) j++;
      if (src[j] === ">") {
        tags.push({
          kind: "close",
          name,
          line: lineOf(startOffset),
          attrs: new Map(),
          spreads: [],
        });
        i = j + 1;
        continue;
      }
    }

    // Opening or self-closing tag: <TagName ...>
    if (!isIdentStart(src[i + 1] ?? "")) {
      i++;
      continue;
    }

    let j = i + 1;
    while (j < src.length && isIdentPart(src[j])) j++;
    const name = src.slice(i + 1, j);

    // Only parse tags we care about (controls and label/field wrappers)
    if (!CONTROL_TAGS.has(name) && !LABEL_WRAPPER_TAGS.has(name)) {
      i = j;
      continue;
    }

    // Avoid matching TypeScript generic parameters like `useRef<HTMLInputElement>`
    // or `Map<string, Input>` where the character before `<` is an identifier/closing bracket.
    const prevNonSpaceIdx = (() => {
      let k = startOffset - 1;
      while (k >= 0 && /\s/.test(src[k])) k--;
      return k;
    })();
    if (
      prevNonSpaceIdx >= 0 &&
      /[A-Za-z0-9_$\])]/.test(src[prevNonSpaceIdx]) &&
      // `return <Input` or `=> <Input` or `&& <Input` or `? <Input` are valid JSX
      !/\b(return|case|yield|await|of|in|else)$/.test(
        src.slice(Math.max(0, prevNonSpaceIdx - 8), prevNonSpaceIdx + 1),
      )
    ) {
      i = j;
      continue;
    }

    // Next char after tag name must be whitespace, `/`, or `>`
    const nextCh = src[j] ?? "";
    if (!/[\s/>]/.test(nextCh)) {
      i = j;
      continue;
    }

    const attrs = new Map<string, string | true>();
    const spreads: string[] = [];
    let closed = false;
    let selfClosing = false;

    while (j < src.length) {
      while (j < src.length && /\s/.test(src[j])) j++;
      if (j >= src.length) break;

      if (src[j] === "/" && src[j + 1] === ">") {
        selfClosing = true;
        closed = true;
        j += 2;
        break;
      }
      if (src[j] === ">") {
        closed = true;
        j += 1;
        break;
      }

      // Spread attribute: {...props}
      if (src[j] === "{") {
        const end = skipBalancedBraces(src, j);
        const inner = normalizeExpr(src.slice(j + 1, end - 1));
        if (inner.startsWith("...")) {
          spreads.push(inner.slice(3).trim());
        }
        j = end;
        continue;
      }

      // Named attribute
      if (isIdentStart(src[j])) {
        const attrStart = j;
        while (j < src.length && isIdentPart(src[j])) j++;
        const attrName = src.slice(attrStart, j);
        while (j < src.length && /\s/.test(src[j])) j++;
        if (src[j] === "=") {
          j++;
          while (j < src.length && /\s/.test(src[j])) j++;
          if (src[j] === '"' || src[j] === "'") {
            const end = skipString(src, j);
            attrs.set(attrName, src.slice(j + 1, end - 1));
            j = end;
          } else if (src[j] === "{") {
            const end = skipBalancedBraces(src, j);
            attrs.set(attrName, normalizeExpr(src.slice(j + 1, end - 1)));
            j = end;
          }
        } else {
          attrs.set(attrName, true);
        }
        continue;
      }

      // Unexpected token inside tag (likely a TS generic or comparison, not JSX)
      break;
    }

    if (closed) {
      tags.push({
        kind: selfClosing ? "self-closing" : "open",
        name,
        line: lineOf(startOffset),
        attrs,
        spreads,
      });
      i = j;
    } else {
      i = startOffset + 1;
    }
  }

  return tags;
}

/** Find all interactive form controls lacking a programmatic accessible name. */
function findUnlabeledControls(
  src: string,
  fileLabel: string,
): UnlabeledControl[] {
  const tags = scanJsxTags(src);

  const labelHtmlFors = new Set<string>();
  for (const tag of tags) {
    if (
      (tag.kind === "open" || tag.kind === "self-closing") &&
      LABEL_TAGS.has(tag.name)
    ) {
      const htmlFor = tag.attrs.get("htmlFor");
      if (typeof htmlFor === "string" && htmlFor.length > 0) {
        labelHtmlFors.add(htmlFor);
      }
    }
  }

  const violations: UnlabeledControl[] = [];
  const wrapperStack: string[] = [];

  for (const tag of tags) {
    if (tag.kind === "close") {
      if (
        LABEL_WRAPPER_TAGS.has(tag.name) &&
        wrapperStack[wrapperStack.length - 1] === tag.name
      ) {
        wrapperStack.pop();
      }
      continue;
    }

    if (tag.kind === "open" && LABEL_WRAPPER_TAGS.has(tag.name)) {
      wrapperStack.push(tag.name);
      continue;
    }

    if (!CONTROL_TAGS.has(tag.name)) continue;

    // Hidden inputs are non-interactive
    if (tag.name === "input" && tag.attrs.get("type") === "hidden") continue;

    const ariaLabel = tag.attrs.get("aria-label");
    const ariaLabelledBy = tag.attrs.get("aria-labelledby");
    const idAttr = tag.attrs.get("id");
    const hasMatchingLabel =
      typeof idAttr === "string" && labelHtmlFors.has(idAttr);
    const insideLabelWrapper = wrapperStack.length > 0;
    const forwardsAccessibleProps = tag.spreads.some(
      (s) =>
        s.includes("fieldProps") ||
        s === "props" ||
        s === "rest" ||
        s.includes("inputProps"),
    );

    const hasAccessibleName = Boolean(
      (typeof ariaLabel === "string" && ariaLabel.length > 0) ||
        (typeof ariaLabelledBy === "string" && ariaLabelledBy.length > 0) ||
        hasMatchingLabel ||
        insideLabelWrapper ||
        forwardsAccessibleProps,
    );

    if (!hasAccessibleName) {
      violations.push({
        file: fileLabel,
        line: tag.line,
        tag: tag.name,
      });
    }
  }

  return violations;
}

describe("form control accessible labeling WCAG 2.2 guard", () => {
  const desktopSrcRoot = resolve(__dirname, "..");
  const biomePath = resolve(__dirname, "../../../../biome.json");

  it("configures Biome a11y.noLabelWithoutControl for Checkbox, Input, Textarea, and SelectTrigger", () => {
    const biome = JSON.parse(readFileSync(biomePath, "utf-8"));
    const rule = biome.linter?.rules?.a11y?.noLabelWithoutControl;

    expect(rule?.level).toBe("error");
    expect(rule?.options?.inputComponents).toEqual(
      expect.arrayContaining([
        "Checkbox",
        "Input",
        "Textarea",
        "SelectTrigger",
      ]),
    );
  });

  it("reports zero unlabeled interactive form controls across all desktop TSX files", () => {
    const tsxFiles = collectTsxFiles(desktopSrcRoot);
    expect(tsxFiles.length).toBeGreaterThan(0);

    const allViolations: UnlabeledControl[] = [];
    for (const filePath of tsxFiles) {
      const rel = relative(desktopSrcRoot, filePath);
      const src = readFileSync(filePath, "utf-8");
      allViolations.push(...findUnlabeledControls(src, rel));
    }

    const formatted = allViolations
      .map((v) => `${v.file}:${v.line} <${v.tag}>`)
      .join("\n");

    expect(
      allViolations,
      `Found unlabeled form controls:\n${formatted}`,
    ).toEqual([]);
  });

  it("catches unlabeled controls and accepts WCAG-compliant labeling patterns", () => {
    const badSnippet = `
      function BadForm() {
        return (
          <div>
            <span>Name</span>
            <Input placeholder="Enter name" />
            <Textarea title="Notes" />
            <SelectTrigger><SelectValue /></SelectTrigger>
            <select><option>A</option></select>
            <input type="text" placeholder="Search" />
          </div>
        );
      }
    `;
    const violations = findUnlabeledControls(badSnippet, "bad.tsx");
    expect(violations.map((v) => v.tag)).toEqual([
      "Input",
      "Textarea",
      "SelectTrigger",
      "select",
      "input",
    ]);

    const goodSnippet = `
      function GoodForm() {
        const nameId = useId();
        return (
          <div>
            <Label htmlFor={nameId}>Name</Label>
            <Input id={nameId} onChange={(e) => setName(e.target.value)} />
            <Textarea aria-label="Notes" />
            <SelectTrigger aria-labelledby="compiler-label"><SelectValue /></SelectTrigger>
            <label><Checkbox /> Remember me</label>
            <Field label="Role"><Input value={role} /></Field>
            <input type="hidden" value="csrf" />
          </div>
        );
      }
    `;
    expect(findUnlabeledControls(goodSnippet, "good.tsx")).toEqual([]);
  });
});
