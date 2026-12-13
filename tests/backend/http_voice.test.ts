import { expect, test } from "bun:test";
import { Router } from "../../src/web/router";
import { registerVoiceRoutes } from "../../src/web/voice";

function makeRouter(hasKey = true) {
  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => (hasKey ? "test-key" : null),
    listAgents: () => [],
    getAgent: async () => null,
    recentMessages: async () => [],
    deliver: async () => null,
  });
  return { router, voice };
}

function exchange(
  path: string,
  opts: {
    operator?: boolean;
    agentMarker?: boolean;
    origin?: string;
    host?: string;
    upgrade?: boolean;
  } = {},
) {
  const headers = new Headers();
  if (opts.host) headers.set("host", opts.host);
  if (opts.origin) headers.set("origin", opts.origin);
  if (opts.agentMarker) headers.set("x-recurse-agent", "1");
  const request = new Request(
    `http://${opts.host ?? "127.0.0.1:8787"}${path}`,
    {
      method: "GET",
      headers,
    },
  );
  const url = new URL(request.url);
  return {
    request,
    url,
    path: url.pathname,
    client: "127.0.0.1",
    tailscaleSocket: false,
    scheme: "http",
    route: null,
    params: {},
    query: Object.fromEntries(url.searchParams.entries()),
    state: {
      auth_method: opts.operator === false ? "service" : "local",
      ...(opts.agentMarker ? { agent_marked: true } : {}),
    },
    upgrade: opts.upgrade ? () => true : undefined,
  };
}

test("voice status requires operator auth and reports availability without exposing key", async () => {
  const { router } = makeRouter(true);
  const okRes = await (
    router as unknown as {
      dispatch(ex: unknown): Promise<Response>;
    }
  ).dispatch(exchange("/api/voice/status", { operator: true }));
  expect(okRes.status).toBe(200);
  const body = (await okRes.json()) as Record<string, unknown>;
  expect(body).toEqual({ available: true, model: "gemini-4-live" });
  expect(JSON.stringify(body)).not.toContain("test-key");

  await expect(
    (
      router as unknown as { dispatch(ex: unknown): Promise<Response> }
    ).dispatch(exchange("/api/voice/status", { operator: false })),
  ).rejects.toThrow("operator authentication required");

  await expect(
    (
      router as unknown as { dispatch(ex: unknown): Promise<Response> }
    ).dispatch(
      exchange("/api/voice/status", { operator: true, agentMarker: true }),
    ),
  ).rejects.toThrow("operator authentication required");
});

test("voice websocket enforces operator auth and same-origin", async () => {
  const { router } = makeRouter(true);
  const dispatch = (ex: unknown) =>
    (
      router as unknown as { dispatch(ex: unknown): Promise<Response> }
    ).dispatch(ex);

  await expect(
    dispatch(
      exchange("/api/voice/ws", {
        operator: true,
        host: "127.0.0.1:8787",
        origin: "https://evil.example",
        upgrade: true,
      }),
    ),
  ).rejects.toThrow("cross-origin WebSocket rejected");

  let upgradedData: unknown = null;
  const ex = exchange("/api/voice/ws?cid=abc123", {
    operator: true,
    host: "127.0.0.1:8787",
    origin: "http://127.0.0.1:8787",
    upgrade: true,
  });
  ex.upgrade = (data: unknown) => {
    upgradedData = data;
    return true;
  };
  const upgraded = await dispatch(ex);
  expect(upgraded.status).toBe(101);
  expect(upgradedData).toEqual({ kind: "voice", cid: "abc123" });
});
