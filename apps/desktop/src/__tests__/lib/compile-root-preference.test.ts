import { describe, it, expect, beforeEach } from "vitest";
import type { ProjectFile } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import {
  collectTransitiveTexInputs,
  fileAffectsCompileRoot,
  hasPinnedCompileRoot,
  resolvePreviewCompileRoot,
  setCompileRootPreference,
} from "@/lib/compile-root-preference";

function texFile(id: string, name: string): ProjectFile {
  return {
    id,
    name,
    relativePath: name,
    absolutePath: `/proj/${name}`,
    type: "tex",
    isDirty: false,
  };
}

describe("resolvePreviewCompileRoot", () => {
  beforeEach(() => {
    useSettingsStore.setState({ compileRootByProject: {} });
  });

  const files = [
    texFile("main.tex", "main.tex"),
    texFile("ch1.tex", "ch1.tex"),
    texFile("cover.tex", "cover.tex"),
  ];
  const fileContents = {
    "main.tex": "\\documentclass{article}\n\\input{ch1}",
    "ch1.tex": "% !TEX root = main.tex\n\\section{One}",
    "cover.tex":
      "\\documentclass{letter}\n\\begin{document}Hi\\end{document}",
  };

  it("follows the active editor when no target is pinned", () => {
    expect(
      resolvePreviewCompileRoot("/proj", "ch1.tex", files, fileContents),
    ).toBe("main.tex");
  });

  it("uses the pinned preview target instead of the active editor", () => {
    setCompileRootPreference("/proj", "cover.tex");
    expect(hasPinnedCompileRoot("/proj", files, fileContents)).toBe(true);
    expect(
      resolvePreviewCompileRoot("/proj", "ch1.tex", files, fileContents),
    ).toBe("cover.tex");
  });
});

describe("fileAffectsCompileRoot", () => {
  const files: ProjectFile[] = [
    texFile("main.tex", "main.tex"),
    texFile("ch1.tex", "ch1.tex"),
    texFile("cover.tex", "cover.tex"),
    {
      id: "refs.bib",
      name: "refs.bib",
      relativePath: "refs.bib",
      absolutePath: "/proj/refs.bib",
      type: "bib" as const,
      isDirty: false,
    },
  ];
  const fileContents = {
    "main.tex": "\\documentclass{article}\n\\input{ch1}\n\\bibliography{refs}",
    "ch1.tex": "\\section{One}",
    "cover.tex":
      "\\documentclass{letter}\n\\begin{document}Hi\\end{document}",
    "refs.bib": "@article{a,}",
  };

  it("detects chapter edits that belong to the pinned main document", () => {
    expect(
      fileAffectsCompileRoot("ch1.tex", "main.tex", files, fileContents),
    ).toBe(true);
  });

  it("ignores chapter edits when preview is pinned to an unrelated root", () => {
    expect(
      fileAffectsCompileRoot("ch1.tex", "cover.tex", files, fileContents),
    ).toBe(false);
  });

  it("detects bibliography edits referenced by the pinned root", () => {
    expect(
      fileAffectsCompileRoot("refs.bib", "main.tex", files, fileContents),
    ).toBe(true);
    expect(
      fileAffectsCompileRoot("refs.bib", "cover.tex", files, fileContents),
    ).toBe(false);
  });

  it("collects transitive \\input files", () => {
    expect(
      collectTransitiveTexInputs("main.tex", files, fileContents),
    ).toEqual(new Set(["main.tex", "ch1.tex"]));
  });
});
