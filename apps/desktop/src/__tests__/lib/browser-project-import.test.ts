import { describe, expect, it } from "vitest";
import {
  deriveProjectNameFromGitUrl,
  isTexFileName,
  browserJoin,
  sanitizeProjectName,
  safeZipRelativePath,
  singleRootPrefix,
  validateGitBranch,
  validateGitUrl,
} from "@/lib/browser-project/constants";
import { buildBrowserGitArchiveUrl } from "@/lib/browser-project/import";
import { displayProjectPathLabel } from "@/lib/browser-project/fsa-persistence";

describe("browser project import helpers", () => {
  it("sanitizes unsafe folder names", () => {
    expect(sanitizeProjectName("  my/paper  ")).toBe("my-paper");
    expect(sanitizeProjectName("...")).toBe("latex-project");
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

  it("accepts LaTeX (.tex, .ltx) and Typst (.typ) source filenames", () => {
    expect(isTexFileName("main.tex")).toBe(true);
    expect(isTexFileName("thesis.LTX")).toBe(true);
    expect(isTexFileName("main.typ")).toBe(true);
    expect(isTexFileName("REPORT.TYP")).toBe(true);
    expect(isTexFileName("notes.txt")).toBe(false);
  });

  it("validates Git URLs and rejects flag injection", () => {
    expect(validateGitUrl("https://github.com/user/paper.git")).toBeNull();
    expect(validateGitUrl("http://example.com/user/paper")).toBeNull();
    expect(validateGitUrl("ssh://git@github.com/user/paper.git")).toBeNull();
    expect(validateGitUrl("git@github.com:user/paper.git")).toBeNull();

    expect(validateGitUrl("")).not.toBeNull();
    expect(validateGitUrl("--upload-pack=evil")).not.toBeNull();
    expect(validateGitUrl("file:///tmp/repo")).not.toBeNull();
    expect(
      validateGitUrl("https://github.com/user/paper --bad"),
    ).not.toBeNull();
  });

  it("validates Git branch names", () => {
    expect(validateGitBranch("")).toBeNull();
    expect(validateGitBranch("main")).toBeNull();
    expect(validateGitBranch("feature/typst")).toBeNull();
    expect(validateGitBranch("--upload-pack=evil")).not.toBeNull();
    expect(validateGitBranch("bad branch")).not.toBeNull();
  });

  it("derives clean project names from Git URLs", () => {
    expect(
      deriveProjectNameFromGitUrl(
        "https://github.com/bharathvbcr/neurips-paper.git",
      ),
    ).toBe("neurips-paper");
    expect(deriveProjectNameFromGitUrl("git@github.com:org/thesis.git")).toBe(
      "thesis",
    );
    expect(deriveProjectNameFromGitUrl("https://gitlab.com/org/paper/")).toBe(
      "paper",
    );
  });

  it("builds public GitHub and GitLab archive URLs for browser mode", () => {
    expect(
      buildBrowserGitArchiveUrl("https://github.com/user/paper.git", "main"),
    ).toEqual({
      archiveUrl: "https://codeload.github.com/user/paper/zip/refs/heads/main",
      defaultName: "paper",
    });
    expect(
      buildBrowserGitArchiveUrl("https://gitlab.com/org/sub/paper.git"),
    ).toEqual({
      archiveUrl:
        "https://gitlab.com/api/v4/projects/org%2Fsub%2Fpaper/repository/archive.zip",
      defaultName: "paper",
    });
    expect(
      buildBrowserGitArchiveUrl("git@github.com:user/paper.git"),
    ).toBeNull();
  });

  it("labels browser project paths for display", () => {
    expect(displayProjectPathLabel("opfs://my-thesis")).toBe("my-thesis");
    expect(displayProjectPathLabel("fsa://abc")).toBe("Linked folder");
    expect(displayProjectPathLabel("/Users/me/paper", "My Paper")).toBe(
      "My Paper",
    );
  });

  it("joins browser URI paths while preserving scheme:// prefixes", () => {
    expect(browserJoin("opfs://", "my-test-paper")).toBe(
      "opfs://my-test-paper",
    );
    expect(browserJoin("opfs://my-test-paper", "main.tex")).toBe(
      "opfs://my-test-paper/main.tex",
    );
    expect(browserJoin("fsa://root-id", "my-test-paper", "images/a.png")).toBe(
      "fsa://root-id/my-test-paper/images/a.png",
    );
  });
});
