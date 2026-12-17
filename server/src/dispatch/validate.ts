/**
 * The checks a request passes before it becomes a dispatch. They are the ones
 * `parseAct` makes in oss-scout's Worker (`worker/src/index.js`), so both doors
 * to `act.yml` accept the same input.
 */
import { ACT_CONTRACT, isActKey } from "./contract.js";

/** The `inputs` of one `act.yml` dispatch. */
export interface ActInputs {
  key: string;
  action: string;
  title: string;
  body_b64: string;
  dry_run: "true" | "false";
}

export type ValidationResult = { ok: true; inputs: ActInputs } | { ok: false; error: string };

const { limits, no_text_actions: noTextActions, summary_action: summaryAction } = ACT_CONTRACT;

/** A line break, as the Worker counts one. */
const LINE_BREAK = /[\r\n\u2028\u2029]/;

function toBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function refused(error: string): ValidationResult {
  return { ok: false, error };
}

/** The Worker's exact refusal when the base64 form of the text will not fit a workflow input. */
export const TEXT_TOO_LONG = "text is too long to send; shorten it";

/** True for what JSON calls an object. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates one parsed request against the contract and the actions in
 * `allowed`, and builds the workflow inputs. `dryRun` is the caller's choice,
 * never read from `input`.
 */
export function validateAction(
  input: unknown,
  allowed: ReadonlySet<string>,
  dryRun = false,
): ValidationResult {
  if (!isJsonObject(input)) {
    return refused("expected a JSON object");
  }
  const { key, action, title, body } = input;
  if (typeof key !== "string" || !isActKey(key)) {
    return refused("bad key");
  }
  if (typeof action !== "string" || !allowed.has(action)) {
    return refused("bad action");
  }
  const accepted = (titleText: string, bodyB64: string): ValidationResult => ({
    ok: true,
    inputs: {
      key,
      action,
      title: titleText,
      body_b64: bodyB64,
      dry_run: dryRun ? "true" : "false",
    },
  });
  if (noTextActions.includes(action)) {
    return accepted("", "");
  }
  if (action === summaryAction) {
    if (typeof body !== "string") {
      return refused("summary must be text");
    }
    if (body.length > limits.max_summary) {
      return refused(`summary must be at most ${limits.max_summary} characters`);
    }
    if (LINE_BREAK.test(body)) {
      return refused("summary must be a single line");
    }
    return accepted("", toBase64(body));
  }
  const titleText = title ?? "";
  if (typeof titleText !== "string" || titleText.length > limits.max_title) {
    return refused(`title must be at most ${limits.max_title} characters`);
  }
  const bodyText = body ?? "";
  if (typeof bodyText !== "string" || bodyText.length > limits.max_body) {
    return refused(`text must be at most ${limits.max_body} characters`);
  }
  const bodyB64 = toBase64(bodyText);
  if (bodyB64.length > limits.max_dispatch_body_b64) {
    return refused(TEXT_TOO_LONG);
  }
  return accepted(titleText, bodyB64);
}
