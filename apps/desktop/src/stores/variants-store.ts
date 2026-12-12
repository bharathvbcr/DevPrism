import { create } from "zustand";
import {
  variantList,
  variantGet,
  variantCreate,
  variantUpdate,
  variantBindJd,
  variantDelete,
  diffVariant,
  type VariantInfo,
  type CreateVariantOptions,
  type UpdateVariantPatch,
  type VariantFileDiff,
} from "@/lib/tauri/variants";
import { useDocumentStore } from "@/stores/document-store";
import { useSpacesStore } from "@/stores/spaces-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";
import {
  stopStreamingTab,
  useClaudeChatStore,
} from "@/stores/claude-chat-store";
import { createLogger } from "@/lib/debug/logger";

const log = createLogger("variants");

/**
 * Tailored versions ("variants") of the open project's master document.
 *
 * A variant is a self-contained project folder under
 * `<owner>/.prism/variants/<slug>/`, so "switching" to one is just opening its
 * path. The owning project (and whether we're currently on the master or a
 * variant) is derived from the open `projectRoot`, keeping this store a thin
 * cache over the Rust commands plus the switch orchestration.
 */

/** Split any project path into its owning root and the active variant id
 * (`null` when the path is the master itself). */
export function deriveOwner(projectRoot: string): {
  owner: string;
  activeVariantId: string | null;
} {
  const norm = projectRoot.replace(/[\\/]+$/, "");
  const m = norm.match(/^(.*)[\\/]\.prism[\\/]variants[\\/]([^\\/]+)$/);
  if (m) return { owner: m[1], activeVariantId: m[2] };
  return { owner: norm, activeVariantId: null };
}

export interface SwitchVariantOptions {
  /** Reset open editor tabs and activate the target project's main file. */
  resetTabs?: boolean;
}

export interface VariantsState {
  /** Owning project root for the currently open project. */
  ownerRoot: string | null;
  /** Slug of the open variant, or null when the master is open. */
  activeVariantId: string | null;
  variants: VariantInfo[];
  selectedVariant: VariantInfo | null;
  loading: boolean;
  /** True while a project switch (master <-> variant) is in flight. */
  switching: boolean;

  /** Recompute owner/active from a project path and (re)load the variant list. */
  sync: (projectRoot: string | null) => Promise<void>;
  /** Reload the variant list for the current owner. */
  refresh: () => Promise<void>;
  /** Fetch a single variant by id and refresh its cached entry. */
  get: (variantId: string) => Promise<VariantInfo>;
  /** Create a tailored version from the master, then switch to it. */
  create: (
    name: string,
    jd?: string,
    status?: string,
    options?: CreateVariantOptions,
    switchOptions?: SwitchVariantOptions,
  ) => Promise<VariantInfo>;
  /** Patch a variant's metadata and refresh its cached entry. */
  update: (
    variantId: string,
    patch: UpdateVariantPatch,
  ) => Promise<VariantInfo>;
  /** Bind a target job description to a variant. */
  bindJd: (
    variantId: string,
    jdText: string,
    company?: string,
    role?: string,
  ) => Promise<VariantInfo>;
  /** Open the master (id = null) or a variant by id. */
  switchTo: (
    variantId: string | null,
    options?: SwitchVariantOptions,
  ) => Promise<void>;
  setStatus: (variantId: string, status: string) => Promise<void>;
  rename: (variantId: string, name: string) => Promise<void>;
  setJd: (variantId: string, jd: string) => Promise<void>;
  remove: (
    variantId: string,
    switchOptions?: SwitchVariantOptions,
  ) => Promise<void>;
  /** Compare a variant against its master. */
  diff: (variantId: string) => Promise<VariantFileDiff[]>;
}

/** Save pending edits and stop any in-flight agent stream before swapping the
 * project out from under the editor. Mirrors `renameProject`'s guard. */
async function prepareForSwitch(): Promise<void> {
  const docStore = useDocumentStore.getState();
  await docStore.saveAllFiles();

  const chatState = useClaudeChatStore.getState();
  const streamingTabs = Array.isArray(chatState.tabOrder)
    ? chatState.tabOrder
        .map((id) => chatState.tabMetaById[id])
        .filter((tab): tab is NonNullable<typeof tab> =>
          Boolean(tab?.isStreaming),
        )
    : [];
  if (streamingTabs.length > 0) {
    await Promise.all(
      streamingTabs.map((tab) => stopStreamingTab(tab.id).catch(() => {})),
    );
  }
}

export const useVariantsStore = create<VariantsState>()((set, get) => ({
  ownerRoot: null,
  activeVariantId: null,
  variants: [],
  selectedVariant: null,
  loading: false,
  switching: false,

  sync: async (projectRoot) => {
    if (!projectRoot) {
      set({
        ownerRoot: null,
        activeVariantId: null,
        variants: [],
        selectedVariant: null,
      });
      return;
    }
    const { owner, activeVariantId } = deriveOwner(projectRoot);
    set({ ownerRoot: owner, activeVariantId, loading: true });
    try {
      const variants = await variantList(owner);
      // Ignore a late response if the owner changed while we were loading.
      if (get().ownerRoot !== owner) return;
      const selected =
        variants.find((v) => v.id === activeVariantId) ?? variants[0] ?? null;
      set({ variants, selectedVariant: selected, loading: false });
    } catch (err) {
      log.error("Failed to list variants", { error: String(err) });
      if (get().ownerRoot === owner) {
        set({ variants: [], selectedVariant: null, loading: false });
      }
    }
  },

  refresh: async () => {
    const { ownerRoot } = get();
    if (!ownerRoot) return;
    try {
      const variants = await variantList(ownerRoot);
      if (get().ownerRoot === ownerRoot) {
        const activeId = get().activeVariantId;
        const selected =
          variants.find((v) => v.id === activeId) ?? variants[0] ?? null;
        set({ variants, selectedVariant: selected });
      }
    } catch (err) {
      log.error("Failed to refresh variants", { error: String(err) });
    }
  },

  get: async (variantId) => {
    const { ownerRoot } = get();
    if (!ownerRoot) throw new Error("No project open");
    const info = await variantGet(ownerRoot, variantId);
    set((s) => ({
      variants: s.variants.map((v) => (v.id === variantId ? info : v)),
      selectedVariant:
        s.selectedVariant?.id === variantId ? info : s.selectedVariant,
    }));
    return info;
  },

  create: async (name, jd, status, options, switchOptions) => {
    const { ownerRoot } = get();
    if (!ownerRoot) throw new Error("No project open");
    // Flush unsaved master edits first — the Rust snapshot copies from disk, so
    // without this the new version would capture stale content.
    await useDocumentStore.getState().saveAllFiles();
    const info = await variantCreate(ownerRoot, name, jd, status, options);

    // Keep the new variant in the master's Space so per-space defaults (e.g.
    // the local model) carry over when it's opened.
    const spaces = useSpacesStore.getState();
    const space = spaces.spaceForProject(ownerRoot);
    if (space) spaces.assignProject(info.path, space.id);

    set((s) => ({
      variants: [info, ...s.variants],
      selectedVariant: info,
    }));
    await get().switchTo(info.id, switchOptions);
    return info;
  },

  update: async (variantId, patch) => {
    const { ownerRoot } = get();
    if (!ownerRoot) throw new Error("No project open");
    const info = await variantUpdate(ownerRoot, variantId, patch);
    set((s) => ({
      variants: s.variants.map((v) => (v.id === variantId ? info : v)),
      selectedVariant:
        s.selectedVariant?.id === variantId ? info : s.selectedVariant,
    }));
    return info;
  },

  bindJd: async (variantId, jdText, company, role) => {
    const { ownerRoot } = get();
    if (!ownerRoot) throw new Error("No project open");
    const info = await variantBindJd(
      ownerRoot,
      variantId,
      jdText,
      company,
      role,
    );
    set((s) => ({
      variants: s.variants.map((v) => (v.id === variantId ? info : v)),
      selectedVariant:
        s.selectedVariant?.id === variantId ? info : s.selectedVariant,
    }));
    return info;
  },

  switchTo: async (variantId, options) => {
    const { ownerRoot, variants, activeVariantId } = get();
    if (!ownerRoot) return;
    if (get().switching) return;
    if (variantId === activeVariantId) return;

    const target =
      variantId === null
        ? ownerRoot
        : variants.find((v) => v.id === variantId)?.path;
    if (!target) {
      log.warn("switchTo: unknown variant", { variantId });
      return;
    }

    set({ switching: true });
    try {
      await prepareForSwitch();
      await useDocumentStore.getState().openProject(target);

      if (options?.resetTabs) {
        const docState = useDocumentStore.getState();
        const tabsStore = useEditorTabsStore.getState();
        tabsStore.resetTabs();

        const mainFile =
          docState.files.find(
            (f) =>
              f.name === "main.typ" ||
              f.name === "resume.typ" ||
              f.name === "main.tex" ||
              f.name === "document.tex",
          ) ||
          docState.files.find((f) => f.id === docState.activeFileId) ||
          docState.files[0];

        if (mainFile) {
          tabsStore.openTab(
            {
              id: mainFile.id,
              path: mainFile.relativePath,
              title: mainFile.name,
            },
            { activate: true },
          );
          docState.setActiveFile(mainFile.id);
        }
      }

      set((s) => ({
        activeVariantId: variantId,
        selectedVariant: s.variants.find((v) => v.id === variantId) ?? null,
      }));
    } finally {
      set({ switching: false });
    }
  },

  setStatus: async (variantId, status) => {
    if (!get().ownerRoot) return;
    await get().update(variantId, { status });
  },

  rename: async (variantId, name) => {
    if (!get().ownerRoot) return;
    await get().update(variantId, { name });
  },

  setJd: async (variantId, jd) => {
    if (!get().ownerRoot) return;
    await get().update(variantId, { jd });
  },

  remove: async (variantId, switchOptions) => {
    const { ownerRoot, activeVariantId } = get();
    if (!ownerRoot) return;
    // If deleting the open variant, fall back to the master first so the editor
    // isn't left pointing at a folder we're about to remove.
    if (activeVariantId === variantId) {
      await get().switchTo(null, switchOptions);
    }
    await variantDelete(ownerRoot, variantId);
    set((s) => {
      const remaining = s.variants.filter((v) => v.id !== variantId);
      return {
        variants: remaining,
        selectedVariant:
          s.selectedVariant?.id === variantId
            ? (remaining[0] ?? null)
            : s.selectedVariant,
      };
    });
  },

  diff: async (variantId) => {
    const { ownerRoot } = get();
    if (!ownerRoot) throw new Error("No project open");
    return diffVariant(ownerRoot, variantId);
  },
}));
