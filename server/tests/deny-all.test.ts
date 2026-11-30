import type { FastifyReply, FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { denyAllUntilSignIn, denyApiPathUntilSignIn } from "../src/auth/deny-all.js";

function fakeReply() {
  const sent: { status?: number; body?: unknown } = {};
  const reply = {
    code(status: number) {
      sent.status = status;
      return reply;
    },
    send(body: unknown) {
      sent.body = body;
      return Promise.resolve(reply);
    },
  };
  return { reply: reply as unknown as FastifyReply, sent };
}

function fakeRequest(url: string, routeUrl?: string): FastifyRequest {
  return { url, routeOptions: { url: routeUrl } } as unknown as FastifyRequest;
}

describe("denyAllUntilSignIn", () => {
  it("answers 401 unauthorized", async () => {
    const { reply, sent } = fakeReply();
    await denyAllUntilSignIn(fakeRequest("/api/status"), reply);
    expect(sent).toEqual({ status: 401, body: { error: "unauthorized" } });
  });
});

describe("denyApiPathUntilSignIn", () => {
  it.each([
    ["the request path", "/api/x", undefined],
    ["the bare prefix", "/api", undefined],
    ["the path with a query", "/api/x?y=1", undefined],
    ["a different letter case", "/API/x", undefined],
    ["a percent-encoded prefix", "/%61pi/x", undefined],
    ["the matched route pattern", "/something-else", "/api/:id"],
    ["an absolute-form target", "http://host/api/x", undefined],
  ])("denies by %s", async (_label, url, routeUrl) => {
    const { reply, sent } = fakeReply();
    await denyApiPathUntilSignIn(fakeRequest(url, routeUrl), reply);
    expect(sent.status).toBe(401);
  });

  it.each([
    ["/healthz", undefined],
    ["/apiary", undefined],
    ["/x/api/y", "/x/api/y"],
    ["/a%ZZ", undefined],
    ["/", undefined],
  ])("lets %s through", async (url, routeUrl) => {
    const { reply, sent } = fakeReply();
    await denyApiPathUntilSignIn(fakeRequest(url, routeUrl), reply);
    expect(sent).toEqual({});
  });
});
