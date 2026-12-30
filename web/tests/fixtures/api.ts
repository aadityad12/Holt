import { vi } from "vitest";

export interface ApiCall {
  method: string;
  path: string;
  /** The parsed JSON body; undefined without one. */
  body: unknown;
  contentType: string | undefined;
}

type Answer = (call: ApiCall) => Response | Promise<Response>;

/** Stubs `fetch` with an answer for each `METHOD /path`. Anything else is a 404. */
export function stubApi(answers: Record<string, Answer | object>) {
  const calls: ApiCall[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const call: ApiCall = {
      method: init.method ?? "GET",
      path,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      contentType: (init.headers as Record<string, string> | undefined)?.["Content-Type"],
    };
    calls.push(call);
    const answer = answers[`${call.method} ${path}`];
    if (answer === undefined) return Response.json({ error: "not_found" }, { status: 404 });
    return typeof answer === "function" ? answer(call) : Response.json(answer);
  });
  return {
    answers,
    calls,
    of: (method: string, path: string) =>
      calls.filter((call) => call.method === method && call.path === path),
  };
}
