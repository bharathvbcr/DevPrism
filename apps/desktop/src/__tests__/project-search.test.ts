import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  getProjectOutlineInBrowser,
  replaceProjectTextInBrowser,
  searchProjectTextInBrowser,
  type BrowserSearchableFile,
} from "@/lib/tauri/project-search";
import { useDocumentStore } from "@/stores/document-store";
import { useProjectSearchStore } from "@/stores/project-search-store";

const sampleFiles: BrowserSearchableFile[] = [
  {
    relativePath: "main.tex",
    absolutePath: "browser://demo/main.tex",
    type: "tex",
    content:
      "\\chapter{Overview}\n\\input{chapters/methods}\nLet \\vect{x} \\in \\mathbb{R}^d\n",
  },
  {
    relativePath: "chapters/methods.tex",
    absolutePath: "browser://demo/chapters/methods.tex",
    type: "tex",
    content:
      "\\section{Optimization Framework}\n\\min_{\\theta} \\vect{x} - \\vect{y}\n\\include{main}\n",
  },
  {
    relativePath: "refs.bib",
    absolutePath: "browser://demo/refs.bib",
    type: "bib",
    content: "@article{k, title={\\vect{z}}}\n",
  },
];

describe("browser-mode project search, replace, and outline fallback", () => {
  it("searches across files with extension filters, path sorting, and dirty buffer precedence", () => {
    const res = searchProjectTextInBrowser(
      {
        projectRoot: "browser://demo",
        query: "\\vect{",
        caseSensitive: true,
        extensions: [".tex"],
        dirtyBuffers: {
          "main.tex": "Let \\vect{a} and \\vect{b}\n",
        },
      },
      sampleFiles,
    );

    expect(res.totalFilesMatched).toBe(2);
    expect(res.totalMatches).toBe(4);
    expect(res.groups.map((g) => g.relativePath)).toEqual([
      "chapters/methods.tex",
      "main.tex",
    ]);
  });

  it("previews and applies multi-file replacements preserving literal $ signs", async () => {
    const writes = new Map<string, string>();
    const writeFile = vi.fn(async (path: string, content: string) => {
      writes.set(path, content);
    });

    const preview = await replaceProjectTextInBrowser(
      {
        projectRoot: "browser://demo",
        query: "\\vect{",
        replacement: "$\\bm{",
        extensions: [".tex"],
        dryRun: true,
      },
      sampleFiles,
      writeFile,
    );

    expect(preview.dryRun).toBe(true);
    expect(preview.totalReplacements).toBe(3);
    expect(writeFile).not.toHaveBeenCalled();

    const applied = await replaceProjectTextInBrowser(
      {
        projectRoot: "browser://demo",
        query: "\\vect{",
        replacement: "$\\bm{",
        extensions: [".tex"],
        selectedFiles: ["chapters/methods.tex"],
        dryRun: false,
      },
      sampleFiles,
      writeFile,
    );

    expect(applied.dryRun).toBe(false);
    expect(applied.totalReplacements).toBe(2);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writes.get("browser://demo/chapters/methods.tex")).toContain(
      "$\\bm{x} - $\\bm{y}",
    );
  });

  it("builds multi-file outline in document order with circular-include protection", () => {
    const outline = getProjectOutlineInBrowser(
      {
        projectRoot: "browser://demo",
        entryFile: "main.tex",
      },
      sampleFiles,
    );

    expect(outline.items.map((i) => i.title)).toEqual([
      "Overview",
      "Optimization Framework",
    ]);
    expect(outline.items[1]?.filePath).toBe("chapters/methods.tex");
    expect(outline.items[1]?.includedFrom).toBe("main.tex");
  });
});

describe("useProjectSearchStore integration with useDocumentStore", () => {
  beforeEach(() => {
    useProjectSearchStore.getState().reset();
    useDocumentStore.setState({
      projectRoot: "browser://demo",
      activeFileId: "main.tex",
      files: sampleFiles.map((f) => ({
        id: f.relativePath,
        name: f.relativePath.split("/").pop() ?? f.relativePath,
        relativePath: f.relativePath,
        absolutePath: f.absolutePath,
        type: f.type as "tex" | "bib",
        content: f.content,
        isDirty: false,
      })),
      contentGeneration: 1,
    });
  });

  it("applies replaced files back into useDocumentStore cleanly", () => {
    useDocumentStore.getState().applyReplacedFiles({
      "chapters/methods.tex":
        "\\section{Optimization Framework}\n\\min_{\\theta} \\bm{x} - \\bm{y}\n",
    });

    const updated = useDocumentStore
      .getState()
      .files.find((f) => f.relativePath === "chapters/methods.tex");
    expect(updated?.content).toContain("\\bm{x} - \\bm{y}");
    expect(updated?.isDirty).toBe(false);
  });
});
