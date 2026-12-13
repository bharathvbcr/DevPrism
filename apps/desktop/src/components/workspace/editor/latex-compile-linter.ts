import { linter, type Diagnostic, type Action } from "@codemirror/lint";
import type { EditorView } from "@codemirror/view";
import type { Text } from "@codemirror/state";
import type { LatexDiagnostic } from "@/lib/latex-compiler";
import { resolveActiveCompileTarget } from "@/lib/compile-root-preference";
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

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/**
 * Convert a structured LaTeX compiler diagnostic into a CodeMirror 6 Diagnostic.
 */
export function mapLatexDiagnosticToCM(
  diag: LatexDiagnostic,
  doc: Text,
  fileName: string,
  absolutePath?: string,
  content?: string,
): Diagnostic {
  const rawLine = Number.isFinite(diag.line) ? (diag.line ?? 1) : 1;
  const lineNum = Math.max(1, Math.min(rawLine, doc.lines));
  const lineObj = doc.line(lineNum);

  const rawCol = Number.isFinite(diag.column) ? (diag.column ?? 1) : 1;
  const colOffset = Math.max(0, rawCol - 1);

  // Highlight a meaningful span on the target line so inline squiggles are visible.
  let from = Math.min(lineObj.from + colOffset, lineObj.to);
  let to = lineObj.to;

  if (colOffset === 0) {
    const leadingWs = lineObj.text.match(/^\s*/)?.[0].length ?? 0;
    const contentStart = lineObj.from + leadingWs;
    if (contentStart < lineObj.to) {
      from = contentStart;
      to = lineObj.to;
    }
  }

  if (from === to && from < doc.length) {
    to = from + 1;
  } else if (from === doc.length && doc.length > 0) {
    from = Math.max(0, to - 1);
  }

  const severity: Diagnostic["severity"] =
    diag.severity === "error"
      ? "error"
      : diag.severity === "warning"
        ? "warning"
        : "info";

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
            .then(() => toast.success("LaTeX fix ready — review the change"))
            .catch((err: unknown) => {
              showWorkspaceError(
                "LaTeX fix failed",
                err instanceof Error
                  ? err.message
                  : "AI fix could not be applied.",
                { dedupeKey: "latex-compile-lint-fix" },
              );
              const ctx = `[LaTeX ${diag.severity} in ${fileName}:${lineNum}]\n[Message: ${diag.message}]`;
              useClaudeChatStore
                .getState()
                .sendPrompt(`${ctx}\n\nFix this LaTeX compiler diagnostic.`);
            });
          return;
        }
        const ctx = `[LaTeX ${diag.severity} in ${fileName}:${lineNum}]\n[Message: ${diag.message}]`;
        useClaudeChatStore
          .getState()
          .sendPrompt(`${ctx}\n\nFix this LaTeX compiler diagnostic.`);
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
 * CodeMirror 6 extension providing compiler-backed LaTeX diagnostics synced
 * from `useDocumentStore.latexDiagnosticsByRoot`.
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

    const resolved = docState.projectRoot
      ? resolveActiveCompileTarget(
          docState.projectRoot,
          docState.activeFileId,
          docState.files,
        )
      : null;

    const rootDiags = resolved
      ? docState.latexDiagnosticsByRoot.get(resolved.rootId)
      : undefined;

    let candidateDiags: LatexDiagnostic[] = rootDiags ?? [];
    if (
      candidateDiags.length === 0 &&
      docState.latexDiagnosticsByRoot.size > 0
    ) {
      const merged: LatexDiagnostic[] = [];
      for (const list of docState.latexDiagnosticsByRoot.values()) {
        merged.push(...list);
      }
      candidateDiags = merged;
    }

    if (candidateDiags.length === 0) return [];

    const normActivePath = normalizeRelPath(activeFile.relativePath);
    const activeBaseName = normActivePath.split("/").pop() ?? normActivePath;

    const fileDiags = candidateDiags.filter((d) => {
      if (!d.file) {
        return resolved ? resolved.rootId === activeFile.id : true;
      }
      const normDiagFile = normalizeRelPath(d.file);
      return (
        normDiagFile === normActivePath ||
        normDiagFile.endsWith(`/${normActivePath}`) ||
        normActivePath.endsWith(`/${normDiagFile}`) ||
        (normDiagFile === activeBaseName && !normActivePath.includes("/"))
      );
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
