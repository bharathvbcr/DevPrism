import { invoke } from "@tauri-apps/api/core";

export interface SkillInfo {
  id: string;
  name: string;
  domain: string;
  description: string;
  folder: string;
}

export interface SkillsStatus {
  installed: boolean;
  skill_count: number;
  location: string;
}

export interface InstallResult {
  success: boolean;
  skills_installed: number;
  target_dir: string;
  message: string;
}

export interface SkillEntryData {
  name: string;
  folder: string;
}

export interface SkillCategoryData {
  id: string;
  name: string;
  icon: string;
  skill_count: number;
  skills: SkillEntryData[];
}

export interface SkillCommandError {
  code: string;
  user_message: string;
  technical_detail: string | null;
  retryable: boolean;
}

const RAW_RUNTIME_ERROR_PATTERN =
  /__TAURI_INTERNALS__|Cannot read propert|is not a function|^(?:TypeError|ReferenceError|SyntaxError|RangeError):/i;

export function isSkillCommandError(
  value: unknown,
): value is SkillCommandError {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.code === "string" &&
    typeof record.user_message === "string" &&
    (typeof record.technical_detail === "string" ||
      record.technical_detail === null ||
      record.technical_detail === undefined) &&
    typeof record.retryable === "boolean"
  );
}

function normalizeSkillCommandError(raw: SkillCommandError): SkillCommandError {
  const detail =
    typeof raw.technical_detail === "string" && raw.technical_detail.trim()
      ? raw.technical_detail.trim()
      : null;
  return {
    code: raw.code || "UNKNOWN_ERROR",
    user_message: raw.user_message.trim() || "An unexpected error occurred.",
    technical_detail: detail,
    retryable: raw.retryable,
  };
}

/**
 * Safely normalizes any thrown Tauri command error into a `SkillCommandError`.
 * Handles structured backend payloads, JSON-encoded payloads, `Error` instances,
 * plain runtime strings, and unknown values without ever producing `[object Object]`.
 */
export function parseSkillCommandError(
  err: unknown,
  fallbackMessage = "Something went wrong. Please try again.",
): SkillCommandError {
  if (isSkillCommandError(err)) {
    return normalizeSkillCommandError(err);
  }

  if (typeof err === "string") {
    const trimmed = err.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isSkillCommandError(parsed)) {
          return normalizeSkillCommandError(parsed);
        }
      } catch {
        // Fall through to plain string handling
      }
    }
    if (!trimmed || RAW_RUNTIME_ERROR_PATTERN.test(trimmed)) {
      return {
        code: "UNKNOWN_ERROR",
        user_message: fallbackMessage,
        technical_detail: trimmed || null,
        retryable: true,
      };
    }
    return {
      code: "UNKNOWN_ERROR",
      user_message: trimmed,
      technical_detail: null,
      retryable: true,
    };
  }

  if (err instanceof Error) {
    const trimmed = err.message.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isSkillCommandError(parsed)) {
          return normalizeSkillCommandError(parsed);
        }
      } catch {
        // Fall through to Error message handling
      }
    }
    const isRawRuntime =
      err instanceof TypeError ||
      err instanceof ReferenceError ||
      err instanceof SyntaxError ||
      err instanceof RangeError ||
      RAW_RUNTIME_ERROR_PATTERN.test(trimmed) ||
      trimmed.includes("\n    at ");
    return {
      code: "UNKNOWN_ERROR",
      user_message: !trimmed || isRawRuntime ? fallbackMessage : trimmed,
      technical_detail: trimmed || err.name || null,
      retryable: true,
    };
  }

  if (typeof err === "object" && err !== null) {
    const record = err as Record<string, unknown>;
    if (typeof record.message === "string" && record.message.trim()) {
      const msg = record.message.trim();
      return {
        code: typeof record.code === "string" ? record.code : "UNKNOWN_ERROR",
        user_message: RAW_RUNTIME_ERROR_PATTERN.test(msg)
          ? fallbackMessage
          : msg,
        technical_detail: msg,
        retryable:
          typeof record.retryable === "boolean" ? record.retryable : true,
      };
    }
  }

  return {
    code: "UNKNOWN_ERROR",
    user_message: fallbackMessage,
    technical_detail: null,
    retryable: true,
  };
}

async function invokeSkillCommand<T>(
  command: string,
  args: Record<string, unknown> | undefined,
  fallbackMessage: string,
): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (err) {
    throw parseSkillCommandError(err, fallbackMessage);
  }
}

/** Install bundled DevPrism skills. Pass `only` to install a subset by folder name. */
export function installBundledSkills(
  projectPath: string,
  only?: string[] | null,
): Promise<SkillInfo[]> {
  return invoke<SkillInfo[]>("install_bundled_skills", {
    projectPath,
    only: only && only.length > 0 ? only : null,
  });
}

export function checkSkillsInstalled(
  projectPath: string | null = null,
): Promise<SkillsStatus> {
  return invokeSkillCommand<SkillsStatus>(
    "check_skills_installed",
    { projectPath },
    "Couldn't check installed skills. Please try again.",
  );
}

export function listInstalledSkills(
  projectPath: string | null = null,
): Promise<SkillInfo[]> {
  return invokeSkillCommand<SkillInfo[]>(
    "list_installed_skills",
    { projectPath },
    "Couldn't list installed skills. Please try again.",
  );
}

export function getSkillCategories(): Promise<SkillCategoryData[]> {
  return invokeSkillCommand<SkillCategoryData[]>(
    "get_skill_categories",
    undefined,
    "Couldn't load skill categories. Please try again.",
  );
}

export function installScientificSkillsGlobal(): Promise<InstallResult> {
  return invokeSkillCommand<InstallResult>(
    "install_scientific_skills_global",
    {},
    "Couldn't install scientific skills. Please try again.",
  );
}

export function importSkillFromFolder(
  sourcePath: string,
): Promise<SkillInfo[]> {
  return invokeSkillCommand<SkillInfo[]>(
    "import_skill_from_folder",
    { sourcePath },
    "Couldn't import skill from the selected folder.",
  );
}

export function deleteInstalledSkill(skillFolder: string): Promise<void> {
  return invokeSkillCommand<void>(
    "delete_installed_skill",
    { skillFolder },
    "Couldn't delete the selected skill. Please try again.",
  );
}

export function uninstallScientificSkills(
  projectPath: string | null = null,
): Promise<void> {
  return invokeSkillCommand<void>(
    "uninstall_scientific_skills",
    { projectPath },
    "Couldn't uninstall skills. Please try again.",
  );
}

export function getSkillContent(
  skillFolder: string,
  projectPath: string | null = null,
): Promise<string> {
  return invokeSkillCommand<string>(
    "get_skill_content",
    { skillFolder, projectPath },
    "Couldn't load skill documentation. Please try again.",
  );
}
