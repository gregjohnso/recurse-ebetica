// Public/private visibility resolution and strict read-only guest route gating.
// Guests only read public sessions (plus their own zero-tool /btw side forks);
// private sessions fail closed with 404, and operator mutations fail with 403.
import { randomBytes } from "node:crypto";
import type { Exchange } from "./router";

export type ConversationVisibility = "public" | "private";

export const GUEST_COOKIE_NAME = "recurse_guest";
const GUEST_COOKIE_RE = /^[a-f0-9]{48}$/;
const GUEST_COOKIE_DAYS = 30;

export interface VisibilityRecord {
  readonly id?: unknown;
  readonly parent?: unknown;
  readonly side_of?: unknown;
  readonly visibility?: unknown;
  readonly guest_side?: unknown;
  readonly guest_session?: unknown;
}

export type GuestRouteKind =
  | "public"
  | "conv-read"
  | "conv-side-create"
  | "conv-side-write"
  | "artifact-read";

export function parseVisibility(value: unknown): ConversationVisibility | null {
  return value === "public" || value === "private" ? value : null;
}

export function newGuestSessionId(): string {
  return randomBytes(24).toString("hex");
}

export function guestCookieHeader(sessionId: string, secure = true): string {
  return `${GUEST_COOKIE_NAME}=${sessionId}; HttpOnly; Max-Age=${GUEST_COOKIE_DAYS * 86400}; Path=/; SameSite=lax${secure ? "; Secure" : ""}`;
}

export function readGuestSession(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    if (key !== GUEST_COOKIE_NAME) continue;
    const val = part.slice(eq + 1).trim();
    if (GUEST_COOKIE_RE.test(val)) return val;
  }
  return null;
}

export function guestSessionOf(ex: Exchange): string | null {
  const s = ex.state.guest_session;
  return typeof s === "string" && GUEST_COOKIE_RE.test(s) ? s : null;
}

/** Resolve effective visibility by walking ancestors to the nearest explicit override. */
export function resolveConversationVisibility(
  cid: string,
  load: (id: string) => VisibilityRecord | null,
  defaultVisibility: ConversationVisibility,
): ConversationVisibility {
  let cursor: string | null = cid;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const conv = load(cursor);
    if (!conv) return "private";
    if (typeof conv.side_of === "string" && conv.side_of) {
      cursor = conv.side_of;
      continue;
    }
    const explicit = parseVisibility(conv.visibility);
    if (explicit) return explicit;
    cursor =
      typeof conv.parent === "string" && conv.parent ? conv.parent : null;
  }
  return defaultVisibility;
}

/** True when a guest may read `cid` (a public conversation or their own guest /btw side). */
export function isGuestReadable(
  cid: string,
  guestSession: string | null,
  load: (id: string) => VisibilityRecord | null,
  defaultVisibility: ConversationVisibility,
): boolean {
  const conv = load(cid);
  if (!conv) return false;
  if (typeof conv.side_of === "string" && conv.side_of) {
    return (
      conv.guest_side === true &&
      typeof conv.guest_session === "string" &&
      guestSession !== null &&
      conv.guest_session === guestSession &&
      resolveConversationVisibility(conv.side_of, load, defaultVisibility) ===
        "public"
    );
  }
  return (
    resolveConversationVisibility(cid, load, defaultVisibility) === "public"
  );
}

/** True when a guest owns `cid` as a zero-tool /btw side of a public conversation. */
export function isGuestOwnedSide(
  cid: string,
  guestSession: string | null,
  load: (id: string) => VisibilityRecord | null,
  defaultVisibility: ConversationVisibility,
): boolean {
  const conv = load(cid);
  if (!conv || typeof conv.side_of !== "string" || !conv.side_of) return false;
  return (
    conv.guest_side === true &&
    typeof conv.guest_session === "string" &&
    guestSession !== null &&
    conv.guest_session === guestSession &&
    resolveConversationVisibility(conv.side_of, load, defaultVisibility) ===
      "public"
  );
}

const PUBLIC_GET_EXACT = new Set([
  "/",
  "/login",
  "/manifest.webmanifest",
  "/app-icon",
  "/api/version",
  "/api/status",
  "/api/themes",
  "/api/sidebar/script",
  "/api/backends",
  "/api/tree",
  "/api/tree/events",
  "/api/models",
  "/api/settings/model-list",
  "/api/settings/effort-levels",
]);

const CONV_READ_RE =
  /^\/api\/conversations\/([^/]+)(?:\/(?:view|events|files|path-image|diff|prs|skills|attachments\/[^/]+(?:\/(?:preview|thumbnail))?))?$/;
const CONV_SIDE_CREATE_RE = /^\/api\/conversations\/([^/]+)\/side$/;
const CONV_SIDE_WRITE_RE = /^\/api\/conversations\/([^/]+)\/(?:deliver|stop)$/;
const ARTIFACT_READ_RE =
  /^\/api\/artifacts(?:\/revision|\/[^/]+\/(?:file|page|versions))?$/;

export function classifyGuestRoute(
  method: string,
  normalizedPath: string,
): { kind: GuestRouteKind; cid?: string } | null {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") {
    if (
      PUBLIC_GET_EXACT.has(normalizedPath) ||
      normalizedPath.startsWith("/static/")
    )
      return { kind: "public" };
    if (ARTIFACT_READ_RE.test(normalizedPath)) return { kind: "artifact-read" };
    const convMatch = CONV_READ_RE.exec(normalizedPath);
    if (convMatch) {
      try {
        return { kind: "conv-read", cid: decodeURIComponent(convMatch[1]!) };
      } catch {
        return null;
      }
    }
    return null;
  }
  if (m === "POST") {
    if (normalizedPath === "/api/ui-timing") return { kind: "public" };
    const sideCreate = CONV_SIDE_CREATE_RE.exec(normalizedPath);
    if (sideCreate) {
      try {
        return {
          kind: "conv-side-create",
          cid: decodeURIComponent(sideCreate[1]!),
        };
      } catch {
        return null;
      }
    }
    const sideWrite = CONV_SIDE_WRITE_RE.exec(normalizedPath);
    if (sideWrite) {
      try {
        return {
          kind: "conv-side-write",
          cid: decodeURIComponent(sideWrite[1]!),
        };
      } catch {
        return null;
      }
    }
    return null;
  }
  return null;
}
