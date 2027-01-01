import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { GridViewControls, PhotoModeToggle } from "./grid-view-controls";

describe("GridViewControls", () => {
  it("renders thumbnail size input with correct aria-label", () => {
    render(
      <GridViewControls
        photosOnly={false}
        onToggle={vi.fn()}
        size={96}
        onSize={vi.fn()}
      />,
    );
    const input = screen.getByLabelText("Thumbnail size");
    expect(input).toBeDefined();
    expect((input as HTMLInputElement).type).toBe("range");
  });

  it("calls onSize with new value on range change", () => {
    const onSize = vi.fn();
    render(
      <GridViewControls
        photosOnly={false}
        onToggle={vi.fn()}
        size={96}
        onSize={onSize}
      />,
    );
    const input = screen.getByLabelText("Thumbnail size");
    fireEvent.change(input, { target: { value: "120" } });
    expect(onSize).toHaveBeenCalledWith(120);
  });
});

describe("PhotoModeToggle", () => {
  it("shows correct aria-label based on photosOnly prop", () => {
    const { rerender } = render(
      <PhotoModeToggle photosOnly={false} onToggle={vi.fn()} />,
    );
    expect(screen.getByLabelText("Hide filenames")).toBeDefined();

    rerender(<PhotoModeToggle photosOnly={true} onToggle={vi.fn()} />);
    expect(screen.getByLabelText("Show filenames")).toBeDefined();
  });

  it("toggles aria-pressed and calls onToggle", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <PhotoModeToggle photosOnly={false} onToggle={onToggle} />,
    );
    const button = screen.getByLabelText("Hide filenames");
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalled();

    rerender(<PhotoModeToggle photosOnly={true} onToggle={onToggle} />);
    const button2 = screen.getByLabelText("Show filenames");
    expect(button2.getAttribute("aria-pressed")).toBe("true");
  });
});
