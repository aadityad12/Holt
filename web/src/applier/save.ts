import { APPLIER_DOCUMENT_BYTES } from "@holt/shared";
import { z } from "zod";

/**
 * "Save to Holt" without a way in from another site. The bookmark opens Holt with the posting
 * behind the `#` of the address. A browser never sends that part to a server, so it is in no
 * log, and all it does is fill in Add role: the owner still looks at it and adds it. Any page
 * can open such an address, which is why nothing here may save by itself.
 */
const MARK = "#save=";
/** One over the limit, so that a posting that is too long is refused and not cut unseen. */
const TEXT_CHARS = APPLIER_DOCUMENT_BYTES + 1;

/** The bookmark's address. It holds Holt's own address and no key or token. */
export function bookmarkFor(origin: string): string {
  const target = JSON.stringify(`${origin}/applier${MARK}`);
  // What is selected, or else the posting as LinkedIn marks it, or else the page's main part.
  const code =
    `(()=>{const d=document,s=String(getSelection()).trim(),` +
    `e=d.querySelector('#job-details')||d.querySelector('main')||d.body,` +
    `t=(d.title+'\\n\\n'+(s||e.innerText)).slice(0,${TEXT_CHARS});` +
    `open(${target}+encodeURIComponent(JSON.stringify({link:location.href,text:t})),` +
    `'_blank','noopener')})()`;
  return `javascript:${encodeURIComponent(code)}`;
}

const savedSchema = z.object({
  link: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .catch(""),
  text: z.string().min(1).max(TEXT_CHARS),
});

/** The posting in an address that the bookmark opened, or undefined for any other address. */
export function savedPosting(hash: string): { link: string; posting: string } | undefined {
  if (!hash.startsWith(MARK)) return undefined;
  try {
    const { link, text } = savedSchema.parse(
      JSON.parse(decodeURIComponent(hash.slice(MARK.length))),
    );
    return { link: jobLink(link), posting: text };
  } catch {
    return undefined;
  }
}

/** LinkedIn shows a job beside its search results, whose address is that of the search. */
function jobLink(link: string): string {
  if (link === "") return "";
  const url = new URL(link);
  const id = url.searchParams.get("currentJobId");
  return /(?:^|\.)linkedin\.com$/.test(url.hostname) && id !== null && /^\d+$/.test(id)
    ? `https://www.linkedin.com/jobs/view/${id}/`
    : link;
}
