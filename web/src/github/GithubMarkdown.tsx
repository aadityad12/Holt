import { SafeMarkdown } from "../components/SafeMarkdown.js";
export function GithubMarkdown({ children }: { repo: string; children: string }) {
  return <SafeMarkdown>{children}</SafeMarkdown>;
}
