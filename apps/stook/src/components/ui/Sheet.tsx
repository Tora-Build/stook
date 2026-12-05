// One sheet for every "do something with money" step: a bottom sheet on a
// phone, a centered 440 px dialog from 1024 px. Esc or a tap on the scrim
// closes it, Tab stays inside, focus goes back to the opener, and the page
// under it does not scroll.
import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

export function Sheet({ open, title, onClose, children, footer }: { open: boolean; title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  // The parent may re-render often (a clock): keep the latest close without re-running the effect.
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    const el = box.current;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusables = () => (el ? [...el.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])')] : []);
    (focusables()[0] ?? el)?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close.current(); return; }
      if (e.key !== "Tab") return;
      const f = focusables();
      if (!f.length) { e.preventDefault(); return; }
      const first = f[0]!, last = f[f.length - 1]!;
      if (e.shiftKey && (document.activeElement === first || document.activeElement === el)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      document.body.style.overflow = prev;
      opener?.focus?.({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;
  return createPortal(
    <div className="u-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={box} className="u-sheet" role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}>
        <div className="u-sheet-handle" aria-hidden="true" />
        <div className="u-sheet-head">
          <h2 id={id} className="u-h">{title}</h2>
          <button type="button" className="u-icon" onClick={onClose} aria-label="Close">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
          </button>
        </div>
        <div className="u-sheet-body">{children}</div>
        {footer && <div className="u-sheet-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
