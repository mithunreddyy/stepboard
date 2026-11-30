/**
 * A small accessible menu button: arrow keys move between items, Escape or a click outside closes
 * it and hands focus back to the button.
 */
import { useEffect, useId, useRef, useState } from "react";

/** One entry. `pressed` makes it a toggle that announces its state. */
export interface MenuItem {
  label: string;
  onSelect(): void;
  pressed?: boolean;
  danger?: boolean;
}

/** Props for the menu. */
interface Props {
  label: string;
  items: MenuItem[];
  buttonText?: string;
}

/** The menu button and its popup list. */
export function Menu({ label, items, buttonText = "More" }: Props) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();

  /** Focuses item `i`, wrapping at both ends. */
  const focusItem = (i: number) => {
    const els = list.current?.querySelectorAll<HTMLButtonElement>("[role^=menuitem]");
    if (!els?.length) return;
    els[(i + els.length) % els.length]!.focus();
  };

  /** Closes and returns focus to the button, so keyboard users don't lose their place. */
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    focusItem(0);
    /** Closes on a click anywhere outside the menu. */
    const onDown = (e: PointerEvent) => {
      if (!list.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  /** Arrow, Home and End move focus; Escape and Tab close. */
  const onKeyDown = (e: React.KeyboardEvent) => {
    const els = [...(list.current?.querySelectorAll<HTMLButtonElement>("[role^=menuitem]") ?? [])];
    const at = els.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") focusItem(at + 1);
    else if (e.key === "ArrowUp") focusItem(at - 1);
    else if (e.key === "Home") focusItem(0);
    else if (e.key === "End") focusItem(els.length - 1);
    else if (e.key === "Escape") close();
    else if (e.key === "Tab") setOpen(false);
    else return;
    e.preventDefault();
  };

  return (
    <div className="menu">
      <button ref={button} className="btn btn-quiet" aria-haspopup="menu" aria-expanded={open} aria-controls={id} aria-label={label} onClick={() => setOpen((v) => !v)} onKeyDown={(e) => e.key === "ArrowDown" && (e.preventDefault(), setOpen(true))}>
        {buttonText}
      </button>
      {open && (
        <ul ref={list} id={id} className="menu-list" role="menu" aria-label={label} onKeyDown={onKeyDown}>
          {items.map((item) => (
            <li key={item.label} role="none">
              <button
                role={item.pressed === undefined ? "menuitem" : "menuitemcheckbox"}
                aria-checked={item.pressed}
                className={`menu-item ${item.danger ? "is-danger" : ""}`}
                tabIndex={-1}
                onClick={() => {
                  close();
                  item.onSelect();
                }}
              >
                <span>{item.label}</span>
                {item.pressed !== undefined && <span className="menu-check" aria-hidden>{item.pressed ? "On" : "Off"}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
