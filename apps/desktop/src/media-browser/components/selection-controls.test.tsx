import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import {
  SelectionHeader,
  SelectionActions,
  SessionActionDialog,
} from "./selection-controls";
import type { MediaFolder } from "../model";

describe("SelectionHeader", () => {
  it("renders count, name, and total", () => {
    render(
      <SelectionHeader
        count={5}
        name="My Album"
        total={100}
        busy={false}
        onCancel={() => {}}
        onSelectAll={() => {}}
      />,
    );
    expect(screen.getByText("5 selected")).toBeTruthy();
    expect(screen.getByText("My Album · 100 items")).toBeTruthy();
  });

  it("calls onCancel and onSelectAll callbacks", () => {
    const onCancel = vi.fn();
    const onSelectAll = vi.fn();
    render(
      <SelectionHeader
        count={5}
        name="Album"
        total={100}
        busy={false}
        onCancel={onCancel}
        onSelectAll={onSelectAll}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
    fireEvent.click(screen.getByRole("button", { name: /select all/i }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSelectAll).toHaveBeenCalledTimes(1);
  });

  it("disables buttons when busy", () => {
    render(
      <SelectionHeader
        count={5}
        name="Album"
        total={100}
        busy={true}
        onCancel={() => {}}
        onSelectAll={() => {}}
      />,
    );
    const cancelBtn = screen.getByRole("button", { name: /cancel/i });
    const selectAllBtn = screen.getByRole("button", { name: /select all/i });
    expect((cancelBtn as HTMLButtonElement).disabled).toBe(true);
    expect((selectAllBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it("disables select all when count equals total", () => {
    render(
      <SelectionHeader
        count={100}
        name="Album"
        total={100}
        busy={false}
        onCancel={() => {}}
        onSelectAll={() => {}}
      />,
    );
    const selectAllBtn = screen.getByRole("button", { name: /select all/i });
    expect((selectAllBtn as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("SelectionActions", () => {
  const mockOnAction = vi.fn();
  const mockOnInvert = vi.fn();
  const mockOnClear = vi.fn();

  beforeEach(() => {
    mockOnAction.mockClear();
    mockOnInvert.mockClear();
    mockOnClear.mockClear();
  });

  it("renders move, copy, delete buttons and more menu", () => {
    render(
      <SelectionActions
        count={3}
        busy={false}
        onAction={mockOnAction}
        onInvert={mockOnInvert}
        onClear={mockOnClear}
      />,
    );
    expect(screen.getByRole("button", { name: /move/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /copy/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /delete/i })).toBeTruthy();
    expect(screen.getByText("More")).toBeTruthy();
  });

  it("calls onAction for move/copy/delete", () => {
    render(
      <SelectionActions
        count={3}
        busy={false}
        onAction={mockOnAction}
        onInvert={mockOnInvert}
        onClear={mockOnClear}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /move/i }));
    fireEvent.click(screen.getByRole("button", { name: /copy/i }));
    fireEvent.click(screen.getByRole("button", { name: /delete/i }));
    expect(mockOnAction).toHaveBeenCalledWith("move");
    expect(mockOnAction).toHaveBeenCalledWith("copy");
    expect(mockOnAction).toHaveBeenCalledWith("delete");
  });

  it("opens more menu and calls onInvert/onClear", () => {
    render(
      <SelectionActions
        count={3}
        busy={false}
        onAction={mockOnAction}
        onInvert={mockOnInvert}
        onClear={mockOnClear}
      />,
    );
    const moreBtn = screen.getByText("More").closest("summary");
    expect(moreBtn).toBeTruthy();
    fireEvent.click(moreBtn!);
    fireEvent.click(screen.getByText("Invert selection"));
    fireEvent.click(screen.getByText("Clear selection"));
    expect(mockOnInvert).toHaveBeenCalledTimes(1);
    expect(mockOnClear).toHaveBeenCalledTimes(1);
  });

  it("closes more menu on Escape", () => {
    render(
      <SelectionActions
        count={3}
        busy={false}
        onAction={mockOnAction}
        onInvert={mockOnInvert}
        onClear={mockOnClear}
      />,
    );
    const moreBtn = screen.getByText("More").closest("summary");
    fireEvent.click(moreBtn!);
    const details = moreBtn!.closest("details")!;
    expect(details.open).toBe(true);
    fireEvent.keyDown(moreBtn!, { key: "Escape" });
    expect(details.open).toBe(false);
  });

  it("closes more menu on blur", () => {
    render(
      <SelectionActions
        count={3}
        busy={false}
        onAction={mockOnAction}
        onInvert={mockOnInvert}
        onClear={mockOnClear}
      />,
    );
    const moreBtn = screen.getByText("More").closest("summary");
    fireEvent.click(moreBtn!);
    const details = moreBtn!.closest("details")!;
    expect(details.open).toBe(true);
    fireEvent.blur(details, { relatedTarget: document.body });
    expect(details.open).toBe(false);
  });

  it("disables buttons and shows title when disabled", () => {
    const note = "Feature not available";
    render(
      <SelectionActions
        count={3}
        busy={false}
        onAction={mockOnAction}
        onInvert={mockOnInvert}
        onClear={mockOnClear}
        disabled={true}
        note={note}
      />,
    );
    const moveBtn = screen.getByRole("button", {
      name: /move/i,
    }) as HTMLButtonElement;
    expect(moveBtn.disabled).toBe(true);
    expect(moveBtn.title).toBe(note);
  });

  it("renders note as status", () => {
    const note = "Some note";
    render(
      <SelectionActions
        count={3}
        busy={false}
        onAction={mockOnAction}
        onInvert={mockOnInvert}
        onClear={mockOnClear}
        note={note}
      />,
    );
    const status = screen.getByRole("status");
    expect(status).toBeTruthy();
    expect(status.textContent).toBe(note);
  });
});

describe("SessionActionDialog", () => {
  const mockFolders: MediaFolder[] = [
    { id: "field", name: "Field", path: "Local folder / Field", count: 50 },
    {
      id: "folder-1",
      name: "Vacation",
      path: "Local folder / Vacation",
      count: 30,
    },
    { id: "folder-2", name: "Work", path: "Local folder / Work", count: 20 },
  ];
  const mockOnClose = vi.fn();
  const mockOnConfirm = vi.fn();

  beforeEach(() => {
    mockOnClose.mockClear();
    mockOnConfirm.mockClear();
  });

  it("renders move dialog with heading and destination select", () => {
    render(
      <SessionActionDialog
        action="move"
        count={5}
        folders={mockFolders}
        busy={false}
        error=""
        onClose={mockOnClose}
        onConfirm={mockOnConfirm}
      />,
    );
    expect(
      screen.getByRole("heading", { name: /move 5 images/i }),
    ).toBeTruthy();
    expect(screen.getByLabelText("Destination folder")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move here" })).toBeTruthy();
  });

  it("renders copy dialog with correct confirm text", () => {
    render(
      <SessionActionDialog
        action="copy"
        count={3}
        folders={mockFolders}
        busy={false}
        error=""
        onClose={mockOnClose}
        onConfirm={mockOnConfirm}
      />,
    );
    expect(
      screen.getByRole("heading", { name: /copy 3 images/i }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy here" })).toBeTruthy();
  });

  it("renders delete dialog without destination select", () => {
    render(
      <SessionActionDialog
        action="delete"
        count={2}
        folders={mockFolders}
        busy={false}
        error=""
        onClose={mockOnClose}
        onConfirm={mockOnConfirm}
      />,
    );
    expect(
      screen.getByRole("heading", { name: /delete 2 images/i }),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Destination folder")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Delete from session" }),
    ).toBeTruthy();
  });

  it("defaults select to first non-field folder", () => {
    render(
      <SessionActionDialog
        action="move"
        count={5}
        folders={mockFolders}
        busy={false}
        error=""
        onClose={mockOnClose}
        onConfirm={mockOnConfirm}
      />,
    );
    const select = screen.getByLabelText(
      "Destination folder",
    ) as HTMLSelectElement;
    expect(select.value).toBe("folder-1");
  });

  it("select change and confirm passes target", () => {
    render(
      <SessionActionDialog
        action="move"
        count={5}
        folders={mockFolders}
        busy={false}
        error=""
        onClose={mockOnClose}
        onConfirm={mockOnConfirm}
      />,
    );
    const select = screen.getByLabelText("Destination folder");
    fireEvent.change(select, { target: { value: "folder-2" } });
    fireEvent.click(screen.getByRole("button", { name: "Move here" }));
    expect(mockOnConfirm).toHaveBeenCalledWith("folder-2");
  });

  it("shows error alert and Try again button", () => {
    const error = "Move failed";
    render(
      <SessionActionDialog
        action="move"
        count={5}
        folders={mockFolders}
        busy={false}
        error={error}
        onClose={mockOnClose}
        onConfirm={mockOnConfirm}
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe(error);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("prevents cancel when busy", () => {
    render(
      <SessionActionDialog
        action="move"
        count={5}
        folders={mockFolders}
        busy={true}
        error=""
        onClose={mockOnClose}
        onConfirm={mockOnConfirm}
      />,
    );
    const dialog = screen.getByRole("dialog");
    const cancelEvent = new Event("cancel", { cancelable: true });
    const eventDispatched = dialog.dispatchEvent(cancelEvent);
    // When busy, the dialog's onCancel calls preventDefault which makes dispatchEvent return false
    expect(eventDispatched).toBe(false);
    expect(mockOnClose).not.toHaveBeenCalled();
  });

  it("calls onClose when idle cancel clicked", () => {
    render(
      <SessionActionDialog
        action="move"
        count={5}
        folders={mockFolders}
        busy={false}
        error=""
        onClose={mockOnClose}
        onConfirm={mockOnConfirm}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });

  it("wraps Tab forward from last enabled control to first", () => {
    render(
      <SessionActionDialog
        action="move"
        count={5}
        folders={mockFolders}
        busy={false}
        error=""
        onClose={mockOnClose}
        onConfirm={mockOnConfirm}
      />,
    );
    const dialog = screen.getByRole("dialog");
    const controls = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        "button:not(:disabled), select:not(:disabled)",
      ),
    );
    const firstControl = controls[0];
    const lastControl = controls[controls.length - 1];

    lastControl.focus();
    expect(document.activeElement).toBe(lastControl);

    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(firstControl);
  });

  it("wraps Tab backward from first control to last", () => {
    render(
      <SessionActionDialog
        action="move"
        count={5}
        folders={mockFolders}
        busy={false}
        error=""
        onClose={mockOnClose}
        onConfirm={mockOnConfirm}
      />,
    );
    const dialog = screen.getByRole("dialog");
    const controls = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        "button:not(:disabled), select:not(:disabled)",
      ),
    );
    const firstControl = controls[0];
    const lastControl = controls[controls.length - 1];

    firstControl.focus();
    expect(document.activeElement).toBe(firstControl);

    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(lastControl);
  });

  it("close button calls onClose", () => {
    render(
      <SessionActionDialog
        action="move"
        count={5}
        folders={mockFolders}
        busy={false}
        error=""
        onClose={mockOnClose}
        onConfirm={mockOnConfirm}
      />,
    );
    const closeBtn = screen.getByLabelText("Close action dialog");
    fireEvent.click(closeBtn);
    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });
});
