/** The messages being written on New chat, one for each place, kept on this device until sent. */
const KEY = "holt-new-chat-draft";

/** `place` is a project's id, `scout` before a repository is chosen there, or "" for no project. */
const keyOf = (place: string): string => (place === "" ? KEY : `${KEY}:${place}`);

export function readDraft(place: string): string {
  try {
    return window.localStorage.getItem(keyOf(place)) ?? "";
  } catch {
    return "";
  }
}

export function writeDraft(place: string, text: string): void {
  try {
    if (text === "") window.localStorage.removeItem(keyOf(place));
    else window.localStorage.setItem(keyOf(place), text);
  } catch {
    // Private browsing, or no room left: the message is still on the page.
  }
}
