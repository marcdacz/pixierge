import { useEffect, useRef, useState, useId } from "react";
import { Bell, Search, X, Sun, Moon } from "lucide-react";
import { Button } from "./button";
export function HeaderSearch({
  value,
  onChange,
  disabled,
  busy,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  busy: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div
      className="header-search"
      role="search"
      aria-label="Current folder search"
    >
      <Search size={17} aria-hidden="true" />
      <input
        ref={input}
        type="search"
        aria-label="Search this folder"
        placeholder="Search"
        value={value}
        disabled={disabled}
        aria-busy={busy}
        title={
          disabled
            ? "Finish selection to change the search"
            : "Search filenames in the current folder"
        }
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.preventDefault();
            e.stopPropagation();
            onChange("");
          }
        }}
      />
      {value && (
        <Button
          size="icon"
          variant="ghost"
          aria-label="Clear search"
          disabled={disabled}
          onClick={() => {
            onChange("");
            input.current?.focus();
          }}
        >
          <X size={16} />
        </Button>
      )}
    </div>
  );
}
export function NotificationBell() {
  const panelId = useId(),
    titleId = useId();
  const [open, setOpen] = useState(false),
    root = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null),
    heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!open) return;
    heading.current?.focus();
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  return (
    <div
      className="notification-control"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
    >
      <Button
        ref={trigger}
        size="icon"
        variant="ghost"
        aria-label="Notifications"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
      >
        <Bell size={20} />
      </Button>
      {open && (
        <section
          id={panelId}
          role="dialog"
          aria-labelledby={titleId}
          className="notification-panel"
        >
          <div className="notification-heading">
            <h2 id={titleId} ref={heading} tabIndex={-1}>
              Notifications
            </h2>
            <Button
              size="icon"
              variant="ghost"
              aria-label="Close notifications"
              onClick={close}
            >
              <X size={18} />
            </Button>
          </div>
          <div className="notification-empty">
            <Bell size={28} aria-hidden="true" />
            <p>No notifications yet</p>
          </div>
        </section>
      )}
    </div>
  );
}

export function ThemeToggle({
  theme,
  onToggle,
}: {
  theme: "dark" | "light";
  onToggle: () => void;
}) {
  const label =
    theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
  return (
    <Button
      size="icon"
      variant="ghost"
      aria-label={label}
      title={label}
      aria-pressed={theme === "light"}
      onClick={onToggle}
    >
      {theme === "dark" ? (
        <Sun size={20} aria-hidden="true" />
      ) : (
        <Moon size={20} aria-hidden="true" />
      )}
    </Button>
  );
}
