import type { PullMessage } from "@holt/shared";

const QUOTE_LIMIT = 2000;

/** Somebody's words as they go into a message, so that the agent knows whose they are. */
export function quoteOf(message: PullMessage, where: string): string {
  const cut = message.body.slice(0, QUOTE_LIMIT);
  const text = cut.length < message.body.length ? `${cut}…` : cut;
  const place =
    message.code === null
      ? ""
      : ` on \`${message.code.path}\`${message.code.line === null ? "" : `, line ${message.code.line}`}`;
  return `${message.by === null ? "Somebody" : `@${message.by}`} wrote in ${where}${place}:\n${text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")}\n`;
}
