// The plot: a canvas for the crowd's cone and the real price, an SVG on top
// for your line. React renders the skeleton once; the engine moves it.
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { ConeEngine, type EngineHooks, type EngineState } from "./engine";

/** A node as a screen reader hears it: a vertical slider over the gate's 64 bins. */
export interface NodeAria { label: string; value: string; now: number; min: number; max: number; disabled: boolean }

export interface PlotProps {
  state: EngineState;
  hooks: EngineHooks;
  nodes: (NodeAria | null)[];
  onNodeKey(i: number, e: KeyboardEvent<SVGGElement>): void;
  onNodeFocus(i: number): void;
  label: string;
}

export const ConePlot = forwardRef<ConeEngine | null, PlotProps>(function ConePlot(p, ref) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const eng = useRef<ConeEngine | null>(null);
  const hooks = useRef(p.hooks); hooks.current = p.hooks;
  const stateRef = useRef(p.state); stateRef.current = p.state;

  // A layout effect, declared before the handle, so the page's ref gets the engine.
  useLayoutEffect(() => {
    // The engine reads the hooks through a ref, so it always calls the latest ones.
    const h = new Proxy({} as EngineHooks, { get: (_t, k) => (hooks.current as unknown as Record<string | symbol, unknown>)[k] });
    const e = new ConeEngine(canvas.current!, svg.current!, host.current!, h);
    eng.current = e;
    const ro = new ResizeObserver(([entry]) => { const r = entry!.contentRect; e.resize(r.width, r.height); e.update(stateRef.current); });
    ro.observe(host.current!);
    const mq = matchMedia("(prefers-reduced-motion: reduce)");
    const onMq = () => e.setReduced(mq.matches);
    mq.addEventListener("change", onMq);
    // The theme toggle changes the colours the canvas reads.
    const mo = new MutationObserver(() => e.readColors());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => { ro.disconnect(); mq.removeEventListener("change", onMq); mo.disconnect(); e.destroy(); eng.current = null; };
  }, []);
  useImperativeHandle(ref, () => eng.current!, []);
  useEffect(() => { eng.current?.update(p.state); }, [p.state]);

  return (
    <div className="cone-stage" ref={host}>
      <canvas ref={canvas} className="cone-canvas" aria-hidden="true" />
      <svg ref={svg} className="cone-svg" role="group" aria-label={p.label}>
        <defs>
          <linearGradient id="cone-sweep-g" x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="#fff" stopOpacity="0" />
            <stop offset=".5" stopColor="#fff" stopOpacity=".9" />
            <stop offset="1" stopColor="#fff" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g data-nowtag className="cone-nowtag" aria-hidden="true"><rect x="-14" y="2" width="28" height="14" rx="7" /><text x="0" y="12.5" textAnchor="middle">now</text></g>
        <path data-ribbon className="cone-ribbon" />
        {[0, 1, 2, 3].map((i) => <path key={i} data-bracket className="cone-bracket" />)}
        <path data-ink className="cone-ink" />
        <path data-line className="cone-line draft" />
        <path data-sweep className="cone-sweep" pathLength={1000} />
        {[0, 1, 2, 3].map((i) => <g key={i} data-gap className="cone-gap" aria-hidden="true"><line x1="0" x2="0" /><text /></g>)}
        <g data-head className="cone-head" aria-hidden="true"><circle className="cone-halo" r="10" /><circle className="cone-dot" r="4.5" /></g>
        {[0, 1, 2, 3].map((i) => {
          const a = p.nodes[i];
          return (
            <g key={i} data-node className="cone-node" style={{ display: "none" }}
              role={a ? "slider" : undefined} tabIndex={a ? 0 : -1}
              aria-label={a?.label} aria-valuetext={a?.value} aria-valuenow={a ? Math.round(a.now * 100) / 100 : undefined}
              aria-valuemin={a ? Math.round(a.min * 100) / 100 : undefined} aria-valuemax={a ? Math.round(a.max * 100) / 100 : undefined}
              aria-disabled={a?.disabled || undefined} aria-orientation="vertical"
              onKeyDown={(e) => p.onNodeKey(i, e)} onFocus={() => p.onNodeFocus(i)}>
              <circle className="cone-hit" r="22" />
              <circle className="cone-ring" r="6" />
              <path data-arc className="cone-arc" />
              <path data-glyph className="cone-glyph" />
            </g>
          );
        })}
        <g data-fx className="cone-fx" aria-hidden="true" />
        <g data-cross className="cone-cross" style={{ display: "none" }} aria-hidden="true">
          <line data-cx y1="0" y2="2000" /><line data-cy x1="0" x2="2000" /><text />
        </g>
      </svg>
    </div>
  );
});
