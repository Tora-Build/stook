// One icon set for the app, in a soft wallet style: a 24 px grid, a 1.75
// stroke, round caps and joins, and currentColor, so each icon takes the
// color of its text. Every icon is decorative (aria-hidden); the label sits
// beside it or on its button. The pixel art (the city, the tower, the logo,
// the traders) is the brand and stays pixel: these are for controls only.
import type { ReactNode, SVGProps } from "react";

type P = Omit<SVGProps<SVGSVGElement>, "children"> & { size?: number };

function Svg({ size = 24, children, ...rest }: P & { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.75}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...rest}>{children}</svg>
  );
}

/** Play: a soft rounded triangle. */
export const IcPlay = (p: P) => <Svg {...p}><path d="M8 5.6v12.8a1.2 1.2 0 0 0 1.8 1l10-6.4a1.2 1.2 0 0 0 0-2L9.8 4.6A1.2 1.2 0 0 0 8 5.6z" /></Svg>;
/** Earn: a stack of coins. */
export const IcEarn = (p: P) => <Svg {...p}><ellipse cx="12" cy="6.5" rx="7" ry="2.75" /><path d="M5 6.5v5c0 1.5 3.1 2.75 7 2.75s7-1.25 7-2.75v-5" /><path d="M5 11.5v5c0 1.5 3.1 2.75 7 2.75s7-1.25 7-2.75v-5" /></Svg>;
/** Yours: a wallet. */
export const IcWallet = (p: P) => <Svg {...p}><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H17a2 2 0 0 1 2 2v1" /><rect x="4" y="7.5" width="16" height="12" rx="3" /><path d="M15.5 13.5h1.5" /></Svg>;
/** More: three soft dots. */
export const IcMore = (p: P) => <Svg {...p}><circle cx="6" cy="12" r="1.25" fill="currentColor" /><circle cx="12" cy="12" r="1.25" fill="currentColor" /><circle cx="18" cy="12" r="1.25" fill="currentColor" /></Svg>;
/** Home: a house with a rounded door. */
export const IcHome = (p: P) => <Svg {...p}><path d="M4 10.5 12 4l8 6.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" /><path d="M10 20v-4.5a2 2 0 0 1 4 0V20" /></Svg>;

/** The Cone: a line from now, opening into the next hour. */
export const IcCone = (p: P) => <Svg {...p}><path d="M4 12 19 5.5M4 12l15 6.5" /><path d="M19 5.5a14 14 0 0 1 0 13" /><path d="M4 12c3-.5 5 1.5 7.5 0S16 9.5 17 10.5" /></Svg>;
/** Floors: a tower with lit windows. */
export const IcFloors = (p: P) => <Svg {...p}><rect x="6" y="3.5" width="12" height="17" rx="2.5" /><path d="M9.5 8h5M9.5 12h5M9.5 16h5" /></Svg>;
/** Board: a trophy. */
export const IcTrophy = (p: P) => <Svg {...p}><path d="M8 4.5h8v4.5a4 4 0 0 1-8 0z" /><path d="M8 6.5H5.5v.5A3 3 0 0 0 8 10M16 6.5h2.5v.5A3 3 0 0 1 16 10" /><path d="M12 13v3.5M9 20h6M10 16.5h4l.5 3.5h-5z" /></Svg>;
/** How it works: a question in a circle. */
export const IcHelp = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" /><path d="M9.75 9.5a2.3 2.3 0 0 1 4.5.6c0 1.6-2.25 2-2.25 3.4" /><circle cx="12" cy="16.75" r=".5" fill="currentColor" /></Svg>;
/** List a coin, or deposit: a plus in a circle. */
export const IcPlusCircle = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" /><path d="M12 8.5v7M8.5 12h7" /></Svg>;
/** Info: an i in a circle. */
export const IcInfo = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5" /><circle cx="12" cy="7.75" r=".5" fill="currentColor" /></Svg>;
/** A bell (the 4 PM close). */
export const IcBell = (p: P) => <Svg {...p}><path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 1.5H5z" /><path d="M10 20.5a2 2 0 0 0 4 0" /></Svg>;
/** A clock. */
export const IcClock = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></Svg>;
/** History: a clock with a back arrow. */
export const IcHistory = (p: P) => <Svg {...p}><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9" /><path d="M4.5 4.5V9H9" /><path d="M12 8v4l2.5 1.75" /></Svg>;
/** Collect: a tray with an arrow down into it. */
export const IcCollect = (p: P) => <Svg {...p}><path d="M12 4v9M8.5 9.5 12 13l3.5-3.5" /><path d="M4.5 14v3a2.5 2.5 0 0 0 2.5 2.5h10a2.5 2.5 0 0 0 2.5-2.5v-3" /></Svg>;
/** Deposit: an arrow down into a tray. */
export const IcDeposit = IcCollect;
/** Withdraw: an arrow up out of a tray. */
export const IcWithdraw = (p: P) => <Svg {...p}><path d="M12 13V4M8.5 7.5 12 4l3.5 3.5" /><path d="M4.5 14v3a2.5 2.5 0 0 0 2.5 2.5h10a2.5 2.5 0 0 0 2.5-2.5v-3" /></Svg>;
/** A call ticket. */
export const IcTicket = (p: P) => <Svg {...p}><path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v1.5a2.5 2.5 0 0 0 0 5V16a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-1.5a2.5 2.5 0 0 0 0-5z" /><path d="M14 6.5v11" strokeDasharray="1.5 2.5" /></Svg>;
/** The house: a bank with columns. */
export const IcHouse = (p: P) => <Svg {...p}><path d="M4 9.5 12 5l8 4.5" /><path d="M6 10.5v6M10 10.5v6M14 10.5v6M18 10.5v6" /><path d="M4.5 19.5h15" /></Svg>;
/** Down: a soft arrow (to the tables). */
export const IcArrowDown = (p: P) => <Svg {...p}><path d="M12 5v14M6.5 13.5 12 19l5.5-5.5" /></Svg>;
/** A chevron to the right, for rows that open a page. */
export const IcChevron = (p: P) => <Svg {...p}><path d="m9.5 6 6 6-6 6" /></Svg>;
/** Opens outside the app. */
export const IcExternal = (p: P) => <Svg {...p}><path d="M9 6H7a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-2" /><path d="M13 5h6v6M19 5l-8 8" /></Svg>;
/** Night. */
export const IcMoon = (p: P) => <Svg {...p}><path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z" /></Svg>;
/** Day. */
export const IcSun = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="3.75" /><path d="M12 3v1.5M12 19.5V21M3 12h1.5M19.5 12H21M5.6 5.6l1.1 1.1M17.3 17.3l1.1 1.1M5.6 18.4l1.1-1.1M17.3 6.7l1.1-1.1" /></Svg>;
/** Close. */
export const IcClose = (p: P) => <Svg {...p}><path d="m6.5 6.5 11 11M17.5 6.5l-11 11" /></Svg>;
/** X, the social network: the letter, drawn soft. */
export const IcX = (p: P) => <Svg {...p}><path d="m5 5 14 14M19 5l-5.6 6.2M10.6 12.8 5 19" /></Svg>;
/** Telegram: a paper plane. */
export const IcTelegram = (p: P) => <Svg {...p}><path d="M20 4.5 3.5 11l5.5 2 2 6 3-4 4.5 3.5z" /><path d="m9 13 11-8.5" /></Svg>;
