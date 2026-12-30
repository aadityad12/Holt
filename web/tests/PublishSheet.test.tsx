// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PublishSheet, safeGithubUrl, showHidden } from "../src/components/PublishSheet.js";

const ID = "holt-0123abcd";
const HEAD = "a".repeat(40);
const DISCLOSURE = "I used an assistant and read every line.";
const SCRIPT = "<script>alert(1)</script>";

type Json = Record<string, unknown>;

const preview = (over: Json = {}): Json => ({
  session_id: ID,
  key: "o/r#7",
  repo: "o/r",
  mode: "draft",
  branch: "fix/list",
  base_branch: "main",
  head: HEAD,
  clone_path: "/srv/agent/oss-contrib/o__r",
  ready: true,
  blockers: [],
  commits: ["abc1234 Guard the empty list"],
  authors: ["Aadi <aadi@example.com>"],
  diff_stat: " list.ts | 2 +-\n 1 file changed",
  diff: `diff --git a/list.ts b/list.ts\n+${SCRIPT}\n`,
  diff_truncated: false,
  title: "Guard the empty list",
  body: `Fixes the crash.\n\n${DISCLOSURE}`,
  base: "main",
  pr_facts: [],
  requires_attestation: false,
  disclosure: DISCLOSURE,
  disclosure_note: "Say that AI helped.",
  commands: ["python3 -I <oss-scout> check-text", "gh pr create --repo o/r"],
  ...over,
});

const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Server {
  preview: () => Response;
  check: (body: Json) => Response;
  publish: (body: Json) => Response;
  checks: Json[];
  publishes: Json[];
}

function serve(over: Partial<Server> = {}): Server {
  const server: Server = {
    preview: () => answer(200, preview()),
    check: () => answer(200, { ok: true, problems: [] }),
    publish: () =>
      answer(200, {
        ok: true,
        pr_url: "https://github.com/o/r/pull/9",
        branch: "fix/list",
        base: "main",
        key: "o/r#7",
      }),
    checks: [],
    publishes: [],
    ...over,
  };
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/publish/preview")) return Promise.resolve(server.preview());
    const body = JSON.parse(String(init?.body ?? "{}")) as Json;
    if (url === "/api/publish/check-text") {
      server.checks.push(body);
      return Promise.resolve(server.check(body));
    }
    if (url === "/api/publish") {
      server.publishes.push(body);
      return Promise.resolve(server.publish(body));
    }
    return new Promise<Response>(() => undefined);
  });
  return server;
}

const props = () => ({ sessionId: ID, onClose: vi.fn(), onUnauthorized: vi.fn() });
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const settle = () => act(() => vi.advanceTimersByTimeAsync(400));

async function open(
  over: Partial<ReturnType<typeof props>> & {
    onState?: (s: string) => void;
    onPublished?: () => void;
  } = {},
) {
  const p = { ...props(), ...over };
  render(<PublishSheet {...p} />);
  await screen.findByRole("heading", { name: "Branch" });
  await settle();
  return p;
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("publish sheet: what will be sent", () => {
  it("shows the branch, commits, authors, stat and diff, and reports it is ready", async () => {
    serve();
    const onState = vi.fn();
    await open({ onState });
    expect(screen.getByText("fix/list")).toBeTruthy();
    expect(screen.getByLabelText("Commits").textContent).toContain("Guard the empty list");
    expect(screen.getByText(/aadi@example.com/)).toBeTruthy();
    expect(screen.getByLabelText("Diff stat").textContent).toContain("1 file changed");
    expect(screen.getByRole("status", { name: "" }).textContent).toBeTruthy();
    expect(onState).toHaveBeenCalledWith("ready");
  });

  it("renders <script> in the diff, commits and blockers as text, never as HTML", async () => {
    serve({
      preview: () =>
        answer(
          200,
          preview({
            ready: false,
            blockers: [`Bad ${SCRIPT}`],
            commits: [`abc ${SCRIPT}`],
          }),
        ),
    });
    const { container } = render(<PublishSheet {...props()} />);
    await screen.findByRole("heading", { name: "Branch" });
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByLabelText("Full diff").textContent).toContain(`+${SCRIPT}`);
    expect(screen.getByLabelText("Commits").textContent).toContain(SCRIPT);
    expect(container.textContent).toContain(`Bad ${SCRIPT}`);
  });

  it("writes out characters that hide, such as a right-to-left override", () => {
    expect(showHidden("a‮b​c")).toBe("a<U+202E>b<U+200B>c");
    expect(showHidden("plain\ntext\ttabs")).toBe("plain\ntext\ttabs");
  });

  it("marks added, removed and header lines of the diff, and writes out what hides in them", async () => {
    const diff =
      "diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1 +1 @@\n---gone\n+new\u202e";
    serve({ preview: () => answer(200, preview({ diff })) });
    await open();
    const block = screen.getByLabelText("Full diff");
    const lines = (kind: string) =>
      [...block.querySelectorAll(`.chat-diff-${kind}`)].map((line) => line.textContent?.trim());
    expect(lines("add")).toEqual([`+${showHidden("new\u202e")}`]);
    expect(lines("del")).toEqual(["---gone"]);
    expect(lines("head")).toEqual(["diff --git a/q.sql b/q.sql", "--- a/q.sql", "+++ b/q.sql"]);
    expect(block.textContent).not.toContain("\u202e");
  });

  it("says when the diff was cut", async () => {
    serve({ preview: () => answer(200, preview({ diff_truncated: true })) });
    await open();
    expect(screen.getByText(/was cut/)).toBeTruthy();
  });

  it("needs a tick that the cut diff was reviewed before it can go on", async () => {
    const server = serve({ preview: () => answer(200, preview({ diff_truncated: true })) });
    await open();
    expect(button("Review and publish").disabled).toBe(true);
    expect(screen.getByTestId("publish-reasons").textContent).toContain("reviewed the full change");
    fireEvent.click(
      screen.getByLabelText(
        "I understand the diff preview is truncated and have reviewed the full change",
      ),
    );
    expect(button("Review and publish").disabled).toBe(false);
    fireEvent.click(button("Review and publish"));
    fireEvent.click(button("Publish now"));
    await screen.findByText("The pull request is open.");
    expect(server.publishes).toHaveLength(1);
  });

  it("asks for no tick when the diff was not cut", async () => {
    serve();
    await open();
    expect(screen.queryByLabelText(/the diff preview is truncated/)).toBeNull();
    expect(button("Review and publish").disabled).toBe(false);
  });

  it("writes out hidden characters in the facts too", async () => {
    serve({
      preview: () => answer(200, preview({ pr_facts: ["Read this\u202Efirst"] })),
    });
    await open();
    expect(screen.getByText("Read this<U+202E>first")).toBeTruthy();
  });

  it("lists what blocks publishing, reports it and cannot go on", async () => {
    serve({
      preview: () =>
        answer(200, preview({ ready: false, blockers: ["The clone has uncommitted changes."] })),
    });
    const onState = vi.fn();
    await open({ onState });
    expect(screen.getByText("The clone has uncommitted changes.")).toBeTruthy();
    expect(button("Review and publish").disabled).toBe(true);
    expect(onState).toHaveBeenCalledWith("blocked");
  });

  it("says why the clone could not be read, and ends on a 401", async () => {
    serve({ preview: () => answer(502, { ok: false, reason: "the clone could not be read" }) });
    render(<PublishSheet {...props()} />);
    expect((await screen.findByRole("alert")).textContent).toBe("the clone could not be read");
    cleanup();
    serve({ preview: () => answer(401, { error: "unauthorized" }) });
    const p = props();
    render(<PublishSheet {...p} />);
    await waitFor(() => expect(p.onUnauthorized).toHaveBeenCalled());
  });
});

describe("publish sheet: the text", () => {
  it("prefills a draft and checks it as the owner types", async () => {
    const server = serve();
    await open();
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Guard the empty list");
    expect((screen.getByLabelText("Text") as HTMLTextAreaElement).value).toContain(DISCLOSURE);
    expect(server.checks.at(-1)).toEqual({
      session_id: ID,
      title: "Guard the empty list",
      body: `Fixes the crash.\n\n${DISCLOSURE}`,
    });
    expect(screen.getByText("The text check passed.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "A better title" } });
    await settle();
    expect(server.checks.at(-1)?.["title"]).toBe("A better title");
  });

  const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;

  it("keeps the owner's words when it is closed, until the agent writes others or they are sent", async () => {
    const server = serve();
    await open();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "My title" } });
    fireEvent.change(screen.getByLabelText("Text"), { target: { value: `Mine. ${DISCLOSURE}` } });
    cleanup();
    await open();
    expect([value("Title"), value("Text")]).toEqual(["My title", `Mine. ${DISCLOSURE}`]);

    server.preview = () => answer(200, preview({ title: "The agent's second title" }));
    cleanup();
    await open();
    expect(value("Title")).toBe("The agent's second title");

    server.preview = () => answer(200, preview());
    cleanup();
    await open();
    expect(value("Title")).toBe("My title");
    fireEvent.click(button("Review and publish"));
    fireEvent.click(button("Publish now"));
    await screen.findByText("The pull request is open.");
    cleanup();
    await open();
    expect(value("Title")).toBe("Guard the empty list");
  });

  it("starts from the agent's text when what was kept cannot be read", async () => {
    sessionStorage.setItem(`holt:publish-draft:${ID}`, '{"title":7}');
    serve();
    await open();
    expect(value("Title")).toBe("Guard the empty list");
  });

  it("shows what the check found and blocks publishing", async () => {
    serve({ check: () => answer(200, { ok: false, problems: ["the text has a robot emoji"] }) });
    await open();
    expect(screen.getByText("the text has a robot emoji")).toBeTruthy();
    expect(button("Review and publish").disabled).toBe(true);
    expect(screen.getByTestId("publish-reasons").textContent).toContain("text check");
  });

  it("blocks publishing when the disclosure sentence is taken out, and puts it back", async () => {
    serve();
    await open();
    expect(within(screen.getByTestId("disclosure")).getByText(DISCLOSURE)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Text"), { target: { value: "Fixes the crash." } });
    await settle();
    expect(screen.getByText("The sentence is missing from the text.")).toBeTruthy();
    expect(button("Review and publish").disabled).toBe(true);
    fireEvent.click(button("Add the sentence"));
    await settle();
    expect((screen.getByLabelText("Text") as HTMLTextAreaElement).value).toContain(DISCLOSURE);
    expect(button("Review and publish").disabled).toBe(false);
  });

  it("counts characters only when the title is almost too long", async () => {
    serve();
    await open();
    expect(screen.queryByText(/ of 256/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "x".repeat(250) } });
    await settle();
    expect(screen.getByText(/250 of 256/)).toBeTruthy();
  });

  it("shows the project's rule on AI help, but not when it only repeats the sentence", async () => {
    serve();
    await open();
    expect(screen.getByText("Policy note: Say that AI helped.")).toBeTruthy();
    cleanup();
    serve({ preview: () => answer(200, preview({ disclosure_note: DISCLOSURE })) });
    await open();
    expect(screen.queryByText(/^Policy note/)).toBeNull();
  });

  it("starts empty for the owner's own text, shows the facts and needs the attestation", async () => {
    const server = serve({
      preview: () =>
        answer(
          200,
          preview({
            mode: "own",
            title: "",
            body: "",
            disclosure: null,
            requires_attestation: true,
            pr_facts: ["The maintainers want a test"],
          }),
        ),
    });
    await open();
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("The maintainers want a test")).toBeTruthy();
    expect(server.checks).toEqual([]);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Mine" } });
    fireEvent.change(screen.getByLabelText("Text"), { target: { value: "My words." } });
    await settle();
    expect(button("Review and publish").disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("I wrote this text myself"));
    expect(button("Review and publish").disabled).toBe(false);
    fireEvent.click(button("Review and publish"));
    fireEvent.click(button("Publish now"));
    await screen.findByText("The pull request is open.");
    expect(server.publishes).toEqual([
      { session_id: ID, title: "Mine", body: "My words.", head: HEAD, attested: true },
    ]);
  });
});

describe("publish sheet: publishing", () => {
  it("shows the exact commands first, then sends the reviewed commit and links the PR", async () => {
    const server = serve();
    await open();
    expect(server.publishes).toEqual([]);
    fireEvent.click(button("Review and publish"));
    const confirm = screen.getByRole("region", { name: "Confirm publishing" });
    expect(within(confirm).getByLabelText("Commands").textContent).toContain(
      "gh pr create --repo o/r",
    );
    expect(server.publishes).toEqual([]);
    fireEvent.click(button("Publish now"));
    await screen.findByText("The pull request is open.");
    expect(server.publishes).toEqual([
      {
        session_id: ID,
        title: "Guard the empty list",
        body: `Fixes the crash.\n\n${DISCLOSURE}`,
        head: HEAD,
      },
    ]);
    const link = screen.getByRole("link", { name: "https://github.com/o/r/pull/9" });
    expect(link.getAttribute("href")).toBe("https://github.com/o/r/pull/9");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("target")).toBe("_blank");
  });

  it("locks the text, the ticks and the sentence button once the commands are shown", async () => {
    const server = serve({ preview: () => answer(200, preview({ diff_truncated: true })) });
    await open();
    fireEvent.click(screen.getByLabelText(/the diff preview is truncated/));
    fireEvent.change(screen.getByLabelText("Text"), { target: { value: "Fixes the crash." } });
    await settle();
    fireEvent.click(button("Add the sentence"));
    await settle();
    fireEvent.click(button("Review and publish"));
    expect((screen.getByLabelText("Title") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Text") as HTMLTextAreaElement).disabled).toBe(true);
    expect(
      (screen.getByLabelText(/the diff preview is truncated/) as HTMLInputElement).disabled,
    ).toBe(true);
    fireEvent.click(button("Publish now"));
    await screen.findByText("The pull request is open.");
    expect(server.publishes[0]?.["title"]).toBe("Guard the empty list");
    expect(server.publishes[0]?.["body"]).toBe(`Fixes the crash.\n\n${DISCLOSURE}`);
  });

  it("unlocks the text again on Back, and checks it again", async () => {
    const server = serve();
    await open();
    fireEvent.click(button("Review and publish"));
    expect((screen.getByLabelText("Text") as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(button("Back"));
    expect((screen.getByLabelText("Text") as HTMLTextAreaElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Edited" } });
    await settle();
    expect(server.checks.at(-1)?.["title"]).toBe("Edited");
  });

  it("goes back from the confirmation without sending", async () => {
    const server = serve();
    await open();
    fireEvent.click(button("Review and publish"));
    fireEvent.click(button("Back"));
    expect(server.publishes).toEqual([]);
    expect(button("Review and publish")).toBeTruthy();
  });

  it("shows a failure, with the problems, and offers to try again", async () => {
    const server = serve({
      publish: () =>
        answer(502, { ok: false, reason: "The push was refused.", problems: ["no fork yet"] }),
    });
    await open();
    fireEvent.click(button("Review and publish"));
    fireEvent.click(button("Publish now"));
    expect(await screen.findByText("The push was refused.")).toBeTruthy();
    expect(screen.getByText("no fork yet")).toBeTruthy();
    expect(screen.queryByText("The pull request is open.")).toBeNull();
    server.publish = () =>
      answer(200, {
        ok: true,
        pr_url: "https://github.com/o/r/pull/9",
        branch: "fix/list",
        base: "main",
        key: "o/r#7",
      });
    fireEvent.click(button("Try again"));
    await screen.findByText("The pull request is open.");
    expect(server.publishes).toHaveLength(2);
  });

  it("sends the owner to pair again when the sign-in is too old", async () => {
    serve({
      publish: () =>
        answer(403, {
          ok: false,
          reason: "This sign-in is older than 12 hours. Pair this browser again.",
        }),
    });
    await open();
    fireEvent.click(button("Review and publish"));
    fireEvent.click(button("Publish now"));
    await screen.findByText(/older than 12 hours/);
    expect(screen.getByRole("link", { name: "pair this browser again" }).getAttribute("href")).toBe(
      "/pair",
    );
  });

  it("does not link an address that is not on github.com", () => {
    expect(safeGithubUrl("https://github.com/o/r/pull/9")).toBe("https://github.com/o/r/pull/9");
    for (const bad of [
      "http://github.com/o/r/pull/9",
      "https://evil.example/o/r/pull/9",
      "https://github.com.evil.example/x",
      "https://user:pw@github.com/o/r",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(safeGithubUrl(bad)).toBeUndefined();
    }
  });
});

describe("publish sheet: an open pull request", () => {
  const pull = { number: 9, url: "https://github.com/o/r/pull/9", title: `Guard ${SCRIPT}` };
  const open9 = { title: "", body: "", disclosure: null, disclosure_note: null, pull };

  it("asks for no text and pushes the commits only", async () => {
    const server = serve({ preview: () => answer(200, preview(open9)) });
    await open();
    expect(screen.getByRole("heading", { name: "Push to pull request #9" })).toBeTruthy();
    expect(screen.getByText(`Guard ${SCRIPT}`)).toBeTruthy();
    expect(screen.queryByLabelText("Title")).toBeNull();
    expect(screen.queryByLabelText("Text")).toBeNull();
    expect(server.checks).toEqual([]);

    fireEvent.click(button("Review and push"));
    expect(server.publishes).toEqual([]);
    fireEvent.click(button("Push now"));
    expect(await screen.findByText("The commits are on the pull request.")).toBeTruthy();
    expect(server.publishes).toEqual([{ session_id: ID, title: "", body: "", head: HEAD }]);
  });

  it("does not push a clone that is not ready", async () => {
    serve({ preview: () => answer(200, preview({ ...open9, ready: false, blockers: ["No."] })) });
    await open();
    expect(button("Review and push").disabled).toBe(true);
  });

  it("ignores stale sessionStorage drafts when a pull request is already open", async () => {
    sessionStorage.setItem(
      `holt:publish:${ID}`,
      JSON.stringify({ written: { title: "", body: "" }, title: "Old draft", body: "Old body" }),
    );
    const onPublished = vi.fn();
    const server = serve({ preview: () => answer(200, preview(open9)) });
    await open({ onPublished });
    expect(server.checks).toEqual([]);
    fireEvent.click(button("Review and push"));
    fireEvent.click(button("Push now"));
    expect(await screen.findByText("The commits are on the pull request.")).toBeTruthy();
    expect(server.publishes).toEqual([{ session_id: ID, title: "", body: "", head: HEAD }]);
    expect(onPublished).toHaveBeenCalledOnce();
  });

  it("offers Reload preview after a 409 stale-head conflict and submits the refreshed head", async () => {
    const newHead = "b".repeat(40);
    let previewCalls = 0;
    let publishCalls = 0;
    const server = serve({
      preview: () => {
        previewCalls += 1;
        return answer(200, preview({ ...open9, head: previewCalls === 1 ? HEAD : newHead }));
      },
      publish: () => {
        publishCalls += 1;
        if (publishCalls === 1) {
          return answer(409, { error: "The branch moved since you reviewed it." });
        }
        return answer(200, {
          ok: true,
          pr_url: "https://github.com/o/r/pull/9",
          branch: "fix/list",
          base: "main",
          key: "o/r#7",
        });
      },
    });
    await open();
    fireEvent.click(button("Review and push"));
    fireEvent.click(button("Push now"));
    fireEvent.click(await screen.findByRole("button", { name: "Reload preview" }));
    await screen.findByRole("heading", { name: "Branch" });
    await settle();
    fireEvent.click(button("Review and push"));
    fireEvent.click(button("Push now"));
    expect(await screen.findByText("The commits are on the pull request.")).toBeTruthy();
    expect(server.publishes.map((p) => p.head)).toEqual([HEAD, newHead]);
  });
});
