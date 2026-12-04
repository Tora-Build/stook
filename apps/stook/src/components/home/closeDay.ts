// Which close a round calls, said the way a person would: "today's close",
// "tomorrow's close", or "Mon's close". Built from the round's own close
// date, so after 4 PM the next round never says "today".
import { nyDate, nyWhen } from "../../lib/time";

/** "today's", "tomorrow's" or "Mon's", for the New York day `closesAt` falls on. */
export function closeDay(closesAt: number, now: number): string {
  const c = nyDate(closesAt);
  if (c === nyDate(now)) return "today's";
  if (c === nyDate(now + 86_400)) return "tomorrow's";
  return `${nyWhen(closesAt, { weekday: "short" })}'s`;
}

/** "4 PM", "4:30 PM": the hour a round closes, New York. */
export const closeHour = (closesAt: number): string => nyWhen(closesAt, { hour: "numeric", minute: "2-digit" }).replace(":00", "");
