// @vitest-environment jsdom
import type { ContextNote, ProjectDto } from "@holt/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewChatPage } from "../src/components/NewChatPage.js";
import { ContextPage } from "../src/context/ContextPage.js";
import { ProjectNotes } from "../src/context/ProjectNotes.js";
import { NotesProject, OwnMessageActions } from "../src/context/SaveToNotes.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const project = (id: string, name: string, repo: string | null): ProjectDto => ({
  id: `project-${id}`,
  name,
  repo,
  dir: `/srv/holt-projects/${id}`,
  created_at: "2027-01-01T00:00:00Z",
});
const tiles = project("0000000a", "Tilecraft", "lumenfield/tilecraft");
const kitchen = project("0000000b", "Kitchen", null);
const TILES = `project/${tiles.id}` as const;

/** Holt's notes, kept as the server keeps them, and every request. */
function serve(...saved: [ContextNote["scope"], string][]) {
  const notes = new Map(saved.map(([scope, text]) => [scope, { scope, text, rev: 1 }]));
  const sent: { method: string; url: string; body: unknown }[] = [];
  const state = { broken: false };
  const json = (body: unknown, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      sent.push({ method, url: String(url), body });
      if (state.broken) return Promise.reject(new TypeError("offline"));
      if (url === "/api/projects") return json({ projects: [tiles, kitchen] });
      if (url === "/api/sessions") return json({ error: "no room" }, 503);
      if (url !== "/api/context") return new Promise<Response>(() => {});
      if (method === "GET") return json({ notes: [...notes.values()] });
      const { scope, text, rev } = body as ContextNote;
      const there = notes.get(scope) ?? { scope, text: "", rev: 0 };
      if (there.rev !== rev)
        return json({ error: "This note was changed somewhere else.", note: there }, 409);
      const note = { scope, text: text.trim(), rev: rev + 1 };
      notes.set(scope, note);
      return json({ note });
    }),
  );
  return {
    notes,
    sent,
    state,
    puts: () => sent.filter(({ method }) => method === "PUT"),
    text: (scope: ContextNote["scope"]) => notes.get(scope)?.text,
  };
}

const page = (applier = true) =>
  render(
    <MemoryRouter>
      <ContextPage applier={applier} onUnauthorized={() => {}} />
    </MemoryRouter>,
  );
const field = (name: string) => screen.findByRole<HTMLTextAreaElement>("textbox", { name });
const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("the Context page", () => {
  it("shows each note, who gets it, and an example where there is none", async () => {
    serve(["work", "Be brief."], [TILES, "Keys are z/x/y."]);
    page();
    expect((await field("About me")).placeholder).toMatch(/^For example: /);
    expect(screen.getByText("Chats outside repositories")).toBeTruthy();
    expect((await field("How I work")).value).toBe("Be brief.");
    expect(screen.getByText("Every chat")).toBeTruthy();
    expect((await field("Tilecraft")).value).toBe("Keys are z/x/y.");
    expect(screen.queryByRole("textbox", { name: "Kitchen" })).toBeNull();
    expect(screen.getByText("Your job application details stay in Applier.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("does not speak of Applier where it is off", async () => {
    serve();
    page(false);
    await field("About me");
    expect(screen.queryByText(/Applier/)).toBeNull();
  });

  it("has Save and Cancel only while a note is changed", async () => {
    const holt = serve(["work", "Be brief."]);
    page();
    const work = await field("How I work");
    type(work, "Be long.");
    press("Cancel");
    expect(work.value).toBe("Be brief.");
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    type(work, "Show the tests.");
    press("Save");
    await waitFor(() => expect(screen.queryByRole("button", { name: /Sav/ })).toBeNull());
    expect(work.value).toBe("Show the tests.");
    expect(holt.puts().map(({ body }) => body)).toEqual([
      { scope: "work", text: "Show the tests.", rev: 1 },
    ]);
  });

  it("asks before a link leaves a note that is not saved", async () => {
    serve([TILES, "Keys are z/x/y."]);
    const asks = vi.fn(() => false);
    vi.stubGlobal("confirm", asks);
    page();
    const link = await screen.findByRole("link", { name: "Tilecraft" });
    type(await field("Tilecraft"), "Keys are x/y/z.");
    expect(fireEvent.click(link)).toBe(false);
    expect(asks).toHaveBeenCalledOnce();
    expect((await field("Tilecraft")).value).toBe("Keys are x/y/z.");
    press("Cancel");
    fireEvent.click(link);
    expect(asks).toHaveBeenCalledOnce();
  });

  it("keeps what was typed when the note changed elsewhere, and shows what is there", async () => {
    const holt = serve(["work", "Old."]);
    page();
    const work = await field("How I work");
    holt.notes.set("work", { scope: "work", text: "From the phone.", rev: 2 });
    type(work, "Mine.");
    press("Save");
    expect((await screen.findByRole("alert")).textContent).toMatch(/changed somewhere else/);
    expect(work.value).toBe("Mine.");
    expect(screen.getByText("From the phone.")).toBeTruthy();
    expect(holt.text("work")).toBe("From the phone.");
    press("Save");
    await waitFor(() => expect(holt.text("work")).toBe("Mine."));
  });

  it("takes over what is there when a clash is given up", async () => {
    const holt = serve(["work", "Old."]);
    page();
    const work = await field("How I work");
    holt.notes.set("work", { scope: "work", text: "From the phone.", rev: 2 });
    type(work, "Mine.");
    press("Save");
    await screen.findByRole("alert");
    press("Cancel");
    expect(work.value).toBe("From the phone.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps what was typed when Holt cannot be reached", async () => {
    const holt = serve();
    page();
    const about = await field("About me");
    type(about, "I teach.");
    holt.state.broken = true;
    press("Save");
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(about.value).toBe("I teach.");
    holt.state.broken = false;
    press("Save");
    await waitFor(() => expect(holt.text("about")).toBe("I teach."));
  });

  it("says what room is left only when it runs short, in bytes, and saves nothing too long", async () => {
    serve();
    page();
    const about = await field("About me");
    type(about, "a".repeat(700));
    expect(screen.queryByText(/characters/)).toBeNull();
    type(about, "é".repeat(450));
    expect(screen.getByText("About 100 characters left")).toBeTruthy();
    type(about, "é".repeat(501));
    expect(screen.getByText("Too long: take out about 2 characters")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
  });

  it("adds notes for a project that has none", async () => {
    const holt = serve();
    page();
    const add = await screen.findByRole("combobox", { name: "Add notes for a project" });
    fireEvent.change(add, { target: { value: kitchen.id } });
    const notes = await field("Kitchen");
    expect(document.activeElement).toBe(notes);
    expect(within(add).queryByText("Kitchen")).toBeNull();
    type(notes, "Metric only.");
    press("Save");
    await waitFor(() => expect(holt.text(`project/${kitchen.id}`)).toBe("Metric only."));
  });

  it("offers another try when the notes cannot be loaded", async () => {
    const holt = serve(["work", "Be brief."]);
    holt.state.broken = true;
    page();
    const again = await screen.findAllByRole("button", { name: /again/i });
    expect(screen.queryByRole("textbox")).toBeNull();
    holt.state.broken = false;
    fireEvent.click(again[0]!);
    expect((await field("How I work")).value).toBe("Be brief.");
  });
});

it("shows a project's own notes on its page", async () => {
  const holt = serve([TILES, "Keys are z/x/y."], ["work", "Be brief."]);
  render(<ProjectNotes projectId={tiles.id} onUnauthorized={() => {}} />);
  const notes = await field("Notes");
  expect(notes.value).toBe("Keys are z/x/y.");
  type(notes, "");
  press("Save");
  await waitFor(() => expect(holt.text(TILES)).toBe(""));
  expect(holt.text("work")).toBe("Be brief.");
});

describe("a new chat", () => {
  const catalog = {
    providers: [
      {
        provider: "claude",
        label: "Claude",
        models: [{ id: "default", display_name: "Default", supported_efforts: [] }],
        default_model: "default",
        default_effort: null,
        source: "default" as const,
      },
    ],
    last_choice: null,
  };
  const open = (path = "/new") =>
    render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route
            path="/new"
            element={
              <NewChatPage
                catalog={catalog}
                onPreference={() => {}}
                onStarted={() => Promise.resolve()}
                onUnauthorized={() => {}}
              />
            }
          />
          <Route path="/context" element={<p>The notes</p>} />
        </Routes>
      </MemoryRouter>,
    );
  const starts = (holt: ReturnType<typeof serve>) =>
    holt.sent.filter(({ url, method }) => url === "/api/sessions" && method === "POST");
  const uses = () => document.querySelector(".uses-notes")?.textContent;

  it("says nothing when no note goes with it", async () => {
    const holt = serve([TILES, "Keys are z/x/y."]);
    open();
    await waitFor(() => expect(holt.sent.some(({ url }) => url === "/api/context")).toBe(true));
    await act(() => Promise.resolve());
    expect(uses()).toBeUndefined();
  });

  it("names the notes that go with it, by project", async () => {
    serve(["about", "I teach."], ["work", "Be brief."], [TILES, "Keys are z/x/y."]);
    open();
    await waitFor(() => expect(uses()).toMatch(/^Uses your notes: About me, How I work/));
    const choose = screen.getByRole("combobox", { name: "Project" });
    await within(choose).findByText("Tilecraft");
    fireEvent.change(choose, { target: { value: tiles.id } });
    // About me never goes into a repository.
    expect(uses()).toMatch(/^Uses your notes: How I work, Tilecraft/);
    fireEvent.change(choose, { target: { value: kitchen.id } });
    expect(uses()).toMatch(/^Uses your notes: About me, How I workLeave/);
    fireEvent.click(screen.getByRole("link", { name: "About me, How I work" }));
    expect(screen.getByText("The notes")).toBeTruthy();
  });

  it("sends them unless they are left out", async () => {
    const holt = serve(["work", "Be brief."]);
    open();
    await waitFor(() => expect(uses()).toBeDefined());
    type(screen.getByRole("textbox", { name: "Message" }), "Hello");
    press("Send");
    await waitFor(() => expect(starts(holt)).toHaveLength(1));
    expect(starts(holt)[0]!.body).not.toHaveProperty("use_notes");
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Leave out" }).disabled).toBe(
        false,
      ),
    );
    press("Leave out");
    expect(uses()).toBe("Without your notesUse them");
    press("Send");
    await waitFor(() => expect(starts(holt)).toHaveLength(2));
    const [first, second] = starts(holt).map(({ body }) => body as Record<string, unknown>);
    expect(second!["use_notes"]).toBe(false);
    // Another wish is another request, never the answer to the first.
    expect(second!["request_id"]).not.toBe(first!["request_id"]);
  });
});

describe("Save to project notes", () => {
  const message = (inProject = true) =>
    render(
      <NotesProject value={inProject ? { id: tiles.id, name: tiles.name, repo: tiles.repo } : null}>
        <OwnMessageActions text={"No, in UTC.\n"}>
          <button type="button">Copy</button>
        </OwnMessageActions>
      </NotesProject>,
    );
  const save = () => screen.getByRole<HTMLButtonElement>("button", { name: "Save" });

  it("is there only in a chat of a project", () => {
    serve();
    message(false);
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save to project notes" })).toBeNull();
  });

  it("puts the shortened text behind the notes that are there, and takes it back", async () => {
    const holt = serve([TILES, "Keys are z/x/y."]);
    message();
    press("Save to project notes");
    const box = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(document.activeElement).toBe(box);
    expect(box.value).toContain("No, in UTC.");
    type(box, "Times are in UTC.");
    await waitFor(() => expect(save().disabled).toBe(false));
    press("Save");
    expect((await screen.findByRole("status")).textContent).toMatch(/Saved to the notes of Tile/);
    expect(holt.text(TILES)).toBe("Keys are z/x/y.\n\nTimes are in UTC.");
    press("Undo");
    await waitFor(() => expect(holt.text(TILES)).toBe("Keys are z/x/y."));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(screen.getByRole("button", { name: "Save to project notes" })).toBeTruthy();
  });

  it("adds to what came meanwhile, never over it", async () => {
    const holt = serve([TILES, "Old."]);
    message();
    press("Save to project notes");
    await waitFor(() => expect(save().disabled).toBe(false));
    holt.notes.set(TILES, { scope: TILES, text: "From the phone.", rev: 2 });
    press("Save");
    expect((await screen.findByRole("alert")).textContent).toMatch(/Try again/);
    press("Save");
    await screen.findByRole("status");
    expect(holt.text(TILES)).toBe("From the phone.\n\nNo, in UTC.");
  });

  it("does not undo what was written since", async () => {
    const holt = serve();
    message();
    press("Save to project notes");
    await waitFor(() => expect(save().disabled).toBe(false));
    press("Save");
    await screen.findByRole("status");
    holt.notes.set(TILES, { scope: TILES, text: "Newer.", rev: 7 });
    press("Undo");
    expect((await screen.findByRole("alert")).textContent).toMatch(/Edit it on Context/);
    expect(holt.text(TILES)).toBe("Newer.");
  });

  it("saves nothing that does not fit beside the notes that are there", async () => {
    serve([TILES, "x".repeat(3990)]);
    message();
    press("Save to project notes");
    expect(await screen.findByText(/^Too long: take out about \d+ characters$/)).toBeTruthy();
    expect(save().disabled).toBe(true);
  });
});
