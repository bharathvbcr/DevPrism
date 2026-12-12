import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Button } from "@/components/ui/button";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { WorkspacePanelResizeHandle } from "@/components/workspace/panel-resize-handle";

vi.mock("react-resizable-panels", () => ({
  PanelResizeHandle: ({
    children,
    ...props
  }: React.HTMLAttributes<HTMLDivElement>) => (
    <div role="separator" aria-valuenow={50} tabIndex={0} {...props}>
      {children}
    </div>
  ),
}));

describe("Shared Accessible Primitives", () => {
  it("FormField auto-binds Label htmlFor to its child Input id via useId", async () => {
    const user = userEvent.setup();
    render(
      <FormField label="Project title" description="Shown in the header">
        <Input placeholder="Untitled" />
      </FormField>,
    );

    const input = screen.getByLabelText("Project title");
    expect(input).toBeInstanceOf(HTMLInputElement);
    expect(input.id).toBeTruthy();

    await user.click(screen.getByText("Project title"));
    expect(input).toHaveFocus();
    expect(screen.getByText("Shown in the header")).toBeInTheDocument();
  });

  it("FormField supports render-prop children and preserves explicit child id", () => {
    render(
      <>
        <FormField label="Custom render">
          {(id) => <Input id={id} defaultValue="via-fn" />}
        </FormField>
        <FormField label="Explicit child id">
          <Input id="explicit-control-id" defaultValue="explicit" />
        </FormField>
      </>,
    );

    expect(screen.getByLabelText("Custom render")).toHaveValue("via-fn");
    const explicitInput = screen.getByLabelText("Explicit child id");
    expect(explicitInput).toHaveAttribute("id", "explicit-control-id");
  });

  it("Button icon variants expose accessible names and enforce compile-time guards", () => {
    render(
      <>
        <Button type="button" size="icon" aria-label="Close panel">
          ×
        </Button>
        <Button type="button" size="icon-sm" aria-labelledby="ext-label">
          +
        </Button>
        <span id="ext-label">Add item</span>
        <Button size="icon-xs" asChild>
          <a href="#settings" aria-label="Open settings">
            ⚙
          </a>
        </Button>
      </>,
    );

    expect(
      screen.getByRole("button", { name: "Close panel" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Add item" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Open settings" }),
    ).toBeInTheDocument();

    // Compile-time guard checks (never executed, verified by tsc -b)
    const _compileTimeGuards = () => (
      <>
        {/* @ts-expect-error icon Button without aria-label or aria-labelledby */}
        <Button type="button" size="icon">
          ×
        </Button>
        {/* @ts-expect-error icon-xs Button without aria-label or aria-labelledby */}
        <Button type="button" size="icon-xs">
          ×
        </Button>
        {/* @ts-expect-error icon-sm Button without aria-label or aria-labelledby */}
        <Button type="button" size="icon-sm">
          ×
        </Button>
        {/* @ts-expect-error icon-lg Button without aria-label or aria-labelledby */}
        <Button type="button" size="icon-lg">
          ×
        </Button>
        {/* @ts-expect-error WorkspacePanelResizeHandle requires aria-label */}
        <WorkspacePanelResizeHandle />
      </>
    );
    expect(typeof _compileTimeGuards).toBe("function");
  });

  it("WorkspacePanelResizeHandle forwards required aria-label and supports keyboard reset", async () => {
    const user = userEvent.setup();
    const onReset = vi.fn();
    render(
      <WorkspacePanelResizeHandle
        aria-label="Resize sidebar"
        onReset={onReset}
      />,
    );

    const handle = screen.getByRole("separator", { name: "Resize sidebar" });
    expect(handle).toBeInTheDocument();
    handle.focus();
    await user.keyboard("{Enter}");
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});
