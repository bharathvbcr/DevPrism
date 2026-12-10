import { normalizeDiagnosticPath } from "@/stores/diagnostics-store";
import { useDocumentStore } from "@/stores/document-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";

export interface DiagnosticJumpTarget {
  file: string;
  line?: number | null;
  column?: number | null;
}

/**
 * Compute a safe, document-clamped 0-based character offset from 1-based line
 * and column numbers.
 */
export function computeDocumentOffset(
  content: string,
  line?: number | null,
  column?: number | null,
): number {
  if (!content) return 0;

  const lines = content.split("\n");
  const rawLine =
    typeof line === "number" && Number.isFinite(line) ? Math.trunc(line) : 1;
  const clampedLine = Math.max(1, Math.min(rawLine, lines.length));

  let offset = 0;
  for (let i = 0; i < clampedLine - 1; i++) {
    offset += lines[i].length + 1;
  }

  const lineLength = lines[clampedLine - 1]?.length ?? 0;
  const rawCol =
    typeof column === "number" && Number.isFinite(column)
      ? Math.trunc(column)
      : 1;
  const clampedColOffset = Math.max(0, Math.min(rawCol - 1, lineLength));

  return Math.max(0, Math.min(offset + clampedColOffset, content.length));
}

/**
 * Open the target file's tab, activate the file in the document store, and
 * dispatch `requestJumpToPosition` to move the editor cursor to the exact
 * failing line and column.
 */
export function jumpToDiagnostic(target: DiagnosticJumpTarget): boolean {
  const docState = useDocumentStore.getState();
  const normalizedTarget = normalizeDiagnosticPath(target.file);

  const docFile = docState.files.find((f) => {
    const normRel = normalizeDiagnosticPath(f.relativePath);
    const normId = normalizeDiagnosticPath(f.id);
    return (
      f.relativePath === target.file ||
      f.id === target.file ||
      (normalizedTarget.length > 0 &&
        (normRel === normalizedTarget || normId === normalizedTarget))
    );
  });

  const targetPath = docFile
    ? docFile.relativePath
    : normalizedTarget || target.file;
  const targetId = docFile ? docFile.id : targetPath;
  if (!targetId) return false;

  useEditorTabsStore.getState().openTab({
    id: targetId,
    path: targetPath,
    title: docFile?.name,
  });
  docState.setActiveFile(targetId);

  if (docFile?.content !== undefined) {
    const offset = computeDocumentOffset(
      docFile.content,
      target.line,
      target.column,
    );
    useDocumentStore.getState().requestJumpToPosition(offset);
  }

  return true;
}
