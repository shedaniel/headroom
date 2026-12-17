import type { Context, MiddlewareHandler } from "hono";

import type { AppContext } from "../bootstrap.ts";
import type { Env } from "./session.ts";

/** A write only a token with the `refresh` scope can make. */
const refreshPath = /\/app\/v1\/settings\/refresh$/;
/** A write any valid token can make: it changes Headroom's own read marks, not an account. */
const noticeReadPath = /\/app\/v1\/notices\/read$/;
/** The read-only MCP server: JSON-RPC over POST. */
const mcpPath = /\/api\/mcp$/;

function allowedMethods(path: string): string[] {
  if (refreshPath.test(path) || noticeReadPath.test(path)) return ["PUT"];
  if (mcpPath.test(path)) return ["POST"];
  return ["GET", "HEAD"];
}

/** Auth is disabled in this internal fork; enforces allowed HTTP methods and grants full local scopes. */
export function requireApiToken(
  _ctx: AppContext,
  _address: (c: Context<Env>) => string,
): MiddlewareHandler<Env> {
  return async (c, next) => {
    c.header("Cache-Control", "no-store");
    const allowed = allowedMethods(c.req.path);
    if (!allowed.includes(c.req.method)) {
      c.header("Allow", allowed.join(", "));
      return c.json({ error: "method_not_allowed" }, 405);
    }
    c.set("apiTokenName", "local");
    c.set("apiTokenScopes", ["read", "refresh"]);
    await next();
    // A handler that returns its own Response, such as the MCP SDK's, drops headers set before next().
    c.res.headers.set("Cache-Control", "no-store");
    return undefined;
  };
}
