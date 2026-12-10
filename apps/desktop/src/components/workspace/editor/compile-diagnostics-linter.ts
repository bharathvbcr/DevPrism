import { type Action, type Diagnostic, linter } from "@codemirror/lint";
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { toast } from "sonner";
import { canUseAiAssist } from "@/lib/ai-assist";
import { getChatLabels } from "@/lib/chat-labels";
import { applyLintLineFix } from "@/lib/inline-edit";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import {
  type CompileDiagnostic,
  useDiagnosticsStore,
} from "@/stores/diagnostics-store";
import { useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import { showWorkspaceError } from "@/stores/workspace-banner-store";

const SEVERITY_WEIGHT: Record<string, number> = {
  error: 0,
  warning: 1,
  info: 2,
};

/**
 * Convert a normalized CompileDiagnostic into a CodeMirror 6 Diagnostic with
 * safe document-bounds clamping and a `Fix with AI` / `Fix with Chat` action.
 */
export function mapCompileDiagnosticToCM(
  diag: CompileDiagnostic,
  doc: Text,
  fileName: string,
  absolutePath?: string,
  content?: string,
): Diagnostic {
  const rawLine =
    typeof diag.line === "number" && Number.isFinite(diag.line) ? diag.line : 1;
  const lineNum = Math.max(1, Math.min(Math.trunc(rawLine), doc.lines));
  const lineObj = doc.line(lineNum);

  let from: number;
  let to: number;

  if (
    typeof diag.column === "number" &&
    Number.isFinite(diag.column) &&
    diag.column > 0
  ) {
    const colOffset = Math.max(0, Math.trunc(diag.column) - 1);
    from = Math.min(lineObj.from + colOffset, lineObj.to);
    to = Math.min(from + 1, doc.length);
  } else {
    // Line-level diagnostic (e.g., LaTeX error without a column): underline
    // the non-leading-whitespace span of the failing line.
    const leadingWs = lineObj.text.match(/^\s*/)?.[0].length ?? 0;
    const spanStart = Math.min(lineObj.from + leadingWs, lineObj.to);
    from = spanStart;
    to =
      lineObj.to > spanStart ? lineObj.to : Math.min(spanStart + 1, doc.length);
  }

  // Safely handle empty line / EOF edge cases.
  if (from === to && from < doc.length) {
    to = from + 1;
  } else if (from === doc.length && doc.length > 0) {
    from = Math.max(0, to - 1);
  }

  let message = diag.message || "Compilation error";
  if (Array.isArray(diag.hints) && diag.hints.length > 0) {
    message += `\nHint: ${diag.hints.join("; ")}`;
  }

  const engineLabel = diag.source === "typst" ? "Typst" : "LaTeX";
  const useAiFix = () =>
    useSettingsStore.getState().aiLintFix && canUseAiAssist();

  const buildChatPrompt = () => {
    const loc =
      diag.column != null
        ? `${fileName}:${lineNum}:${diag.column}`
        : `${fileName}:${lineNum}`;
    const hintsPart =
      Array.isArray(diag.hints) && diag.hints.length > 0
        ? `\n[Hints: ${diag.hints.join(", ")}]`
        : "";
    return `[${engineLabel} error in ${loc}]\n[Error: ${diag.message}]${hintsPart}\n\nFix this ${engineLabel} error.`;
  };

  const actions: Action[] = [
    {
      name: useAiFix()
        ? "Fix with AI"
        : getChatLabels(useSettingsStore.getState().agentBackend).fixWithChat,
      apply: (_v: EditorView, _from: number, _to: number) => {
        if (useAiFix() && absolutePath && content != null) {
          void applyLintLineFix({
            content,
            line: lineNum,
            message: diag.message,
            filePath: fileName,
            absolutePath,
          })
            .then(() =>
              toast.success(`${engineLabel} lint fix ready — review change`),
            )
            .catch((err: unknown) => {
              showWorkspaceError(
                `${engineLabel} lint fix failed`,
                err instanceof Error
                  ? err.message
                  : "AI fix could not be applied.",
                { dedupeKey: `${diag.source}-lint-fix` },
              );
              useClaudeChatStore.getState().sendPrompt(buildChatPrompt());
            });
          return;
        }
        useClaudeChatStore.getState().sendPrompt(buildChatPrompt());
      },
    },
  ];

  return {
    from,
    to,
    severity:
      diag.severity === "warning"
        ? "warning"
        : diag.severity === "info"
          ? "info"
          : "error",
    message,
    source: diag.source,
    actions,
  };
}

/**
 * CodeMirror 6 linter extension backed by `useDiagnosticsStore` for both
 * LaTeX (`.tex`) and Typst (`.typ`) buffers.
 */
export function compileDiagnosticsLinter() {
  return linter((view: EditorView) => {
    const docState = useDocumentStore.getState();
    const activeFile = docState.files.find(
      (f) => f.id === docState.activeFileId,
    );
    if (!activeFile) return [];

    const isTex = activeFile.type === "tex" || activeFile.name.endsWith(".tex");
    const isTypst =
      activeFile.type === "typst" || activeFile.name.endsWith(".typ");
    if (!isTex && !isTypst) return [];

    const fileDiags = useDiagnosticsStore
      .getState()
      .getForFile(activeFile.relativePath);
    if (fileDiags.length === 0) return [];

    const cmDiags = fileDiags.map((d) =>
      mapCompileDiagnosticToCM(
        d,
        view.state.doc,
        activeFile.relativePath,
        activeFile.absolutePath,
        activeFile.content,
      ),
    );

    return cmDiags.sort((a, b) => {
      if (a.from !== b.from) return a.from - b.from;
      const weightA = SEVERITY_WEIGHT[a.severity] ?? 99;
      const weightB = SEVERITY_WEIGHT[b.severity] ?? 99;
      return weightA - weightB;
    });
  });
}
