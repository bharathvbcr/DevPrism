export type SkillErrorOperation =
  | "import"
  | "delete"
  | "uninstall"
  | "content"
  | "loadCategories"
  | "checkStatus"
  | "install";

export interface FormattedSkillError {
  title: string;
  message: string;
  details: string | null;
  suggestPickAnotherFolder?: boolean;
}

interface FormatSkillErrorContext {
  skillName?: string;
}

function extractRawError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim();
  }
  if (typeof error === "string") {
    return error.trim();
  }
  if (error == null) {
    return "";
  }
  return String(error).trim();
}

function isPermissionError(lower: string): boolean {
  return (
    lower.includes("permission denied") ||
    lower.includes("access is denied") ||
    lower.includes("eacces") ||
    lower.includes("eperm") ||
    lower.includes("read-only file system")
  );
}

function isNetworkError(lower: string): boolean {
  return (
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("dns") ||
    lower.includes("failed to lookup") ||
    lower.includes("connection refused") ||
    lower.includes("connection reset") ||
    lower.includes("network") ||
    lower.includes("error sending request") ||
    lower.includes("offline")
  );
}

export function formatSkillError(
  operation: SkillErrorOperation,
  error: unknown,
  context?: FormatSkillErrorContext,
): FormattedSkillError {
  const raw = extractRawError(error);
  const lower = raw.toLowerCase();
  const details = raw.length > 0 ? raw : null;

  switch (operation) {
    case "import": {
      if (lower.includes("does not contain any claude skills")) {
        return {
          title: "No Claude skill found",
          message:
            "The selected folder does not contain a SKILL.md file. Choose a folder that includes a Claude skill.",
          details,
          suggestPickAnotherFolder: true,
        };
      }
      if (lower.includes("not a folder")) {
        return {
          title: "Invalid selection",
          message:
            "The selected item is not a folder. Choose a folder that contains a SKILL.md file.",
          details,
          suggestPickAnotherFolder: true,
        };
      }
      if (lower.includes("invalid name")) {
        return {
          title: "Invalid skill folder name",
          message:
            "The selected folder name cannot be imported. Rename the folder using standard characters and try again.",
          details,
          suggestPickAnotherFolder: true,
        };
      }
      if (lower.includes("unreadable skill.md")) {
        return {
          title: "Unreadable SKILL.md",
          message:
            "Could not read the SKILL.md file in the selected folder. Check that the file is readable and try again.",
          details,
        };
      }
      if (isPermissionError(lower)) {
        return {
          title: "Import permission error",
          message:
            "DevPrism does not have permission to write to ~/.claude/skills. Check folder permissions and try again.",
          details,
        };
      }
      if (
        lower.includes("failed to create skills dir") ||
        lower.includes("failed to replace existing skill") ||
        lower.includes("failed to resolve")
      ) {
        return {
          title: "Could not import skill",
          message:
            "Could not copy the selected skill into ~/.claude/skills. Check folder permissions and try again.",
          details,
        };
      }
      return {
        title: "Could not import skill",
        message:
          "The selected skill folder could not be imported. Check that it contains SKILL.md and is accessible, then try again.",
        details,
      };
    }

    case "delete": {
      const targetLabel = context?.skillName
        ? `Could not delete ${context.skillName}`
        : "Could not delete skill";

      if (lower.includes("skill folder cannot be empty")) {
        return {
          title: targetLabel,
          message: "No skill folder was specified for deletion.",
          details,
        };
      }
      if (lower.includes("no global skills directory found")) {
        return {
          title: targetLabel,
          message:
            "The ~/.claude/skills directory was not found. Refresh the skills list to sync your current state.",
          details,
        };
      }
      if (lower.includes("is not installed")) {
        return {
          title: targetLabel,
          message:
            "This skill is no longer installed in ~/.claude/skills. Refresh the list if it still appears.",
          details,
        };
      }
      if (lower.includes("outside ~/.claude/skills")) {
        return {
          title: targetLabel,
          message:
            "This skill cannot be deleted because it resolves outside ~/.claude/skills.",
          details,
        };
      }
      if (isPermissionError(lower)) {
        return {
          title: targetLabel,
          message:
            "DevPrism does not have permission to remove this skill. Check folder permissions or close apps using it, then try again.",
          details,
        };
      }
      return {
        title: targetLabel,
        message:
          "The skill could not be removed from ~/.claude/skills. Check folder permissions and try again.",
        details,
      };
    }

    case "uninstall": {
      if (isPermissionError(lower)) {
        return {
          title: "Could not uninstall skills",
          message:
            "DevPrism does not have permission to remove ~/.claude/skills. Check folder permissions or close apps using those files, then try again.",
          details,
        };
      }
      return {
        title: "Could not uninstall skills",
        message:
          "Failed to remove installed skills from ~/.claude/skills. Check folder permissions and try again.",
        details,
      };
    }

    case "content": {
      if (lower.includes("failed to read skill.md")) {
        return {
          title: "Could not read skill documentation",
          message:
            "The local SKILL.md file could not be read. Check file permissions and try again.",
          details,
        };
      }
      if (lower.includes("failed to create github client")) {
        return {
          title: "Could not load skill documentation",
          message:
            "Could not initialize the network client to fetch this skill's documentation. Try again.",
          details,
        };
      }
      if (isNetworkError(lower)) {
        return {
          title: "Could not load skill documentation",
          message:
            "Could not reach GitHub to load this skill's documentation. Check your internet connection and try again.",
          details,
        };
      }
      if (
        lower.includes("http 403") ||
        lower.includes("http 429") ||
        lower.includes("rate limit")
      ) {
        return {
          title: "Could not load skill documentation",
          message:
            "GitHub temporarily limited the documentation request. Wait a moment and try again.",
          details,
        };
      }
      if (
        lower.includes("http 404") ||
        lower.includes("404 not found") ||
        lower.includes("not found")
      ) {
        return {
          title: "Skill documentation unavailable",
          message:
            "This skill's documentation could not be found locally or on GitHub. Try again or install the skills pack.",
          details,
        };
      }
      if (lower.includes("invalid skill folder")) {
        return {
          title: "Invalid skill folder",
          message:
            "This skill's folder name is invalid, so its documentation cannot be loaded.",
          details,
        };
      }
      return {
        title: "Could not load skill documentation",
        message:
          "The skill document could not be loaded right now. Try again in a moment.",
        details,
      };
    }

    case "loadCategories": {
      return {
        title: "Could not load skill categories",
        message:
          "The curated skills catalog failed to load. Retry to fetch available skill groups.",
        details,
      };
    }

    case "checkStatus": {
      return {
        title: "Could not check installed skills",
        message:
          "DevPrism could not read your installed skills status from ~/.claude/skills. Retry to refresh.",
        details,
      };
    }

    case "install": {
      if (isNetworkError(lower)) {
        return {
          title: "Installation Failed",
          message:
            "Could not download the scientific skills pack. Check your internet connection and try again.",
          details,
        };
      }
      if (isPermissionError(lower)) {
        return {
          title: "Installation Failed",
          message:
            "DevPrism does not have permission to write to ~/.claude/skills. Check folder permissions and try again.",
          details,
        };
      }
      return {
        title: "Installation Failed",
        message:
          "Could not finish installing the scientific skills pack. Retry installation or return to the Skills browser.",
        details,
      };
    }
  }
}
