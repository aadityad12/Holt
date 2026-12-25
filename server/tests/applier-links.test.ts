/** Job postings read from their links (#123). Every page and board here is made up. */
import { applierLinkResponseSchema, APPLIER_LINKS } from "@holt/shared";
import { describe, expect, it, vi } from "vitest";
import { fragmentText, readHtml } from "../src/applier/links/html.js";
import { boardOf, readPosting, type ReadPage } from "../src/applier/links/posting.js";
import { PublicFetchError } from "../src/public-fetch.js";
import { CHECK, DRAFT, fixture, POSTING, SCORE, SONNET } from "./applier-helpers.js";

const BODY =
  "You will look after the trees of the cloud orchard, prune what grows too fast and write down " +
  "what you find. We ask for experience with Python and a degree or the like. Apply with a short " +
  "letter about a tree you know well.";
const signal = new AbortController().signal;

/** A web with these pages; any other address does not answer. */
const pages = (site: Record<string, unknown>) =>
  vi.fn<ReadPage>(async (url) => {
    const found = site[url];
    if (found === undefined) throw new PublicFetchError("unreachable");
    if (found instanceof Error) throw found;
    if (typeof found === "string") return { url, type: "text/html", text: found };
    return { url, type: "application/json", text: JSON.stringify(found) };
  });
const PAGE = `<title>Pruner | Glass Orchard</title><nav>Home Jobs</nav><main><h1>Pruner</h1>
  <h2>Responsibilities</h2><ul><li><p>Prune trees.</p></li><li>Write notes.</li></ul>
  <h2>Requirements</h2><p>${BODY}</p><p>${BODY}</p></main><footer>Privacy</footer>`;

describe("the words of a page", () => {
  it("are its text, with paragraphs and lists, and without what surrounds them", () => {
    const { title, text } = readHtml(PAGE);
    expect(title).toBe("Pruner | Glass Orchard");
    expect(text).toBe(
      `Pruner\n\nResponsibilities\n\n- Prune trees.\n\n- Write notes.\n\nRequirements\n\n${BODY}\n\n${BODY}`,
    );
  });

  it("hold no script, style, comment, tag or hidden mark", () => {
    const { text } = readHtml(
      "<script>if (a < b) alert('</p>')</script><style>p { }</style><!-- <p>note</p> -->" +
        "<p onclick=\"a('>')\">One &lt;b&gt; two &amp; three&#8217;s &#x1F333;&#0;</p>" +
        "<template><p>later</p></template><svg><text>drawn</text></svg>a\u202eb\u200bc\u0007 1 < 2",
    );
    expect(text).toBe("One <b> two & three’s 🌳\n\nabc 1 < 2");
  });

  it("come out of a page that is cut off or badly nested", () => {
    expect(readHtml("<p>One<nav>x<nav>y</nav>z</nav>two</div></p><p").text).toBe("Onetwo");
    expect(readHtml("<p>One<script>never closed").text).toBe("One");
    expect(readHtml("<p>One<!-- never closed").text).toBe("One");
    expect(readHtml('<p title="never closed>One').text).toBe("");
    expect(readHtml("").text).toBe("");
  });

  it("take no longer for a page that is made to be slow", () => {
    const started = performance.now();
    for (const piece of [
      "<",
      "<a ",
      "<!--",
      '<a b="',
      "<nav>",
      "&amp",
      "\n- \n",
      "<script>",
      " ",
    ]) {
      readHtml(piece.repeat(Math.floor(3_000_000 / piece.length)));
    }
    expect(performance.now() - started).toBeLessThan(15_000);
  });

  it("are read from a board's HTML, also when it is escaped", () => {
    expect(fragmentText("&lt;p&gt;Salt &amp;amp; sun&lt;/p&gt;")).toBe("Salt & sun");
    expect(fragmentText("<p>Salt &amp; sun</p>")).toBe("Salt & sun");
  });
});

describe("a job board", () => {
  it.each([
    [
      "https://boards.greenhouse.io/glassorchard/jobs/4007",
      "https://boards-api.greenhouse.io/v1/boards/glassorchard/jobs/4007",
    ],
    [
      "https://job-boards.eu.greenhouse.io/glassorchard/jobs/4007?gh_src=x",
      "https://boards-api.greenhouse.io/v1/boards/glassorchard/jobs/4007",
    ],
    [
      "https://boards.greenhouse.io/embed/job_app?for=glassorchard&token=4007",
      "https://boards-api.greenhouse.io/v1/boards/glassorchard/jobs/4007",
    ],
    [
      "https://jobs.lever.co/glass-orchard/0a1b-2c/apply",
      "https://api.lever.co/v0/postings/glass-orchard/0a1b-2c",
    ],
    [
      "https://jobs.eu.lever.co/glass-orchard/0a1b-2c",
      "https://api.eu.lever.co/v0/postings/glass-orchard/0a1b-2c",
    ],
    [
      "https://jobs.ashbyhq.com/Glass%20Orchard/0a1b-2c/application",
      "https://api.ashbyhq.com/posting-api/job-board/Glass%20Orchard",
    ],
  ])("has %s at its public API", (link, api) => {
    expect(boardOf(new URL(link))?.api).toBe(api);
  });

  it.each([
    "https://boards.greenhouse.io/glassorchard",
    "https://boards.greenhouse.io/a/b/jobs/4007",
    "https://boards.greenhouse.io/embed/job_app?for=a/../b&token=4007",
    "https://boards.greenhouse.io.example/glassorchard/jobs/4007",
    "https://jobs.lever.co/glass-orchard",
    "https://jobs.lever.co.example/glass-orchard/0a1b",
    "https://jobs.ashbyhq.com/glass",
    "https://jobs.example/orchard/7",
  ])("is not at %s", (link) => {
    expect(boardOf(new URL(link))).toBeUndefined();
  });

  it("gives the posting of Greenhouse, Lever and Ashby as text", async () => {
    const read = pages({
      "https://boards-api.greenhouse.io/v1/boards/glassorchard/jobs/4007": {
        title: "Pruner",
        company_name: "Glass Orchard",
        location: { name: "Fernhollow" },
        content: `&lt;h2&gt;What you do&lt;/h2&gt;&lt;p&gt;${BODY}&lt;/p&gt;`,
      },
      "https://api.lever.co/v0/postings/glass-orchard/0a1b": {
        text: "Pruner",
        categories: { location: "Fernhollow" },
        descriptionPlain: BODY,
        lists: [{ text: "What we ask", content: "<li>Python</li><li>Care</li>" }],
        additionalPlain: "We answer everyone.",
      },
      "https://api.ashbyhq.com/posting-api/job-board/glass-orchard": {
        jobs: [
          { id: "other", title: "Other", descriptionPlain: BODY },
          { id: "0a1b", title: "Pruner", location: "Fernhollow", descriptionHtml: `<p>${BODY}` },
        ],
      },
    });
    const names = { ok: true, company: "Glass Orchard", role: "Pruner", location: "Fernhollow" };
    expect(
      await readPosting("https://boards.greenhouse.io/glassorchard/jobs/4007", read, signal),
    ).toEqual({
      ...names,
      from: "greenhouse",
      posting: `Pruner\nGlass Orchard · Fernhollow\n\nWhat you do\n\n${BODY}`,
    });
    expect(await readPosting("https://jobs.lever.co/glass-orchard/0a1b", read, signal)).toEqual({
      ...names,
      company: "Glass orchard",
      from: "lever",
      posting: `Pruner\nGlass orchard · Fernhollow\n\n${BODY}\n\nWhat we ask\n- Python\n- Care\n\nWe answer everyone.`,
    });
    expect(await readPosting("https://jobs.ashbyhq.com/glass-orchard/0a1b", read, signal)).toEqual({
      ...names,
      company: "Glass orchard",
      from: "ashby",
      posting: `Pruner\nGlass orchard · Fernhollow\n\n${BODY}`,
    });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("that does not answer leaves the page itself to try", async () => {
    const link = "https://boards.greenhouse.io/glassorchard/jobs/4007";
    const read = pages({ [link]: PAGE });
    expect(await readPosting(link, read, signal)).toMatchObject({ ok: true, from: "page" });
    // An answer that is not a job, such as one with other fields, is no answer.
    const odd = pages({
      "https://boards-api.greenhouse.io/v1/boards/glassorchard/jobs/4007": { content: { a: 1 } },
    });
    expect(await readPosting(link, odd, signal)).toEqual({ ok: false, problem: "unreachable" });
  });
});

describe("a company's page", () => {
  const LINK = "https://glass.example/jobs/7";
  const readOne = (found: unknown) => readPosting(LINK, pages({ [LINK]: found }), signal);

  it("gives what it says for search engines, when it does", async () => {
    const job = {
      "@type": "JobPosting",
      title: "Pruner",
      hiringOrganization: { "@type": "Organization", name: "Glass Orchard" },
      jobLocation: [{ address: { addressLocality: "Fernhollow", addressCountry: "US" } }],
      description: `<p>${BODY}</p>`,
    };
    for (const data of [job, [{ "@type": "WebSite" }, job], { "@graph": [job] }]) {
      expect(
        await readOne(
          `<script type="application/ld+json">{broken</script>
           <script type="application/ld+json">${JSON.stringify(data)}</script><p>Accept cookies?`,
        ),
      ).toEqual({
        ok: true,
        from: "page",
        company: "Glass Orchard",
        role: "Pruner",
        location: "Fernhollow, US",
        posting: `Pruner\nGlass Orchard · Fernhollow, US\n\n${BODY}`,
      });
    }
  });

  it("gives its own words otherwise, and leaves the names for later", async () => {
    const found = await readOne(PAGE);
    expect(found).toMatchObject({ ok: true, company: "", role: "", location: "" });
    expect(found.ok && found.posting).toMatch(/^Pruner \| Glass Orchard\n\nPruner\n\nResponsib/);
  });

  it.each([
    ["is an empty shell", "<title>Jobs</title><div id=root></div>", "no_text"],
    ["asks to sign in", `<p>Sign in to go on.</p><p>${"Cookies. ".repeat(100)}</p>`, "no_text"],
    ["is data", { jobs: [] }, "no_text"],
    ["has more than a posting can", `<p>${`${BODY} `.repeat(300)}</p>`, "too_large"],
    ["is too large", new PublicFetchError("too_large"), "too_large"],
    ["is not public", new PublicFetchError("refused"), "refused"],
    ["does not answer", new PublicFetchError("unreachable"), "unreachable"],
    ["breaks Holt's reader", new Error("surprise"), "unreachable"],
  ])("that %s gives no text", async (_, found, problem) => {
    expect(await readOne(found)).toEqual({ ok: false, problem });
  });

  it("is only ever asked for over https", async () => {
    const read = pages({ [LINK]: PAGE });
    expect(await readPosting("http://glass.example/jobs/7", read, signal)).toMatchObject({
      ok: true,
    });
    expect(read.mock.calls.map(([url]) => url)).toEqual([LINK]);
  });

  it("is not opened on a site for members, and not taken from one", async () => {
    const read = vi.fn<ReadPage>(async () => ({
      url: "https://www.linkedin.com/authwall",
      type: "text/html",
      text: PAGE,
    }));
    for (const link of [
      "https://www.linkedin.com/jobs/view/1",
      "https://lnkd.in/x",
      "https://app.joinhandshake.com/jobs/1",
    ]) {
      expect(await readPosting(link, read, signal)).toEqual({ ok: false, problem: "sign_in" });
    }
    expect(read).not.toHaveBeenCalled();
    expect(await readPosting(LINK, read, signal)).toEqual({ ok: false, problem: "sign_in" });
  });
});

describe("adding a role from its link", () => {
  const LINK = "https://glass.example/jobs/7";
  const DATE = "2026-12-24";
  async function holt(site: Record<string, unknown> = { [LINK]: PAGE }) {
    const box = await fixture();
    box.app.publicFetch.mockImplementation(pages(site));
    const send = (link: string, over: Record<string, unknown> = {}) =>
      box.inject("POST", "/links", { link, date: DATE, ...over });
    return { ...box, send };
  }

  it("keeps the posting as text, and logs neither the link nor the text", async () => {
    const { send, get, app, prepare, runAll } = await holt();
    const response = await send(LINK);
    expect(response.statusCode).toBe(201);
    const { application, problem } = applierLinkResponseSchema.parse(response.json());
    expect(problem).toBeNull();
    expect(application).toMatchObject({
      link: LINK,
      date: DATE,
      status: "queued",
      needs_posting: false,
    });
    expect(application.posting).toContain(BODY);
    const log = app.audit().filter(({ action }) => action.startsWith("applier."));
    expect(log.map(({ action, result }) => [action, result]).slice(-2)).toEqual([
      ["applier.link.read", "ok"],
      ["applier.application.create", "ok"],
    ]);
    expect(app.logs() + JSON.stringify(log)).not.toMatch(/glass\.example|cloud orchard/);

    // Later work reads the saved text: the page may be gone.
    app.publicFetch.mockClear();
    expect((await prepare(application.id)).statusCode).toBe(202);
    await runAll(application.id, 0, [CHECK, SCORE, DRAFT]);
    expect((await get(application.id)).posting).toBe(application.posting);
    expect(app.publicFetch).not.toHaveBeenCalled();
  });

  it("adds a link it cannot read as a role that needs its posting", async () => {
    const { send, get, index, app, inject, prepare, patch } = await holt({});
    const { application, problem } = applierLinkResponseSchema.parse((await send(LINK)).json());
    expect(problem).toBe("unreachable");
    expect(application).toMatchObject({ link: LINK, posting: "", needs_posting: true });
    expect((await index()).applications[0]).toMatchObject({ needs_posting: true });

    // Nothing can be asked of a model before there is a posting.
    const { id } = application;
    expect((await prepare(id)).json()).toEqual({ error: "needs_posting" });
    const ask = { choice: SONNET, text: "What is this?" };
    expect((await inject("POST", `/applications/${id}/messages`, ask)).statusCode).toBe(409);
    const all = await inject("POST", "/prepare", { choice: SONNET, ids: [id] });
    expect(all.json()).toEqual({ error: "needs_posting" });
    expect(app.chat.processes).toHaveLength(0);
    expect((await get(id)).messages).toEqual([]);

    expect((await patch(id, { posting: POSTING })).statusCode).toBe(200);
    expect(await get(id)).toMatchObject({ needs_posting: false, posting: POSTING });
    expect((await prepare(id)).statusCode).toBe(202);
  });

  it("does not take two roles without a posting for the same one", async () => {
    const { send, index } = await holt({});
    expect((await send(LINK)).statusCode).toBe(201);
    expect((await send("https://glass.example/jobs/8")).statusCode).toBe(201);
    expect((await index()).applications).toHaveLength(2);
  });

  it("points out a role it has, by the link before reading and by the text after", async () => {
    const copy = "https://copy.example/jobs/7";
    const { send, app } = await holt({ [LINK]: PAGE, [copy]: PAGE });
    const { application } = applierLinkResponseSchema.parse((await send(LINK)).json());
    app.publicFetch.mockClear();
    const again = await send(`${LINK}?utm_source=mail`);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error: "duplicate", duplicate: { id: application.id } });
    expect(app.publicFetch).not.toHaveBeenCalled();
    const same = await send(copy);
    expect(same.json()).toMatchObject({ error: "duplicate", duplicate: { id: application.id } });
    expect((await send(copy, { allow_duplicate: true })).statusCode).toBe(201);
  });

  it("reads three at a time, and takes no more than it can hold", async () => {
    const { send, app, index } = await holt();
    const waiting: (() => void)[] = [];
    app.publicFetch.mockImplementation(
      () =>
        new Promise((_, fail) => {
          waiting.push(() => fail(new PublicFetchError("unreachable")));
        }),
    );
    const nth = (n: number) => `https://glass.example/jobs/${n}`;
    const sent = Array.from({ length: APPLIER_LINKS }, (_, n) => send(nth(n)));
    await vi.waitFor(() => expect(waiting).toHaveLength(3));
    const more = await vi.waitFor(async () => {
      const response = await send(nth(99));
      expect(response.statusCode).toBe(409);
      return response;
    });
    expect(more.json()).toEqual({ error: "links_busy" });
    expect(waiting).toHaveLength(3);
    for (let at = 0; at < APPLIER_LINKS; at += 1) {
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(at));
      expect(waiting.length).toBeLessThanOrEqual(at + 3);
      waiting[at]!();
    }
    for (const response of await Promise.all(sent)) expect(response.statusCode).toBe(201);
    expect((await index()).applications).toHaveLength(APPLIER_LINKS);
  });

  it("takes one web address with a date, and nothing else", async () => {
    const { send, inject, app } = await holt();
    for (const link of ["", "nonsense", "javascript:alert(1)", "https://me:pw@glass.example"]) {
      expect((await send(link)).statusCode, link).toBe(400);
    }
    expect((await send(LINK, { posting: "mine" })).statusCode).toBe(400);
    expect((await send(LINK, { date: "today" })).statusCode).toBe(400);
    expect((await inject("POST", "/links", {})).statusCode).toBe(400);
    expect(app.publicFetch).not.toHaveBeenCalled();
  });
});
