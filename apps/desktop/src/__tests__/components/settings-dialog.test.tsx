import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { SettingsDialog } from "@/components/settings-dialog";
import { useSettingsStore } from "@/stores/settings-store";
import { TooltipProvider } from "@/components/ui/tooltip";

// Radix Select calls pointer capture methods not implemented in jsdom.
if (typeof Element !== "undefined") {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!Element.prototype.setPointerCapture) {
    Element.prototype.setPointerCapture = () => {};
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
}

function renderSettings(open = true) {
  return render(
    <TooltipProvider>
      <SettingsDialog open={open} appVersion="1.4.0" />
    </TooltipProvider>,
  );
}

describe("SettingsDialog layout, Select controls, and accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.setState({
      agentBackend: "native-ollama",
      nativeOllamaModel: null,
      nativeNumCtx: 8192,
      nativeTemperature: 0.4,
      nativeKeepAlive: "10m",
      compilerBackend: "tectonic",
    });

    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "list_ollama_models") {
        return [
          {
            name: "llama3.2:latest",
            sizeBytes: 2_000_000_000,
            chatCapable: true,
          },
          { name: "qwen2.5:7b", sizeBytes: 4_500_000_000, chatCapable: true },
        ];
      }
      if (cmd === "ollama_status") {
        return {
          connected: true,
          baseUrl: "http://localhost:11434",
          totalModels: 2,
          chatModels: 2,
          embeddingModels: 0,
        };
      }
      if (cmd === "list_claude_sessions") return [];
      return undefined;
    });
  });

  it("exposes accessible search input, navigation landmark, and aria-current on active section", () => {
    renderSettings();

    const searchInput = screen.getByRole("searchbox", {
      name: "Search settings",
    });
    expect(searchInput).toBeInTheDocument();

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(nav).toBeInTheDocument();

    const providerBtn = within(nav).getByRole("button", { name: /Provider/i });
    const compilationBtn = within(nav).getByRole("button", {
      name: /Compilation/i,
    });
    expect(providerBtn).toHaveAttribute("aria-current", "page");
    expect(compilationBtn).not.toHaveAttribute("aria-current");

    fireEvent.click(compilationBtn);
    expect(compilationBtn).toHaveAttribute("aria-current", "page");
    expect(providerBtn).not.toHaveAttribute("aria-current");

    fireEvent.change(searchInput, { target: { value: "vim" } });
    expect(
      within(nav).getByRole("button", { name: /Editor/i }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("renders Provider Select controls with shared Radix Select and explicit label associations", async () => {
    const { container } = renderSettings();

    await waitFor(() => {
      expect(
        screen.getByRole("combobox", { name: "Chat model" }),
      ).not.toBeDisabled();
    });

    // No raw native <select> elements remain in SettingsDialog
    expect(container.querySelectorAll("select")).toHaveLength(0);

    const backendTrigger = screen.getByRole("combobox", {
      name: "Agent backend",
    });
    const chatModelTrigger = screen.getByRole("combobox", {
      name: "Chat model",
    });
    expect(backendTrigger).toHaveAttribute("data-slot", "select-trigger");
    expect(backendTrigger).toHaveAttribute("aria-describedby");
    expect(chatModelTrigger).toHaveAttribute("data-slot", "select-trigger");
    expect(chatModelTrigger).toHaveAttribute("aria-describedby");
    expect(chatModelTrigger).toHaveTextContent("Auto (first chat model)");

    // Verify all Native Ollama and Embedding inputs have associated labels
    expect(
      screen.getByLabelText("Context window (num_ctx)"),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Temperature")).toBeInTheDocument();
    expect(
      screen.getByLabelText("Keep model loaded (keep_alive)"),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Embedding model")).toBeInTheDocument();
    expect(screen.getByLabelText("Embedding server")).toBeInTheDocument();
  });

  it("preserves null store semantics for Auto (first chat model) in Chat model Select", async () => {
    renderSettings();

    const chatModelTrigger = screen.getByRole("combobox", {
      name: "Chat model",
    });
    await waitFor(() => {
      expect(chatModelTrigger).not.toBeDisabled();
    });

    expect(useSettingsStore.getState().nativeOllamaModel).toBeNull();

    // Open Select via keyboard and choose a concrete model
    fireEvent.keyDown(chatModelTrigger, { key: "ArrowDown" });
    const llamaOption = await screen.findByRole("option", {
      name: "llama3.2:latest",
    });
    fireEvent.click(llamaOption);
    expect(useSettingsStore.getState().nativeOllamaModel).toBe(
      "llama3.2:latest",
    );

    // Re-open and choose Auto (first chat model) -> store value returns to null
    fireEvent.keyDown(chatModelTrigger, { key: "ArrowDown" });
    const autoOption = await screen.findByRole("option", {
      name: "Auto (first chat model)",
    });
    fireEvent.click(autoOption);
    expect(useSettingsStore.getState().nativeOllamaModel).toBeNull();
  });

  it("uses shared Radix Select for Compilation Engine and updates store", async () => {
    const { container } = renderSettings();

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(nav).getByRole("button", { name: /Compilation/i }));

    expect(container.querySelectorAll("select")).toHaveLength(0);

    const engineTrigger = screen.getByRole("combobox", { name: "Engine" });
    expect(engineTrigger).toHaveAttribute("data-slot", "select-trigger");
    expect(engineTrigger).toHaveAttribute(
      "aria-describedby",
      "compilation-engine-help",
    );
    expect(engineTrigger).toHaveTextContent("Tectonic");

    fireEvent.keyDown(engineTrigger, { key: "ArrowDown" });
    const texliveOption = await screen.findByRole("option", {
      name: "TeXLive",
    });
    fireEvent.click(texliveOption);

    expect(useSettingsStore.getState().compilerBackend).toBe("texlive");
  });

  it("wires inline keep_alive validation error via aria-describedby and aria-invalid", () => {
    renderSettings();

    const keepAliveInput = screen.getByLabelText(
      "Keep model loaded (keep_alive)",
    );
    fireEvent.change(keepAliveInput, { target: { value: "invalid-duration" } });
    fireEvent.blur(keepAliveInput);

    expect(keepAliveInput).toHaveAttribute("aria-invalid", "true");
    expect(keepAliveInput.getAttribute("aria-describedby")).toContain(
      "native-keep-alive-error",
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/Reverted to/i);
  });
});
