import { documentBufferRegistry } from "@/stores/document-buffer-registry";
import { useDocumentStore, type ProjectFile } from "@/stores/document-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";

function normalizeFilePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function findTargetFile(
  files: ProjectFile[],
  file: string | null | undefined,
  activeFileId: string,
): ProjectFile | undefined {
  if (!file) {
    return files.find((f) => f.id === activeFileId);
  }

  const exact = files.find((f) => f.id === file || f.relativePath === file);
  if (exact) return exact;

  const normalized = normalizeFilePath(file);
  const byNormalized = files.find(
    (f) => normalizeFilePath(f.relativePath) === normalized,
  );
  if (byNormalized) return byNormalized;

  return files.find((f) => {
    const rel = normalizeFilePath(f.relativePath);
    return rel.endsWith(`/${normalized}`) || f.name === normalized;
  });
}

/**
 * Open the target file tab, activate it in the document store, and move the
 * editor cursor to the requested 1-based line and column.
 */
export function jumpToFileLine(
  file: string | null | undefined,
  line: number | null | undefined,
  column: number | null | undefined = 1,
): void {
  const docState = useDocumentStore.getState();
  const docFile = findTargetFile(docState.files, file, docState.activeFileId);

  const targetPath = docFile ? docFile.relativePath : file || undefined;
  const targetId = docFile ? docFile.id : file || undefined;

  if (targetPath) {
    useEditorTabsStore.getState().openTab({ path: targetPath });
  }
  if (targetId) {
    docState.setActiveFile(targetId);
  }

  const fileContent = docFile
    ? documentBufferRegistry.getContent(docFile.id)
    : undefined;
  if (fileContent != null) {
    const lines = fileContent.split("\n");
    const safeLine =
      line != null && Number.isFinite(line) ? Math.floor(line) : 1;
    const targetLine = Math.max(1, Math.min(safeLine, lines.length));
    let offset = 0;
    for (let i = 0; i < targetLine - 1; i++) {
      offset += lines[i].length + 1;
    }
    const safeCol =
      column != null && Number.isFinite(column) ? Math.floor(column) : 1;
    const colOffset = Math.max(0, safeCol - 1);
    const lineLen = lines[targetLine - 1]?.length ?? 0;
    offset += Math.min(colOffset, lineLen);
    useDocumentStore.getState().requestJumpToPosition(offset);
  }
}
