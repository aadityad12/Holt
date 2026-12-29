import type { FastifyInstance, FastifyReply, RouteShorthandOptions } from "fastify";
import { classifyAttachment } from "../../chat/attachments.js";
import type { FetchLike } from "../../credentials.js";
import { cachePublicImage } from "../../security-headers.js";

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ACTIVE = 8;
const HOSTS = new Set([
  "user-images.githubusercontent.com",
  "raw.githubusercontent.com",
  "private-user-images.githubusercontent.com",
  "camo.githubusercontent.com",
  "avatars.githubusercontent.com",
]);
const STORAGE = "github-production-user-asset-6210df.s3.amazonaws.com";
const ATTACHMENT =
  /^\/(?:user-attachments\/assets|[a-z\d-]{1,39}\/[a-z\d._-]{1,100}\/assets\/\d+)\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const FILE = /^\/([a-z\d-]{1,39}\/[a-z\d._-]{1,100})\/(?:raw|blob)\/([a-z\d._-]+\/[a-z\d._/-]+)$/i;

function imageUrl(value: string, previous?: URL): URL | null {
  if (value.length > 8192) return null;
  const url = URL.parse(value, previous);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password) return null;
  if (HOSTS.has(url.hostname) || (previous && url.hostname === STORAGE)) return url;
  if (url.hostname !== "github.com") return null;
  if (ATTACHMENT.test(url.pathname)) return url;
  const file = FILE.exec(url.pathname);
  if (!file) return null;
  // A blob page would send HTML. Ask for the file itself.
  return new URL(`https://raw.githubusercontent.com/${file[1]}/${file[2]}`);
}

async function load(url: URL, fetchFn: FetchLike): Promise<Buffer | null> {
  const signal = AbortSignal.timeout(10_000);
  for (let redirects = 0; ; redirects++) {
    const response = await fetchFn(url.href, {
      method: "GET",
      credentials: "omit",
      redirect: "manual",
      signal,
    });
    if (response.status === 200 && response.body !== null) {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) return null;
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }
    void response.body?.cancel().catch(() => undefined);
    const location = response.headers.get("location");
    if (redirects >= 3 || !location || ![301, 302, 303, 307, 308].includes(response.status))
      return null;
    const next = imageUrl(location, url);
    if (next === null) return null;
    url = next;
  }
}

export function registerImages(
  api: FastifyInstance,
  read: RouteShorthandOptions,
  fetchFn: FetchLike = fetch,
): void {
  let active = 0;
  async function send(reply: FastifyReply, url: URL | null) {
    if (url === null || active >= MAX_ACTIVE) return reply.code(404).send();
    active++;
    try {
      const bytes = await load(url, fetchFn);
      if (bytes === null) return reply.code(404).send();
      const file = classifyAttachment(bytes, "", false);
      if (!file.ok || file.kind !== "image") return reply.code(404).send();
      cachePublicImage(reply);
      return reply
        .type(file.mediaType)
        .header("x-content-type-options", "nosniff")
        .header("content-disposition", "inline")
        .send(bytes);
    } catch {
      return reply.code(502).send();
    } finally {
      active--;
    }
  }

  api.get<{ Params: { id: string } }>("/scout/avatars/:id", read, (request, reply) => {
    const { id } = request.params;
    const valid = /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id));
    return send(
      reply,
      valid ? new URL(`https://avatars.githubusercontent.com/u/${id}?s=80&v=4`) : null,
    );
  });
  api.get<{ Querystring: { url?: unknown } }>("/scout/images", read, (request, reply) => {
    const { url } = request.query;
    return send(reply, typeof url === "string" ? imageUrl(url) : null);
  });
}
