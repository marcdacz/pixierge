import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { HeaderSearch, NotificationBell } from "./header-controls";

describe("HeaderSearch", () => {
  it("HeaderSearch_Mounted_RendersSearchboxWithAriaLabel", () => {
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

  it("HeaderSearch_InputChanged_CallsOnChangeWithNewValue", () => {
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

  it("HeaderSearch_EscapePressedWithNonEmptyValue_CallsOnChangeWithEmptyString", () => {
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

  it("HeaderSearch_EscapePressedWithEmptyValue_DoesNotCallOnChange", () => {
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

  it("HeaderSearch_ValueChanges_ClearSearchButtonShownOnlyWhenNonEmpty", () => {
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

  it("HeaderSearch_ClickClearSearchButton_CallsOnChangeWithEmptyString", () => {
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

  it("HeaderSearch_Disabled_SetsDisabledTitle", () => {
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
  it("NotificationBell_ClickNotificationsButton_OpensDialogAndFocusesHeading", () => {
    render(<NotificationBell />);
    const button = screen.getByLabelText("Notifications");
    fireEvent.click(button);

    const dialog = screen.getByRole("dialog", { name: "Notifications" });
    expect(dialog).toBeDefined();

    const heading = screen.getByRole("heading", { name: "Notifications" });
    expect(document.activeElement).toBe(heading);
  });

  it("NotificationBell_EscapePressed_ClosesDialogAndReturnsFocusToTrigger", () => {
    render(<NotificationBell />);
    const button = screen.getByLabelText("Notifications");
    fireEvent.click(button);

    const heading = screen.getByRole("heading", { name: "Notifications" });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("NotificationBell_OutsideClick_ClosesDialog", () => {
    render(<NotificationBell />);
    const button = screen.getByLabelText("Notifications");
    fireEvent.click(button);

    expect(screen.getByRole("dialog")).toBeDefined();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("NotificationBell_ClickCloseNotificationsButton_ClosesDialog", () => {
    render(<NotificationBell />);
    const button = screen.getByLabelText("Notifications");
    fireEvent.click(button);

    fireEvent.click(screen.getByLabelText("Close notifications"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
