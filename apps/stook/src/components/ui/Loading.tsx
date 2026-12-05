// While something is read: grey blocks in the shape of what comes, and one word for screen readers.
export function Loading({ rows = 2 }: { rows?: number }) {
  return (
    <div role="status" aria-live="polite">
      <span className="u-sr">Loading</span>
      {Array.from({ length: rows }, (_, i) => <span key={i} className={`u-skel ${i === 0 && rows > 2 ? "u-skel-lg" : ""}`} style={i === rows - 1 && rows > 1 ? { width: "70%" } : undefined} aria-hidden="true" />)}
    </div>
  );
}
