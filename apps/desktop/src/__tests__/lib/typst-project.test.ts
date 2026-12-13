import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

import {
  listTypstRoots,
  normalizeRelativePath,
  parseTypstHeadings,
  parseTypstImports,
  resolveTypstImport,
  resolveTypstRoot,
  typstImportedPaths,
  typstSyncForward,
  typstSyncInverse,
} from "@/lib/typst-project";
import type { ProjectFile } from "@/stores/document-store";

function typFile(relativePath: string, content: string): ProjectFile {
  return {
    id: relativePath,
    name: relativePath.split("/").pop() ?? relativePath,
    relativePath,
    absolutePath: `/proj/${relativePath}`,
    type: "typst",
    content,
    isDirty: false,
    fileSize: content.length,
  } as ProjectFile;
}

describe("parseTypstImports", () => {
  it("finds import and include paths", () => {
    const src = `#import "lib.typ": a\n#include "parts/x.typ"\n`;
    expect(parseTypstImports(src)).toEqual(["lib.typ", "parts/x.typ"]);
  });

  it("skips package imports", () => {
    expect(parseTypstImports('#import "@preview/cetz:0.2.2": *')).toEqual([]);
  });

  it("handles escaped quotes in a path", () => {
    expect(parseTypstImports('#import "we\\"ird.typ": x')).toEqual([
      'we"ird.typ',
    ]);
  });

  it("ignores non-import hashes and text mentioning import", () => {
    expect(parseTypstImports('Text about #strong("import") here')).toEqual([]);
    expect(parseTypstImports("")).toEqual([]);
  });
});

describe("normalizeRelativePath", () => {
  it("collapses . and ..", () => {
    expect(normalizeRelativePath("a/./b/../c.typ")).toBe("a/c.typ");
    expect(normalizeRelativePath("./x.typ")).toBe("x.typ");
  });

  it("refuses to escape the project root", () => {
    expect(normalizeRelativePath("../secret.typ")).toBeNull();
    expect(normalizeRelativePath("a/../../secret.typ")).toBeNull();
  });

  it("returns null for an empty result", () => {
    expect(normalizeRelativePath("")).toBeNull();
    expect(normalizeRelativePath("./")).toBeNull();
  });
});

describe("resolveTypstImport", () => {
  it("resolves relative to the importing file's directory", () => {
    expect(resolveTypstImport("parts/main.typ", "helper.typ")).toBe(
      "parts/helper.typ",
    );
    expect(resolveTypstImport("parts/main.typ", "../top.typ")).toBe("top.typ");
  });

  it("resolves a leading slash against the project root", () => {
    expect(resolveTypstImport("deep/nested/main.typ", "/lib.typ")).toBe(
      "lib.typ",
    );
  });

  it("returns null when the path escapes the root", () => {
    expect(resolveTypstImport("main.typ", "../../etc/passwd")).toBeNull();
  });
});

describe("listTypstRoots", () => {
  it("treats an un-imported file as the root", () => {
    const files = [
      typFile("main.typ", '#import "lib.typ": greet\n#greet()'),
      typFile("lib.typ", "#let greet() = [hi]"),
    ];
    expect(listTypstRoots(files).map((r) => r.targetPath)).toEqual([
      "main.typ",
    ]);
  });

  it("prefers well-known entry names when several roots exist", () => {
    const files = [
      typFile("zeta.typ", "= Z"),
      typFile("main.typ", "= M"),
      typFile("alpha.typ", "= A"),
    ];
    expect(listTypstRoots(files).map((r) => r.targetPath)).toEqual([
      "main.typ",
      "alpha.typ",
      "zeta.typ",
    ]);
  });

  it("falls back to every file when imports form a cycle", () => {
    const files = [
      typFile("a.typ", '#import "b.typ": x'),
      typFile("b.typ", '#import "a.typ": y'),
    ];
    // Neither is un-imported; returning nothing would leave the UI empty.
    expect(listTypstRoots(files)).toHaveLength(2);
  });

  it("returns nothing for a project with no typst files", () => {
    expect(listTypstRoots([])).toEqual([]);
  });

  it("resolves nested imports so a child is not listed as a root", () => {
    const files = [
      typFile("main.typ", '#import "parts/intro.typ": intro'),
      typFile("parts/intro.typ", "#let intro = [x]"),
    ];
    expect(listTypstRoots(files).map((r) => r.targetPath)).toEqual([
      "main.typ",
    ]);
  });
});

describe("typstImportedPaths", () => {
  it("collects every imported path", () => {
    const files = [
      typFile("main.typ", '#import "a.typ": x\n#include "b/c.typ"'),
      typFile("a.typ", ""),
      typFile("b/c.typ", ""),
    ];
    const imported = typstImportedPaths(files);
    expect(imported.has("a.typ")).toBe(true);
    expect(imported.has("b/c.typ")).toBe(true);
  });
});

describe("resolveTypstRoot", () => {
  it("returns the importing root for a child file", () => {
    const files = [
      typFile("main.typ", '#import "lib.typ": greet'),
      typFile("lib.typ", "#let greet() = [hi]"),
    ];
    expect(resolveTypstRoot("lib.typ", files)).toBe("main.typ");
  });

  it("returns the file itself when it is a root", () => {
    const files = [typFile("main.typ", "= Title")];
    expect(resolveTypstRoot("main.typ", files)).toBe("main.typ");
  });

  it("follows a transitive import chain", () => {
    const files = [
      typFile("main.typ", '#import "mid.typ": a'),
      typFile("mid.typ", '#import "leaf.typ": b'),
      typFile("leaf.typ", "#let b = 1"),
    ];
    expect(resolveTypstRoot("leaf.typ", files)).toBe("main.typ");
  });

  it("terminates on a cyclic import graph", () => {
    const files = [
      typFile("a.typ", '#import "b.typ": x'),
      typFile("b.typ", '#import "a.typ": y'),
    ];
    // Must not hang; any answer is acceptable as long as it returns.
    expect(typeof resolveTypstRoot("a.typ", files)).toBe("string");
  });

  it("leaves non-typst files alone", () => {
    const files = [{ ...typFile("main.tex", ""), type: "tex" } as ProjectFile];
    expect(resolveTypstRoot("main.tex", files)).toBe("main.tex");
  });
});

describe("parseTypstHeadings", () => {
  it("extracts headings with level and 1-based line", () => {
    const src = "intro\n= Top\ntext\n== Sub\n";
    expect(parseTypstHeadings(src)).toEqual([
      { level: 1, title: "Top", line: 2 },
      { level: 2, title: "Sub", line: 4 },
    ]);
  });

  it("ignores headings inside raw blocks", () => {
    const src = "```\n= Not a heading\n```\n= Real\n";
    expect(parseTypstHeadings(src)).toEqual([
      { level: 1, title: "Real", line: 4 },
    ]);
  });

  it("requires whitespace after the equals run", () => {
    expect(parseTypstHeadings("=NoSpace\n")).toEqual([]);
    expect(parseTypstHeadings("a = b\n")).toEqual([]);
  });

  it("handles an empty document", () => {
    expect(parseTypstHeadings("")).toEqual([]);
  });
});

describe("typstSyncForward & typstSyncInverse", () => {
  beforeEach(() => invoke.mockClear());

  it("invokes typst_sync_forward and omits non-positive column", async () => {
    const payload = { page: 1, x: 72, y: 90, width: 100, height: 14 };
    invoke.mockResolvedValue(payload);

    expect(
      await typstSyncForward("/proj", "main.typ", "parts/a.typ", 12),
    ).toEqual(payload);
    expect(invoke).toHaveBeenLastCalledWith("typst_sync_forward", {
      projectDir: "/proj",
      mainFile: "main.typ",
      file: "parts/a.typ",
      line: 12,
    });

    await typstSyncForward("/proj", "main.typ", "parts/a.typ", 12, 0);
    expect(invoke).toHaveBeenLastCalledWith("typst_sync_forward", {
      projectDir: "/proj",
      mainFile: "main.typ",
      file: "parts/a.typ",
      line: 12,
    });

    await typstSyncForward("/proj", "main.typ", "parts/a.typ", 12, 4);
    expect(invoke).toHaveBeenLastCalledWith("typst_sync_forward", {
      projectDir: "/proj",
      mainFile: "main.typ",
      file: "parts/a.typ",
      line: 12,
      column: 4,
    });
  });

  it("returns null on typst_sync_forward IPC errors", async () => {
    invoke.mockImplementationOnce(() =>
      Promise.reject(new Error("compile failed")),
    );
    expect(
      await typstSyncForward("/proj", "main.typ", "main.typ", 1),
    ).toBeNull();
  });

  it("invokes typst_sync_inverse and returns null on IPC errors", async () => {
    const loc = { file: "main.typ", line: 4, column: 2 };
    invoke.mockResolvedValueOnce(loc);

    expect(await typstSyncInverse("/proj", "main.typ", 1, 100, 90)).toEqual(
      loc,
    );
    expect(invoke).toHaveBeenCalledWith("typst_sync_inverse", {
      projectDir: "/proj",
      mainFile: "main.typ",
      page: 1,
      x: 100,
      y: 90,
    });

    invoke.mockImplementationOnce(() => Promise.reject(new Error("ipc error")));
    expect(await typstSyncInverse("/proj", "main.typ", 1, 100, 90)).toBeNull();
  });
});
