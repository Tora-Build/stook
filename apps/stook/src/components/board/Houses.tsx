// Under the board: one quiet way to the houses. The numbers and the steps
// live on the Earn page and on each coin's page, so the board stays a board.
import { Link } from "react-router-dom";

export function Houses() {
  return (
    <section className="board-houses" aria-label="The houses">
      <Link to="/earn" className="u-card u-row board-house-link">
        <span className="u-row-ic" aria-hidden="true"><Vault /></span>
        <span className="u-row-main">
          <span className="u-row-t board-house-t">Back a house and keep 90% of the fees</span>
          <span className="u-cap">Each coin has one house, with a Floors part and a Cone pot.</span>
        </span>
        <span className="u-row-go" aria-hidden="true">›</span>
      </Link>
    </section>
  );
}

function Vault() {
  return (
    <svg viewBox="0 0 64 44" width="22" height="16" shapeRendering="crispEdges" aria-hidden="true">
      <rect x="8" y="14" width="48" height="26" fill="#127a4a" /><rect x="8" y="14" width="48" height="2" fill="#3ddc84" />
      <rect x="6" y="10" width="52" height="4" fill="#f5eedb" /><rect x="24" y="2" width="16" height="8" fill="#f5eedb" /><rect x="26" y="4" width="12" height="4" fill="#127a4a" />
      <rect x="27" y="22" width="10" height="18" fill="#0a1020" /><rect x="33" y="31" width="1" height="2" fill="#ffc629" />
    </svg>
  );
}
