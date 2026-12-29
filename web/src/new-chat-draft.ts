/** The message being written on New chat, kept on this device until it is sent. */
const KEY = "holt-new-chat-draft";
const READ_ONLY_KEY = "holt-new-chat-read-only-draft";

export interface NewChatDraft {
  text: string;
  readOnly: boolean;
}

export function readDraft(): NewChatDraft {
  try {
    const readOnlyText = window.localStorage.getItem(READ_ONLY_KEY);
    if (readOnlyText !== null) return { text: readOnlyText, readOnly: true };
    return { text: window.localStorage.getItem(KEY) ?? "", readOnly: false };
  } catch {
    return { text: "", readOnly: false };
  }
}

export function writeDraft({ text, readOnly }: NewChatDraft): void {
  try {
    if (text === "") {
      window.localStorage.removeItem(KEY);
      window.localStorage.removeItem(READ_ONLY_KEY);
      return;
    }
    window.localStorage.setItem(readOnly ? READ_ONLY_KEY : KEY, text);
    window.localStorage.removeItem(readOnly ? KEY : READ_ONLY_KEY);
  } catch {
    // Private browsing, or no room left: the message is still on the page.
  }
}
