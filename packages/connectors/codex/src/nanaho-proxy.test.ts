import { describe, expect, test } from "bun:test";

import {
  nanahoAccountUrl,
  nanahoAccountsListUrl,
  nanahoAdminPageUrl,
  nanahoResetCreditsUrl,
} from "./endpoints.ts";
import nanahoAccountsFixture from "./fixtures/nanaho-accounts.json";
import nanahoResetCreditsFixture from "./fixtures/nanaho-reset-credits.json";
import { createCodexConnector } from "./index.ts";
import { fakeFetch, FakeRunner, json } from "./test-support.ts";

const plusAccount = nanahoAccountsFixture.accounts[1]!;
const proAccount = nanahoAccountsFixture.accounts[2]!;

describe("Nanaho Proxy connect flow", () => {
  test("asks for admin key, lists only OAuth OpenAI accounts, and issues credential on selection", async () => {
    const headersSeen: string[] = [];
    const http = fakeFetch({
      [nanahoAccountsListUrl]: () => json(nanahoAccountsFixture),
    });
    const connector = createCodexConnector({
      runner: new FakeRunner(),
      fetch: (url, init) => {
        const key = new Headers(init?.headers).get("x-admin-key");
        if (key !== null) headersSeen.push(key);
        return http.fetch(url, init);
      },
    });

    expect(connector.supportedMethods).toContain("api_key");
    expect(connector.methodAvailability?.("api_key")).toEqual({
      method: "api_key",
      available: true,
      reason: null,
      cli: null,
    });

    const step1 = await connector.beginConnect({
      attemptId: "att-nanaho-1",
      method: "api_key",
      expiresAt: Date.now() + 60_000,
    });
    expect(step1.status).toBe("next_step");
    if (step1.status !== "next_step") throw new Error("expected next_step");
    expect(step1.nextStep).toEqual({
      kind: "api_key",
      keyPageUrl: nanahoAdminPageUrl,
      fields: [{ name: "adminKey", label: "Nanaho Proxy Admin API Key", secret: true }],
    });

    const step2 = await connector.submitInput(step1.privateState, {
      kind: "api_key",
      values: { adminKey: "adm-synthetic-key" },
    });
    expect(headersSeen).toEqual(["adm-synthetic-key"]);
    expect(step2.status).toBe("next_step");
    if (step2.status !== "next_step") throw new Error("expected select_account");
    expect(step2.nextStep).toEqual({
      kind: "select_account",
      options: [
        { id: "201", label: "Plus Work (alice@example.invalid) · plus" },
        { id: "202", label: "Pro Main (bob@example.invalid) · pro" },
        { id: "203", label: "Free Backup (carol@example.invalid) · free · Disabled" },
      ],
    });

    const step3 = await connector.submitInput(step2.privateState, {
      kind: "selection",
      id: "201",
    });
    expect(step3).toEqual({
      status: "credentials",
      credential: {
        secret: { kind: "nanaho_proxy", adminKey: "adm-synthetic-key", accountId: 201 },
        expiresAt: null,
      },
    });
  });

  test("reconnect matches existing Nanaho Proxy account without re-selecting", async () => {
    const http = fakeFetch({
      [nanahoAccountsListUrl]: () => json(nanahoAccountsFixture),
    });
    const connector = createCodexConnector({
      runner: new FakeRunner(),
      fetch: http.fetch,
    });

    const step1 = await connector.beginConnect({
      attemptId: "att-nanaho-reconnect",
      method: "api_key",
      expiresAt: Date.now() + 60_000,
      existingIdentity: {
        providerAccountId: "nanaho:202",
        workspaceId: "ws-synth-pro",
        label: "bob@example.invalid (pro)",
        assurance: "strong",
      },
    });
    if (step1.status !== "next_step") throw new Error("expected next_step");

    const step2 = await connector.submitInput(step1.privateState, {
      kind: "api_key",
      values: { adminKey: "adm-rotated-key" },
    });
    expect(step2).toEqual({
      status: "credentials",
      credential: {
        secret: { kind: "nanaho_proxy", adminKey: "adm-rotated-key", accountId: 202 },
        expiresAt: null,
      },
    });
  });

  test("classifies 401 from admin accounts list as authentication_required", async () => {
    const connector = createCodexConnector({
      runner: new FakeRunner(),
      fetch: fakeFetch({
        [nanahoAccountsListUrl]: () => json({ error: "Unauthorized" }, 401),
      }).fetch,
    });
    const step1 = await connector.beginConnect({
      attemptId: "att-nanaho-401",
      method: "api_key",
      expiresAt: Date.now() + 60_000,
    });
    if (step1.status !== "next_step") throw new Error("expected next_step");

    const step2 = await connector.submitInput(step1.privateState, {
      kind: "api_key",
      values: { adminKey: "wrong-key" },
    });
    expect(step2.status).toBe("error");
    if (step2.status === "error") {
      expect(step2.error.category).toBe("authentication_required");
    }
  });
});

describe("Nanaho Proxy identity, collection, refresh, and actions", () => {
  test("reads identity and collects 5h, 7d, Spark, credits, and reset credits for Plus", async () => {
    const observedAt = 1_797_400_000_000;
    const connector = createCodexConnector({
      runner: new FakeRunner(),
      now: () => observedAt,
      fetch: fakeFetch({
        [nanahoResetCreditsUrl(201)]: () => json(nanahoResetCreditsFixture),
        [nanahoAccountUrl(201)]: () => json(plusAccount),
      }).fetch,
    });
    const credential = {
      secret: { kind: "nanaho_proxy" as const, adminKey: "adm-synthetic-key", accountId: 201 },
      expiresAt: null,
    };

    const identity = await connector.identity(credential);
    expect(identity).toEqual({
      providerAccountId: "nanaho:201",
      workspaceId: "ws-synth-plus",
      label: "alice@example.invalid (plus)",
      assurance: "strong",
    });

    const collected = await connector.collect(credential, identity);
    expect(collected.observedAt).toBe(observedAt);
    expect(collected.label).toBe("alice@example.invalid (plus)");
    expect(collected.failures).toEqual([]);
    expect(collected.metrics).toEqual([
      {
        providerMetricKey: "rate_limit.primary_window",
        kind: "quota_percentage",
        scope: "window:18000s",
        valueText: "15",
        unit: "percent",
        resetsAt: Date.parse("2026-12-16T18:00:00Z"),
        availability: "available",
        interface: "private",
      },
      {
        providerMetricKey: "rate_limit.secondary_window",
        kind: "quota_percentage",
        scope: "window:604800s",
        valueText: "62",
        unit: "percent",
        resetsAt: Date.parse("2026-12-21T00:00:00Z"),
        availability: "available",
        interface: "private",
      },
      {
        providerMetricKey: "additional.GPT-5.3-Codex-Spark.primary_window",
        kind: "quota_percentage",
        scope: "window:18000s",
        valueText: "8",
        unit: "percent",
        resetsAt: null,
        availability: "available",
        interface: "private",
      },
      {
        providerMetricKey: "credits.balance",
        kind: "credits",
        scope: "account",
        valueText: "0",
        unit: "codex_credits",
        unlimited: false,
        availability: "available",
        interface: "private",
      },
      {
        providerMetricKey: "reset_credits.available_count",
        kind: "reset_inventory",
        scope: "account",
        valueText: "1",
        unit: "resets",
        availability: "available",
        interface: "private",
      },
    ]);
    expect(collected.resetCredits).toEqual([
      {
        providerCreditId: "rc-synth-1",
        eligible: true,
        usable: true,
        expiresAt: Date.parse("2026-12-26T05:00:00Z"),
        rawLabel: null,
      },
    ]);
  });

  test("maps 7d to primary_window when 5h is null (Pro) and falls back to account reset count if reset-credits fails", async () => {
    const connector = createCodexConnector({
      runner: new FakeRunner(),
      now: () => 1_797_400_000_000,
      fetch: fakeFetch({
        [nanahoResetCreditsUrl(202)]: () => json({ error: "unavailable" }, 503),
        [nanahoAccountUrl(202)]: () => json(proAccount),
      }).fetch,
    });
    const credential = {
      secret: { kind: "nanaho_proxy" as const, adminKey: "adm-synthetic-key", accountId: 202 },
      expiresAt: null,
    };
    const identity = await connector.identity(credential);
    const collected = await connector.collect(credential, identity);

    expect(collected.failures).toHaveLength(1);
    expect(collected.metrics.map((m) => [m.providerMetricKey, m.scope, m.valueText])).toEqual([
      ["rate_limit.primary_window", "window:604800s", "12"],
      ["credits.balance", "account", "1234.50"],
      ["reset_credits.available_count", "account", "2"],
    ]);
  });

  test("refresh is not_refreshable and performAction refuses consume_reset_credit", async () => {
    const connector = createCodexConnector({ runner: new FakeRunner() });
    const credential = {
      secret: { kind: "nanaho_proxy" as const, adminKey: "adm-synthetic-key", accountId: 201 },
      expiresAt: null,
    };

    expect(await connector.refresh(credential)).toEqual({ status: "not_refreshable" });
    expect(
      await connector.performAction?.(credential, {
        action: "consume_reset_credit",
        creditId: "rc-synth-1",
        idempotencyKey: "act-1",
      }),
    ).toEqual({
      status: "failed",
      error: {
        category: "unsupported_metric",
        class: "capability",
        message: "reset credit redemption is not supported for Nanaho Proxy accounts",
      },
    });
  });
});
