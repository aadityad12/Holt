// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AttachButton,
  AttachmentList,
  MessageAttachments,
  useAttachments,
  type DraftAttachment,
} from "../src/components/AttachmentComposer.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AttachmentComposer components", () => {
  it("renders uploading, ready, and failed chips with hostile names safely as text and allows removal", () => {
    const onRemove = vi.fn();
    const hostileName = '<img src=x onerror="window.__xss=1">paper.pdf';
    const items: DraftAttachment[] = [
      {
        localId: "1",
        name: "slides.pdf",
        size: 2_450_000,
        state: "uploading",
      },
      {
        localId: "2",
        name: hostileName,
        size: 18_432,
        state: "ready",
        attachment: {
          id: "att_0123456789abcdef01234567",
          name: hostileName,
          size_bytes: 18_432,
          media_type: "application/pdf",
          kind: "pdf",
        },
      },
      {
        localId: "3",
        name: "huge.bin",
        size: 30 * 1024 * 1024,
        state: "failed",
        error: "File exceeds the 25 MB limit.",
      },
    ];

    const { container } = render(
      <AttachmentList items={items} limitNote="Up to 10 files per message." onRemove={onRemove} />,
    );

    expect(screen.getByText("slides.pdf")).toBeTruthy();
    expect(screen.getByText("Uploading…")).toBeTruthy();
    expect(screen.getByText(hostileName)).toBeTruthy();
    expect(screen.getByText("huge.bin")).toBeTruthy();
    expect(screen.getByText("File exceeds the 25 MB limit.")).toBeTruthy();
    expect(screen.getByText("Up to 10 files per message.")).toBeTruthy();
    // Hostile HTML was rendered strictly as text, never parsed into an <img>
    expect(container.querySelectorAll("img")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: `Remove ${hostileName}` }));
    expect(onRemove).toHaveBeenCalledWith("2");
  });

  it("opens the hidden file input via the accessible Attach files button", () => {
    const onFiles = vi.fn();
    const { container } = render(<AttachButton onFiles={onFiles} />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    const file = new File(["%PDF-1.7\n"], "paper.pdf", { type: "application/pdf" });
    fireEvent.change(input, { target: { files: [file] } });
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(onFiles.mock.calls[0]?.[0]?.[0]?.name).toBe("paper.pdf");
  });

  it("renders download links for all attachments and image previews only for checked raster types", () => {
    const { container } = render(
      <MessageAttachments
        attachments={[
          {
            id: "att_0123456789abcdef01234567",
            name: "attention.pdf",
            size_bytes: 524_288,
            media_type: "application/pdf",
            kind: "pdf",
          },
          {
            id: "att_111111111111111111111111",
            name: "figure1.png",
            size_bytes: 40_960,
            media_type: "image/png",
            kind: "image",
          },
          {
            id: "att_222222222222222222222222",
            name: "vector.svg",
            size_bytes: 1024,
            media_type: "image/svg+xml",
            kind: "image",
          },
        ]}
      />,
    );

    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(3);
    for (const link of links) {
      expect(link.hasAttribute("download")).toBe(true);
    }
    expect(links[0]?.getAttribute("href")).toBe(
      "/api/chat/attachments/att_0123456789abcdef01234567",
    );
    // Only the checked PNG raster image renders an <img> preview, never PDF or SVG
    const imgs = container.querySelectorAll("img");
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute("src")).toBe("/api/chat/attachments/att_111111111111111111111111");
  });

  it("includes every file when a send waits for uploads that finish together", async () => {
    const answers: (() => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        const n = answers.length;
        const name = decodeURIComponent(
          (init.headers as Record<string, string>)["X-Attachment-Name"]!,
        );
        return new Promise<Response>((resolve) => {
          answers.push(() =>
            resolve(
              Response.json({
                attachment: {
                  id: `att_${String(n).repeat(24)}`,
                  name,
                  size_bytes: 4,
                  media_type: "text/plain; charset=utf-8",
                  kind: "text",
                },
              }),
            ),
          );
        });
      }),
    );
    const { result } = renderHook(() => useAttachments({}));
    act(() => {
      result.current.addFiles(["a.txt", "b.txt", "c.txt"].map((name) => new File(["text"], name)));
    });
    // Outside act(), so React has not rendered the finished uploads when the wait ends.
    const waiting = result.current.waitForUploads();
    for (const answer of answers) answer();
    expect(await waiting).toEqual({
      ok: true,
      ids: ["0", "1", "2"].map((n) => `att_${n.repeat(24)}`),
    });
    await act(async () => {});
  });
});
