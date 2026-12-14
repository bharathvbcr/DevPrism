import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@/lib/ai-assist", () => ({
  canUseAiAssist: () => false,
  semanticRank: vi.fn().mockResolvedValue([]),
  summarizeSection: vi.fn().mockResolvedValue(""),
  aiComplete: vi.fn().mockResolvedValue(""),
  predictNextTokens: vi.fn().mockResolvedValue(""),
}));

import { ChatComposer } from "@/components/claude-chat/chat-composer";
import {
  type SlashCommand,
  SlashCommandPicker,
} from "@/components/claude-chat/slash-command-picker";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useSettingsStore } from "@/stores/settings-store";

const SAMPLE_COMMANDS: SlashCommand[] = [
  {
    id: "skill-1",
    name: "latex-review",
    full_command: "/latex-review",
    scope: "skill",
    namespace: null,
    file_path: "/skills/latex-review/SKILL.md",
    content: "# LaTeX Review\n\nChecks manuscript formatting.",
    description: "Review LaTeX manuscript",
    allowed_tools: [],
    has_bash_commands: false,
    has_file_references: false,
    accepts_arguments: true,
  },
  {
    id: "skill-2",
    name: "bib-check",
    full_command: "/bib-check",
    scope: "skill",
    namespace: null,
    file_path: "/skills/bib-check/SKILL.md",
    content: "# Bib Check\n\nValidates bibliography citations.",
    description: "Validate citations",
    allowed_tools: [],
    has_bash_commands: false,
    has_file_references: false,
    accepts_arguments: false,
  },
  {
    id: "default-1",
    name: "review",
    full_command: "/review",
    scope: "default",
    namespace: null,
    file_path: "/defaults/review.md",
    content: "Default review command",
    description: "Run default review",
    allowed_tools: [],
    has_bash_commands: false,
    has_file_references: false,
    accepts_arguments: false,
  },
  {
    id: "custom-1",
    name: "custom-review",
    full_command: "/custom-review",
    scope: "project",
    namespace: null,
    file_path: "/.claude/commands/custom-review.md",
    content: "Project custom command",
    description: "Project review command",
    allowed_tools: [],
    has_bash_commands: false,
    has_file_references: false,
    accepts_arguments: false,
  },
];

function PickerHarness({
  initialQuery = "",
  onSelect = vi.fn(),
  onClose = vi.fn(),
  onActiveOptionChange,
}: {
  initialQuery?: string;
  onSelect?: (cmd: SlashCommand) => void;
  onClose?: () => void;
  onActiveOptionChange?: (id: string | null) => void;
}) {
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [open, setOpen] = useState(true);
  const [activeOptionId, setActiveOptionId] = useState<string | null>(null);

  return (
    <div ref={anchorRef}>
      <textarea
        ref={textareaRef}
        role="combobox"
        aria-label="Test composer"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls="slash-command-listbox"
        aria-activedescendant={open ? (activeOptionId ?? undefined) : undefined}
        defaultValue={`/${initialQuery}`}
      />
      {open && (
        <SlashCommandPicker
          projectPath="/tmp/project"
          query={initialQuery}
          anchorRef={anchorRef}
          onSelect={onSelect}
          onActiveOptionChange={(id) => {
            setActiveOptionId(id);
            onActiveOptionChange?.(id);
          }}
          onClose={() => {
            setOpen(false);
            setActiveOptionId(null);
            onClose();
            textareaRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}

describe("SlashCommandPicker accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    useSettingsStore.setState({ aiCommandAssist: false });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "slash_commands_list") {
        return Promise.resolve(SAMPLE_COMMANDS);
      }
      return Promise.resolve([]);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("supports Tab navigation into picker controls and Radix Tabs arrow-key switching", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<PickerHarness onSelect={onSelect} />);

    await screen.findByRole("option", { name: /\/latex-review/ });

    const combobox = screen.getByRole("combobox", { name: "Test composer" });
    combobox.focus();
    expect(document.activeElement).toBe(combobox);

    // Tab moves focus out of the combobox into the picker close button without selecting a command
    await user.tab();
    const closePickerBtn = screen.getByRole("button", {
      name: "Close command picker",
    });
    expect(document.activeElement).toBe(closePickerBtn);
    expect(onSelect).not.toHaveBeenCalled();

    // Tab again moves focus into the Radix TabsList active tab
    await user.tab();
    const tablist = screen.getByRole("tablist", {
      name: "Command categories",
    });
    const skillsTab = within(tablist).getByRole("tab", { name: /Skills/ });
    const defaultTab = within(tablist).getByRole("tab", { name: /Default/ });
    expect(document.activeElement).toBe(skillsTab);
    expect(skillsTab).toHaveAttribute("aria-selected", "true");
    expect(defaultTab).toHaveAttribute("aria-selected", "false");

    // ArrowRight on the tab switches category to Default (and does not open skill preview)
    await user.keyboard("{ArrowRight}");
    expect(defaultTab).toHaveAttribute("aria-selected", "true");
    expect(skillsTab).toHaveAttribute("aria-selected", "false");
    expect(
      screen.getByRole("option", { name: /\/review/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Close preview" }),
    ).not.toBeInTheDocument();

    // ArrowLeft switches back to Skills
    await user.keyboard("{ArrowLeft}");
    expect(skillsTab).toHaveAttribute("aria-selected", "true");
    expect(
      screen.getByRole("option", { name: /\/latex-review/ }),
    ).toBeInTheDocument();
  });

  it("activates options via onClick and Enter without nested buttons and enforces 24px icon targets", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<PickerHarness onSelect={onSelect} />);

    const firstOption = await screen.findByRole("option", {
      name: /\/latex-review/,
    });
    const previewToggle = screen.getByRole("button", {
      name: "Preview /latex-review",
    });
    const closePickerBtn = screen.getByRole("button", {
      name: "Close command picker",
    });

    // Preview toggle is a sibling, not nested inside the option button
    expect(firstOption.contains(previewToggle)).toBe(false);
    expect(previewToggle).toHaveAttribute("aria-expanded", "false");

    // Target size minimum (24x24px via Button size="icon-xs" -> size-6)
    expect(closePickerBtn).toHaveAttribute("data-size", "icon-xs");
    expect(closePickerBtn.className).toContain("size-6");
    expect(previewToggle).toHaveAttribute("data-size", "icon-xs");
    expect(previewToggle.className).toContain("size-6");

    // Toggle preview via keyboard Enter on the preview button (must not select command)
    previewToggle.focus();
    await user.keyboard("{Enter}");
    expect(onSelect).not.toHaveBeenCalled();
    expect(previewToggle).toHaveAttribute("aria-expanded", "true");

    const closePreviewBtn = screen.getByRole("button", {
      name: "Close preview",
    });
    expect(closePreviewBtn).toHaveAttribute("data-size", "icon-xs");
    expect(closePreviewBtn.className).toContain("size-6");

    // Click option activates onSelect once via onClick
    await user.click(firstOption);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(SAMPLE_COMMANDS[0]);
  });

  it("closes preview first on Escape, then closes picker and restores focus to textarea", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<PickerHarness onClose={onClose} />);

    await screen.findByRole("option", { name: /\/latex-review/ });
    const combobox = screen.getByRole("combobox", { name: "Test composer" });
    combobox.focus();

    // Open preview with ArrowRight from combobox
    await user.keyboard("{ArrowRight}");
    expect(
      screen.getByRole("button", { name: "Close preview" }),
    ).toBeInTheDocument();

    // First Escape closes only the preview
    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("button", { name: "Close preview" }),
    ).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(
      screen.getByRole("listbox", { name: "Slash commands" }),
    ).toBeVisible();

    // Second Escape closes the picker and restores focus to the textarea
    const closePickerBtn = screen.getByRole("button", {
      name: "Close command picker",
    });
    closePickerBtn.focus();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(combobox);
    expect(combobox).toHaveAttribute("aria-expanded", "false");
    expect(combobox).not.toHaveAttribute("aria-activedescendant");
  });

  it("renders accessible listbox label and grouped search results with aria-labelledby", async () => {
    render(<PickerHarness initialQuery="review" />);

    const listbox = await screen.findByRole("listbox", {
      name: "Slash commands",
    });
    expect(listbox).toHaveAttribute("id", "slash-command-listbox");

    const skillsGroup = await screen.findByRole("group", { name: "Skills" });
    const defaultGroup = screen.getByRole("group", { name: "Default" });
    const customGroup = screen.getByRole("group", { name: "Custom" });

    expect(
      within(skillsGroup).getByRole("option", { name: /\/latex-review/ }),
    ).toBeInTheDocument();
    expect(
      within(defaultGroup).getByRole("option", { name: /\/review/ }),
    ).toBeInTheDocument();
    expect(
      within(customGroup).getByRole("option", { name: /\/custom-review/ }),
    ).toBeInTheDocument();
  });

  it("reports active option IDs and clears aria-activedescendant when loading or empty", async () => {
    const user = userEvent.setup();
    const onActiveOptionChange = vi.fn();

    let resolveCommands!: (cmds: SlashCommand[]) => void;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<SlashCommand[]>((resolve) => {
          resolveCommands = resolve;
        }),
    );

    const { rerender } = render(
      <PickerHarness
        initialQuery=""
        onActiveOptionChange={onActiveOptionChange}
      />,
    );

    const combobox = screen.getByRole("combobox", { name: "Test composer" });
    // While loading, aria-activedescendant must not be set
    expect(combobox).not.toHaveAttribute("aria-activedescendant");

    resolveCommands(SAMPLE_COMMANDS);
    await screen.findByRole("option", { name: /\/latex-review/ });

    await waitFor(() => {
      expect(combobox).toHaveAttribute("aria-activedescendant", "slash-opt-0");
    });

    // ArrowDown updates aria-activedescendant to slash-opt-1
    combobox.focus();
    await user.keyboard("{ArrowDown}");
    expect(combobox).toHaveAttribute("aria-activedescendant", "slash-opt-1");

    // Empty search results clear aria-activedescendant
    rerender(
      <PickerHarness
        initialQuery="zzzz-no-match"
        onActiveOptionChange={onActiveOptionChange}
      />,
    );
    await screen.findByText(/No results for "zzzz-no-match"/);
    expect(combobox).not.toHaveAttribute("aria-activedescendant");
  });

  it("wires combobox ARIA, Enter selection, Tab passthrough, and Escape focus restore in ChatComposer", async () => {
    const user = userEvent.setup();
    render(
      <TooltipProvider>
        <ChatComposer isOpen={true} />
      </TooltipProvider>,
    );

    const textarea = screen.getByRole("combobox", {
      name: "Message DevPrism",
    });
    expect(textarea).toHaveAttribute("aria-autocomplete", "list");
    expect(textarea).toHaveAttribute("aria-expanded", "false");
    expect(textarea).toHaveAttribute("aria-controls", "slash-command-listbox");
    expect(textarea).not.toHaveAttribute("aria-activedescendant");

    // Typing "/" opens SlashCommandPicker
    await user.type(textarea, "/");
    await screen.findByRole("option", { name: /\/latex-review/ });

    expect(textarea).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => {
      expect(textarea).toHaveAttribute("aria-activedescendant", "slash-opt-0");
    });

    // ArrowDown updates active option
    await user.keyboard("{ArrowDown}");
    expect(textarea).toHaveAttribute("aria-activedescendant", "slash-opt-1");

    // Open skill preview via ArrowRight, then Escape closes only preview
    await user.keyboard("{ArrowRight}");
    expect(
      screen.getByRole("button", { name: "Close preview" }),
    ).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("button", { name: "Close preview" }),
    ).not.toBeInTheDocument();
    expect(textarea).toHaveAttribute("aria-expanded", "true");

    // Tab moves focus out of textarea without inserting the command or closing the picker,
    // and eventually reaches the portaled picker's controls
    await user.tab();
    expect(document.activeElement).not.toBe(textarea);
    expect(textarea).toHaveValue("/");
    expect(textarea).toHaveAttribute("aria-expanded", "true");

    const closePickerBtn = screen.getByRole("button", {
      name: "Close command picker",
    });
    for (let i = 0; i < 15 && document.activeElement !== closePickerBtn; i++) {
      await user.tab();
    }
    expect(document.activeElement).toBe(closePickerBtn);
    expect(textarea).toHaveValue("/");

    // Second Escape closes picker and restores focus to textarea without clearing draft
    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("listbox", { name: "Slash commands" }),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(textarea);
    expect(textarea).toHaveAttribute("aria-expanded", "false");
    expect(textarea).not.toHaveAttribute("aria-activedescendant");
    expect(textarea).toHaveValue("/");

    // Re-open picker and insert command with Enter
    await user.clear(textarea);
    await user.type(textarea, "/");
    await screen.findByRole("option", { name: /\/latex-review/ });
    await user.keyboard("{Enter}");
    expect(textarea).toHaveValue("/latex-review ");
    expect(textarea).toHaveAttribute("aria-expanded", "false");
    expect(textarea).not.toHaveAttribute("aria-activedescendant");
  });
});
