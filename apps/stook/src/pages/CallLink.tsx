// A call link: one question, three quick calls and a form, for someone who
// came from a chat and has never seen the app. The card and the transaction
// both come from /api/call/:symbol (infra/actions); the wallet only signs.
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { ConnectWallet } from "../components/ConnectWallet";
import { Title } from "../components/Title";
import { useToast } from "../components/Toast";
import { explain, sendBuilt } from "../lib/chain";

interface Param { name: string; label: string; type: "number" | "select"; options?: { label: string; value: string; selected?: boolean }[] }
interface LinkAction { label: string; href: string; parameters?: Param[] }
interface Card { title: string; description: string; disabled?: boolean; error?: { message: string }; links?: { actions: LinkAction[] } }
interface Built { transaction: string; message: string; stook: { lastValidBlockHeight: number } }

/** JSON from the call-link server, or the reason it gives. */
async function ask<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const j = await r.json().catch(() => null) as (T & { message?: string }) | null;
  if (!r.ok || !j) throw new Error(j?.message ?? "The call server did not answer. Try again.");
  return j;
}

export function CallLink() {
  const sym = (useParams().symbol ?? "").toUpperCase();
  const { connection } = useConnection();
  const wallet = useWallet();
  const toast = useToast();
  const qc = useQueryClient();
  const card = useQuery({ queryKey: ["call-card", sym], queryFn: () => ask<Card>(`/api/call/${encodeURIComponent(sym)}`), refetchInterval: 30_000 });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<{ message: string; sig: string } | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});

  const place = async (href: string) => {
    if (!wallet.publicKey || busy) return;
    setBusy(true); setProblem(null);
    try {
      const built = await ask<Built>(href, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account: wallet.publicKey.toBase58() }) });
      const sig = await sendBuilt(connection, wallet, built.transaction, built.stook.lastValidBlockHeight);
      setDone({ message: built.message, sig });
      toast.ok("Call placed", sig);
      void qc.invalidateQueries();
    } catch (e) { setProblem(explain(e)); } finally { setBusy(false); }
  };
  const share = async () => {
    const url = `${location.origin}/call/${sym}`;
    try {
      if (navigator.share) await navigator.share({ title: card.data?.title, url });
      else { await navigator.clipboard.writeText(url); toast.ok("Link copied"); }
    } catch { /* closed the share sheet */ }
  };

  const c = card.data, actions = c?.links?.actions ?? [];
  const form = actions.find((a) => a.parameters);
  const valueOf = (p: Param) => values[p.name] ?? p.options?.find((o) => o.selected)?.value ?? p.options?.[0]?.value ?? "";
  const ready = !!form?.parameters?.every((p) => valueOf(p).trim() && (p.type !== "number" || Number(valueOf(p)) > 0));
  const submit = () => {
    if (!form || !ready) return;
    void place(form.parameters!.reduce((h, p) => h.replace(`{${p.name}}`, encodeURIComponent(valueOf(p).trim())), form.href));
  };

  return (
    <div className="wrap call">
      <Title text={`Call ${sym}`} />
      <section className="call-card">
        {card.isLoading && <p className="call-note">Loading today's round</p>}
        {card.isError && !c && <p className="call-note" role="alert">{(card.error as Error).message}</p>}
        {c && <>
          <h1>{c.title}</h1>
          <p className="call-desc">{c.description}</p>
          {done ? (
            <div className="call-done" role="status">
              <b>Your call is in.</b>
              <p>{done.message}</p>
              <p>Come back after the bell to collect. It is listed under <Link to="/yours">Yours</Link>.</p>
              <button className="call-go" onClick={share}>Share this round</button>
              <button className="call-quiet" onClick={() => setDone(null)}>Make another call</button>
            </div>
          ) : c.disabled ? <p className="call-note" role="status">{c.error?.message ?? "Calls are closed."}</p>
            : !wallet.publicKey ? <div className="call-connect"><p>Connect a wallet set to devnet to make a call.</p><ConnectWallet /></div>
            : <>
              <p className="call-kick">At today's price</p>
              <div className="call-quick">
                {actions.filter((a) => !a.parameters).map((a) => <button key={a.label} className="call-go" disabled={busy} onClick={() => void place(a.href)}>{a.label}</button>)}
              </div>
              {form && (
                <form className="call-form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
                  <p className="call-kick">Or pick your own</p>
                  {form.parameters!.map((p) => (
                    <label key={p.name}>{p.label}
                      {p.type === "select"
                        ? <select value={valueOf(p)} onChange={(e) => setValues({ ...values, [p.name]: e.target.value })}>{p.options!.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
                        : <input inputMode="decimal" autoComplete="off" value={valueOf(p)} onChange={(e) => setValues({ ...values, [p.name]: e.target.value.replace(/[^\d.]/g, "") })} />}
                    </label>
                  ))}
                  <button className="call-go" disabled={busy || !ready}>{busy ? "Waiting for your wallet" : "Make this call"}</button>
                </form>
              )}
              {busy && <p className="call-note" role="status">Check your wallet, then wait a few seconds.</p>}
              {problem && <p className="call-bad" role="alert">{problem}</p>}
            </>}
        </>}
      </section>
    </div>
  );
}
