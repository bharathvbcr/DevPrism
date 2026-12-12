import { memo, type FC, useCallback, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import {
  PlusIcon,
  PlayIcon,
  LoaderIcon,
  CheckIcon,
  XIcon,
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import "katex/dist/katex.min.css";

import { useDocumentStore } from "@/stores/document-store";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

// ─── Shell Detection ───

const SHELL_LANGUAGES = new Set([
  "bash",
  "sh",
  "shell",
  "zsh",
  "fish",
  "terminal",
  "console",
]);

function looksLikeShellCommand(code: string): boolean {
  const firstLine = code
    .trim()
    .split("\n")[0]
    .replace(/^[$#]\s*/, "")
    .trim();
  const prefixes = [
    "wget",
    "curl",
    "tlmgr",
    "apt",
    "brew",
    "npm",
    "pip",
    "sudo",
    "mkdir",
    "cd ",
    "cp ",
    "mv ",
    "rm ",
    "git ",
    "make",
    "tar ",
    "unzip",
    "latexmk",
    "pdflatex",
    "xelatex",
    "bibtex",
  ];
  return prefixes.some((p) => firstLine.startsWith(p));
}

function isShellCodeBlock(language: string, code: string): boolean {
  if (SHELL_LANGUAGES.has(language.toLowerCase())) return true;
  if (!language && looksLikeShellCommand(code)) return true;
  return false;
}

// ─── Markdown Renderer ───

interface MarkdownRendererProps {
  content: string;
  className?: string;
}

// Hoisted so the remark→rehype pipeline options are stable across renders;
// recreating them per render forces react-markdown to rebuild its processor.
const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex];

const markdownComponents: Components = {
  pre({ children }) {
    return <>{children}</>;
  },
  table({ children, node, ...props }) {
    return (
      <div className="my-3 w-full overflow-x-auto rounded-lg border border-border">
        <table
          className="m-0 w-full border-collapse text-left text-sm"
          {...props}
        >
          {children}
        </table>
      </div>
    );
  },
  thead({ children, node, ...props }) {
    return (
      <thead className="bg-muted/70" {...props}>
        {children}
      </thead>
    );
  },
  th({ children, node, ...props }) {
    return (
      <th
        className="border-border border-r border-b px-3 py-2 font-medium text-foreground last:border-r-0"
        {...props}
      >
        {children}
      </th>
    );
  },
  td({ children, node, ...props }) {
    return (
      <td
        className="border-border border-t border-r px-3 py-2 align-top text-foreground last:border-r-0"
        {...props}
      >
        {children}
      </td>
    );
  },
  hr({ node, ...props }) {
    return <hr className="my-5 border-border border-t" {...props} />;
  },
  code({ className: codeClassName, children, node, ...props }) {
    const match = /language-(\w+)/.exec(codeClassName || "");
    const language = match?.[1];
    const code = String(children).replace(/\n$/, "");
    const isBlock =
      node?.position && node.position.start.line !== node.position.end.line;

    if (!match && !isBlock) {
      return (
        <code
          className={cn("break-words [overflow-wrap:anywhere]", codeClassName)}
          {...props}
        >
          {children}
        </code>
      );
    }

    return <CodeBlock language={language || ""} code={code} />;
  },
};

export const MarkdownRenderer: FC<MarkdownRendererProps> = memo(
  ({ content, className }) => {
    return (
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        className={cn(
          "min-w-0 max-w-full break-words [overflow-wrap:anywhere] [&_*]:max-w-full",
          className ?? "prose prose-sm dark:prose-invert max-w-none",
        )}
        components={markdownComponents}
      >
        {content}
      </ReactMarkdown>
    );
  },
);

// ─── Code Block ───

type RunState =
  | { status: "idle" }
  | { status: "confirming" }
  | { status: "running" }
  | { status: "done"; exitCode: number; stdout: string; stderr: string }
  | { status: "error"; message: string };

const CodeBlock: FC<{ language: string; code: string }> = ({
  language,
  code,
}) => {
  const insertAtCursor = useDocumentStore((s) => s.insertAtCursor);
  const projectRoot = useDocumentStore((s) => s.projectRoot);
  const isLatex = language === "latex" || language === "tex";
  const isShell = isShellCodeBlock(language, code);

  const [runState, setRunState] = useState<RunState>({ status: "idle" });
  const [chainAcknowledged, setChainAcknowledged] = useState(false);

  const handleInsert = useCallback(() => {
    insertAtCursor(code);
  }, [insertAtCursor, code]);

  // Strip leading $ or # prompts for execution. The whole block runs.
  const cleanedCommand = code
    .split("\n")
    .map((line) => line.replace(/^\$\s*/, ""))
    .join("\n")
    .trim();

  const needsSecondAck =
    cleanedCommand.includes("\n") ||
    cleanedCommand.includes(";") ||
    cleanedCommand.includes("|");

  const handleRun = useCallback(() => {
    setChainAcknowledged(false);
    setRunState({ status: "confirming" });
  }, []);

  const handleConfirm = useCallback(async () => {
    if (needsSecondAck && !chainAcknowledged) {
      return;
    }
    if (!projectRoot) {
      setRunState({ status: "error", message: "No project open" });
      return;
    }
    setRunState({ status: "running" });
    try {
      const result = await invoke<{
        exit_code: number;
        stdout: string;
        stderr: string;
      }>("run_shell_command", { command: cleanedCommand, cwd: projectRoot });
      setRunState({
        status: "done",
        exitCode: result.exit_code,
        stdout: result.stdout,
        stderr: result.stderr,
      });
      // Refresh file tree to pick up any new/deleted files
      useDocumentStore
        .getState()
        .refreshFiles()
        .catch((err) => {
          console.error("Failed to refresh files:", err);
        });
    } catch (err: any) {
      setRunState({ status: "error", message: err?.message || String(err) });
    }
  }, [chainAcknowledged, cleanedCommand, needsSecondAck, projectRoot]);

  const handleCancel = useCallback(() => {
    setChainAcknowledged(false);
    setRunState({ status: "idle" });
  }, []);

  return (
    <div className="not-prose group relative my-2">
      <pre className="overflow-x-auto rounded bg-muted p-3 text-sm">
        <code>{code}</code>
      </pre>

      {/* Hover-reveal buttons */}
      <div className="absolute top-1 right-1 flex gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        {isLatex && (
          <Button
            type="button"
            size="xs"
            onClick={handleInsert}
            aria-label="Insert into document"
            className="focus-visible:opacity-100"
          >
            <PlusIcon className="size-3" />
            Insert
          </Button>
        )}
        {isShell && runState.status === "idle" && (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={handleRun}
            aria-label="Run command"
            className="focus-visible:opacity-100"
          >
            <PlayIcon className="size-3" />
            Run
          </Button>
        )}
      </div>

      {/* Inline confirmation */}
      {runState.status === "confirming" && (
        <div className="mt-1 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm">
          <div className="mb-1.5 flex items-center gap-1.5 text-muted-foreground">
            <AlertTriangleIcon className="size-3.5 text-warning-text" />
            <span className="text-xs">
              Run in{" "}
              <code className="rounded bg-muted px-1 text-xs">
                {projectRoot?.split(/[/\\]/).pop()}/
              </code>
            </span>
          </div>
          <pre
            data-testid="shell-confirm-command"
            className="mb-2 whitespace-pre-wrap font-mono text-xs"
          >
            {cleanedCommand}
          </pre>
          {needsSecondAck && (
            <label className="mb-2 flex items-start gap-2 text-muted-foreground text-xs">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={chainAcknowledged}
                onChange={(event) => setChainAcknowledged(event.target.checked)}
                aria-label="Run the entire command block"
              />
              This runs the entire block, including every line and every ; or |
              chain.
            </label>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleConfirm}
              disabled={needsSecondAck && !chainAcknowledged}
              className="flex items-center gap-1 rounded bg-success px-2.5 py-1 text-success-foreground text-xs disabled:opacity-50"
            >
              <PlayIcon className="size-3" />
              Run
            </button>
            <button
              type="button"
              onClick={handleCancel}
              className="rounded bg-muted px-2.5 py-1 text-muted-foreground text-xs hover:bg-muted/80"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Running spinner */}
      {runState.status === "running" && (
        <div className="mt-1 flex items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm">
          <LoaderIcon className="size-3.5 animate-spin text-muted-foreground" />
          <span className="font-mono text-muted-foreground text-xs">
            Running...
          </span>
        </div>
      )}

      {/* Command output */}
      {runState.status === "done" && (
        <CommandOutput
          exitCode={runState.exitCode}
          stdout={runState.stdout}
          stderr={runState.stderr}
        />
      )}

      {/* Error */}
      {runState.status === "error" && (
        <div className="mt-1 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive-text text-xs">
          <XIcon className="size-3.5" />
          {runState.message}
        </div>
      )}
    </div>
  );
};

// ─── Command Output ───

const CommandOutput: FC<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> = ({ exitCode, stdout, stderr }) => {
  const [expanded, setExpanded] = useState(true);
  const success = exitCode === 0;
  const output = (stdout + (stderr ? `\n${stderr}` : "")).trim();
  const truncated =
    output.length > 2000 ? `${output.slice(0, 2000)}\n...` : output;

  return (
    <div className="mt-1 rounded-lg border border-border bg-muted/50 text-sm">
      <button
        type="button"
        className="flex w-full items-center gap-2 px-3 py-2"
        onClick={() => setExpanded(!expanded)}
      >
        {success ? (
          <CheckIcon className="size-3.5 text-success-text" />
        ) : (
          <XIcon className="size-3.5 text-destructive-text" />
        )}
        <span
          className={`font-mono text-xs ${success ? "text-success-text" : "text-destructive-text"}`}
        >
          {success ? "Command completed" : `Exited with code ${exitCode}`}
        </span>
        <span className="ml-auto">
          {expanded ? (
            <ChevronDownIcon className="size-3.5 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="size-3.5 text-muted-foreground" />
          )}
        </span>
      </button>
      {expanded && truncated && (
        <div className="max-h-40 overflow-auto border-border/50 border-t px-3 py-2">
          <pre className="whitespace-pre-wrap font-mono text-foreground/80 text-xs">
            {truncated}
          </pre>
        </div>
      )}
    </div>
  );
};
