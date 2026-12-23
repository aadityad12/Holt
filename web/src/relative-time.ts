/** "3 days ago" for an ISO time, or the value itself when it is not a time. */
export function relativeTime(value: string, now = Date.now()): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return value;
  }
  const minutes = Math.floor(Math.max(0, now - ms) / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  const ago = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"} ago`;
  if (minutes < 60) {
    return ago(minutes, "minute");
  }
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? ago(hours, "hour") : ago(Math.floor(hours / 24), "day");
}
