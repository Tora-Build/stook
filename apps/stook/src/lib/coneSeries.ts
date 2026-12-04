// The Cone's series, shared by The Cone page and the Earn page. Both read the
// same VITE_CONE_SERIES list (lib/rush: a JSON list of {sym, series, anchor});
// unset, it is the ZCAT 15-minute series. Addresses come from the build.
import type { PublicKey } from "@solana/web3.js";
import { coneSeriesKeys } from "./rush";

/** Every Cone series on this cluster, in the picker's order. */
export const coneSeries = (): PublicKey[] => coneSeriesKeys();
