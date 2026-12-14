import { beforeEach, describe, expect, it, vi } from "vitest";

const mockExists = vi.fn();
const mockJoin = vi.fn((...parts: string[]) => {
  const first = parts[0] ?? "";
  if (first.startsWith("opfs://") || first.startsWith("fsa://")) {
    const scheme = first.startsWith("opfs://") ? "opfs://" : "fsa://";
    const segments = [
      first.slice(scheme.length).replace(/^\/+|\/+$/g, ""),
      ...parts.slice(1).map((p) => p.replace(/^\/+|\/+$/g, "")),
    ].filter(Boolean);
    return `${scheme}${segments.join("/")}`;
  }
  return parts.join("/");
});
const mockWriteTexFileContent = vi.fn();
const mockCreateDirectory = vi.fn();

vi.mock("@/lib/tauri/fs", () => ({
  exists: (path: string) => mockExists(path),
  join: (...parts: string[]) => mockJoin(...parts),
  createDirectory: (path: string) => mockCreateDirectory(path),
  writeTexFileContent: (path: string, content: string) =>
    mockWriteTexFileContent(path, content),
}));

const mockNewSession = vi.fn();
const mockSetPendingInitialPrompt = vi.fn();

vi.mock("@/stores/claude-chat-store", () => ({
  useClaudeChatStore: {
    getState: () => ({
      newSession: mockNewSession,
      setPendingInitialPrompt: mockSetPendingInitialPrompt,
    }),
  },
}));

import {
  buildInitialGenerationPrompt,
  createTemplateProject,
  ProjectFolderExistsError,
} from "@/lib/project-create";
import {
  getTemplateById,
  getTemplateSkeleton,
  type TemplateDefinition,
} from "@/lib/template-registry";

function makeTemplate(
  overrides: Partial<TemplateDefinition> = {},
): TemplateDefinition {
  return {
    id: "article",
    name: "Article",
    description: "A plain article",
    documentClass: "article",
    mainFileName: "main.tex",
    hasBibliography: true,
    packages: [],
    content:
      "\\documentclass{article}\n\\begin{document}\n\\section{Introduction}\nStarter body.\n\\end{document}\n",
    ...overrides,
  } as unknown as TemplateDefinition;
}

describe("createTemplateProject", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Only the project folder itself exists; every file inside is new.
    mockExists.mockImplementation(
      (path: string) =>
        path.endsWith("/My Paper") || path === "/target/My Paper",
    );
  });

  it("throws ProjectFolderExistsError when the target folder exists", async () => {
    await expect(
      createTemplateProject({
        projectFolder: "/target",
        projectName: "My Paper",
        template: makeTemplate(),
        attachments: [],
        purpose: "",
      }),
    ).rejects.toBeInstanceOf(ProjectFolderExistsError);
  });

  it("writes agent context files, skeleton, and bibliography for a new project", async () => {
    mockExists.mockReturnValue(false);
    const template = makeTemplate();

    const result = await createTemplateProject({
      projectFolder: "/target",
      projectName: "My Paper",
      template,
      attachments: [],
      purpose: "A study of tide pools",
    });

    const written = mockWriteTexFileContent.mock.calls.map((c) => c[0]);
    // Both agent context files must be written — the template-gallery path
    // historically skipped them.
    expect(mockCreateDirectory).toHaveBeenCalledWith("/target/My Paper");
    expect(written).toContain("/target/My Paper/CLAUDE.md");
    expect(written).toContain("/target/My Paper/AGENTS.md");
    expect(written).toContain("/target/My Paper/main.tex");
    expect(written).toContain("/target/My Paper/references.bib");
    expect(result.projectPath).toBe("/target/My Paper");

    const mainTexCall = mockWriteTexFileContent.mock.calls.find(
      (c) => c[0] === "/target/My Paper/main.tex",
    );
    expect(mainTexCall?.[1]).toBe(getTemplateSkeleton(template));
    expect(mockNewSession).toHaveBeenCalledTimes(1);
    expect(mockSetPendingInitialPrompt).toHaveBeenCalledTimes(1);
  });

  it("writes the full template content when purpose is empty", async () => {
    mockExists.mockReturnValue(false);
    const template = makeTemplate();

    await createTemplateProject({
      projectFolder: "/target",
      projectName: "My Paper",
      template,
      attachments: [],
      purpose: "",
    });

    const mainTexCall = mockWriteTexFileContent.mock.calls.find(
      (c) => c[0] === "/target/My Paper/main.tex",
    );
    expect(mainTexCall?.[1]).toBe(template.content);
    expect(mainTexCall?.[1]).toContain("\\section{Introduction}");
    expect(mainTexCall?.[1]).not.toContain("\\mbox{}");
    expect(mockNewSession).not.toHaveBeenCalled();
    expect(mockSetPendingInitialPrompt).not.toHaveBeenCalled();
  });

  it("writes the full template content when purpose is whitespace-only", async () => {
    mockExists.mockReturnValue(false);
    const template = makeTemplate();

    await createTemplateProject({
      projectFolder: "/target",
      projectName: "My Paper",
      template,
      attachments: [],
      purpose: "   \n\t  ",
    });

    const mainTexCall = mockWriteTexFileContent.mock.calls.find(
      (c) => c[0] === "/target/My Paper/main.tex",
    );
    expect(mainTexCall?.[1]).toBe(template.content);
    expect(mockNewSession).not.toHaveBeenCalled();
    expect(mockSetPendingInitialPrompt).not.toHaveBeenCalled();
  });

  it("preserves the blank template starter comment when purpose is empty", async () => {
    mockExists.mockReturnValue(false);
    const blankTemplate = getTemplateById("blank");
    expect(blankTemplate).toBeDefined();

    await createTemplateProject({
      projectFolder: "/target",
      projectName: "Scratch Notes",
      template: blankTemplate!,
      attachments: [],
      purpose: "",
    });

    const mainTexCall = mockWriteTexFileContent.mock.calls.find(
      (c) => c[0] === "/target/Scratch Notes/main.tex",
    );
    expect(mainTexCall?.[1]).toBe(blankTemplate!.content);
    expect(mainTexCall?.[1]).toContain("% Start writing here.");
    expect(mainTexCall?.[1]).not.toContain("\\mbox{}");
  });

  it("creates OPFS and linked-folder browser projects via @/lib/tauri/fs", async () => {
    mockExists.mockReturnValue(false);

    const opfs = await createTemplateProject({
      projectFolder: "opfs://",
      projectName: "my-test-paper",
      template: makeTemplate(),
      attachments: [],
      purpose: "",
    });
    expect(opfs.projectPath).toBe("opfs://my-test-paper");
    expect(mockCreateDirectory).toHaveBeenCalledWith("opfs://my-test-paper");
    expect(mockWriteTexFileContent.mock.calls.map((c) => c[0])).toContain(
      "opfs://my-test-paper/main.tex",
    );

    vi.clearAllMocks();
    mockExists.mockReturnValue(false);

    const fsa = await createTemplateProject({
      projectFolder: "fsa://folder-123",
      projectName: "my-test-paper",
      template: makeTemplate(),
      attachments: [],
      purpose: "",
    });
    expect(fsa.projectPath).toBe("fsa://folder-123/my-test-paper");
    expect(mockCreateDirectory).toHaveBeenCalledWith(
      "fsa://folder-123/my-test-paper",
    );
    expect(mockWriteTexFileContent.mock.calls.map((c) => c[0])).toContain(
      "fsa://folder-123/my-test-paper/main.tex",
    );
  });
});

describe("buildInitialGenerationPrompt", () => {
  const template = makeTemplate();

  it("returns null when no purpose was given", () => {
    expect(buildInitialGenerationPrompt(template, "   ", [])).toBeNull();
  });

  it("embeds the purpose and template identity in the prompt", () => {
    const prompt = buildInitialGenerationPrompt(template, "Tide pools", []);
    expect(prompt).toContain("## New Article Project");
    expect(prompt).toContain("`article`");
    expect(prompt).toContain("`main.tex`");
    expect(prompt).toContain("Tide pools");
  });
});
