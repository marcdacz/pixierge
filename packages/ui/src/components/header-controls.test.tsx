import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { HeaderSearch, NotificationBell } from "./header-controls";

describe("HeaderSearch", () => {
  it("renders searchbox with correct aria-label", () => {
    render(
      <HeaderSearch
        value=""
        onChange={vi.fn()}
        disabled={false}
        busy={false}
      />,
    );
    const input = screen.getByRole("searchbox", { name: "Search this folder" });
    expect(input).toBeDefined();
  });

  it("calls onChange on input change", () => {
    const onChange = vi.fn();
    render(
      <HeaderSearch
        value=""
        onChange={onChange}
        disabled={false}
        busy={false}
      />,
    );
    const input = screen.getByRole("searchbox", { name: "Search this folder" });
    fireEvent.change(input, { target: { value: "test" } });
    expect(onChange).toHaveBeenCalledWith("test");
  });

  it("calls onChange('') on Escape when value non-empty", () => {
    const onChange = vi.fn();
    render(
      <HeaderSearch
        value="query"
        onChange={onChange}
        disabled={false}
        busy={false}
      />,
    );
    const input = screen.getByRole("searchbox", { name: "Search this folder" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("does not call onChange on Escape when value empty", () => {
    const onChange = vi.fn();
    render(
      <HeaderSearch
        value=""
        onChange={onChange}
        disabled={false}
        busy={false}
      />,
    );
    const input = screen.getByRole("searchbox", { name: "Search this folder" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows Clear search button only when value non-empty", () => {
    const { rerender } = render(
      <HeaderSearch
        value=""
        onChange={vi.fn()}
        disabled={false}
        busy={false}
      />,
    );
    expect(screen.queryByLabelText("Clear search")).toBeNull();

    rerender(
      <HeaderSearch
        value="test"
        onChange={vi.fn()}
        disabled={false}
        busy={false}
      />,
    );
    expect(screen.getByLabelText("Clear search")).toBeDefined();
  });

  it("Clear search button calls onChange('')", () => {
    const onChange = vi.fn();
    render(
      <HeaderSearch
        value="test"
        onChange={onChange}
        disabled={false}
        busy={false}
      />,
    );
    fireEvent.click(screen.getByLabelText("Clear search"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("sets disabled title when disabled", () => {
    render(
      <HeaderSearch value="" onChange={vi.fn()} disabled={true} busy={false} />,
    );
    const input = screen.getByRole("searchbox", { name: "Search this folder" });
    expect((input as HTMLInputElement).title).toBe(
      "Finish selection to change the search",
    );
  });
});

describe("NotificationBell", () => {
  it("opens dialog on button click and focuses heading", () => {
    render(<NotificationBell />);
    const button = screen.getByLabelText("Notifications");
    fireEvent.click(button);

    const dialog = screen.getByRole("dialog", { name: "Notifications" });
    expect(dialog).toBeDefined();

    const heading = screen.getByRole("heading", { name: "Notifications" });
    expect(document.activeElement).toBe(heading);
  });

  it("Escape closes dialog and returns focus to trigger", () => {
    render(<NotificationBell />);
    const button = screen.getByLabelText("Notifications");
    fireEvent.click(button);

    const heading = screen.getByRole("heading", { name: "Notifications" });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("outside click closes dialog", () => {
    render(<NotificationBell />);
    const button = screen.getByLabelText("Notifications");
    fireEvent.click(button);

    expect(screen.getByRole("dialog")).toBeDefined();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Close notifications button closes dialog", () => {
    render(<NotificationBell />);
    const button = screen.getByLabelText("Notifications");
    fireEvent.click(button);

    fireEvent.click(screen.getByLabelText("Close notifications"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
