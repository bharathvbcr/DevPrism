import { create } from "zustand";
import { toast } from "sonner";
import {
  searchProjectText,
  replaceProjectText,
  type FileMatchGroup,
  type ProjectReplaceResponse,
} from "@/lib/tauri/fs";
import { useDocumentStore } from "@/stores/document-store";

export const FILE_SCOPE_CHIPS = [".tex", ".typ", ".bib"] as const;

let searchRequestSeq = 0;

export function collectDirtyBuffers(): Record<string, string> {
  const dirty: Record<string, string> = {};
  for (const file of useDocumentStore.getState().files) {
    if (file.isDirty && file.content !== undefined) {
      dirty[file.relativePath] = file.content;
    }
  }
  return dirty;
}

interface ProjectSearchState {
  query: string;
  replacement: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  isRegex: boolean;
  selectedExtensions: string[];

  groups: FileMatchGroup[];
  totalMatches: number;
  totalFilesMatched: number;
  indexedFileCount: number;
  truncated: boolean;
  isSearching: boolean;
  searchError: string | null;

  replacePreviewOpen: boolean;
  previewResult: ProjectReplaceResponse | null;
  selectedPreviewFiles: string[];
  isPreviewLoading: boolean;
  isApplyingReplace: boolean;
  replaceError: string | null;

  focusSearchNonce: number;
  focusReplaceNonce: number;

  setQuery: (query: string) => void;
  setReplacement: (replacement: string) => void;
  toggleCaseSensitive: () => void;
  toggleWholeWord: () => void;
  toggleRegex: () => void;
  toggleExtension: (ext: string) => void;
  requestFocusSearch: () => void;
  requestFocusReplace: () => void;
  runSearch: () => Promise<void>;
  openReplacePreview: () => Promise<void>;
  closeReplacePreview: () => void;
  togglePreviewFile: (relativePath: string) => void;
  applyReplace: () => Promise<void>;
  reset: () => void;
}

export const useProjectSearchStore = create<ProjectSearchState>((set, get) => ({
  query: "",
  replacement: "",
  caseSensitive: false,
  wholeWord: false,
  isRegex: false,
  selectedExtensions: [],

  groups: [],
  totalMatches: 0,
  totalFilesMatched: 0,
  indexedFileCount: 0,
  truncated: false,
  isSearching: false,
  searchError: null,

  replacePreviewOpen: false,
  previewResult: null,
  selectedPreviewFiles: [],
  isPreviewLoading: false,
  isApplyingReplace: false,
  replaceError: null,

  focusSearchNonce: 0,
  focusReplaceNonce: 0,

  setQuery: (query) => set({ query }),
  setReplacement: (replacement) => set({ replacement }),
  toggleCaseSensitive: () => set((s) => ({ caseSensitive: !s.caseSensitive })),
  toggleWholeWord: () => set((s) => ({ wholeWord: !s.wholeWord })),
  toggleRegex: () => set((s) => ({ isRegex: !s.isRegex })),

  toggleExtension: (ext) =>
    set((s) => {
      const exists = s.selectedExtensions.includes(ext);
      return {
        selectedExtensions: exists
          ? s.selectedExtensions.filter((e) => e !== ext)
          : [...s.selectedExtensions, ext],
      };
    }),

  requestFocusSearch: () =>
    set((s) => ({ focusSearchNonce: s.focusSearchNonce + 1 })),

  requestFocusReplace: () =>
    set((s) => ({ focusReplaceNonce: s.focusReplaceNonce + 1 })),

  runSearch: async () => {
    const projectRoot = useDocumentStore.getState().projectRoot;
    if (!projectRoot) {
      set({
        groups: [],
        totalMatches: 0,
        totalFilesMatched: 0,
        indexedFileCount: 0,
        truncated: false,
        isSearching: false,
        searchError: null,
      });
      return;
    }

    const seq = ++searchRequestSeq;
    const { query, caseSensitive, wholeWord, isRegex, selectedExtensions } =
      get();
    set({ isSearching: true, searchError: null });

    try {
      const response = await searchProjectText({
        projectRoot,
        query,
        caseSensitive,
        wholeWord,
        isRegex,
        extensions: selectedExtensions,
        dirtyBuffers: collectDirtyBuffers(),
      });
      if (seq !== searchRequestSeq) return;
      set({
        groups: response.groups,
        totalMatches: response.totalMatches,
        totalFilesMatched: response.totalFilesMatched,
        indexedFileCount: response.indexedFileCount,
        truncated: response.truncated,
        isSearching: false,
        searchError: null,
      });
    } catch (err) {
      if (seq !== searchRequestSeq) return;
      set({
        groups: [],
        totalMatches: 0,
        totalFilesMatched: 0,
        truncated: false,
        isSearching: false,
        searchError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  openReplacePreview: async () => {
    const projectRoot = useDocumentStore.getState().projectRoot;
    const {
      query,
      replacement,
      caseSensitive,
      wholeWord,
      isRegex,
      selectedExtensions,
    } = get();
    if (!projectRoot || !query) return;

    set({
      replacePreviewOpen: true,
      isPreviewLoading: true,
      replaceError: null,
    });

    try {
      const preview = await replaceProjectText({
        projectRoot,
        query,
        replacement,
        caseSensitive,
        wholeWord,
        isRegex,
        extensions: selectedExtensions,
        dirtyBuffers: collectDirtyBuffers(),
        dryRun: true,
      });
      set({
        previewResult: preview,
        selectedPreviewFiles: preview.files.map((f) => f.relativePath),
        isPreviewLoading: false,
        replaceError: null,
      });
    } catch (err) {
      set({
        previewResult: null,
        selectedPreviewFiles: [],
        isPreviewLoading: false,
        replaceError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  closeReplacePreview: () =>
    set({
      replacePreviewOpen: false,
      previewResult: null,
      selectedPreviewFiles: [],
      isPreviewLoading: false,
      isApplyingReplace: false,
      replaceError: null,
    }),

  togglePreviewFile: (relativePath) =>
    set((s) => {
      const exists = s.selectedPreviewFiles.includes(relativePath);
      return {
        selectedPreviewFiles: exists
          ? s.selectedPreviewFiles.filter((p) => p !== relativePath)
          : [...s.selectedPreviewFiles, relativePath],
      };
    }),

  applyReplace: async () => {
    const projectRoot = useDocumentStore.getState().projectRoot;
    const {
      query,
      replacement,
      caseSensitive,
      wholeWord,
      isRegex,
      selectedExtensions,
      selectedPreviewFiles,
    } = get();
    if (!projectRoot || !query || selectedPreviewFiles.length === 0) return;

    set({ isApplyingReplace: true, replaceError: null });

    try {
      const result = await replaceProjectText({
        projectRoot,
        query,
        replacement,
        caseSensitive,
        wholeWord,
        isRegex,
        extensions: selectedExtensions,
        dirtyBuffers: collectDirtyBuffers(),
        selectedFiles: selectedPreviewFiles,
        dryRun: false,
      });

      // Immediately synchronize replaced contents into useDocumentStore and open
      // CodeMirror views so editor state and disk never diverge.
      useDocumentStore.getState().applyReplacedFiles(result.updatedContents);

      const fileCount = Object.keys(result.updatedContents).length;
      toast.success(
        `Replaced ${result.totalReplacements} occurrence${result.totalReplacements === 1 ? "" : "s"} across ${fileCount} file${fileCount === 1 ? "" : "s"}`,
      );

      set({
        replacePreviewOpen: false,
        previewResult: null,
        selectedPreviewFiles: [],
        isApplyingReplace: false,
        replaceError: null,
      });

      await get().runSearch();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ isApplyingReplace: false, replaceError: msg });
      toast.error(`Replace failed: ${msg}`);
    }
  },

  reset: () =>
    set({
      query: "",
      replacement: "",
      groups: [],
      totalMatches: 0,
      totalFilesMatched: 0,
      indexedFileCount: 0,
      truncated: false,
      isSearching: false,
      searchError: null,
      replacePreviewOpen: false,
      previewResult: null,
      selectedPreviewFiles: [],
      isPreviewLoading: false,
      isApplyingReplace: false,
      replaceError: null,
    }),
}));
