import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";

export async function loadLanguage(path: string) {
  return path.endsWith(".json") ? json() : javascript({ typescript: true });
}
