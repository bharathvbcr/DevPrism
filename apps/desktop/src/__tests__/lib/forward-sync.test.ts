import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

import { triggerForwardSync } from "@/lib/forward-sync";
import { clearCompileRootPreference } from "@/lib/compile-root-preference";
import {
  clearPdfBytesCache,
  useDocumentStore,
  type ProjectFile,
} from "@/stores/document-store";
import { useWorkspaceBannerStore } from "@/stores/workspace-banner-store";

function makeFile(
  overrides: Partial<ProjectFile> & {
    id: string;
    relativePath: string;
    type: ProjectFile["type"];
  },
): ProjectFile {
  const content = overrides.content ?? "";
  return {
    name: overrides.relativePath.split("/").pop() ?? overrides.relativePath,
    absolutePath: `/proj/${overrides.relativePath}`,
    content,
    isDirty: false,
    fileSize: content.length,
    ...overrides,
  } as ProjectFile;
}

describe("triggerForwardSync", () => {
  beforeEach(() => {
    invoke.mockReset();
    clearPdfBytesCache();
    clearCompileRootPreference("/proj");
    useWorkspaceBannerStore.getState().clearAll();
    useDocumentStore.setState({
      projectRoot: "/proj",
      activeFileId: "",
      files: [],
      cursorPosition: 0,
      forwardSyncPulse: null,
    });
  });

  it("routes single-file Typst forward sync to typst_sync_forward and omits 0/undefined column", async () => {
    const mainTyp = makeFile({
      id: "main.typ",
      relativePath: "main.typ",
      type: "typst",
      content: "= Title\nLine 2\nLine 3\n",
    });
    useDocumentStore.setState({
      projectRoot: "/proj",
      activeFileId: "main.typ",
      files: [mainTyp],
      cursorPosition: "= Title\n".length,
    });
    invoke.mockResolvedValue({
      page: 1,
      x: 72,
      y: 120,
      width: 140,
      height: 16,
    });

    const ok = await triggerForwardSync();

    expect(ok).toBe(true);
    // The document store also mirrors dirty/conflict counts to Rust
    // (set_unsaved_state); only the sync request itself is counted here.
    const syncCalls = vi
      .mocked(invoke)
      .mock.calls.filter(([cmd]) => String(cmd).includes("sync"));
    expect(syncCalls).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith("typst_sync_forward", {
      projectDir: "/proj",
      mainFile: "main.typ",
      file: "main.typ",
      line: 2,
    });
    const pulse = useDocumentStore.getState().forwardSyncPulse;
    expect(pulse).toMatchObject({
      rootFileId: "main.typ",
      page: 1,
      x: 72,
      y: 120,
      width: 140,
      height: 16,
    });
  });

  it("passes positive 1-based column to typst_sync_forward and omits column 0", async () => {
    const mainTyp = makeFile({
      id: "main.typ",
      relativePath: "main.typ",
      type: "typst",
      content: "= Title\nLine 2\n",
    });
    useDocumentStore.setState({
      projectRoot: "/proj",
      activeFileId: "main.typ",
      files: [mainTyp],
    });
    invoke.mockResolvedValue({
      page: 1,
      x: 80,
      y: 100,
      width: 40,
      height: 12,
    });

    await triggerForwardSync({ line: 2, column: 0 });
    expect(invoke).toHaveBeenLastCalledWith("typst_sync_forward", {
      projectDir: "/proj",
      mainFile: "main.typ",
      file: "main.typ",
      line: 2,
    });

    await triggerForwardSync({ line: 2, column: 5 });
    expect(invoke).toHaveBeenLastCalledWith("typst_sync_forward", {
      projectDir: "/proj",
      mainFile: "main.typ",
      file: "main.typ",
      line: 2,
      column: 5,
    });
  });

  it("resolves the importing root as mainFile for multi-file Typst #import projects", async () => {
    const mainTyp = makeFile({
      id: "main.typ",
      relativePath: "main.typ",
      type: "typst",
      content: '#import "sections/intro.typ": intro\n#intro\n',
    });
    const introTyp = makeFile({
      id: "sections/intro.typ",
      relativePath: "sections/intro.typ",
      type: "typst",
      content: "#let intro = [Hello Typst]\n",
    });
    useDocumentStore.setState({
      projectRoot: "/proj",
      activeFileId: "sections/intro.typ",
      files: [mainTyp, introTyp],
    });
    invoke.mockResolvedValue({
      page: 2,
      x: 50,
      y: 200,
      width: 110,
      height: 14,
    });

    const ok = await triggerForwardSync({ line: 1 });

    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith("typst_sync_forward", {
      projectDir: "/proj",
      mainFile: "main.typ",
      file: "sections/intro.typ",
      line: 1,
    });
    expect(useDocumentStore.getState().forwardSyncPulse?.rootFileId).toBe(
      "main.typ",
    );
  });

  it("keeps LaTeX .tex forward sync routed to synctex_forward", async () => {
    const mainTex = makeFile({
      id: "main.tex",
      relativePath: "main.tex",
      type: "tex",
      content:
        "\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}",
    });
    useDocumentStore.setState({
      projectRoot: "/proj",
      activeFileId: "main.tex",
      files: [mainTex],
    });
    invoke.mockResolvedValue({
      page: 1,
      x: 100,
      y: 150,
      width: 90,
      height: 14,
    });

    const ok = await triggerForwardSync({ line: 3 });

    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith("synctex_forward", {
      projectDir: "/proj",
      file: "main.tex",
      line: 3,
      column: 0,
    });
    expect(useDocumentStore.getState().forwardSyncPulse?.page).toBe(1);
  });

  it("rejects non-source files with an error banner without invoking IPC", async () => {
    const bibFile = makeFile({
      id: "refs.bib",
      relativePath: "refs.bib",
      type: "bib",
      content: "@article{a, title={A}}",
    });
    useDocumentStore.setState({
      projectRoot: "/proj",
      activeFileId: "refs.bib",
      files: [bibFile],
    });

    const ok = await triggerForwardSync();

    expect(ok).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    const banners = useWorkspaceBannerStore.getState().banners;
    expect(banners).toHaveLength(1);
    expect(banners[0]?.kind).toBe("error");
    expect(banners[0]?.dedupeKey).toBe("forward-sync-no-tex");
  });

  it("shows an error banner without throwing when typst_sync_forward returns null or rejects", async () => {
    const mainTyp = makeFile({
      id: "main.typ",
      relativePath: "main.typ",
      type: "typst",
      content: "= Uncompiled\n",
    });
    useDocumentStore.setState({
      projectRoot: "/proj",
      activeFileId: "main.typ",
      files: [mainTyp],
    });
    invoke.mockResolvedValueOnce(null);

    const okNull = await triggerForwardSync({ line: 1 });
    expect(okNull).toBe(false);
    expect(useDocumentStore.getState().forwardSyncPulse).toBeNull();
    expect(useWorkspaceBannerStore.getState().banners[0]).toMatchObject({
      kind: "error",
      dedupeKey: "forward-sync-miss",
    });

    useWorkspaceBannerStore.getState().clearAll();
    invoke.mockRejectedValueOnce(new Error("ProjectWorld init failed"));

    const okErr = await triggerForwardSync({ line: 1 });
    expect(okErr).toBe(false);
    expect(useWorkspaceBannerStore.getState().banners[0]).toMatchObject({
      kind: "error",
      dedupeKey: "forward-sync-miss",
    });
  });
});
