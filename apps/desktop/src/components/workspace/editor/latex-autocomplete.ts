import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { latexCompletionSource as packageCompletionSource } from "codemirror-lang-latex";
import { parseBibFile } from "@/lib/bibtex";
import { useDocumentStore, type ProjectFile } from "@/stores/document-store";
import { suggestCitations, canUseAiAssist } from "@/lib/ai-assist";
import { useSettingsStore } from "@/stores/settings-store";

// LaTeX autocompletion: offers context-aware suggestions for
//   • \cite{…}        → BibTeX keys gathered from the project's .bib files
//   • \ref{…} etc.    → \label{…} targets gathered from the project's .tex files
//   • \begin{…}/\end  → common environment names (auto-closes \begin)
//   • \command        → a curated list of frequently used LaTeX commands
//
// All project data is read on demand from the document store so completions
// always reflect the latest in-memory file contents (including unsaved edits).

// ── Parse cache ────────────────────────────────────────────────────────────
// Re-parsing every .bib/.tex file on each completion popup is wasteful on large
// projects. We memoize the collected bib entries and labels behind a cheap
// content signature so repeated popups reuse the parsed result, while still
// reflecting unsaved edits the instant any relevant file changes (the signature
// folds in each file's id, type, and a fast content hash, so any edit busts it).
function fnv1a(str: string, seed: number): number {
  let h = seed ^ 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Cheap signature over the files that feed cite/label completions. */
function parseSignature(
  files: ProjectFile[],
  fileContents: Record<string, string>,
): string {
  let h = 0x811c9dc5;
  for (const f of files) {
    if (f.type !== "bib" && f.type !== "tex") continue;
    const content = fileContents[f.id];
    if (!content) continue;
    // Fold id+type+content into a single rolling hash; length guards against
    // hash collisions between same-length-but-different edits being missed.
    h = fnv1a(`${f.id} ${f.type} ${content.length}`, h);
    h = fnv1a(content, h);
  }
  return h.toString(36);
}

let parseCache: {
  sig: string;
  entries: ReturnType<typeof collectBibEntries>;
  labels: LabelEntry[];
} | null = null;

function getParsed(
  files: ProjectFile[],
  fileContents: Record<string, string>,
) {
  const sig = parseSignature(files, fileContents);
  if (parseCache && parseCache.sig === sig) return parseCache;
  parseCache = {
    sig,
    entries: collectBibEntries(files, fileContents),
    labels: collectLabels(files, fileContents),
  };
  return parseCache;
}

/** Collect BibTeX keys from every .bib file plus inline \bibitem{…} keys. */
function collectBibEntries(
  files: ProjectFile[],
  fileContents: Record<string, string>,
) {
  const entries: ReturnType<typeof parseBibFile> = [];
  const seen = new Set<string>();
  for (const f of files) {
    const content = fileContents[f.id];
    if (f.type === "bib" && content) {
      for (const e of parseBibFile(content)) {
        if (!seen.has(e.key)) {
          seen.add(e.key);
          entries.push(e);
        }
      }
    }
  }
  // Inline \bibitem{key} entries inside .tex files (thebibliography environment).
  const bibitemRe = /\\bibitem(?:\[[^\]]*\])?\s*\{([^}]+)\}/g;
  for (const f of files) {
    const content = fileContents[f.id];
    if (f.type !== "tex" || !content) continue;
    let m: RegExpExecArray | null;
    while ((m = bibitemRe.exec(content)) !== null) {
      const key = m[1].trim();
      if (key && !seen.has(key)) {
        seen.add(key);
        entries.push({
          key,
          type: "bibitem",
          raw: m[0],
          start: m.index,
          end: m.index + m[0].length,
        });
      }
    }
  }
  return entries;
}

interface LabelEntry {
  label: string;
  file: string;
}

/** Collect \label{…} targets from every .tex file in the project. */
function collectLabels(
  files: ProjectFile[],
  fileContents: Record<string, string>,
): LabelEntry[] {
  const labels: LabelEntry[] = [];
  const seen = new Set<string>();
  const labelRe = /\\label\s*\{([^}]+)\}/g;
  for (const f of files) {
    const content = fileContents[f.id];
    if (f.type !== "tex" || !content) continue;
    let m: RegExpExecArray | null;
    while ((m = labelRe.exec(content)) !== null) {
      const label = m[1].trim();
      if (label && !seen.has(label)) {
        seen.add(label);
        labels.push({ label, file: f.name });
      }
    }
  }
  return labels;
}

// Commands whose braces hold a citation key (complete from BibTeX keys).
const CITE_RE =
  /\\(?:cite|citep|citet|citeauthor|citeyear|citeyearpar|Cite|Citep|Citet|parencite|Parencite|textcite|Textcite|autocite|Autocite|smartcite|footcite|footcitetext|fullcite|nocite|supercite)\*?\s*(?:\[[^\]]*\]\s*){0,2}\{[^}]*$/;

// Commands whose braces hold a cross-reference label.
const REF_RE =
  /\\(?:ref|eqref|autoref|cref|Cref|crefrange|pageref|nameref|vref|Vref|labelcref|fref|Fref)\*?\s*\{[^}]*$/;

/** Build the lexical \cite{…} completion options from BibTeX entries. */
function buildCiteOptions(
  entries: ReturnType<typeof collectBibEntries>,
): Completion[] {
  return entries.map((e) => ({
    label: e.key,
    type: "constant",
    detail: e.year,
    info: [e.author, e.title].filter(Boolean).join(" — ") || undefined,
  }));
}

function latexCompletionSource(
  context: CompletionContext,
): CompletionResult | Promise<CompletionResult | null> | null {
  const { files, fileContents } = useDocumentStore.getState();
  const parsed = getParsed(files, fileContents);

  // ── Citation keys ──────────────────────────────────────────────────────
  if (context.matchBefore(CITE_RE)) {
    const token = context.matchBefore(/[\w:.-]*$/);
    const from = token ? token.from : context.pos;
    const entries = parsed.entries;
    if (entries.length === 0 && !context.explicit) return null;
    const options = buildCiteOptions(entries);
    const lexical: CompletionResult = { from, options, validFor: /^[\w:.-]*$/ };

    // AI-ranked keys: prepend the model's top picks ahead of the lexical list.
    // Gated on the bib-assist toggle + provider availability. Always falls back
    // to the lexical completions if the AI call is slow, fails, or is disabled.
    if (
      entries.length > 0 &&
      useSettingsStore.getState().aiBibAssist &&
      canUseAiAssist()
    ) {
      const before = context.state.sliceDoc(
        Math.max(0, context.pos - 600),
        context.pos,
      );
      return suggestCitations(
        before,
        entries.map((e) => ({
          key: e.key,
          title: e.title,
          author: e.author,
          year: e.year,
        })),
      )
        .then((ranked): CompletionResult => {
          if (!ranked || ranked.length === 0) return lexical;
          const byKey = new Map(options.map((o) => [o.label, o]));
          const boosted: Completion[] = [];
          const seen = new Set<string>();
          for (const key of ranked) {
            const base = byKey.get(key);
            if (!base || seen.has(key)) continue;
            seen.add(key);
            boosted.push({
              ...base,
              detail: base.detail ? `★ AI · ${base.detail}` : "★ AI",
              boost: 99,
            });
          }
          if (boosted.length === 0) return lexical;
          const rest = options.filter((o) => !seen.has(o.label));
          return {
            from,
            options: [...boosted, ...rest],
            validFor: /^[\w:.-]*$/,
          };
        })
        .catch(() => lexical);
    }

    return lexical;
  }

  // ── Cross-reference labels ─────────────────────────────────────────────
  if (context.matchBefore(REF_RE)) {
    const token = context.matchBefore(/[\w:.-]*$/);
    const from = token ? token.from : context.pos;
    const labels = parsed.labels;
    if (labels.length === 0 && !context.explicit) return null;
    const options: Completion[] = labels.map((l) => ({
      label: l.label,
      type: "variable",
      detail: l.file,
    }));
    return { from, options, validFor: /^[\w:.-]*$/ };
  }

  // Environments, commands, and snippets are handled by the package's built-in
  // completion source, which runs alongside this one.
  return null;
}

/**
 * CodeMirror extension providing LaTeX-aware autocompletion.
 *
 * The host must construct the language with `enableAutocomplete: false` so this
 * is the only `autocompletion()` in the configuration — two of them collide on
 * the non-mergeable `override` facet field. We layer our project-aware source
 * (bib keys, labels) on top of the package's built-in command/snippet source so
 * neither set of completions is lost.
 */
export function latexAutocomplete() {
  return autocompletion({
    override: [latexCompletionSource, packageCompletionSource(true)],
    activateOnTyping: true,
    icons: true,
  });
}
