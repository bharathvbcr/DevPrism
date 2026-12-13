import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  detectProjectFormatFromFiles,
  isTexFileName,
  repoNameFromGitUrl,
  sanitizeProjectName,
  safeZipRelativePath,
  singleRootPrefix,
  validateGitUrlClient,
} from "@/lib/browser-project/constants";
import { displayProjectPathLabel } from "@/lib/browser-project/fsa-persistence";
import { inspectZipFile } from "@/lib/browser-project/import";

function makeZipFile(name: string, entries: Record<string, string>): File {
  const zipped = zipSync(
    Object.fromEntries(
      Object.entries(entries).map(([k, v]) => [k, strToU8(v)]),
    ),
  );
  const file = new File([zipped], name, { type: "application/zip" });
  if (typeof file.arrayBuffer !== "function") {
    Object.defineProperty(file, "arrayBuffer", {
      value: async () =>
        zipped.buffer.slice(
          zipped.byteOffset,
          zipped.byteOffset + zipped.byteLength,
        ),
    });
  }
  return file;
}

describe("browser project import helpers", () => {
  it("sanitizes unsafe folder names", () => {
    expect(sanitizeProjectName("  my/paper  ")).toBe("my-paper");
    expect(sanitizeProjectName("...")).toBe("latex-project");
  });

  it("accepts .tex, .ltx, and .typ source filenames", () => {
    expect(isTexFileName("main.tex")).toBe(true);
    expect(isTexFileName("paper.ltx")).toBe(true);
    expect(isTexFileName("main.typ")).toBe(true);
    expect(isTexFileName("notes.txt")).toBe(false);
  });

  it("detects a single wrapper directory in zip entries", () => {
    expect(
      singleRootPrefix(["paper/main.tex", "paper/refs.bib", "paper/fig/a.png"]),
    ).toBe("paper");
    expect(singleRootPrefix(["main.tex", "other/main.tex"])).toBeNull();
  });

  it("rejects zip-slip paths", () => {
    expect(safeZipRelativePath("../secret.tex")).toBeNull();
    expect(safeZipRelativePath("paper/main.tex")).toBe("paper/main.tex");
  });

  it("labels browser project paths for display", () => {
    expect(displayProjectPathLabel("opfs://my-thesis")).toBe("my-thesis");
    expect(displayProjectPathLabel("fsa://abc")).toBe("Linked folder");
    expect(displayProjectPathLabel("/Users/me/paper", "My Paper")).toBe(
      "My Paper",
    );
  });

  it("detects Typst and LaTeX formats and entry files", () => {
    expect(
      detectProjectFormatFromFiles(["chapters/intro.typ", "main.typ"]),
    ).toEqual({
      format: "typst",
      entryFile: "main.typ",
      texCount: 0,
      typstCount: 2,
    });
    expect(
      detectProjectFormatFromFiles(["sections/a.tex", "main.tex"]),
    ).toEqual({
      format: "latex",
      entryFile: "main.tex",
      texCount: 2,
      typstCount: 0,
    });
    expect(detectProjectFormatFromFiles(["README.md"])).toBeNull();
  });

  it("validates Git URLs and extracts repository names", () => {
    expect(validateGitUrlClient("https://github.com/org/paper.git")).toBeNull();
    expect(validateGitUrlClient("git@github.com:org/paper.git")).toBeNull();
    expect(validateGitUrlClient("file:///tmp/repo")).not.toBeNull();
    expect(validateGitUrlClient("--upload-pack=evil")).not.toBeNull();
    expect(repoNameFromGitUrl("https://github.com/org/my-paper.git")).toBe(
      "my-paper",
    );
  });

  it("inspects Typst and LaTeX zip archives without writing to OPFS", async () => {
    const typstZip = makeZipFile("typst-thesis-2026.zip", {
      "thesis/main.typ": "= Thesis",
      "thesis/chapters/intro.typ": "= Intro",
      "thesis/refs.bib": "@book{a}",
    });
    const typstInfo = await inspectZipFile(typstZip);
    expect(typstInfo).toMatchObject({
      suggestedName: "typst-thesis-2026",
      format: "typst",
      entryFile: "main.typ",
      fileCount: 3,
      texCount: 0,
      typstCount: 2,
    });

    const latexZip = makeZipFile("overleaf-paper.zip", {
      "main.tex": "\\documentclass{article}",
      "refs.bib": "@article{b}",
    });
    const latexInfo = await inspectZipFile(latexZip);
    expect(latexInfo).toMatchObject({
      suggestedName: "overleaf-paper",
      format: "latex",
      entryFile: "main.tex",
      fileCount: 2,
      texCount: 1,
      typstCount: 0,
    });

    const invalidZip = makeZipFile("notes.zip", {
      "notes.txt": "hello",
    });
    await expect(inspectZipFile(invalidZip)).rejects.toThrow(
      /LaTeX \(\.tex\) or Typst \(\.typ\)/,
    );
  });
});
