import { useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  listCompileRoots,
  type CompileRootOption,
} from "@/lib/compile-targets";
import type { ProjectFileType } from "@/lib/tauri/fs";
import { type ProjectFile, useDocumentStore } from "@/stores/document-store";

/**
 * Narrow projection of `ProjectFile` excluding mutable `content`, `dataUrl`,
 * and `isDirty` fields so panels that only care about the file list/metadata
 * stay idle during typing.
 */
export interface ProjectFileMeta {
  id: string;
  name: string;
  relativePath: string;
  absolutePath: string;
  type: ProjectFileType;
  fileSize?: number;
}

export function projectFileMeta(file: ProjectFile): ProjectFileMeta {
  return {
    id: file.id,
    name: file.name,
    relativePath: file.relativePath,
    absolutePath: file.absolutePath,
    type: file.type,
    fileSize: file.fileSize,
  };
}

function isSameFileMeta(a: ProjectFileMeta, b: ProjectFile): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.relativePath === b.relativePath &&
    a.absolutePath === b.absolutePath &&
    a.type === b.type &&
    a.fileSize === b.fileSize
  );
}

/**
 * Subscribe to the project's file metadata list without subscribing to file
 * `content` or `isDirty`. Reuses per-file metadata references when fields are
 * unchanged so `useShallow` keeps the returned array reference stable across
 * content-only edits.
 */
export function useProjectFilesMeta(): ProjectFileMeta[] {
  const cacheRef = useRef<Map<string, ProjectFileMeta>>(new Map());

  return useDocumentStore(
    useShallow((s) => {
      const prevCache = cacheRef.current;
      const nextCache = new Map<string, ProjectFileMeta>();
      const result: ProjectFileMeta[] = [];

      for (const file of s.files) {
        const cached = prevCache.get(file.id);
        if (cached && isSameFileMeta(cached, file)) {
          nextCache.set(file.id, cached);
          result.push(cached);
        } else {
          const meta = projectFileMeta(file);
          nextCache.set(file.id, meta);
          result.push(meta);
        }
      }

      cacheRef.current = nextCache;
      return result;
    }),
  );
}

/**
 * Subscribe to the active file's metadata (`id`, `name`, `relativePath`,
 * `absolutePath`, `type`, `fileSize`) without subscribing to its `content`.
 */
export function useActiveFileMeta(): ProjectFileMeta | null {
  return useDocumentStore(
    useShallow((s) => {
      const active = s.files.find((f) => f.id === s.activeFileId);
      return active ? projectFileMeta(active) : null;
    }),
  );
}

/**
 * Subscribe only to `.bib` files (including their content) so edits to `.tex`
 * or other non-bibliography files do not re-render bibliography consumers.
 */
export function useBibFiles(): ProjectFile[] {
  return useDocumentStore(
    useShallow((s) => s.files.filter((f) => f.type === "bib")),
  );
}

function isSameCompileRoot(
  a: CompileRootOption,
  b: CompileRootOption,
): boolean {
  return (
    a.rootId === b.rootId &&
    a.targetPath === b.targetPath &&
    a.label === b.label &&
    a.engine === b.engine
  );
}

/**
 * Subscribe to the list of compile roots with reference stability across
 * content-only edits that do not add, remove, or rename a compile root.
 */
export function useCompileRoots(): CompileRootOption[] {
  const cacheRef = useRef<Map<string, CompileRootOption>>(new Map());

  return useDocumentStore(
    useShallow((s) => {
      const roots = listCompileRoots(s.files);
      const prevCache = cacheRef.current;
      const nextCache = new Map<string, CompileRootOption>();
      const result: CompileRootOption[] = [];

      for (const root of roots) {
        const cached = prevCache.get(root.rootId);
        if (cached && isSameCompileRoot(cached, root)) {
          nextCache.set(root.rootId, cached);
          result.push(cached);
        } else {
          nextCache.set(root.rootId, root);
          result.push(root);
        }
      }

      cacheRef.current = nextCache;
      return result;
    }),
  );
}
