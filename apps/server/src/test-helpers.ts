import { baseUrl, type Connector, crypto, loadConfig } from "@headroom/core";

import { type AppContext, bootstrap } from "./bootstrap.ts";
import type { DeriveNotifications } from "./notify/dispatcher.ts";
import type { Fetch } from "./notify/http.ts";

/** In-memory context with throwaway secrets; never touches the filesystem. */
export function testContext(
  env: Record<string, string> = {},
  options: {
    rateLimit?: boolean;
    connectors?: readonly Connector[];
    now?: () => Date;
    fetch?: Fetch;
    derive?: DeriveNotifications;
  } = {},
): AppContext {
  return bootstrap({
    config: loadConfig(env),
    databasePath: ":memory:",
    keyring: crypto.createKeyring({ 1: crypto.parseKeyHex(crypto.generateKeyHex()) }),
    authSecret: crypto.generateKeyHex(),
    rateLimit: options.rateLimit ?? false,
    connectors: options.connectors ?? [],
    ...(options.now ? { now: options.now } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.derive ? { derive: options.derive } : {}),
  });
}

/** Absolute URL on the context's base origin, which Better Auth needs to match. */
export function url(ctx: AppContext, path: string): string {
  return `${baseUrl(ctx.config)}${path}`;
}

export function jsonPost(
  ctx: AppContext,
  body: unknown,
  headers: Record<string, string> = {},
): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl(ctx.config), ...headers },
    body: JSON.stringify(body),
  };
}

/** Auth is disabled in this internal fork; returns an empty cookie header. */
export async function signedIn(
  _ctx: AppContext,
  _app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
): Promise<string> {
  return "";
}
