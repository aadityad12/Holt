/* global document */
const issues = [
  {
    number: 184,
    title: "Keep hot tiles in the cache",
    request:
      "Frequently used tiles get evicted first. Make the cache keep the most recently used tiles.",
    analysis:
      "The cache evicts the first entry in a Map. Reading a tile leaves it in its original position, so I moved each cache hit to the end.",
    file: "tile-cache",
    patch: [
      " get(key: string) {",
      "-  return this.tiles.get(key);",
      "+  const tile = this.tiles.get(key);",
      "+  if (tile !== undefined) {",
      "+    this.tiles.delete(key);",
      "+    this.tiles.set(key, tile);",
      "+  }",
      "+  return tile;",
      " }",
    ],
    result:
      "With room for two tiles, I read A again before inserting C. The old cache dropped A. Now it drops B and keeps A.",
    test: [
      'it("keeps the last tile read", () => {',
      "  const cache = new TileCache(2);",
      '  cache.set("A", tileA);',
      '  cache.set("B", tileB);',
      '  cache.get("A");',
      '  cache.set("C", tileC);',
      '  expect(cache.get("A")).toBe(tileA);',
      '  expect(cache.get("B")).toBeUndefined();',
      "});",
    ],
    failure: "Expected tileA, received undefined",
  },
  {
    number: 192,
    title: "Show the world at zoom level zero",
    request: "Opening a shared map at zoom 0 jumps to street level. Keep the zoom from the link.",
    analysis:
      "Zero is a valid zoom, but the fallback treats it as missing. I changed the default to apply only when the zoom is null or undefined.",
    file: "map-view",
    patch: [
      " export function initialZoom(zoom?: number) {",
      "-  return zoom || 14;",
      "+  return zoom ?? 14;",
      " }",
    ],
    result:
      "Zoom 0 used to open at 14. It now stays at 0, and links without a zoom still open at 14.",
    test: [
      'it("preserves world zoom", () => {',
      "  expect(initialZoom(0)).toBe(0);",
      "  expect(initialZoom()).toBe(14);",
      "});",
    ],
    failure: "Expected 0, received 14",
  },
  {
    number: 207,
    title: "Make marker labels easier to search",
    request: "Searching for “pier” misses “North Pier”. Match labels regardless of capitalization.",
    analysis:
      "The filter compares the search text directly with each label. I now lowercase both sides before matching, leaving the displayed label intact.",
    file: "marker-search",
    patch: [
      " export function matches(label: string, query: string) {",
      "-  return label.includes(query);",
      "+  return label.toLowerCase().includes(query.toLowerCase());",
      " }",
    ],
    result:
      "Both “pier” and “PIER” now find “North Pier”. I also checked that an unrelated label stays out of the results.",
    test: [
      'it("ignores case in marker searches", () => {',
      '  expect(matches("North Pier", "pier")).toBe(true);',
      '  expect(matches("North Pier", "PIER")).toBe(true);',
      '  expect(matches("South Bay", "pier")).toBe(false);',
      "});",
    ],
    failure: "Expected true, received false",
  },
];

const byId = (id) => document.getElementById(id);
function show(id) {
  for (const panel of document.querySelectorAll("section")) panel.hidden = panel.id !== id;
  const step = ["picks", "chat", "review"].indexOf(id);
  document.querySelectorAll("aside li").forEach((item, index) => {
    if (index === step) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
    item.classList.toggle("complete", step === -1 || index < step);
  });
  byId(id).querySelector("h2").focus();
}

function diff(id, lines) {
  const block = byId(id);
  block.replaceChildren();
  for (const line of lines) {
    const row = document.createElement("span");
    row.textContent = line;
    if (line.startsWith("+")) row.className = "added";
    if (line.startsWith("-")) row.className = "removed";
    block.append(row);
  }
}

function pick(issue) {
  const title = `#${issue.number} · ${issue.title}`;
  byId("chat").querySelector("h2").textContent = title;
  byId("request").textContent = issue.request;
  byId("analysis").textContent = issue.analysis;
  byId("result").textContent = issue.result;
  byId("output").textContent =
    `vitest run ${issue.file}.test.ts\nBefore   FAIL  ${issue.failure}\nAfter    PASS  1 test passed`;
  byId("summary").textContent = title;
  document.querySelectorAll(".file").forEach((file) => {
    file.textContent = `src/${issue.file}.ts`;
  });
  byId("test-file").textContent = `src/${issue.file}.test.ts`;
  byId("stats").textContent = `+${issue.patch.filter((line) => line.startsWith("+")).length} −1`;
  byId("test-stats").textContent = `+${issue.test.length}`;
  diff("patch", issue.patch);
  diff("source", issue.patch);
  diff(
    "test",
    issue.test.map((line) => "+" + line),
  );
  byId("handoff").hidden = false;
  byId("tested").hidden = true;
  document.querySelectorAll("details").forEach((item) => {
    item.open = byId("review").contains(item);
  });
  show("chat");
}

for (const issue of issues) {
  const button = document.createElement("button");
  const number = document.createElement("small");
  number.textContent = "#" + issue.number;
  button.append(number, issue.title);
  button.onclick = () => pick(issue);
  byId("issues").append(button);
}
for (const button of document.querySelectorAll("#handoff button")) {
  button.onclick = () => {
    const agent = button.textContent.replace(/^(Switch to |Keep )/, "");
    byId("agent").textContent = agent;
    byId("recap").textContent =
      `${byId("summary").textContent} · Tested by ${agent} · 2 files reviewed`;
    byId("handoff").hidden = true;
    byId("tested").hidden = false;
    byId("agent").focus();
  };
}
byId("inspect").onclick = () => show("review");
byId("back").onclick = () => show("chat");
byId("approve").onclick = () => show("done");
byId("again").onclick = byId("reset").onclick = () => show("picks");
