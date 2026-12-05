// A segmented switch of 2 or 3 choices. Arrow keys move between them.
import { useRef, type KeyboardEvent, type ReactNode } from "react";

export function Seg<T extends string>({ value, options, onChange, label, wide }: { value: T; options: { id: T; label: ReactNode }[]; onChange: (v: T) => void; label: string; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const key = (e: KeyboardEvent) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    const edge = e.key === "Home" ? 0 : e.key === "End" ? options.length - 1 : -1;
    if (!step && edge < 0) return;
    e.preventDefault();
    const at = options.findIndex((o) => o.id === value);
    const next = edge >= 0 ? edge : (at + step + options.length) % options.length;
    onChange(options[next]!.id);
    ref.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
  };
  return (
    <div ref={ref} className={`u-seg ${wide ? "u-wide" : ""}`} role="tablist" aria-label={label} onKeyDown={key}>
      {options.map((o) => (
        <button key={o.id} type="button" role="tab" aria-selected={o.id === value} tabIndex={o.id === value ? 0 : -1} onClick={() => onChange(o.id)}>{o.label}</button>
      ))}
    </div>
  );
}
