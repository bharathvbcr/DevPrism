/**
 * Canonical typed theme token definitions for DevPrism Desktop.
 *
 * Single source of truth for:
 *  - Tailwind v4 `@theme inline` semantic color utilities (`--color-*: initial`)
 *  - `:root` (Light) and `.dark` (Dark) CSS custom properties in `globals.css`
 *  - Imperative CodeMirror `EditorView.theme(...)` and inline style references
 *  - Automated WCAG 2.1 AA contrast tests (`src/__tests__/styles/tokens.test.ts`)
 *
 * After editing this file, run `bun run theme:sync` to update `globals.css`.
 */

export type ThemeMode = "light" | "dark";

export const TAILWIND_COLOR_TOKENS = [
  // Core surfaces & chrome (shadcn/ui compatible utility names)
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "border",
  "input",
  "ring",
  // Sidebar
  "sidebar",
  "sidebar-foreground",
  "sidebar-primary",
  "sidebar-primary-foreground",
  "sidebar-accent",
  "sidebar-accent-foreground",
  "sidebar-border",
  "sidebar-ring",
  // Charts
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
  // Semantic status & accent roles
  "destructive",
  "destructive-foreground",
  "destructive-text",
  "warning",
  "warning-foreground",
  "warning-text",
  "success",
  "success-foreground",
  "success-text",
  "info",
  "info-foreground",
  "ai",
  "ai-foreground",
  "orphan",
  "orphan-foreground",
  // Semantic diff roles
  "diff-add",
  "diff-add-bg",
  "diff-add-highlight",
  "diff-add-foreground",
  "diff-remove",
  "diff-remove-bg",
  "diff-remove-highlight",
  "diff-remove-foreground",
  "diff-change",
  "diff-change-bg",
  // Status borders, info text, and word/line diff roles (contrast gate)
  "info-text",
  "info-border",
  "success-border",
  "warning-border",
  "destructive-border",
  "diff-word-bg",
  "diff-word-text",
  "diff-word-border",
  "diff-add-text",
  "diff-add-border",
  "diff-del-bg",
  "diff-del-text",
  "diff-del-border",
  // Overlay & media surface roles (replaces raw black/white)
  "scrim",
  "overlay-frame",
  "paper",
] as const;

export const CSS_ONLY_TOKENS = [
  // CodeMirror selection & merge view
  "editor-selection",
  "editor-merge-change",
  "editor-merge-insert",
  "editor-merge-delete",
  "editor-merge-text",
  // CodeMirror merge-view surfaces and accept/reject chips
  "editor-selection-bg",
  "editor-merge-changed-bg",
  "editor-merge-deleted-chunk-bg",
  "editor-merge-inserted-bg",
  "editor-merge-deleted-bg",
  "editor-merge-changed-text-bg",
  "editor-merge-accept-bg",
  "editor-merge-accept-fg",
  "editor-merge-reject-bg",
  "editor-merge-reject-fg",
  "editor-merge-gutter-add",
  "editor-merge-gutter-del",
  // CodeMirror comment decorations & gutter dots
  "editor-comment-open-bg",
  "editor-comment-open-border",
  "editor-comment-open-dot",
  "editor-comment-suggestion-bg",
  "editor-comment-suggestion-border",
  "editor-comment-suggestion-dot",
  "editor-comment-claude-open-bg",
  "editor-comment-claude-open-border",
  "editor-comment-claude-open-dot",
  "editor-comment-claude-suggestion-bg",
  "editor-comment-claude-suggestion-border",
  "editor-comment-claude-suggestion-dot",
  "editor-comment-resolved-bg",
  "editor-comment-resolved-border",
  "editor-comment-resolved-dot",
  "editor-comment-orphan-bg",
  "editor-comment-orphan-border",
  "editor-comment-orphan-dot",
  "editor-tooltip-shadow",
  "editor-gutter-ring",
  // PDF preview overlays (search matches, SyncTeX forward-sync pulse)
  "pdf-synctex-pulse",
  "pdf-synctex-pulse-outline",
  "pdf-synctex-pulse-ring-start",
  "pdf-synctex-pulse-ring-mid",
  "pdf-search-active",
  "pdf-search-match",
  "pdf-search-active-outline",
  "pdf-selection",
  // Composer elevation shadows
  "composer-shadow",
  "composer-shadow-focus",
] as const;

export type TailwindColorToken = (typeof TAILWIND_COLOR_TOKENS)[number];
export type CssOnlyToken = (typeof CSS_ONLY_TOKENS)[number];
export type ThemeToken = TailwindColorToken | CssOnlyToken;

export type TokenMap = Record<ThemeToken, string>;

/** Returns a CSS `var(--<token>)` reference for imperative styles and CodeMirror themes. */
export function tokenVar(token: ThemeToken): string {
  return `var(--${token})`;
}

export const LIGHT_TOKENS: TokenMap = {
  // Core surfaces & chrome
  background: "oklch(1 0 0)",
  foreground: "oklch(0.145 0 0)",
  card: "oklch(1 0 0)",
  "card-foreground": "oklch(0.145 0 0)",
  popover: "oklch(1 0 0)",
  "popover-foreground": "oklch(0.145 0 0)",
  primary: "oklch(0.205 0 0)",
  "primary-foreground": "oklch(0.985 0 0)",
  secondary: "oklch(0.97 0 0)",
  "secondary-foreground": "oklch(0.205 0 0)",
  muted: "oklch(0.97 0 0)",
  "muted-foreground": "oklch(0.5 0 0)",
  accent: "oklch(0.97 0 0)",
  "accent-foreground": "oklch(0.205 0 0)",
  border: "oklch(0.922 0 0)",
  input: "oklch(0.922 0 0)",
  ring: "oklch(0.708 0 0)",

  // Sidebar
  sidebar: "oklch(0.985 0 0)",
  "sidebar-foreground": "oklch(0.145 0 0)",
  "sidebar-primary": "oklch(0.205 0 0)",
  "sidebar-primary-foreground": "oklch(0.985 0 0)",
  "sidebar-accent": "oklch(0.97 0 0)",
  "sidebar-accent-foreground": "oklch(0.205 0 0)",
  "sidebar-border": "oklch(0.922 0 0)",
  "sidebar-ring": "oklch(0.708 0 0)",

  // Charts
  "chart-1": "oklch(0.646 0.222 41.116)",
  "chart-2": "oklch(0.6 0.118 184.704)",
  "chart-3": "oklch(0.398 0.07 227.392)",
  "chart-4": "oklch(0.828 0.189 84.429)",
  "chart-5": "oklch(0.769 0.188 70.08)",

  // Semantic status & accent roles (tuned for >= 4.5:1 on light surfaces)
  destructive: "oklch(0.52 0.21 25)",
  "destructive-foreground": "oklch(0.99 0.01 25)",
  "destructive-text": "oklch(0.48 0.21 27)",
  warning: "oklch(0.68 0.15 70)",
  "warning-foreground": "oklch(0.2 0.04 70)",
  "warning-text": "oklch(0.44 0.13 68)",
  success: "oklch(0.47 0.14 155)",
  "success-foreground": "oklch(0.99 0.01 155)",
  "success-text": "oklch(0.44 0.12 160)",
  info: "oklch(0.49 0.16 245)",
  "info-foreground": "oklch(0.99 0.01 245)",
  ai: "oklch(0.49 0.2 290)",
  "ai-foreground": "oklch(0.99 0.01 290)",
  orphan: "oklch(0.5 0.19 355)",
  "orphan-foreground": "oklch(0.99 0.01 355)",

  // Semantic diff roles
  "diff-add": "oklch(0.47 0.14 155)",
  "diff-add-bg": "oklch(0.95 0.035 155)",
  "diff-add-highlight": "oklch(0.89 0.08 155)",
  "diff-add-foreground": "oklch(0.32 0.11 155)",
  "diff-remove": "oklch(0.52 0.21 25)",
  "diff-remove-bg": "oklch(0.95 0.03 22)",
  "diff-remove-highlight": "oklch(0.89 0.07 22)",
  "diff-remove-foreground": "oklch(0.37 0.15 22)",
  "diff-change": "oklch(0.44 0.13 68)",
  "diff-change-bg": "oklch(0.96 0.03 80)",

  // Overlay & media surfaces
  scrim: "oklch(0 0 0)",
  "overlay-frame": "oklch(1 0 0)",
  paper: "oklch(1 0 0)",

  // CodeMirror selection & merge view
  "editor-selection": "oklch(0.62 0.16 255 / 26%)",
  "editor-merge-change": "oklch(0.65 0.18 150 / 10%)",
  "editor-merge-insert": "oklch(0.65 0.18 150 / 16%)",
  "editor-merge-delete": "oklch(0.6 0.2 25 / 14%)",
  "editor-merge-text": "oklch(0.65 0.18 150 / 26%)",

  // CodeMirror comment decorations & gutter dots
  "editor-comment-open-bg": "oklch(0.86 0.14 88 / 32%)",
  "editor-comment-open-border": "oklch(0.72 0.16 72 / 85%)",
  "editor-comment-open-dot": "oklch(0.72 0.16 72)",
  "editor-comment-suggestion-bg": "oklch(0.74 0.14 225 / 26%)",
  "editor-comment-suggestion-border": "oklch(0.65 0.16 232 / 85%)",
  "editor-comment-suggestion-dot": "oklch(0.65 0.16 232)",
  "editor-comment-claude-open-bg": "oklch(0.7 0.16 292 / 28%)",
  "editor-comment-claude-open-border": "oklch(0.54 0.22 292 / 85%)",
  "editor-comment-claude-open-dot": "oklch(0.54 0.22 292)",
  "editor-comment-claude-suggestion-bg": "oklch(0.66 0.17 274 / 28%)",
  "editor-comment-claude-suggestion-border": "oklch(0.5 0.21 274 / 85%)",
  "editor-comment-claude-suggestion-dot": "oklch(0.5 0.21 274)",
  "editor-comment-resolved-bg": "oklch(0.84 0.13 152 / 24%)",
  "editor-comment-resolved-border": "oklch(0.72 0.17 152 / 65%)",
  "editor-comment-resolved-dot": "oklch(0.65 0.16 152)",
  "editor-comment-orphan-bg": "oklch(0.74 0.16 355 / 22%)",
  "editor-comment-orphan-border": "oklch(0.62 0.21 355 / 72%)",
  "editor-comment-orphan-dot": "oklch(0.62 0.21 355)",
  "editor-tooltip-shadow": "0 8px 24px oklch(0 0 0 / 16%)",
  "editor-gutter-ring": "oklch(0 0 0 / 8%)",

  // PDF overlays
  "pdf-synctex-pulse": "oklch(0.68 0.15 232 / 35%)",
  "pdf-synctex-pulse-outline": "oklch(0.65 0.16 232)",
  "pdf-synctex-pulse-ring-start": "oklch(0.68 0.15 232 / 55%)",
  "pdf-synctex-pulse-ring-mid": "oklch(0.68 0.15 232 / 15%)",
  "pdf-search-active": "oklch(0.7 0.18 46 / 45%)",
  "pdf-search-match": "oklch(0.86 0.17 92 / 40%)",
  "pdf-search-active-outline": "oklch(0.62 0.19 42)",
  "pdf-selection": "oklch(0.62 0.18 258 / 28%)",

  // Composer elevation shadows
  "composer-shadow":
    "0 4px 20px -10px oklch(0 0 0 / 12%), 0 1px 3px oklch(0 0 0 / 5%)",
  "composer-shadow-focus":
    "0 8px 28px -10px oklch(0 0 0 / 16%), 0 1px 3px oklch(0 0 0 / 6%)",

  // Ported from main: status borders, diff word/line, editor merge view
  "info-text": "oklch(0.42 0.18 255)",
  "info-border": "oklch(0.5 0.18 255 / 35%)",
  "success-border": "oklch(0.48 0.14 160 / 35%)",
  "warning-border": "oklch(0.68 0.15 70 / 40%)",
  "destructive-border": "oklch(0.577 0.245 27.325 / 35%)",
  "diff-word-bg": "oklch(0.769 0.188 70.08 / 12%)",
  "diff-word-text": "oklch(0.44 0.13 68)",
  "diff-word-border": "oklch(0.68 0.15 70 / 40%)",
  "diff-add-text": "oklch(0.39 0.12 155)",
  "diff-add-border": "oklch(0.48 0.14 160 / 35%)",
  "diff-del-bg": "oklch(0.6 0.2 25 / 14%)",
  "diff-del-text": "oklch(0.44 0.18 25)",
  "diff-del-border": "oklch(0.577 0.245 27.325 / 35%)",
  "editor-selection-bg": "oklch(0.5 0.18 255 / 22%)",
  "editor-merge-changed-bg": "oklch(0.62 0.17 155 / 10%)",
  "editor-merge-deleted-chunk-bg": "oklch(0.6 0.2 25 / 12%)",
  "editor-merge-inserted-bg": "var(--diff-add-bg)",
  "editor-merge-deleted-bg": "var(--diff-del-bg)",
  "editor-merge-changed-text-bg": "oklch(0.62 0.17 155 / 24%)",
  "editor-merge-accept-bg": "var(--success)",
  "editor-merge-accept-fg": "var(--success-foreground)",
  "editor-merge-reject-bg": "var(--destructive)",
  "editor-merge-reject-fg": "var(--destructive-foreground)",
  "editor-merge-gutter-add": "var(--success)",
  "editor-merge-gutter-del": "var(--destructive)",
};

export const DARK_TOKENS: TokenMap = {
  // Core surfaces & chrome
  background: "oklch(0.145 0 0)",
  foreground: "oklch(0.985 0 0)",
  card: "oklch(0.205 0 0)",
  "card-foreground": "oklch(0.985 0 0)",
  popover: "oklch(0.205 0 0)",
  "popover-foreground": "oklch(0.985 0 0)",
  primary: "oklch(0.922 0 0)",
  "primary-foreground": "oklch(0.205 0 0)",
  secondary: "oklch(0.269 0 0)",
  "secondary-foreground": "oklch(0.985 0 0)",
  muted: "oklch(0.269 0 0)",
  "muted-foreground": "oklch(0.74 0 0)",
  accent: "oklch(0.269 0 0)",
  "accent-foreground": "oklch(0.985 0 0)",
  border: "oklch(1 0 0 / 10%)",
  input: "oklch(1 0 0 / 15%)",
  ring: "oklch(0.556 0 0)",

  // Sidebar
  sidebar: "oklch(0.205 0 0)",
  "sidebar-foreground": "oklch(0.985 0 0)",
  "sidebar-primary": "oklch(0.488 0.243 264.376)",
  "sidebar-primary-foreground": "oklch(0.985 0 0)",
  "sidebar-accent": "oklch(0.269 0 0)",
  "sidebar-accent-foreground": "oklch(0.985 0 0)",
  "sidebar-border": "oklch(1 0 0 / 10%)",
  "sidebar-ring": "oklch(0.556 0 0)",

  // Charts
  "chart-1": "oklch(0.488 0.243 264.376)",
  "chart-2": "oklch(0.696 0.17 162.48)",
  "chart-3": "oklch(0.769 0.188 70.08)",
  "chart-4": "oklch(0.627 0.265 303.9)",
  "chart-5": "oklch(0.645 0.246 16.439)",

  // Semantic status & accent roles (tuned for >= 4.5:1 on dark card & muted)
  destructive: "oklch(0.71 0.18 22)",
  "destructive-foreground": "oklch(0.18 0.04 22)",
  "destructive-text": "oklch(0.75 0.17 22)",
  warning: "oklch(0.82 0.15 82)",
  "warning-foreground": "oklch(0.2 0.04 80)",
  "warning-text": "oklch(0.85 0.14 82)",
  success: "oklch(0.76 0.15 160)",
  "success-foreground": "oklch(0.18 0.04 160)",
  "success-text": "oklch(0.78 0.14 162)",
  info: "oklch(0.75 0.14 235)",
  "info-foreground": "oklch(0.18 0.04 235)",
  ai: "oklch(0.75 0.16 290)",
  "ai-foreground": "oklch(0.18 0.04 290)",
  orphan: "oklch(0.75 0.17 355)",
  "orphan-foreground": "oklch(0.18 0.04 355)",

  // Semantic diff roles
  "diff-add": "oklch(0.76 0.15 160)",
  "diff-add-bg": "oklch(0.24 0.05 158)",
  "diff-add-highlight": "oklch(0.32 0.085 158)",
  "diff-add-foreground": "oklch(0.89 0.11 158)",
  "diff-remove": "oklch(0.71 0.18 22)",
  "diff-remove-bg": "oklch(0.24 0.055 22)",
  "diff-remove-highlight": "oklch(0.32 0.09 22)",
  "diff-remove-foreground": "oklch(0.89 0.1 22)",
  "diff-change": "oklch(0.82 0.15 82)",
  "diff-change-bg": "oklch(0.25 0.045 80)",

  // Overlay & media surfaces
  scrim: "oklch(0 0 0)",
  "overlay-frame": "oklch(1 0 0)",
  paper: "oklch(1 0 0)",

  // CodeMirror selection & merge view
  "editor-selection": "oklch(0.68 0.16 255 / 32%)",
  "editor-merge-change": "oklch(0.7 0.17 152 / 10%)",
  "editor-merge-insert": "oklch(0.7 0.17 152 / 16%)",
  "editor-merge-delete": "oklch(0.65 0.2 25 / 16%)",
  "editor-merge-text": "oklch(0.7 0.17 152 / 26%)",

  // CodeMirror comment decorations & gutter dots
  "editor-comment-open-bg": "oklch(0.82 0.14 86 / 26%)",
  "editor-comment-open-border": "oklch(0.8 0.15 80 / 85%)",
  "editor-comment-open-dot": "oklch(0.8 0.15 80)",
  "editor-comment-suggestion-bg": "oklch(0.74 0.14 228 / 26%)",
  "editor-comment-suggestion-border": "oklch(0.74 0.14 232 / 85%)",
  "editor-comment-suggestion-dot": "oklch(0.74 0.14 232)",
  "editor-comment-claude-open-bg": "oklch(0.72 0.16 292 / 28%)",
  "editor-comment-claude-open-border": "oklch(0.72 0.17 292 / 85%)",
  "editor-comment-claude-open-dot": "oklch(0.72 0.17 292)",
  "editor-comment-claude-suggestion-bg": "oklch(0.68 0.16 274 / 28%)",
  "editor-comment-claude-suggestion-border": "oklch(0.68 0.17 274 / 85%)",
  "editor-comment-claude-suggestion-dot": "oklch(0.68 0.17 274)",
  "editor-comment-resolved-bg": "oklch(0.78 0.14 155 / 22%)",
  "editor-comment-resolved-border": "oklch(0.76 0.15 155 / 65%)",
  "editor-comment-resolved-dot": "oklch(0.76 0.15 155)",
  "editor-comment-orphan-bg": "oklch(0.72 0.16 355 / 22%)",
  "editor-comment-orphan-border": "oklch(0.74 0.17 355 / 72%)",
  "editor-comment-orphan-dot": "oklch(0.74 0.17 355)",
  "editor-tooltip-shadow": "0 8px 24px oklch(0 0 0 / 45%)",
  "editor-gutter-ring": "oklch(1 0 0 / 12%)",

  // PDF overlays
  "pdf-synctex-pulse": "oklch(0.75 0.14 230 / 42%)",
  "pdf-synctex-pulse-outline": "oklch(0.75 0.14 230)",
  "pdf-synctex-pulse-ring-start": "oklch(0.75 0.14 230 / 55%)",
  "pdf-synctex-pulse-ring-mid": "oklch(0.75 0.14 230 / 15%)",
  "pdf-search-active": "oklch(0.75 0.16 52 / 50%)",
  "pdf-search-match": "oklch(0.86 0.17 92 / 45%)",
  "pdf-search-active-outline": "oklch(0.75 0.16 52)",
  "pdf-selection": "oklch(0.7 0.15 255 / 35%)",

  // Composer elevation shadows (flat in dark mode)
  "composer-shadow": "none",
  "composer-shadow-focus": "none",

  // Ported from main: status borders, diff word/line, editor merge view
  "info-text": "oklch(0.78 0.14 250)",
  "info-border": "oklch(0.71 0.16 250 / 35%)",
  "success-border": "oklch(0.75 0.15 162 / 35%)",
  "warning-border": "oklch(0.82 0.15 82 / 35%)",
  "destructive-border": "oklch(0.704 0.191 22.216 / 35%)",
  "diff-word-bg": "oklch(0.769 0.188 70.08 / 10%)",
  "diff-word-text": "oklch(0.85 0.14 82)",
  "diff-word-border": "oklch(0.82 0.15 82 / 35%)",
  "diff-add-text": "oklch(0.905 0.093 164.15)",
  "diff-add-border": "oklch(0.75 0.15 162 / 35%)",
  "diff-del-bg": "oklch(0.637 0.237 25.331 / 15%)",
  "diff-del-text": "oklch(0.885 0.062 18.334)",
  "diff-del-border": "oklch(0.704 0.191 22.216 / 35%)",
  "editor-selection-bg": "oklch(0.71 0.16 250 / 28%)",
  "editor-merge-changed-bg": "oklch(0.696 0.17 162.48 / 10%)",
  "editor-merge-deleted-chunk-bg": "oklch(0.637 0.237 25.331 / 14%)",
  "editor-merge-inserted-bg": "var(--diff-add-bg)",
  "editor-merge-deleted-bg": "var(--diff-del-bg)",
  "editor-merge-changed-text-bg": "oklch(0.696 0.17 162.48 / 26%)",
  "editor-merge-accept-bg": "var(--success)",
  "editor-merge-accept-fg": "var(--success-foreground)",
  "editor-merge-reject-bg": "var(--destructive)",
  "editor-merge-reject-fg": "var(--destructive-foreground)",
  "editor-merge-gutter-add": "var(--success)",
  "editor-merge-gutter-del": "var(--destructive)",
};

export interface ContrastPair {
  name: string;
  foreground: TailwindColorToken;
  background: TailwindColorToken;
  /** Minimum WCAG 2.1 AA contrast ratio: 4.5 for text, 3.0 for icons/UI graphics. */
  minRatio: 4.5 | 3.0;
}

/**
 * Exhaustive foreground-to-surface pairs validated in both `:root` and `.dark`
 * by `apps/desktop/src/__tests__/styles/tokens.test.ts`.
 */
export const CONTRAST_PAIRS: readonly ContrastPair[] = [
  // Core surfaces
  {
    name: "foreground on background",
    foreground: "foreground",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "card-foreground on card",
    foreground: "card-foreground",
    background: "card",
    minRatio: 4.5,
  },
  {
    name: "popover-foreground on popover",
    foreground: "popover-foreground",
    background: "popover",
    minRatio: 4.5,
  },
  {
    name: "primary-foreground on primary",
    foreground: "primary-foreground",
    background: "primary",
    minRatio: 4.5,
  },
  {
    name: "secondary-foreground on secondary",
    foreground: "secondary-foreground",
    background: "secondary",
    minRatio: 4.5,
  },
  {
    name: "muted-foreground on background",
    foreground: "muted-foreground",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "muted-foreground on card",
    foreground: "muted-foreground",
    background: "card",
    minRatio: 4.5,
  },
  {
    name: "muted-foreground on muted",
    foreground: "muted-foreground",
    background: "muted",
    minRatio: 4.5,
  },
  {
    name: "accent-foreground on accent",
    foreground: "accent-foreground",
    background: "accent",
    minRatio: 4.5,
  },
  // Sidebar
  {
    name: "sidebar-foreground on sidebar",
    foreground: "sidebar-foreground",
    background: "sidebar",
    minRatio: 4.5,
  },
  {
    name: "sidebar-primary-foreground on sidebar-primary",
    foreground: "sidebar-primary-foreground",
    background: "sidebar-primary",
    minRatio: 4.5,
  },
  {
    name: "sidebar-accent-foreground on sidebar-accent",
    foreground: "sidebar-accent-foreground",
    background: "sidebar-accent",
    minRatio: 4.5,
  },
  // Status roles: solid fills (foreground on role surface)
  {
    name: "destructive-foreground on destructive",
    foreground: "destructive-foreground",
    background: "destructive",
    minRatio: 4.5,
  },
  {
    name: "warning-foreground on warning",
    foreground: "warning-foreground",
    background: "warning",
    minRatio: 4.5,
  },
  {
    name: "success-foreground on success",
    foreground: "success-foreground",
    background: "success",
    minRatio: 4.5,
  },
  {
    name: "info-foreground on info",
    foreground: "info-foreground",
    background: "info",
    minRatio: 4.5,
  },
  {
    name: "ai-foreground on ai",
    foreground: "ai-foreground",
    background: "ai",
    minRatio: 4.5,
  },
  {
    name: "orphan-foreground on orphan",
    foreground: "orphan-foreground",
    background: "orphan",
    minRatio: 4.5,
  },
  // Status roles: text & icons on background / card / muted
  {
    name: "destructive text on background",
    foreground: "destructive",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "destructive text on card",
    foreground: "destructive",
    background: "card",
    minRatio: 4.5,
  },
  {
    name: "destructive text on muted",
    foreground: "destructive",
    background: "muted",
    minRatio: 4.5,
  },
  {
    name: "warning-text on background",
    foreground: "warning-text",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "warning-text on card",
    foreground: "warning-text",
    background: "card",
    minRatio: 4.5,
  },
  {
    name: "warning-text on muted",
    foreground: "warning-text",
    background: "muted",
    minRatio: 4.5,
  },
  {
    name: "destructive-text on background",
    foreground: "destructive-text",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "success-text on background",
    foreground: "success-text",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "success text on background",
    foreground: "success",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "success text on card",
    foreground: "success",
    background: "card",
    minRatio: 4.5,
  },
  {
    name: "success text on muted",
    foreground: "success",
    background: "muted",
    minRatio: 4.5,
  },
  {
    name: "info text on background",
    foreground: "info",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "info text on card",
    foreground: "info",
    background: "card",
    minRatio: 4.5,
  },
  {
    name: "info text on muted",
    foreground: "info",
    background: "muted",
    minRatio: 4.5,
  },
  {
    name: "ai text on background",
    foreground: "ai",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "ai text on card",
    foreground: "ai",
    background: "card",
    minRatio: 4.5,
  },
  {
    name: "ai text on muted",
    foreground: "ai",
    background: "muted",
    minRatio: 4.5,
  },
  {
    name: "orphan text on background",
    foreground: "orphan",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "orphan text on card",
    foreground: "orphan",
    background: "card",
    minRatio: 4.5,
  },
  {
    name: "orphan text on muted",
    foreground: "orphan",
    background: "muted",
    minRatio: 4.5,
  },
  // Diff roles
  {
    name: "diff-add-foreground on diff-add-bg",
    foreground: "diff-add-foreground",
    background: "diff-add-bg",
    minRatio: 4.5,
  },
  {
    name: "diff-add-foreground on diff-add-highlight",
    foreground: "diff-add-foreground",
    background: "diff-add-highlight",
    minRatio: 4.5,
  },
  {
    name: "diff-remove-foreground on diff-remove-bg",
    foreground: "diff-remove-foreground",
    background: "diff-remove-bg",
    minRatio: 4.5,
  },
  {
    name: "diff-remove-foreground on diff-remove-highlight",
    foreground: "diff-remove-foreground",
    background: "diff-remove-highlight",
    minRatio: 4.5,
  },
  {
    name: "diff-add icon/text on background",
    foreground: "diff-add",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "diff-remove icon/text on background",
    foreground: "diff-remove",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "diff-change icon/text on background",
    foreground: "diff-change",
    background: "background",
    minRatio: 4.5,
  },
  {
    name: "diff-change icon/text on diff-change-bg",
    foreground: "diff-change",
    background: "diff-change-bg",
    minRatio: 4.5,
  },
  {
    name: "foreground on diff-change-bg",
    foreground: "foreground",
    background: "diff-change-bg",
    minRatio: 4.5,
  },
  // UI graphic / icon contrast checks (3.0:1 minimum)
  {
    name: "overlay-frame on scrim",
    foreground: "overlay-frame",
    background: "scrim",
    minRatio: 3.0,
  },
];

export const HIGH_CONTRAST_LIGHT_OVERRIDES: Partial<TokenMap> = {
  border: "oklch(0.72 0 0)",
  ring: "oklch(0.4 0 0)",
  "diff-add-bg": "oklch(0.92 0.055 155)",
  "diff-add-highlight": "oklch(0.84 0.1 155)",
  "diff-add-foreground": "oklch(0.26 0.11 155)",
  "diff-remove-bg": "oklch(0.92 0.045 22)",
  "diff-remove-highlight": "oklch(0.84 0.095 22)",
  "diff-remove-foreground": "oklch(0.3 0.16 22)",
  "diff-change-bg": "oklch(0.93 0.05 80)",
  // Status and diff borders (ported from main's high-contrast block)
  "info-border": "oklch(0.42 0.18 255 / 75%)",
  "success-border": "oklch(0.44 0.14 160 / 75%)",
  "warning-border": "oklch(0.48 0.14 68 / 75%)",
  "destructive-border": "oklch(0.48 0.21 27 / 75%)",
  "diff-add-border": "oklch(0.39 0.12 155 / 75%)",
  "diff-del-border": "oklch(0.44 0.18 25 / 75%)",
  "diff-word-border": "oklch(0.44 0.13 68 / 75%)",
};

export const HIGH_CONTRAST_DARK_OVERRIDES: Partial<TokenMap> = {
  border: "oklch(1 0 0 / 35%)",
  ring: "oklch(0.78 0 0)",
  "diff-add-bg": "oklch(0.28 0.065 158)",
  "diff-add-highlight": "oklch(0.36 0.105 158)",
  "diff-add-foreground": "oklch(0.94 0.1 158)",
  "diff-remove-bg": "oklch(0.28 0.07 22)",
  "diff-remove-highlight": "oklch(0.36 0.11 22)",
  "diff-remove-foreground": "oklch(0.94 0.09 22)",
  "diff-change-bg": "oklch(0.29 0.06 80)",
  // Status and diff borders (ported from main's high-contrast block)
  "info-border": "oklch(0.78 0.14 250 / 75%)",
  "success-border": "oklch(0.78 0.14 162 / 75%)",
  "warning-border": "oklch(0.85 0.14 82 / 75%)",
  "destructive-border": "oklch(0.75 0.17 22 / 75%)",
  "diff-add-border": "oklch(0.82 0.13 162 / 75%)",
  "diff-del-border": "oklch(0.8 0.14 22 / 75%)",
  "diff-word-border": "oklch(0.85 0.14 82 / 75%)",
};

export const THEME_CSS_START_MARKER =
  "/* BEGIN GENERATED THEME TOKENS (from apps/desktop/src/styles/tokens.ts) */";
export const THEME_CSS_END_MARKER = "/* END GENERATED THEME TOKENS */";

function renderVarDecls(tokens: TokenMap): string {
  const allKeys: ThemeToken[] = [...TAILWIND_COLOR_TOKENS, ...CSS_ONLY_TOKENS];
  return allKeys.map((key) => `  --${key}: ${tokens[key]};`).join("\n");
}

function renderPartialVarDecls(
  overrides: Partial<TokenMap>,
  indent = "    ",
): string {
  return Object.entries(overrides)
    .map(([key, value]) => `${indent}--${key}: ${value};`)
    .join("\n");
}

/**
 * Generates the `@theme inline`, `:root`, `.dark`, and `@media (prefers-contrast: more)`
 * CSS blocks synchronized into `apps/desktop/src/styles/globals.css`.
 */
export function generateThemeCssBlocks(): string {
  const colorMappings = TAILWIND_COLOR_TOKENS.map(
    (token) => `  --color-${token}: var(--${token});`,
  ).join("\n");

  return [
    THEME_CSS_START_MARKER,
    "@theme inline {",
    "  /* Lock down Tailwind v4 default palette so only semantic tokens compile. */",
    "  --color-*: initial;",
    "  --color-transparent: transparent;",
    "  --color-current: currentColor;",
    '  --font-sans: "Geist", system-ui, sans-serif;',
    '  --font-mono: "Geist Mono", ui-monospace, monospace;',
    colorMappings,
    "  --radius-sm: calc(var(--radius) - 4px);",
    "  --radius-md: calc(var(--radius) - 2px);",
    "  --radius-lg: var(--radius);",
    "  --radius-xl: calc(var(--radius) + 4px);",
    "  --radius-2xl: calc(var(--radius) + 8px);",
    "  --radius-3xl: calc(var(--radius) + 12px);",
    "  --radius-4xl: calc(var(--radius) + 16px);",
    "}",
    "",
    ":root {",
    "  color-scheme: light;",
    "  --radius: 0.625rem;",
    renderVarDecls(LIGHT_TOKENS),
    "}",
    "",
    ".dark {",
    "  color-scheme: dark;",
    renderVarDecls(DARK_TOKENS),
    "}",
    "",
    "@media (prefers-contrast: more) {",
    "  :root {",
    renderPartialVarDecls(HIGH_CONTRAST_LIGHT_OVERRIDES),
    "  }",
    "  .dark {",
    renderPartialVarDecls(HIGH_CONTRAST_DARK_OVERRIDES),
    "  }",
    "}",
    THEME_CSS_END_MARKER,
  ].join("\n");
}
