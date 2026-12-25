/** The message being written on New chat, kept on this device until it is sent. */
const KEY = "holt-new-chat-draft";

export function readDraft(): string {
  try {
    return window.localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

export function writeDraft(text: string): void {
  try {
    if (text === "") window.localStorage.removeItem(KEY);
    else window.localStorage.setItem(KEY, text);
  } catch {
    // Private browsing, or no room left: the message is still on the page.
  }
}
