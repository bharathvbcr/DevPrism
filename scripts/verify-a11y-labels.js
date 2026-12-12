#!/usr/bin/env node
/**
 * Static accessibility labeling verifier for DevPrism desktop UI components.
 *
 * Enforces WCAG 2.2 Level A programmatic labeling (SC 1.3.1, 3.3.2, 4.1.2):
 *  - Form controls (Input, input, Textarea, textarea, select, Checkbox, Switch)
 *    must have an accessible name via id (paired with Label/label), wrapping
 *    Label/label, aria-label, or aria-labelledby.
 *  - SelectTrigger (Radix button[role="combobox"]) must have aria-labelledby or
 *    aria-label (ARIA16).
 *  - Label / label elements must be associated with a control via htmlFor or
 *    by wrapping a control (H44).
 *  - Icon-only button / Button elements must provide aria-label or
 *    aria-labelledby (ARIA6).
 *
 * Usage:
 *   node scripts/verify-a11y-labels.js
 */

const fs = require("node:fs");
const path = require("node:path");
const parser = require("@babel/parser");

const FORM_CONTROLS = new Set([
  "Input",
  "input",
  "Textarea",
  "textarea",
  "select",
  "Checkbox",
  "Switch",
]);

const LABEL_ELEMENTS = new Set(["Label", "label"]);
const BUTTON_ELEMENTS = new Set(["Button", "button"]);
const SELECT_TRIGGER_ELEMENTS = new Set(["SelectTrigger"]);

function getJsxTagName(nameNode) {
  if (!nameNode) return null;
  if (nameNode.type === "JSXIdentifier") return nameNode.name;
  if (nameNode.type === "JSXMemberExpression") {
    return `${getJsxTagName(nameNode.object)}.${nameNode.property.name}`;
  }
  return null;
}

function getAttr(openingElement, name) {
  return openingElement.attributes.find(
    (attr) =>
      attr.type === "JSXAttribute" &&
      attr.name &&
      attr.name.type === "JSXIdentifier" &&
      attr.name.name === name,
  );
}

function hasAttr(openingElement, name) {
  return Boolean(getAttr(openingElement, name));
}

function hasSpreadAttr(openingElement) {
  return openingElement.attributes.some(
    (attr) => attr.type === "JSXSpreadAttribute",
  );
}

function getStaticStringAttr(openingElement, name) {
  const attr = getAttr(openingElement, name);
  if (!attr || !attr.value) return null;
  if (attr.value.type === "StringLiteral") return attr.value.value;
  if (
    attr.value.type === "JSXExpressionContainer" &&
    attr.value.expression.type === "StringLiteral"
  ) {
    return attr.value.expression.value;
  }
  return null;
}

function isTruthyBooleanAttr(openingElement, name) {
  const attr = getAttr(openingElement, name);
  if (!attr) return false;
  if (attr.value === null) return true;
  if (attr.value.type === "StringLiteral") {
    return attr.value.value === "true";
  }
  if (attr.value.type === "JSXExpressionContainer") {
    const expr = attr.value.expression;
    if (expr.type === "BooleanLiteral") return expr.value;
  }
  return false;
}

function isIconComponentName(tagName) {
  if (!tagName) return false;
  if (tagName === "svg" || tagName === "img") return true;
  return (
    tagName.endsWith("Icon") ||
    tagName === "Icon" ||
    tagName === "Loader" ||
    tagName === "Loader2"
  );
}

/**
 * Returns true if a JSX expression subtree can only render icon elements or
 * null/falsy values (no visible text).
 */
function exprIsIconOnly(expr) {
  if (!expr) return true;
  switch (expr.type) {
    case "NullLiteral":
    case "BooleanLiteral":
    case "JSXEmptyExpression":
      return true;
    case "JSXElement":
      return elementIsIconOnly(expr);
    case "JSXFragment":
      return expr.children.every(childIsIconOnly);
    case "ConditionalExpression":
      return exprIsIconOnly(expr.consequent) && exprIsIconOnly(expr.alternate);
    case "LogicalExpression":
      return exprIsIconOnly(expr.right);
    case "ParenthesizedExpression":
      return exprIsIconOnly(expr.expression);
    default:
      return false;
  }
}

function elementIsIconOnly(jsxElement) {
  const tagName = getJsxTagName(jsxElement.openingElement.name);
  if (isIconComponentName(tagName)) return true;
  if (tagName === "span" || tagName === "div" || tagName === "i") {
    if (isTruthyBooleanAttr(jsxElement.openingElement, "aria-hidden")) {
      return true;
    }
    return jsxElement.children.every(childIsIconOnly);
  }
  return false;
}

function childIsIconOnly(child) {
  if (child.type === "JSXText") {
    return child.value.trim().length === 0;
  }
  if (child.type === "JSXElement") {
    return elementIsIconOnly(child);
  }
  if (child.type === "JSXFragment") {
    return child.children.every(childIsIconOnly);
  }
  if (child.type === "JSXExpressionContainer") {
    return exprIsIconOnly(child.expression);
  }
  return false;
}

function containsFormControl(node) {
  let found = false;
  function visit(n) {
    if (!n || typeof n !== "object" || found) return;
    if (n.type === "JSXOpeningElement") {
      const tag = getJsxTagName(n.name);
      if (FORM_CONTROLS.has(tag) || SELECT_TRIGGER_ELEMENTS.has(tag)) {
        found = true;
        return;
      }
    }
    for (const key of Object.keys(n)) {
      if (key === "loc" || key === "start" || key === "end") continue;
      const val = n[key];
      if (Array.isArray(val)) {
        for (const item of val) visit(item);
      } else if (val && typeof val === "object" && val.type) {
        visit(val);
      }
    }
  }
  visit(node);
  return found;
}

/**
 * Audit a single TSX/JSX source string and return an array of violations.
 *
 * @param {string} code
 * @param {string} filePath
 * @returns {Array<{ file: string, line: number, rule: string, message: string }>}
 */
function auditSource(code, filePath) {
  const violations = [];
  const ast = parser.parse(code, {
    sourceType: "module",
    plugins: ["typescript", "jsx"],
  });

  function walk(node, ancestors) {
    if (!node || typeof node !== "object") return;

    if (node.type === "JSXElement") {
      const opening = node.openingElement;
      const tagName = getJsxTagName(opening.name);
      const line = opening.loc ? opening.loc.start.line : 0;
      const inLabel = ancestors.some(
        (a) =>
          a.type === "JSXElement" &&
          LABEL_ELEMENTS.has(getJsxTagName(a.openingElement.name)),
      );

      // 1. Check Label / label association
      if (LABEL_ELEMENTS.has(tagName)) {
        if (
          !hasAttr(opening, "htmlFor") &&
          !hasSpreadAttr(opening) &&
          !containsFormControl(node)
        ) {
          violations.push({
            file: filePath,
            line,
            rule: "label-control-association",
            message: `<${tagName}> must have htmlFor or wrap a form control (WCAG 1.3.1 / H44).`,
          });
        }
      }

      // 2. Check SelectTrigger programmatic name
      if (SELECT_TRIGGER_ELEMENTS.has(tagName)) {
        const hasName =
          hasAttr(opening, "aria-label") ||
          hasAttr(opening, "aria-labelledby") ||
          hasSpreadAttr(opening);
        if (!hasName) {
          violations.push({
            file: filePath,
            line,
            rule: "select-trigger-label",
            message: `<SelectTrigger> must have aria-labelledby or aria-label (WCAG 4.1.2 / ARIA16).`,
          });
        }
      }

      // 3. Check form controls (Input, input, Textarea, textarea, select, Checkbox, Switch)
      if (FORM_CONTROLS.has(tagName)) {
        const inputType = getStaticStringAttr(opening, "type");
        const isHidden =
          inputType === "hidden" ||
          inputType === "file" ||
          isTruthyBooleanAttr(opening, "aria-hidden");
        if (!isHidden) {
          const hasName =
            hasAttr(opening, "id") ||
            hasAttr(opening, "aria-label") ||
            hasAttr(opening, "aria-labelledby") ||
            hasSpreadAttr(opening) ||
            inLabel;
          if (!hasName) {
            violations.push({
              file: filePath,
              line,
              rule: "control-accessible-name",
              message: `<${tagName}> must have an id (paired with a label), aria-label, or aria-labelledby (WCAG 1.3.1 / 3.3.2 / 4.1.2).`,
            });
          }
        }
      }

      // 4. Check icon-only buttons
      if (BUTTON_ELEMENTS.has(tagName)) {
        const skip =
          isTruthyBooleanAttr(opening, "aria-hidden") ||
          hasAttr(opening, "asChild") ||
          hasAttr(opening, "aria-label") ||
          hasAttr(opening, "aria-labelledby") ||
          hasSpreadAttr(opening);
        if (!skip && node.children.length > 0) {
          const hasNonWhitespaceChild = node.children.some(
            (c) => c.type !== "JSXText" || c.value.trim().length > 0,
          );
          if (hasNonWhitespaceChild && node.children.every(childIsIconOnly)) {
            violations.push({
              file: filePath,
              line,
              rule: "icon-button-label",
              message: `Icon-only <${tagName}> must provide aria-label or aria-labelledby (WCAG 4.1.2 / ARIA6).`,
            });
          }
        }
      }
    }

    const nextAncestors =
      node.type === "JSXElement" ? [...ancestors, node] : ancestors;
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "start" || key === "end") continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) walk(item, nextAncestors);
      } else if (val && typeof val === "object" && val.type) {
        walk(val, nextAncestors);
      }
    }
  }

  walk(ast.program, []);
  return violations;
}

function collectTsxFiles(dir, results = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === "__tests__" ||
        entry.name === "node_modules" ||
        entry.name === "dist"
      ) {
        continue;
      }
      // Exclude shared UI primitive wrappers (ui/select.tsx, ui/dropdown-menu.tsx, etc.)
      if (entry.name === "ui" && path.basename(dir) === "components") {
        continue;
      }
      collectTsxFiles(fullPath, results);
    } else if (entry.isFile() && entry.name.endsWith(".tsx")) {
      if (
        entry.name.endsWith(".test.tsx") ||
        entry.name.endsWith(".spec.tsx")
      ) {
        continue;
      }
      results.push(fullPath);
    }
  }
  return results;
}

function auditDirectory(rootDir) {
  const files = collectTsxFiles(rootDir);
  const allViolations = [];
  for (const file of files) {
    const code = fs.readFileSync(file, "utf8");
    const relPath = path.relative(process.cwd(), file);
    allViolations.push(...auditSource(code, relPath));
  }
  return { fileCount: files.length, violations: allViolations };
}

if (require.main === module) {
  const targetDir = path.resolve(__dirname, "../apps/desktop/src");
  const { fileCount, violations } = auditDirectory(targetDir);
  if (violations.length > 0) {
    console.error(
      `[a11y:verify] Found ${violations.length} programmatic labeling violation(s) across ${fileCount} files:\n`,
    );
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message}`);
    }
    process.exit(1);
  }
  console.log(
    `[a11y:verify] OK — 0 programmatic labeling violations across ${fileCount} TSX files.`,
  );
}

module.exports = { auditSource, auditDirectory };
