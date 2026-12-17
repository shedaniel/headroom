import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { clientAddress, createApp } from "./app.ts";
import { testContext, url } from "./test-helpers.ts";

describe("public routes", () => {
  test("healthz and me are accessible without login in this internal fork", async () => {
    const ctx = testContext();
    const app = createApp(ctx);
    expect((await app.request(url(ctx, "/healthz"))).status).toBe(200);
    const me = await app.request(url(ctx, "/api/me"));
    expect(me.status).toBe(200);
    expect(z.object({ name: z.string() }).parse(await me.json()).name).toBe("Owner");
  });

  test("security headers restrict framing to trusted origins", async () => {
    const ctx = testContext({ HEADROOM_TRUSTED_ORIGINS: "https://app.example.com" });
    const response = await createApp(ctx).request(url(ctx, "/healthz"));
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'self' http://localhost:4323 https://app.example.com");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("img-src 'self' data: https://api.dicebear.com;");
    expect(csp).toContain("connect-src 'self';");
    expect(response.headers.get("x-frame-options")).toBeNull();
  });
});

describe("built web UI", () => {
  test("brand files are served as files; other paths fall back to index.html", async () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-web-"));
    try {
      writeFileSync(join(dir, "index.html"), "<!doctype html><title>shell</title>");
      writeFileSync(join(dir, "favicon.ico"), "ico");
      writeFileSync(join(dir, "favicon.svg"), "<svg/>");
      writeFileSync(join(dir, "manifest.webmanifest"), '{"name":"Headroom"}');
      const ctx = testContext({ HEADROOM_WEB_DIR: dir });
      const app = createApp(ctx);

      const ico = await app.request(url(ctx, "/favicon.ico"));
      expect(ico.status).toBe(200);
      expect(await ico.text()).toBe("ico");
      const svg = await app.request(url(ctx, "/favicon.svg"));
      expect(svg.headers.get("content-type")).toContain("image/svg+xml");
      const manifest = await app.request(url(ctx, "/manifest.webmanifest"));
      expect(await manifest.text()).toContain("Headroom");

      const route = await app.request(url(ctx, "/settings"));
      expect(await route.text()).toContain("shell");
      expect((await app.request(url(ctx, "/favicon.png"))).status).toBe(404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("icons allow cross-origin embedding; other responses stay same-origin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "headroom-web-"));
    try {
      writeFileSync(join(dir, "index.html"), "<!doctype html><title>shell</title>");
      writeFileSync(join(dir, "favicon.svg"), "<svg/>");
      const ctx = testContext({ HEADROOM_WEB_DIR: dir });
      const app = createApp(ctx);
      const corp = async (path: string) =>
        (await app.request(url(ctx, path))).headers.get("cross-origin-resource-policy");

      const icon = await app.request(url(ctx, "/favicon.svg"));
      expect(icon.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
      expect(icon.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
      expect(await corp("/settings")).toBe("same-origin");
      expect(await corp("/healthz")).toBe("same-origin");
      expect(await corp("/api/me")).toBe("same-origin");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("origins", () => {
  test("cross-site mutations are refused by Headroom routes", async () => {
    const ctx = testContext();
    const app = createApp(ctx);
    const cross = await app.request(url(ctx, "/api/me"), {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(cross.status).toBe(403);
  });

  test("trusted origins get CORS credentials", async () => {
    const ctx = testContext({ HEADROOM_TRUSTED_ORIGINS: "https://app.example.com" });
    const app = createApp(ctx);
    const allowed = await app.request(url(ctx, "/api/me"), {
      headers: { origin: "https://app.example.com" },
    });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");
    const denied = await app.request(url(ctx, "/api/me"), {
      headers: { origin: "https://evil.example" },
    });
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("HSTS only under an https public url", async () => {
    const insecureCtx = testContext();
    const insecure = await createApp(insecureCtx).request(url(insecureCtx, "/healthz"));
    expect(insecure.headers.get("strict-transport-security")).toBeNull();
    const secureCtx = testContext({ HEADROOM_PUBLIC_URL: "https://headroom.example.com" });
    const secure = await createApp(secureCtx).request(url(secureCtx, "/healthz"));
    expect(secure.headers.get("strict-transport-security")).toContain("max-age=31536000");
  });
});

describe("client address", () => {
  test("ignores forwarded headers unless the proxy is trusted; never trusts the internal header", () => {
    const request = new Request("http://localhost/", {
      headers: {
        "x-forwarded-for": "192.0.2.1, 198.51.100.9",
        "x-headroom-client-ip": "203.0.113.1",
      },
    });
    expect(clientAddress(request, false, () => "127.0.0.1")).toBe("127.0.0.1");
    // The proxy appends the address it saw; earlier entries are client-supplied.
    expect(clientAddress(request, true, () => "127.0.0.1")).toBe("198.51.100.9");
    expect(clientAddress(new Request("http://localhost/"), true, () => null)).toBe("unknown");
  });
});
