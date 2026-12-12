import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Trash2Icon } from "lucide-react";
import { FormField } from "@/components/ui/form-field";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

describe("FormField", () => {
  it("associates Label htmlFor with Input id and aria-labelledby automatically", () => {
    render(
      <FormField label="Project name">
        <Input placeholder="My Thesis" />
      </FormField>,
    );

    const input = screen.getByLabelText("Project name");
    const label = screen.getByText("Project name");

    expect(input.tagName).toBe("INPUT");
    expect(input.id).toBeTruthy();
    expect(label.getAttribute("for")).toBe(input.id);
    expect(input.getAttribute("aria-labelledby")).toBe(label.id);
  });

  it("supports explicit id override and generates unique ids across instances", () => {
    render(
      <>
        <FormField label="First field" id="custom-first-id">
          <Input />
        </FormField>
        <FormField label="Second field">
          <Input />
        </FormField>
        <FormField label="Third field">
          <Input />
        </FormField>
      </>,
    );

    const first = screen.getByLabelText("First field");
    const second = screen.getByLabelText("Second field");
    const third = screen.getByLabelText("Third field");

    expect(first.id).toBe("custom-first-id");
    expect(second.id).toBeTruthy();
    expect(third.id).toBeTruthy();
    expect(second.id).not.toBe(third.id);
  });

  it("associates Label with Textarea", () => {
    render(
      <FormField label="Job description">
        <Textarea placeholder="Paste JD..." />
      </FormField>,
    );

    const textarea = screen.getByLabelText("Job description");
    const label = screen.getByText("Job description");

    expect(textarea.tagName).toBe("TEXTAREA");
    expect(label.getAttribute("for")).toBe(textarea.id);
  });

  it("associates Label with SelectTrigger combobox", () => {
    render(
      <FormField label="Seniority">
        <Select defaultValue="senior">
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="senior">Senior</SelectItem>
            <SelectItem value="staff">Staff</SelectItem>
          </SelectContent>
        </Select>
      </FormField>,
    );

    const trigger = screen.getByRole("combobox", { name: "Seniority" });
    const label = screen.getByText("Seniority");

    expect(trigger.id).toBeTruthy();
    expect(label.getAttribute("for")).toBe(trigger.id);
    expect(trigger.getAttribute("aria-labelledby")).toBe(label.id);
  });
});

describe("IconButton", () => {
  it("sets aria-label, defaults type to button, preserves title, and hides decorative SVG icons", () => {
    const onClick = vi.fn();
    render(
      <IconButton label="Delete item" title="Delete item" onClick={onClick}>
        <Trash2Icon className="size-4" />
      </IconButton>,
    );

    const button = screen.getByRole("button", { name: "Delete item" });
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("title")).toBe("Delete item");

    const svg = button.querySelector("svg");
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute("aria-hidden")).toBe("true");

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
