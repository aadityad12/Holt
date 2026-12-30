// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { ChatPage } from "../src/components/ChatPage.js";
import { DevicesPage } from "../src/components/DevicesPage.js";
import { EvaluationsPage } from "../src/components/EvaluationsPage.js";
import { InboxPage } from "../src/components/InboxPage.js";
import { LimitsPage } from "../src/components/LimitsPage.js";
import { NewChatPage } from "../src/components/NewChatPage.js";
import { ProjectPage } from "../src/components/ProjectPage.js";
import { ProvidersPage } from "../src/components/ProvidersPage.js";
import { UsageDevicesPage } from "../src/components/UsageDevicesPage.js";
import { UsagePage } from "../src/components/UsagePage.js";
import { WorkView } from "../src/components/WorkView.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const no = () => undefined;
const ID = "holt-0000aaa1";
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

it.each<[string, string, ReactNode]>([
  ["Limits", "/api/usage/limits", <LimitsPage onUnauthorized={no} />],
  ["Evaluations", "/api/evaluations", <EvaluationsPage onUnauthorized={no} />],
  ["Usage", "/api/usage", <UsagePage onUnauthorized={no} />],
  ["Devices", "/api/devices", <DevicesPage onUnauthorized={no} />],
  ["Providers", "/api/providers", <ProvidersPage onUnauthorized={no} />],
  ["Usage devices", "/api/usage/devices", <UsageDevicesPage onUnauthorized={no} />],
  ["Inbox", "/api/inbox", <InboxPage onUnauthorized={no} />],
  [
    "a project",
    "/api/projects",
    <ProjectPage projectId="p" sessions={null} titles={new Map()} onUnauthorized={no} />,
  ],
  [
    "New chat's models",
    "/api/chat/models",
    <NewChatPage catalog={null} onPreference={no} onStarted={async () => {}} onUnauthorized={no} />,
  ],
  ["a chat", `/api/sessions/${ID}`, <ChatPage sessionId={ID} onUnauthorized={no} />],
  [
    "a terminal session",
    `/api/sessions/${ID}`,
    <WorkView sessionId={ID} onUnauthorized={no} renderPanel={() => null} />,
  ],
])("asks again for %s after a failure", async (_name, path, page) => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url.split("?")[0]!);
    return new Response("{}", { status: 500 });
  });
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      send = no;
      close = no;
    },
  );
  render(<MemoryRouter>{page}</MemoryRouter>);
  await settle();
  const before = asked.filter((url) => url === path).length;
  expect(before).toBeGreaterThan(0);
  expect(screen.getAllByRole("alert")[0]!.textContent).toContain("Unable to load");
  fireEvent.click(screen.getAllByRole("button", { name: "Try again" })[0]!);
  await settle();
  expect(asked.filter((url) => url === path).length).toBe(before + 1);
});
