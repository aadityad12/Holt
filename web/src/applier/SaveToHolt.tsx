import { useCallback, useState } from "react";
import { bookmarkFor } from "./save.js";

/** The bookmark that brings a posting from a site where Holt has no login. */
export function SaveToHolt({ onClose }: { onClose: () => void }) {
  const [note, setNote] = useState("");
  const address = bookmarkFor(window.location.origin);
  // React takes no `javascript:` address, and this one is Holt's own and only ever dragged.
  const fill = useCallback(
    (link: HTMLAnchorElement | null) => link?.setAttribute("href", address),
    [address],
  );
  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      setNote("Copied. Make a new bookmark and paste this as its address.");
    } catch {
      setNote("The browser did not let Holt copy it. Drag the button instead.");
    }
  }
  return (
    <section className="applier-panel applier-stack" aria-labelledby="save-to-holt">
      <h2 id="save-to-holt">Save from LinkedIn or Handshake</h2>
      <p>
        Holt has no login on these sites, so you send it the posting you are looking at. Do this
        once, on your laptop:
      </p>
      <ol className="applier-steps">
        <li>
          Drag this to your bookmarks bar:{" "}
          <a
            ref={fill}
            className="btn-secondary"
            onClick={(event) => {
              event.preventDefault();
              setNote("Drag it to the bookmarks bar. It works there, on the page of a posting.");
            }}
          >
            Save to Holt
          </a>
        </li>
        <li>Open a posting and press that bookmark. To send only a part, select it first.</li>
        <li>Holt opens with the text filled in. Check it and press Add role.</li>
      </ol>
      <p className="field-hint">
        If nothing opens, the site or the browser blocked it. Copy the posting, then use Add role
        and Paste the text. That is also the way on a phone.
      </p>
      {note && <p role="status">{note}</p>}
      <div className="applier-actions">
        <button type="button" className="btn-secondary" onClick={() => void copy()}>
          Copy the bookmark&apos;s address
        </button>
        <button type="button" className="btn-quiet" onClick={onClose}>
          Close
        </button>
      </div>
    </section>
  );
}
