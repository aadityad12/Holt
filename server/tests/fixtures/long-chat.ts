/**
 * A long chat as Holt stores one: a first request with a file, a decision, 200 steps with what the
 * agent says between them, and a correction of the owner's 50 steps before the end. Made up.
 */
import type { ChatEvent, StoredChatEvent } from "@holt/shared";

import { buildHandoff } from "../../src/chat/handoff.js";
import { tellNotes } from "../../src/chat/notes.js";

export const LONG_CHAT_ID = "holt-00000000";
export const FIRST_REQUEST =
  "The date filter in Tilecraft's export is off by one day for people west of Greenwich. Please find out why and fix it.\n\n" +
  "Keep the public API of `exportTiles` unchanged, because two other teams call it. The attached file has the three reports we got.";
export const DECISION =
  "Yes, go with that: store and compare everything in UTC, and convert only where a date is shown.";
export const CORRECTION =
  "One correction: the end date is exclusive. Somebody who picks 1 to 3 March gets the 1st and the 2nd, not the 3rd. Our docs say the opposite and the docs are wrong.";
export const LAST_ANSWER =
  "The filter now works in UTC and leaves the end date out. All 212 tests pass.\n\nWhat changed:\n- `src/filter/range.ts` compares half-open ranges\n- `src/export/index.ts` converts the dates it is given\n- 9 new tests, 3 of them from the reports\n\nThe docs still say that the end date is included. I have not touched them yet.";
export const REPORTS_FILE = {
  id: "att_0123456789abcdef01234567",
  name: "reports.txt",
  size_bytes: 2310,
  media_type: "text/plain",
  kind: "text" as const,
};

const FILES = ["filter/range", "filter/parse", "export/index", "export/rows", "ui/picker"];

/** One step: what the agent ran, and a result of about the size a real one has. */
function step(n: number): ChatEvent[] {
  const file = `src/${FILES[n % FILES.length]!}.ts`;
  const id = `toolu_${String(n).padStart(4, "0")}`;
  const code = Array.from(
    { length: 12 },
    (_, line) =>
      `${String(n + line).padStart(5)}  export const row${n}_${line} = (day: Date) => startOfDay(day, zone);`,
  ).join("\n");
  const [name, input, output] = (
    [
      ["Read", { file_path: `/srv/agent/oss-contrib/example__tilecraft/${file}` }, code],
      [
        "Grep",
        { pattern: `endDate|toLocal|step${n}`, path: "src", output_mode: "content", "-n": true },
        FILES.map((name) => `src/${name}.ts:${n}:  if (day <= endDate) return toLocal(day);`).join(
          "\n",
        ),
      ],
      [
        "Edit",
        {
          file_path: `/srv/agent/oss-contrib/example__tilecraft/${file}`,
          old_string: `  // step ${n}\n  for (const tile of tiles) {\n    if (tile.day >= start && tile.day <= end) kept.push(tile);\n  }\n  return kept;`,
          new_string: `  // step ${n}\n  const [from, to] = [start.getTime(), end.getTime()];\n  return tiles.filter(({ day }) => day.getTime() >= from && day.getTime() <= to);`,
        },
        `The file ${file} has been updated.\n${code}`,
      ],
      [
        "Bash",
        {
          command: `cd /srv/agent/oss-contrib/example__tilecraft && TZ=America/Los_Angeles pnpm vitest run ${file.replace("src/", "tests/").replace(".ts", ".test.ts")} --reporter=verbose 2>&1 | tail -60 && git diff --stat`,
          description: `Run the tests of ${file} west of Greenwich`,
        },
        ` ✓ ${file} (${n + 3} tests) ${n * 7}ms\n Test Files  1 passed (1)\n      Tests  ${n + 3} passed (${n + 3})\n${code}`,
      ],
    ] as const
  )[n % 4]!;
  return [
    { type: "tool_use", id, name, input_summary: JSON.stringify(input) },
    { type: "tool_result", id, ok: n % 23 !== 0, output_summary: output },
  ];
}

const steps = (from: number, to: number): ChatEvent[] =>
  Array.from({ length: to - from }, (_, i) => from + i).flatMap((n) => [
    ...(n % 10 === 5
      ? [
          {
            type: "assistant_text" as const,
            text: `That holds. Next is \`src/${FILES[(n / 5) % 5]!}.ts\`, which builds its own range, so I change it the same way and run its tests west and east of Greenwich.`,
          },
        ]
      : []),
    ...step(n),
  ]);

export function stored(events: readonly ChatEvent[]): StoredChatEvent[] {
  return events.map((event, i) => ({
    session_id: LONG_CHAT_ID,
    seq: i + 1,
    ts: new Date(Date.UTC(2026, 11, 30, 9, 0, i * 5)).toISOString(),
    type: event.type,
    event,
  }));
}

export const longChat = (): ChatEvent[] => [
  { type: "user_message", text: FIRST_REQUEST, attachments: [REPORTS_FILE] },
  ...steps(0, 40),
  {
    type: "assistant_text",
    text: "The range is built in local time and compared in UTC, so the last day moves. I can store everything in UTC and convert only at the edge, or carry a time zone along with every date. The first is smaller and safer. Shall I?",
  },
  { type: "result", duration: 312_000, turns: 1 },
  { type: "user_message", text: DECISION },
  ...steps(40, 150),
  { type: "assistant_text", text: "Done. Ranges are compared in UTC and include the end date." },
  { type: "result", duration: 1_204_000, turns: 1 },
  { type: "user_message", text: CORRECTION },
  ...steps(150, 200),
  { type: "assistant_text", text: LAST_ANSWER },
  { type: "result", duration: 498_000, turns: 1 },
];

/** A whole message as a model that joins that chat is sent it: notes, record, the owner's words. */
export const firstMessageAfterSwitch = (): string =>
  [
    tellNotes(
      "How they work:\nLead with the answer. Say which tests ran.\n\nThis project:\nDates are UTC.",
      false,
    ),
    buildHandoff({ events: stored(longChat()), returning: false, mode: "draft" })!.text,
    "Now correct the docs too.",
  ].join("\n\n");
