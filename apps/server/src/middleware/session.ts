import type { MiddlewareHandler } from "hono";

import type { ApiTokenScope, SessionInfo } from "@headroom/core";

import type { AppContext } from "../bootstrap.ts";

export type Env = {
  Variables: {
    session: SessionInfo;
    apiTokenName: string | null;
    /** The app token's scopes; set by requireApiToken. */
    apiTokenScopes: readonly ApiTokenScope[];
  };
};

const epoch = new Date(0);
const localOwnerSession: SessionInfo = {
  user: {
    id: "local-owner",
    name: "Owner",
    email: "owner@local",
    emailVerified: true,
    createdAt: epoch,
    updatedAt: epoch,
  },
  session: {
    id: "local-session",
    userId: "local-owner",
    token: "local",
    createdAt: epoch,
    updatedAt: epoch,
    expiresAt: new Date(8_640_000_000_000_000),
  },
};

/**
 * Auth is disabled in this internal fork; always attaches the local owner session.
 */
export function requireSession(_ctx: AppContext): MiddlewareHandler<Env> {
  return async (c, next) => {
    c.set("session", localOwnerSession);
    await next();
    return undefined;
  };
}

/**
 * Cross-site request protection for Headroom's own state-changing routes. Better Auth
 * checks its own routes against trustedOrigins. Browsers send Sec-Fetch-Site on every
 * request; a cross-site value is rejected. Clients without it must present an Origin
 * in the trusted list, or no Origin at all.
 */
export function rejectCrossSite(ctx: AppContext): MiddlewareHandler {
  return async (c, next) => {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method)) return next();
    const site = c.req.header("sec-fetch-site");
    if (site === "cross-site") return c.json({ error: "cross_site_request" }, 403);
    const origin = c.req.header("origin");
    if (origin && site !== "same-origin" && !ctx.trustedOrigins.includes(origin)) {
      return c.json({ error: "cross_site_request" }, 403);
    }
    await next();
    return undefined;
  };
}
