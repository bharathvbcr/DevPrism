import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { SettingsField } from "@/components/settings-field";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

const FORM_CONTROL_TAGS = new Set([
  "input",
  "Input",
  "textarea",
  "Textarea",
  "select",
  "SelectTrigger",
  "Checkbox",
  "Switch",
]);

interface UnlabeledControlViolation {
  tag: string;
  line: number;
  snippet: string;
}

/**
 * Scan TSX source for interactive form control opening tags using a balanced
 * JSX delimiter parser (handling strings, template literals, and nested `{...}`
 * expressions so `=>` inside callbacks does not prematurely close a tag).
 */
function findUnlabeledFormControls(
  source: string,
): UnlabeledControlViolation[] {
  const violations: UnlabeledControlViolation[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    // Skip single-line comments
    if (source[i] === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    // Skip block comments
    if (source[i] === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    if (source[i] === "<") {
      const match = source.slice(i).match(/^<([A-Za-z][A-Za-z0-9]*)(?=[\s/>])/);
      if (match && FORM_CONTROL_TAGS.has(match[1])) {
        const start = i;
        const tag = match[1];
        i += match[0].length;
        let braceDepth = 0;
        let quote: string | null = null;

        while (i < len) {
          const ch = source[i];
          if (quote) {
            if (ch === "\\" && i + 1 < len) {
              i += 2;
              continue;
            }
            if (ch === quote) {
              quote = null;
            }
          } else if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch;
          } else if (ch === "{") {
            braceDepth++;
          } else if (ch === "}") {
            braceDepth = Math.max(0, braceDepth - 1);
          } else if (ch === ">" && braceDepth === 0) {
            i++;
            break;
          }
          i++;
        }

        const raw = source.slice(start, i);

        // Hidden inputs are non-interactive and do not need accessible names.
        if (/\btype\s*=\s*["']hidden["']/.test(raw)) {
          continue;
        }

        const hasAriaName = /\baria-label\s*=|\baria-labelledby\s*=/.test(raw);
        const hasFieldPropsSpread = /\{\s*\.\.\.fieldProps\s*\}/.test(raw);

        // Check static or dynamic `id` attribute
        let hasValidId = false;
        const staticIdMatch = raw.match(/\bid\s*=\s*["']([^"']+)["']/);
        if (staticIdMatch) {
          const idVal = staticIdMatch[1];
          hasValidId =
            source.includes(`htmlFor="${idVal}"`) ||
            source.includes(`htmlFor={'${idVal}'}`) ||
            source.includes(`htmlFor={"${idVal}"}`);
        } else if (/\bid\s*=\s*\{/.test(raw)) {
          hasValidId = true;
        }

        // Check whether enclosed inside a native <label>...</label>
        const preceding = source.slice(Math.max(0, start - 600), start);
        const lastLabelOpen = preceding.lastIndexOf("<label");
        const lastLabelClose = preceding.lastIndexOf("</label>");
        const wrappedInLabel =
          lastLabelOpen !== -1 && lastLabelOpen > lastLabelClose;

        if (
          !hasAriaName &&
          !hasFieldPropsSpread &&
          !hasValidId &&
          !wrappedInLabel
        ) {
          const line = source.slice(0, start).split("\n").length;
          violations.push({
            tag,
            line,
            snippet: raw.replace(/\s+/g, " ").slice(0, 120),
          });
        }
        continue;
      }
    }
    i++;
  }

  return violations;
}

function walkTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      results.push(...walkTsxFiles(full));
    } else if (entry.name.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results;
}

describe("FormField primitive accessibility", () => {
  it("binds Label via htmlFor to Input, wires description/helper/error, and focuses on label click", async () => {
    const user = userEvent.setup();
    render(
      <FormField
        label="Variant Name"
        description="Shown in the resume organizer."
        helperText="Keep it concise."
        error="Variant name is required."
      >
        {(fieldProps) => <Input {...fieldProps} />}
      </FormField>,
    );

    const input = screen.getByLabelText("Variant Name");
    expect(input.tagName).toBe("INPUT");
    expect(input).toHaveAttribute("aria-invalid", "true");

    const describedBy = input.getAttribute("aria-describedby") ?? "";
    const ids = describedBy.split(/\s+/).filter(Boolean);
    expect(ids).toHaveLength(3);
    expect(document.getElementById(ids[0])?.textContent).toBe(
      "Shown in the resume organizer.",
    );
    expect(document.getElementById(ids[1])?.textContent).toBe(
      "Keep it concise.",
    );
    const alert = screen.getByRole("alert");
    expect(alert.id).toBe(ids[2]);
    expect(alert.textContent).toBe("Variant name is required.");

    await user.click(screen.getByText("Variant Name"));
    expect(document.activeElement).toBe(input);
  });

  it("binds Label via htmlFor to Textarea and Radix SelectTrigger and focuses on label click", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <FormField label="Target Job Description">
          {(fieldProps) => <Textarea {...fieldProps} />}
        </FormField>
        <FormField label="Seniority Level">
          {(fieldProps) => (
            <Select defaultValue="senior">
              <SelectTrigger {...fieldProps}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ic">IC</SelectItem>
                <SelectItem value="senior">Senior</SelectItem>
              </SelectContent>
            </Select>
          )}
        </FormField>
      </div>,
    );

    const textarea = screen.getByLabelText("Target Job Description");
    expect(textarea.tagName).toBe("TEXTAREA");
    await user.click(screen.getByText("Target Job Description"));
    expect(document.activeElement).toBe(textarea);

    const trigger = screen.getByLabelText("Seniority Level");
    expect(trigger).toHaveAttribute("role", "combobox");
    await user.click(screen.getByText("Seniority Level"));
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(trigger);
  });

  it("supports visually hidden sr-only labels via hideLabel", () => {
    render(
      <FormField label="Citation title" hideLabel>
        {(fieldProps) => <Input {...fieldProps} placeholder="Title" />}
      </FormField>,
    );

    const label = screen.getByText("Citation title");
    expect(label.className).toContain("sr-only");
    const input = screen.getByLabelText("Citation title");
    expect(input).toHaveAttribute("placeholder", "Title");
  });

  it("delegates SettingsField label and ARIA wiring through FormField", () => {
    render(
      <SettingsField
        label="API Endpoint"
        description="Base URL for requests."
        error="Invalid URL"
      >
        {(fieldProps) => <Input {...fieldProps} />}
      </SettingsField>,
    );

    const input = screen.getByLabelText("API Endpoint");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input.getAttribute("aria-describedby")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("Invalid URL");
  });
});

describe("desktop form-labeling static JSX accessibility guard", () => {
  it("flags unlabeled form controls in test fixtures and accepts labeled controls", () => {
    const unlabeledFixture = `
      function BadForm() {
        return (
          <div>
            <span>Name</span>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" />
            <Textarea value={bio} onChange={(e) => setBio(e.target.value)} />
            <SelectTrigger className="h-8"><SelectValue /></SelectTrigger>
          </div>
        );
      }
    `;
    const violations = findUnlabeledFormControls(unlabeledFixture);
    expect(violations.map((v) => v.tag)).toEqual([
      "Input",
      "Textarea",
      "SelectTrigger",
    ]);

    const labeledFixture = `
      function GoodForm() {
        return (
          <div>
            <FormField label="Name">
              {(fieldProps) => (
                <Input {...fieldProps} value={name} onChange={(e) => setName(e.target.value)} />
              )}
            </FormField>
            <Input aria-label="Search" value={q} onChange={(e) => setQ(e.target.value)} />
            <SelectTrigger aria-label="Filter"><SelectValue /></SelectTrigger>
            <label><input type="checkbox" checked={ok} onChange={() => {}} /> Agree</label>
          </div>
        );
      }
    `;
    expect(findUnlabeledFormControls(labeledFixture)).toEqual([]);
  });

  it("enforces zero unlabeled interactive form controls across all desktop .tsx files", () => {
    const srcRoot = resolve(__dirname, "..");
    const tsxFiles = walkTsxFiles(srcRoot);
    expect(tsxFiles.length).toBeGreaterThan(100);

    const allViolations: string[] = [];
    for (const filePath of tsxFiles) {
      const rel = relative(srcRoot, filePath);
      if (rel.startsWith("components/ui/")) continue;
      const content = readFileSync(filePath, "utf-8");
      const violations = findUnlabeledFormControls(content);
      for (const v of violations) {
        allViolations.push(`${rel}:${v.line} <${v.tag}> ${v.snippet}`);
      }
    }

    expect(
      allViolations,
      `Found unlabeled interactive form controls:\n${allViolations.join("\n")}`,
    ).toEqual([]);
  });

  it("configures Biome noLabelWithoutControl for Checkbox, Input, Textarea, and SelectTrigger", () => {
    const biomePath = resolve(__dirname, "../../../../biome.json");
    const biomeConfig = JSON.parse(readFileSync(biomePath, "utf-8")) as {
      linter?: {
        rules?: {
          a11y?: {
            noLabelWithoutControl?: {
              level?: string;
              options?: { inputComponents?: string[] };
            };
          };
        };
      };
    };

    const rule = biomeConfig.linter?.rules?.a11y?.noLabelWithoutControl;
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
});
