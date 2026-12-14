import { linter, type Diagnostic, type Action } from "@codemirror/lint";
import type { EditorView } from "@codemirror/view";
import type { Text } from "@codemirror/state";
import {
  getLatexDiagnostics,
  type LatexDiagnostic,
} from "@/lib/latex-diagnostics";
import { useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useClaudeChatStore } from "@/stores/claude-chat-store";
import { canUseAiAssist } from "@/lib/ai-assist";
import { applyLintLineFix } from "@/lib/inline-edit";
import { getChatLabels } from "@/lib/chat-labels";
import { toast } from "sonner";
import { showWorkspaceError } from "@/stores/workspace-banner-store";

const SEVERITY_WEIGHT: Record<string, number> = {
  error: 0,
  warning: 1,
  info: 2,
};

function normalizePath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
}

/**
 * Convert a LatexDiagnostic into a CodeMirror 6 Diagnostic object.
 */
export function mapLatexDiagnosticToCM(
  diag: LatexDiagnostic,
  doc: Text,
  fileName: string,
  absolutePath?: string,
  content?: string,
): Diagnostic {
  // Line clamping: 1-based, clamped between 1 and doc.lines
  const rawLine = Number.isFinite(diag.line) ? (diag.line ?? 1) : 1;
  const lineNum = Math.max(1, Math.min(rawLine, doc.lines));
  const lineObj = doc.line(lineNum);

  // Highlight the trimmed content on the line so inline squiggles are visible.
  const leadingWs = lineObj.text.match(/^\s*/)?.[0].length ?? 0;
  let from = Math.min(lineObj.from + leadingWs, lineObj.to);
  let to = lineObj.to;

  // Handle empty lines or EOF safely
  if (from === to) {
    if (from < doc.length) {
      to = from + 1;
    } else if (doc.length > 0) {
      from = Math.max(0, to - 1);
    }
  }

  const severity: Diagnostic["severity"] =
    diag.severity === "error"
      ? "error"
      : diag.severity === "warning"
        ? "warning"
        : "info";

  const label =
    diag.severity === "error"
      ? "LaTeX error"
      : diag.severity === "warning"
        ? "LaTeX warning"
        : "LaTeX bad box";

  const actions: Action[] = [
    {
      name:
        useSettingsStore.getState().aiLintFix && canUseAiAssist()
          ? "Fix with AI"
          : getChatLabels(useSettingsStore.getState().agentBackend).fixWithChat,
      apply: (_v: EditorView, _from: number, _to: number) => {
        if (
          useSettingsStore.getState().aiLintFix &&
          canUseAiAssist() &&
          absolutePath &&
          content != null
        ) {
          void applyLintLineFix({
            content,
            line: lineNum,
            message: diag.message,
            filePath: fileName,
            absolutePath,
          })
            .then(() => toast.success("LaTeX lint fix ready — review change"))
            .catch((err: unknown) => {
              showWorkspaceError(
                "LaTeX lint fix failed",
                err instanceof Error
                  ? err.message
                  : "AI fix could not be applied.",
                { dedupeKey: "latex-lint-fix" },
              );
              const ctx = `[${label} in ${fileName}:${lineNum}]\n[Message: ${diag.message}]`;
              useClaudeChatStore
                .getState()
                .sendPrompt(`${ctx}\n\nFix this ${label}.`);
            });
          return;
        }
        const ctx = `[${label} in ${fileName}:${lineNum}]\n[Message: ${diag.message}]`;
        useClaudeChatStore
          .getState()
          .sendPrompt(`${ctx}\n\nFix this ${label}.`);
      },
    },
  ];

  return {
    from,
    to,
    severity,
    message: diag.message,
    source: "latex",
    actions,
  };
}

/**
 * CodeMirror 6 extension providing compiler-backed LaTeX linting (errors,
 * warnings, and bad boxes from `latexDiagnosticsRegistry`).
 */
export function latexCompileLinter() {
  return linter((view: EditorView) => {
    const docState = useDocumentStore.getState();
    const activeFile = docState.files.find(
      (f) => f.id === docState.activeFileId,
    );
    if (
      !activeFile ||
      (activeFile.type !== "tex" && !activeFile.name.endsWith(".tex"))
    ) {
      return [];
    }

    const rawDiags = getLatexDiagnostics(activeFile.relativePath);
    if (!rawDiags || rawDiags.length === 0) return [];

    const normActivePath = normalizePath(activeFile.relativePath);

    const fileDiags = rawDiags.filter((d) => {
      if (!d.file) return true;
      return normalizePath(d.file) === normActivePath;
    });

    const cmDiags = fileDiags.map((d) =>
      mapLatexDiagnosticToCM(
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
