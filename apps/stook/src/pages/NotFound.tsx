// Any address the street does not know: an empty lot and the two ways back in.
import { Title } from "../components/Title";
import { Empty } from "../components/yours/Invite";
import { LotArt } from "../components/list/Art";

export function NotFound() {
  return (
    <div className="wrap notfound">
      <Title text="Not found" />
      <Empty page art={<LotArt size={84} />} kicker="NOT FOUND" title="No such page on the street."
        line="The link may be old or have a typo. Pick a game to play instead."
        go={{ label: "Pick a floor", to: "/#floor" }} alt={{ label: "Draw the next hour", to: "/cone" }} />
    </div>
  );
}
