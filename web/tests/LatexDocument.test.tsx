// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LatexDocument,
  type LatexDocumentProps,
  type LatexOutcome,
} from "../src/applier/latex/LatexDocument.js";

// jsdom draws nothing. web/e2e/latex.spec.ts shows a real PDF in a real browser.
vi.mock("../src/applier/latex/PdfView.js", () => ({
  PdfView: ({ data }: { data: Uint8Array }) => <p>PDF {data.join(",")}</p>,
}));

const SOURCE = "one\ntwo\nthree";
const FIRST = { pdf: new Uint8Array([1]), pages: 1, fileName: "resume-v1.pdf" };
const undefinedCommand: LatexOutcome = {
  ok: false,
  error: { code: "tex", message: "Undefined <b>control</b> sequence.", line: 2 },
};

function show(props: Partial<LatexDocumentProps> = {}) {
  const compile = vi.fn<LatexDocumentProps["compile"]>();
  const view = render(
    <LatexDocument title="Resume" source={SOURCE} compiled={FIRST} compile={compile} {...props} />,
  );
  return { compile, ...view };
}

const editor = () => screen.getByLabelText<HTMLTextAreaElement>("LaTeX source of the resume");
const edit = (value: string) => fireEvent.change(editor(), { target: { value } });
const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
    await Promise.resolve();
  });
};
const selectedTab = () => screen.getByRole("tab", { selected: true }).textContent;

afterEach(cleanup);

describe("LatexDocument", () => {
  it("shows the PDF of the last compile, and the source on the other tab", () => {
    show();
    expect(screen.getByText("PDF 1")).toBeTruthy();
    expect(selectedTab()).toBe("PDF");
    expect(screen.queryByText(/latest changes/)).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "LaTeX" }));
    expect(editor().value).toBe(SOURCE);
    expect(document.querySelectorAll(".latex-lines > div")).toHaveLength(3);
  });

  it("starts with the source when there is no PDF", () => {
    show({ compiled: null });
    expect(selectedTab()).toBe("LaTeX");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Download PDF" }).disabled).toBe(
      true,
    );
  });

  it("compiles the edited source and shows the new PDF", async () => {
    const onEdit = vi.fn();
    const { compile } = show({ onEdit });
    compile.mockResolvedValue({
      ok: true,
      pdf: new Uint8Array([2]),
      pages: 1,
      fileName: "resume-v2.pdf",
    });
    edit("four");
    expect(onEdit).toHaveBeenCalledWith("four");
    expect(screen.getByText(/does not have your latest changes/)).toBeTruthy();
    await press("Compile");
    expect(compile).toHaveBeenCalledWith("four", expect.any(AbortSignal));
    expect(screen.getByText("PDF 2")).toBeTruthy();
    expect(screen.queryByText(/latest changes/)).toBeNull();
  });

  it("keeps the editor and its newer text when the pending PDF arrives", async () => {
    const { compile } = show();
    let finish: (outcome: LatexOutcome) => void = () => undefined;
    compile.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(screen.getByRole("tab", { name: "LaTeX" }));
    edit("submitted");
    await press("Compile");
    edit("still writing");
    await act(async () => {
      finish({ ok: true, ...FIRST, pdf: new Uint8Array([2]) });
    });
    expect(selectedTab()).toBe("LaTeX");
    expect(editor().value).toBe("still writing");
    expect(screen.getByText(/does not have your latest changes/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "PDF" }));
    expect(screen.getByText("PDF 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "LaTeX" }));
    expect(editor().value).toBe("still writing");
  });

  it("keeps the last PDF when a compile fails, and goes to the line of the error", async () => {
    const { compile } = show();
    compile.mockResolvedValue(undefinedCommand);
    edit("one\n\\tow\nthree");
    await press("Compile");
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("This does not compile (line 2).");
    // Text a document can influence stays text.
    expect(alert.textContent).toContain("Undefined <b>control</b> sequence.");
    expect(alert.querySelector("b")).toBeNull();
    expect(screen.getByText("PDF 1")).toBeTruthy();
    expect(screen.getByText("The PDF is from the last version that compiled.")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Download PDF" }).disabled).toBe(
      false,
    );

    await press("Go to line 2");
    expect(selectedTab()).toBe("LaTeX");
    expect(document.activeElement).toBe(editor());
    expect(editor().value.slice(editor().selectionStart, editor().selectionEnd)).toBe("\\tow");
    expect(document.querySelector('.latex-lines [data-error="true"]')?.textContent).toBe("\\tow");

    compile.mockResolvedValue({
      ok: true,
      pdf: new Uint8Array([3]),
      pages: 1,
      fileName: "resume-v2.pdf",
    });
    edit(SOURCE);
    await press("Compile");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("PDF 3")).toBeTruthy();
  });

  it("says so when Holt cannot be reached, and keeps the text", async () => {
    const { compile } = show();
    compile.mockRejectedValue(new Error("network"));
    edit("mine");
    await press("Compile");
    expect(screen.getByRole("alert").textContent).toContain("Holt could not be reached");
    expect(editor().value).toBe("mine");
    expect(screen.getByText("PDF 1")).toBeTruthy();
  });

  it("warns about a document longer than allowed", async () => {
    const { compile, unmount } = show();
    compile.mockResolvedValue({
      ok: true,
      pdf: new Uint8Array([2]),
      pages: 2,
      fileName: "resume-v2.pdf",
    });
    expect(screen.queryByText(/pages long/)).toBeNull();
    await press("Compile");
    expect(screen.getByText("This resume is 2 pages long. Keep it to one page.")).toBeTruthy();
    unmount();
    show({ compiled: { ...FIRST, pages: 3 }, maxPages: null });
    expect(screen.queryByText(/pages long/)).toBeNull();
  });

  it("says when the PDF it was given is older than the source", () => {
    show({ isCurrent: false });
    expect(screen.getByText(/does not have your latest changes/)).toBeTruthy();
  });

  it("runs one compile at a time and drops it when the page is left", async () => {
    const { compile, unmount } = show();
    let signal: AbortSignal | undefined;
    compile.mockImplementation((_source, given) => {
      signal = given;
      return new Promise(() => undefined);
    });
    fireEvent.keyDown(editor(), { key: "Enter", ctrlKey: true });
    await press("Compiling…");
    fireEvent.keyDown(editor(), { key: "Enter", metaKey: true });
    expect(compile).toHaveBeenCalledTimes(1);
    unmount();
    expect(signal?.aborted).toBe(true);
  });

  it("offers to keep text that does not compile, once it was tried", async () => {
    const onSave = vi.fn(async () => true);
    const { compile } = show({ onSave });
    compile.mockResolvedValue(undefinedCommand);
    edit("mine");
    expect(screen.queryByRole("button", { name: "Save without a PDF" })).toBeNull();
    await press("Compile");
    onSave.mockResolvedValueOnce(false);
    await press("Save without a PDF");
    // It was not saved, so it is still offered.
    await press("Save without a PDF");
    expect(onSave).toHaveBeenCalledWith("mine");
    expect(screen.queryByRole("button", { name: "Save without a PDF" })).toBeNull();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText("PDF 1")).toBeTruthy();
  });

  it("starts with the reason why there is no PDF", () => {
    show({ compiled: null, firstError: { code: "tex", message: "Bad.", line: 3 } });
    expect(screen.getByRole("alert").textContent).toContain("This does not compile (line 3).");
    expect(document.querySelector('.latex-lines [data-error="true"]')?.textContent).toBe("three");
  });

  it("only shows a document that may not be changed", () => {
    show({ readOnly: true });
    expect(screen.queryByRole("button", { name: "Compile" })).toBeNull();
    expect(editor().readOnly).toBe(true);
  });
});
