// One status style for every action: check your wallet, sending, done (with
// a link to the explorer), or failed (one plain sentence). A send updates the
// same toast in place, so each action shows one card, not a stack.
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { EXPLORER } from "../lib/config";
import { guardSign } from "../lib/chain";
import "./Toast.css";

export type ToastKind = "wallet" | "sending" | "ok" | "err" | "unsure";
interface Toast { id: number; kind: ToastKind; title: string; text?: string; sig?: string }

/** One action's toast, moved through its steps. */
export interface Tx {
  wallet: () => void;
  /** Signed and on its way; `title` for one step of several ("Collecting 1 of 3"). */
  sending: (title?: string) => void;
  done: (title: string, sig?: string) => void;
  fail: (text: string) => void;
  /** Sent, but its fate is not known yet: not a failure. */
  unsure: (text: string) => void;
}
interface Api {
  ok: (t: string, sig?: string) => void;
  err: (t: string) => void;
  /** A toast for one send, starting at "check your wallet". */
  begin: () => Tx;
}
const Ctx = createContext<Api>({ ok: () => {}, err: () => {}, begin: () => ({ wallet: () => {}, sending: () => {}, done: () => {}, fail: () => {}, unsure: () => {} }) });
export const useToast = () => useContext(Ctx);

/** "Call placed" as it is; "Deposit" becomes "Deposit confirmed". */
export const doneTitle = (label: string) => (/(ed|old|in)$/i.test(label) ? label : `${label} confirmed`);

const LIFE: Record<ToastKind, number | null> = { wallet: null, sending: null, ok: 6000, err: 9000, unsure: 12000 };
const STEP = {
  wallet: { title: "Check your wallet", text: "Approve it there to send." },
  sending: { title: "Sending", text: "This takes a few seconds." },
} as const;

/**
 * A wallet that moves `tx` to "sending" once it has signed. Wraps only the
 * signing calls, so any send path (ours, the free first call) reports steps.
 * A wallet that stays silent after its window closes counts as a no
 * (guardSign), so the toast and the caller's busy state always end.
 */
export function stagedWallet<W extends { signTransaction?: unknown; signAllTransactions?: unknown }>(w: W, tx: Tx): W {
  const wrap = <F,>(f: F): F => (typeof f === "function" ? (async (...a: unknown[]) => { tx.wallet(); const r = await guardSign((f as (...x: unknown[]) => Promise<unknown>)(...a)); tx.sending(); return r; }) as F : f);
  return { ...w, signTransaction: wrap(w.signTransaction), signAllTransactions: wrap(w.signAllTransactions) };
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const drop = useCallback((id: number) => {
    clearTimeout(timers.current.get(id)); timers.current.delete(id);
    setToasts((xs) => xs.filter((x) => x.id !== id));
  }, []);
  const put = useCallback((id: number, t: Omit<Toast, "id">) => {
    setToasts((xs) => (xs.some((x) => x.id === id) ? xs.map((x) => (x.id === id ? { ...t, id } : x)) : [...xs, { ...t, id }]).slice(-4));
    clearTimeout(timers.current.get(id));
    const life = LIFE[t.kind];
    if (life !== null) timers.current.set(id, setTimeout(() => drop(id), life));
  }, [drop]);
  const api = useMemo<Api>(() => {
    const next = () => Date.now() + Math.random();
    return {
      ok: (title, sig) => put(next(), { kind: "ok", title, sig }),
      err: (title) => put(next(), { kind: "err", title }),
      begin: () => {
        const id = next();
        put(id, { kind: "wallet", ...STEP.wallet });
        return {
          wallet: () => put(id, { kind: "wallet", ...STEP.wallet }),
          sending: (title) => put(id, { kind: "sending", ...STEP.sending, ...(title ? { title } : {}) }),
          done: (title, sig) => put(id, { kind: "ok", title, sig }),
          fail: (title) => put(id, { kind: "err", title }),
          unsure: (title) => put(id, { kind: "unsure", title }),
        };
      },
    };
  }, [put]);
  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="toasts tx-toasts" aria-live="polite" aria-atomic="false">
        {toasts.map((t) => (
          <div key={t.id} className="tx-toast" data-kind={t.kind} role={t.kind === "err" ? "alert" : "status"}>
            <span className="tx-ic" aria-hidden="true">{t.kind === "ok" ? "✓" : t.kind === "err" ? "!" : t.kind === "unsure" ? "?" : <span className="u-spin" />}</span>
            <span className="tx-main">
              <b className="tx-t">{t.title}</b>
              {t.text && <span className="tx-s">{t.text}</span>}
              {t.sig && <a className="tx-link" href={EXPLORER("tx", t.sig)} target="_blank" rel="noreferrer">View on explorer</a>}
            </span>
            {LIFE[t.kind] !== null && <button className="tx-x" onClick={() => drop(t.id)} aria-label="Close">×</button>}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}
