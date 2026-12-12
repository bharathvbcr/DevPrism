import {
  resolveTexRoot,
  useDocumentStore,
  type ProjectFile,
} from "@/stores/document-store";
import {
  parseTypstImports,
  resolveTypstImport,
  resolveTypstRoot,
} from "@/lib/typst-project";
import { useSettingsStore } from "@/stores/settings-store";
import {
  listCompileRoots,
  resolveCompileTarget,
  type CompileTarget,
} from "@/lib/compile-targets";

export const FOLLOW_EDITOR_COMPILE_ROOT = "__follow_editor__";

export function getCompileRootPreference(projectRoot: string): string | null {
  return useSettingsStore.getState().compileRootByProject[projectRoot] ?? null;
}

export function setCompileRootPreference(
  projectRoot: string,
  rootId: string | null,
): void {
  useSettingsStore.getState().setCompileRootForProject(projectRoot, rootId);
}

export function clearCompileRootPreference(projectRoot: string): void {
  setCompileRootPreference(projectRoot, null);
}

/** True when the user has explicitly chosen a compile/preview target for this project. */
export function hasPinnedCompileRoot(
  projectRoot: string | null,
  files: ProjectFile[],
  fileContents?: Record<string, string>,
): boolean {
  if (!projectRoot) return false;
  const preferred = getCompileRootPreference(projectRoot);
  if (!preferred) return false;
  return listCompileRoots(files, fileContents).some(
    (root) => root.rootId === preferred,
  );
}

/**
 * Resolve which root file the PDF preview should show.
 * Uses the pinned compile/preview target when set; otherwise follows the active editor file.
 */
export function resolvePreviewCompileRoot(
  projectRoot: string | null,
  activeFileId: string,
  files: ProjectFile[],
  fileContents?: Record<string, string>,
): string {
  const contents = fileContents ?? useDocumentStore.getState().fileContents;
  if (hasPinnedCompileRoot(projectRoot, files, contents)) {
    return getCompileRootPreference(projectRoot!)!;
  }
  const active = files.find((f) => f.id === activeFileId);
  if (active?.type === "typst") {
    return resolveTypstRoot(activeFileId, files, contents);
  }
  return resolveTexRoot(activeFileId, files, contents);
}

/** Resolve the compile target honoring the pinned preview root when set. */
export function resolveActiveCompileTarget(
  projectRoot: string | null,
  activeFileId: string,
  files: ProjectFile[],
  fileContents?: Record<string, string>,
): CompileTarget | null {
  const preferred = projectRoot ? getCompileRootPreference(projectRoot) : null;
  return resolveCompileTarget(activeFileId, files, preferred, fileContents);
}

const INPUT_RE =
  /\\(?:input|include|subfile|includeonly|InputIfFileExists|subfileinclude)\*?(?:\[[^\]]*\])?\{([^}]+)\}/g;

function resolveTexInputRef(ref: string, files: ProjectFile[]): string | null {
  const trimmed = ref.trim();
  const candidates = [
    trimmed,
    `${trimmed}.tex`,
    trimmed.replace(/\.tex$/i, ""),
  ];
  for (const candidate of candidates) {
    const match =
      files.find((f) => f.relativePath === candidate) ??
      files.find((f) => f.name === candidate) ??
      files.find((f) => f.relativePath.endsWith(`/${candidate}`));
    if (match) return match.id;
  }
  return null;
}

/** All .tex files transitively \\input/\\include'd from a compile root. */
export function collectTransitiveTexInputs(
  rootId: string,
  files: ProjectFile[],
  fileContents?: Record<string, string>,
): Set<string> {
  const contents = fileContents ?? useDocumentStore.getState().fileContents;
  const visited = new Set<string>();
  const queue = [rootId];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const file = files.find((f) => f.id === id);
    const content = contents[id];
    if (!file || !content || file.type !== "tex") continue;
    for (const match of content.matchAll(INPUT_RE)) {
      const childId = resolveTexInputRef(match[1], files);
      if (childId && !visited.has(childId)) queue.push(childId);
    }
  }
  return visited;
}

/** All .typ files transitively #import'ed / #include'd from a compile root. */
export function collectTransitiveTypstImports(
  rootId: string,
  files: ProjectFile[],
  fileContents?: Record<string, string>,
): Set<string> {
  const contents = fileContents ?? useDocumentStore.getState().fileContents;
  const byPath = new Map(
    files.filter((f) => f.type === "typst").map((f) => [f.relativePath, f]),
  );
  const visited = new Set<string>();
  const queue = [rootId];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const file = files.find((f) => f.id === id);
    const content = contents[id];
    if (!file || !content || file.type !== "typst") continue;
    for (const raw of parseTypstImports(content)) {
      const resolved = resolveTypstImport(file.relativePath, raw);
      if (!resolved) continue;
      const child = byPath.get(resolved) ?? byPath.get(`${resolved}.typ`);
      if (child && !visited.has(child.id)) queue.push(child.id);
    }
  }
  return visited;
}

/**
 * Whether an edited file can affect the PDF for a given compile root.
 * Used to skip auto-recompile when the pinned target is unrelated to the edit.
 */
export function fileAffectsCompileRoot(
  editedFileId: string,
  targetRootId: string,
  files: ProjectFile[],
  fileContents?: Record<string, string>,
): boolean {
  const contents = fileContents ?? useDocumentStore.getState().fileContents;
  if (!editedFileId) return true;
  if (editedFileId === targetRootId) return true;

  const edited = files.find((f) => f.id === editedFileId);
  if (!edited) return false;

  if (edited.type === "tex") {
    if (
      collectTransitiveTexInputs(targetRootId, files, contents).has(
        editedFileId,
      )
    ) {
      return true;
    }
    return resolveTexRoot(editedFileId, files, contents) === targetRootId;
  }

  if (edited.type === "typst") {
    if (
      collectTransitiveTypstImports(targetRootId, files, contents).has(
        editedFileId,
      )
    ) {
      return true;
    }
    return resolveTypstRoot(editedFileId, files, contents) === targetRootId;
  }

  const root = files.find((f) => f.id === targetRootId);
  const rootContent = root ? contents[root.id] : undefined;
  if (!rootContent) return false;
  const haystack = rootContent;
  const bibStem =
    edited.type === "bib" ? edited.name.replace(/\.bib$/i, "") : null;
  const names = [
    edited.name,
    edited.relativePath,
    edited.id,
    ...(bibStem ? [bibStem, `{${bibStem}}`, `{${edited.name}}`] : []),
  ];
  if (names.some((name) => haystack.includes(name))) return true;

  for (const texId of collectTransitiveTexInputs(
    targetRootId,
    files,
    contents,
  )) {
    const texContent = contents[texId];
    if (!texContent) continue;
    if (names.some((name) => texContent.includes(name))) return true;
  }
  return false;
}
