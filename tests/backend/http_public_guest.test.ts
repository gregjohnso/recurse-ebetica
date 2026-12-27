// Tests public/private visibility rules, read-only guest route enforcement, guest /btw cookie isolation, and zero-tool sideGuard.
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperatorAuth } from "../../src/auth/session";
import { ServiceAuth } from "../../src/auth/service";
import { sideGuard } from "../../src/agents/durable/side_conversations";
import { composeApp, startServer } from "../../src/server";
import { registerLoginRoutes } from "../../src/web/login";
import {
  classifyGuestRoute,
  guestSessionOf,
  isGuestOwnedSide,
  isGuestReadable,
  resolveConversationVisibility,
  type VisibilityRecord,
} from "../../src/web/public_access";
import { LoginThrottle, requestAuth } from "../../src/web/request_auth";
import { Router, jsonResponse } from "../../src/web/router";
import { registerSideRoutes } from "../../src/web/side_conversations";

describe("public/private guest access & zero-tool /btw", () => {
  test("visibility inheritance, guest isolation, and route classification", () => {
    const map = new Map<string, VisibilityRecord>([
      ["root-priv", { id: "root-priv", parent: null, visibility: "private" }],
      ["child-of-priv", { id: "child-of-priv", parent: "root-priv" }],
      ["root-pub", { id: "root-pub", parent: null, visibility: "public" }],
      ["child-of-pub", { id: "child-of-pub", parent: "root-pub" }],
      ["unset-root", { id: "unset-root", parent: null }],
      ["op-side", { id: "op-side", side_of: "root-pub", parent: "root-pub" }],
      [
        "guest-side-a",
        {
          id: "guest-side-a",
          side_of: "root-pub",
          parent: "root-pub",
          guest_side: true,
          guest_session: "a".repeat(48),
        },
      ],
    ]);
    const load = (id: string) => map.get(id) ?? null;

    expect(resolveConversationVisibility("child-of-priv", load, "public")).toBe(
      "private",
    );
    expect(resolveConversationVisibility("child-of-pub", load, "private")).toBe(
      "public",
    );
    expect(resolveConversationVisibility("unset-root", load, "private")).toBe(
      "private",
    );
    expect(resolveConversationVisibility("unset-root", load, "public")).toBe(
      "public",
    );

    // Operator's /btw side is NEVER readable by guests.
    expect(isGuestReadable("op-side", "a".repeat(48), load, "private")).toBe(
      false,
    );
    // Guest A can read/write their own /btw side, Guest B cannot.
    expect(
      isGuestReadable("guest-side-a", "a".repeat(48), load, "private"),
    ).toBe(true);
    expect(
      isGuestReadable("guest-side-a", "b".repeat(48), load, "private"),
    ).toBe(false);
    expect(
      isGuestOwnedSide("guest-side-a", "a".repeat(48), load, "private"),
    ).toBe(true);
    expect(
      isGuestOwnedSide("guest-side-a", "b".repeat(48), load, "private"),
    ).toBe(false);

    // Route allowlist vs fail-closed refusals.
    expect(classifyGuestRoute("GET", "/api/conversations/pub/diff")?.kind).toBe(
      "conv-read",
    );
    expect(
      classifyGuestRoute("GET", "/api/conversations/pub/tree/file"),
    ).toBeNull();
    expect(classifyGuestRoute("GET", "/api/terminal/ws")).toBeNull();
    expect(classifyGuestRoute("GET", "/api/voice/ws")).toBeNull();
    expect(
      classifyGuestRoute("POST", "/api/conversations/pub/visibility"),
    ).toBeNull();
    expect(
      classifyGuestRoute("POST", "/api/conversations/pub/promote"),
    ).toBeNull();
    expect(
      classifyGuestRoute("POST", "/api/settings/public-access"),
    ).toBeNull();
    expect(
      classifyGuestRoute("POST", "/api/conversations/pub/side")?.kind,
    ).toBe("conv-side-create");
    expect(
      classifyGuestRoute("POST", "/api/conversations/side1/deliver")?.kind,
    ).toBe("conv-side-write");
  });

  test("sideGuard blocks every tool on guest /btw sides while keeping operator side reads", () => {
    const ext = sideGuard(
      (id) => String(id) !== "main",
      (id) => String(id) === "guest-side",
    );
    const beforeTool = (
      ext as unknown as {
        hooks: Array<{
          handlers: {
            beforeTool: (
              call: { name: string },
              api: { conversationId: string },
            ) => { block: string } | undefined;
          };
        }>;
      }
    ).hooks[0]!.handlers.beforeTool;

    for (const tool of ["read", "grep", "find", "bash", "return_to_main"]) {
      expect(
        beforeTool({ name: tool }, { conversationId: "guest-side" })?.block,
      ).toContain("guest side conversations have no tools");
    }
    expect(
      beforeTool({ name: "read" }, { conversationId: "op-side" }),
    ).toBeUndefined();
    expect(
      beforeTool({ name: "bash" }, { conversationId: "op-side" })?.block,
    ).toContain("read-only side conversation");
  });

  test("HTTP guest middleware isolates private sessions, blocks mutations, and scopes guest /btw", async () => {
    const dir = await mkdtemp(join(tmpdir(), "recurse-guest-test-"));
    try {
      const operator = new OperatorAuth({
        authFile: join(dir, "auth.json"),
        env: {},
        displayName: "Recurse",
      });
      await operator.setPassword("super-secret-password-123");

      const convs = new Map<string, Record<string, unknown>>([
        ["pub1", { id: "pub1", parent: null, visibility: "public" }],
        ["priv1", { id: "priv1", parent: null, visibility: "private" }],
      ]);
      const load = (id: string) => convs.get(id) ?? null;

      const router = new Router();
      registerLoginRoutes(router, {
        operator,
        throttle: new LoginThrottle(),
        logger: { log() {} } as never,
        allowGetLogin: true,
      });
      registerSideRoutes(router, {
        requireActionReady() {},
        load,
        all: () => [...convs.values()],
        owns: () => true,
        clearing: () => false,
        create: async (parent, opts) => {
          const id = `side-${convs.size + 1}`;
          const rec: Record<string, unknown> = {
            id,
            parent,
            side_of: parent,
            ...(opts?.guestSession
              ? { guest_side: true, guest_session: opts.guestSession }
              : {}),
          };
          convs.set(id, rec);
          return rec;
        },
        fork: async () => {},
        reap: async () => {},
        deliver: async () => "m1",
        promote: async () => null,
        log() {},
      });
      router.get("/api/conversations/{cid}/diff", async (ex) =>
        jsonResponse({ cid: ex.params.cid, diff: "ok" }),
      );
      router.get("/api/conversations/{cid}/tree/file", async () =>
        jsonResponse({ secret: true }),
      );
      router.post("/api/conversations/{cid}/deliver", async (ex) =>
        jsonResponse({ delivered: ex.params.cid, guest: guestSessionOf(ex) }),
      );
      router.get("/api/artifacts", async (ex) =>
        jsonResponse({ agent: ex.url.searchParams.get("agent") }),
      );

      const dummyLogger = { log() {}, isEnabledFor: () => false } as never;
      const handler = composeApp({
        router,
        logger: dummyLogger,
        auth: requestAuth({
          operator,
          service: new ServiceAuth({
            principalsFile: join(dir, "p.json"),
            tokenFile: join(dir, "t.json"),
          }),
          loopbackToken: "tok",
          serviceOwns: async () => false,
          logger: dummyLogger,
          guest: {
            canRead: (cid, g) => isGuestReadable(cid, g, load, "private"),
            ownsSide: (cid, g) => isGuestOwnedSide(cid, g, load, "private"),
          },
        }),
      });
      const srv = startServer({
        logger: { log() {} } as never,
        handler,
      });
      try {
        const base = `http://127.0.0.1:${srv.port}`;
        // GET /login renders sign-in page
        const loginPage = await fetch(`${base}/login`);
        expect(loginPage.status).toBe(200);
        expect(await loginPage.text()).toContain("Back to public view");

        // Public diff & artifact allowed; private returns 404
        expect(
          (await fetch(`${base}/api/conversations/pub1/diff`)).status,
        ).toBe(200);
        expect(
          (await fetch(`${base}/api/conversations/priv1/diff`)).status,
        ).toBe(404);
        expect((await fetch(`${base}/api/artifacts?agent=pub1`)).status).toBe(
          200,
        );
        expect((await fetch(`${base}/api/artifacts?agent=priv1`)).status).toBe(
          404,
        );

        // Explorer, Terminal, main deliver, and private /side are refused
        expect(
          (await fetch(`${base}/api/conversations/pub1/tree/file`)).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${base}/api/conversations/pub1/deliver`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "{}",
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await fetch(`${base}/api/conversations/priv1/side`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ question: "hi" }),
            })
          ).status,
        ).toBe(404);

        // Guest /btw on public conversation mints recurse_guest cookie & allows deliver only on own side
        const createSide = await fetch(`${base}/api/conversations/pub1/side`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ question: "explain this" }),
        });
        expect(createSide.status).toBe(201);
        const cookie = createSide.headers.get("set-cookie") ?? "";
        expect(cookie).toContain("recurse_guest=");
        const guestCookie = cookie.split(";")[0]!;
        const { id: sideId } = (await createSide.json()) as { id: string };

        // Same guest can deliver to their own side
        expect(
          (
            await fetch(`${base}/api/conversations/${sideId}/deliver`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                cookie: guestCookie,
              },
              body: "{}",
            })
          ).status,
        ).toBe(200);

        // Another guest (no cookie) cannot deliver to that side
        expect(
          (
            await fetch(`${base}/api/conversations/${sideId}/deliver`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "{}",
            })
          ).status,
        ).toBe(403);
      } finally {
        await srv.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
