import { z } from "zod";

import {
  cliAvailability,
  type ActionRequest,
  type ActionResult,
  type BeginConnectOptions,
  type Capability,
  type ClassifiedError,
  type CollectResult,
  type ConnectProgress,
  type Connector,
  ConnectorError,
  type DisconnectResult,
  type Identity,
  type LoginRunner,
  type MetricObservation,
  type RefreshResult,
  type ResetCreditObservation,
  type StoredCredential,
  type SubmitInput,
  awaitCliStep,
  classified,
  classifyUnknown,
  decodeJwt,
  expiryOf,
  finishCliLogin,
  retryAfterMs,
  throwForStatus,
  timeoutFetch,
} from "@headroom/core";

import {
  cli,
  clientId,
  consumeResetCreditBody,
  consumeResetCreditUrl,
  nanahoAccountUrl,
  nanahoAccountsListUrl,
  nanahoAdminPageUrl,
  nanahoHeaders,
  nanahoResetCreditsUrl,
  resetCreditsHeaders,
  resetCreditsUrl,
  tokenUrl,
  usageHeaders,
  usageUrl,
} from "./endpoints.ts";
import {
  authFileSchema,
  codexCredentialSchema,
  idTokenClaimsSchema,
  nanahoAccountSchema,
  nanahoAccountsListSchema,
  refreshErrorSchema,
  refreshResponseSchema,
  consumeResetCreditResponseSchema,
  resetCreditsResponseSchema,
  storedCodexCredentialSchema,
  usageResponseSchema,
  type CodexCredential,
  type NanahoAccount,
  type NanahoProxyCredential,
  type StoredCodexCredential,
  type UsageResponse,
} from "./schemas.ts";

export const codexConnectorVersion = "0.2.0";

/** Minimal fetch shape so tests can substitute a stub without casts. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface CodexConnectorOptions {
  readonly runner: LoginRunner;
  readonly fetch?: FetchLike;
  /** Absolute path of the pinned codex binary; defaults to resolving `codex` on the runner's PATH. */
  readonly codexBinary?: string;
  readonly now?: () => number;
}

const privateStateSchema = z.union([
  z.object({
    kind: z.literal("nanaho_key"),
    attemptId: z.string(),
    existingAccountId: z.number().int().positive().nullable(),
  }),
  z.object({
    kind: z.literal("nanaho_select"),
    attemptId: z.string(),
    adminKey: z.string().min(1),
    accountIds: z.array(z.number().int().positive()),
  }),
  z.object({ attemptId: z.string() }),
]);

function isNanahoCredential(secret: StoredCodexCredential): secret is NanahoProxyCredential {
  return "kind" in secret;
}

function parseNanahoProviderAccountId(providerAccountId: string): number | null {
  const match = /^nanaho:(\d+)$/.exec(providerAccountId);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function isNanahoOpenAiAccount(account: NanahoAccount): boolean {
  if (account.account_type !== undefined) return account.account_type === "oauth";
  return account.plan_type !== "api";
}

function nanahoLabelOf(account: NanahoAccount): string {
  const email = account.email?.trim() || undefined;
  const name = account.name?.trim() || undefined;
  const who = email ?? name ?? `Account ${account.id}`;
  const plan = account.plan_type?.trim() || undefined;
  return [who, plan ? `(${plan})` : ""].filter(Boolean).join(" ");
}

function formatNanahoOptionLabel(account: NanahoAccount): string {
  const name = account.name?.trim() || undefined;
  const email = account.email?.trim() || undefined;
  const plan = account.plan_type?.trim() || undefined;
  const primary =
    name && email && name !== email
      ? `${name} (${email})`
      : (email ?? name ?? `Account ${account.id}`);
  const parts = [primary];
  if (plan) parts.push(plan);
  if (account.enabled === false) parts.push("Disabled");
  return parts.join(" · ");
}

/** Shared between `cli_login` and `import`: turn an auth.json body into a stored credential. */
export function credentialFromAuthFile(contents: string): StoredCredential {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new ConnectorError("invalid_response", "the pasted file is not JSON");
  }
  const file = authFileSchema.safeParse(parsed);
  if (!file.success) {
    throw new ConnectorError(
      "invalid_response",
      "the file is not a Codex auth.json with ChatGPT tokens",
    );
  }
  const credential: CodexCredential = {
    idToken: file.data.tokens.id_token,
    accessToken: file.data.tokens.access_token,
    refreshToken: file.data.tokens.refresh_token,
    accountId: file.data.tokens.account_id ?? accountIdFromIdToken(file.data.tokens.id_token),
  };
  return { secret: credential, expiresAt: expiryOf(credential.accessToken) };
}

export function createCodexConnector(options: CodexConnectorOptions): Connector {
  const http: FetchLike = options.fetch ?? timeoutFetch();
  const now = options.now ?? (() => Date.now());
  const runner = options.runner;

  const finishLogin = (attemptId: string): Promise<ConnectProgress> =>
    finishCliLogin(runner, attemptId, {
      parse: credentialFromAuthFile,
      pollAfterMs: 3000,
      expiredMessage: "the one-time code expired",
    });

  return {
    provider: "codex",
    version: codexConnectorVersion,
    interface: "private",
    supportedMethods: ["cli_login", "import", "api_key"],

    methodAvailability: (method) =>
      cliAvailability(method, cli.command[0], options.codexBinary ?? cli.command[0]),

    async beginConnect(begin: BeginConnectOptions): Promise<ConnectProgress> {
      if (begin.method === "api_key") {
        const existingAccountId = begin.existingIdentity
          ? parseNanahoProviderAccountId(begin.existingIdentity.providerAccountId)
          : null;
        return {
          status: "next_step",
          nextStep: {
            kind: "api_key",
            keyPageUrl: nanahoAdminPageUrl,
            fields: [{ name: "adminKey", label: "Nanaho Proxy Admin API Key", secret: true }],
          },
          privateState: {
            kind: "nanaho_key",
            attemptId: begin.attemptId,
            existingAccountId,
          },
        };
      }
      if (begin.method === "import") {
        return {
          status: "next_step",
          nextStep: {
            kind: "paste_file",
            expectedFileName: "auth.json",
            hint: "From $CODEX_HOME (default ~/.codex) after `codex login`. Headroom encrypts it and never writes it back.",
          },
          privateState: { attemptId: begin.attemptId },
        };
      }
      runner.start({
        attemptId: begin.attemptId,
        command: [options.codexBinary ?? cli.command[0], ...cli.command.slice(1)],
        homeVariable: cli.homeVariable,
        credentialFile: cli.credentialFile,
        timeoutMs: Math.min(cli.timeoutMs, Math.max(1000, begin.expiresAt - now())),
      });
      const result = await awaitCliStep(runner, begin.attemptId, {
        parse: parseDeviceStep,
        now,
        timeoutMs: 20_000,
        missing: "codex did not print a device code",
      });
      if ("error" in result) return { status: "error", error: result.error };
      const step = result.step;
      return {
        status: "next_step",
        nextStep: {
          kind: "device_code",
          verificationUrl: step.url,
          userCode: step.code,
          expiresAt: begin.expiresAt,
        },
        privateState: { attemptId: begin.attemptId },
      };
    },

    async submitInput(privateState: unknown, input: SubmitInput): Promise<ConnectProgress> {
      const state = privateStateSchema.safeParse(privateState);
      if (input.kind === "api_key") {
        if (!state.success || !("kind" in state.data) || state.data.kind !== "nanaho_key") {
          return {
            status: "error",
            error: classified("internal_error", "attempt state missing"),
          };
        }
        const adminKey = input.values["adminKey"]?.trim();
        if (!adminKey) {
          return {
            status: "error",
            error: classified("invalid_response", "admin API key is required"),
          };
        }
        try {
          const response = await http(nanahoAccountsListUrl, {
            headers: nanahoHeaders(adminKey),
          });
          throwForStatus(response, "nanaho proxy accounts");
          const parsed = nanahoAccountsListSchema.safeParse(
            await response.json().catch(() => null),
          );
          if (!parsed.success) {
            return {
              status: "error",
              error: classified("invalid_response", "Nanaho Proxy account list shape changed"),
            };
          }
          const eligible = parsed.data.accounts
            .filter(isNanahoOpenAiAccount)
            .toSorted(
              (a, b) => Number(b.enabled !== false) - Number(a.enabled !== false) || a.id - b.id,
            );
          const existingAccountId = state.data.existingAccountId;
          if (existingAccountId !== null) {
            const matched = eligible.find((account) => account.id === existingAccountId);
            if (!matched) {
              return {
                status: "error",
                error: classified(
                  "identity_mismatch",
                  "that account was not found on Nanaho Proxy",
                ),
              };
            }
            const secret: NanahoProxyCredential = {
              kind: "nanaho_proxy",
              adminKey,
              accountId: matched.id,
            };
            return { status: "credentials", credential: { secret, expiresAt: null } };
          }
          if (eligible.length === 0) {
            return {
              status: "error",
              error: classified("invalid_response", "no OpenAI accounts found on Nanaho Proxy"),
            };
          }
          return {
            status: "next_step",
            nextStep: {
              kind: "select_account",
              options: eligible.map((account) => ({
                id: String(account.id),
                label: formatNanahoOptionLabel(account),
              })),
            },
            privateState: {
              kind: "nanaho_select",
              attemptId: state.data.attemptId,
              adminKey,
              accountIds: eligible.map((account) => account.id),
            },
          };
        } catch (error) {
          return { status: "error", error: classifyUnknown(error) };
        }
      }
      if (input.kind === "selection") {
        if (!state.success || !("kind" in state.data) || state.data.kind !== "nanaho_select") {
          return {
            status: "error",
            error: classified("internal_error", "attempt state missing"),
          };
        }
        const accountId = Number(input.id);
        if (!Number.isSafeInteger(accountId) || !state.data.accountIds.includes(accountId)) {
          return {
            status: "error",
            error: classified("selection_required", "choose one of the listed accounts"),
          };
        }
        const secret: NanahoProxyCredential = {
          kind: "nanaho_proxy",
          adminKey: state.data.adminKey,
          accountId,
        };
        return { status: "credentials", credential: { secret, expiresAt: null } };
      }
      if (input.kind !== "file") {
        return {
          status: "error",
          error: classified("invalid_response", "expected a pasted auth.json"),
        };
      }
      try {
        return {
          status: "credentials",
          credential: credentialFromAuthFile(input.contents),
        };
      } catch (error) {
        return { status: "error", error: classifyUnknown(error) };
      }
    },

    pollConnect(privateState: unknown): Promise<ConnectProgress> {
      const parsed = privateStateSchema.safeParse(privateState);
      if (!parsed.success) {
        return Promise.resolve({
          status: "error",
          error: classified("internal_error", "attempt state missing"),
        });
      }
      return finishLogin(parsed.data.attemptId);
    },

    async cancelConnect(privateState: unknown): Promise<void> {
      const parsed = privateStateSchema.safeParse(privateState);
      if (parsed.success && !("kind" in parsed.data)) await runner.cleanup(parsed.data.attemptId);
    },

    async identity(credential: StoredCredential): Promise<Identity> {
      const secret = storedCodexCredentialSchema.parse(credential.secret);
      if (isNanahoCredential(secret)) {
        const response = await http(nanahoAccountUrl(secret.accountId), {
          headers: nanahoHeaders(secret.adminKey),
        });
        throwForStatus(response, "nanaho proxy account");
        const parsed = nanahoAccountSchema.safeParse(await response.json().catch(() => null));
        if (!parsed.success) {
          throw new ConnectorError(
            "invalid_response",
            "Nanaho Proxy account response shape changed",
          );
        }
        return {
          providerAccountId: `nanaho:${parsed.data.id}`,
          workspaceId:
            parsed.data.effective_workspace_id ?? parsed.data.chatgpt_account_id ?? "nanaho",
          label: nanahoLabelOf(parsed.data),
          assurance: "strong",
        };
      }
      return identityOf(credential);
    },

    upgradeIdentity(credential: StoredCredential, stored: Identity): Identity | null {
      const secret = storedCodexCredentialSchema.safeParse(credential.secret);
      if (secret.success && isNanahoCredential(secret.data)) return null;
      // Up to 0.1.8 the ChatGPT account id, which is the workspace, was the whole key.
      if (stored.workspaceId !== null) return null;
      const current = identityOf(credential);
      return current.workspaceId === stored.providerAccountId ? current : null;
    },

    capabilities(): Promise<readonly Capability[]> {
      const sourceInspected = {
        interface: "private" as const,
        evidenceLevel: "source_inspected" as const,
      };
      const validated = { interface: "private" as const, evidenceLevel: "validated" as const };
      return Promise.resolve([
        { metricOrAction: "rate_limit.primary_window", availability: "available", ...validated },
        {
          metricOrAction: "rate_limit.secondary_window",
          availability: "available",
          ...sourceInspected,
          reason: "null on the validated Pro account, which has one window",
        },
        {
          metricOrAction: "additional_rate_limits",
          availability: "available",
          ...sourceInspected,
          reason: "null on the validated account; present only with model-specific limits",
        },
        { metricOrAction: "credits", availability: "available", ...validated },
        {
          metricOrAction: "reset_credits",
          availability: "available",
          ...validated,
          reason: "count read from the usage body; the detail route is best effort",
        },
        {
          metricOrAction: "reset_credits.consume",
          availability: "available",
          ...sourceInspected,
          reason:
            "owner-triggered only, behind the owner's Allow Account Actions setting; the direct route is source-inspected and unvalidated until the owner runs one",
        },
      ]);
    },

    async collect(credential: StoredCredential): Promise<CollectResult> {
      const secret = storedCodexCredentialSchema.parse(credential.secret);
      if (isNanahoCredential(secret)) {
        const response = await http(nanahoAccountUrl(secret.accountId), {
          headers: nanahoHeaders(secret.adminKey),
        });
        throwForStatus(response, "nanaho proxy account");
        const account = nanahoAccountSchema.safeParse(await response.json().catch(() => null));
        if (!account.success) {
          throw new ConnectorError(
            "invalid_response",
            "Nanaho Proxy account response shape changed",
          );
        }
        const observedAt = now();
        const metrics = nanahoMetricsFrom(account.data);
        const failures: ClassifiedError[] = [];
        let resetCredits: ResetCreditObservation[] | undefined;
        try {
          const credits = await http(nanahoResetCreditsUrl(secret.accountId), {
            headers: nanahoHeaders(secret.adminKey),
          });
          throwForStatus(credits, "nanaho proxy reset credits");
          const parsed = resetCreditsResponseSchema.safeParse(
            await credits.json().catch(() => null),
          );
          if (!parsed.success) {
            throw new ConnectorError("invalid_response", "reset credits shape changed");
          }
          resetCredits = resetCreditsFrom(parsed.data.credits ?? []);
          const count = parsed.data.available_count ?? account.data.rate_limit_reset_credits;
          if (count !== undefined) metrics.push(resetInventoryMetric(count));
        } catch (error) {
          const failure = classifyUnknown(error);
          failures.push(
            failure.class === "definitive" ? { ...failure, class: "capability" } : failure,
          );
          const count = account.data.rate_limit_reset_credits;
          if (count !== undefined) metrics.push(resetInventoryMetric(count));
        }
        const label = nanahoLabelOf(account.data);
        return resetCredits === undefined
          ? { observedAt, metrics, label, failures }
          : { observedAt, metrics, resetCredits, label, failures };
      }

      const response = await http(usageUrl, {
        headers: usageHeaders(secret.accessToken, secret.accountId),
      });
      throwForStatus(response, "usage");
      const usage = usageResponseSchema.safeParse(await response.json().catch(() => null));
      if (!usage.success)
        throw new ConnectorError("invalid_response", "usage response shape changed");
      const observedAt = now();
      const metrics = metricsFrom(usage.data, observedAt);
      const failures: ClassifiedError[] = [];
      let resetCredits: ResetCreditObservation[] | undefined;
      try {
        const credits = await http(resetCreditsUrl, {
          headers: resetCreditsHeaders(secret.accessToken, secret.accountId),
        });
        throwForStatus(credits, "reset credits");
        const parsed = resetCreditsResponseSchema.safeParse(await credits.json().catch(() => null));
        if (!parsed.success)
          throw new ConnectorError("invalid_response", "reset credits shape changed");
        resetCredits = resetCreditsFrom(parsed.data.credits ?? []);
        const count =
          parsed.data.available_count ?? usage.data.rate_limit_reset_credits?.available_count;
        if (count !== undefined) metrics.push(resetInventoryMetric(count));
      } catch (error) {
        const failure = classifyUnknown(error);
        // The usage body carries the count; the detail route is best effort and never definitive here.
        failures.push(
          failure.class === "definitive" ? { ...failure, class: "capability" } : failure,
        );
        const count = usage.data.rate_limit_reset_credits?.available_count;
        if (count !== undefined) metrics.push(resetInventoryMetric(count));
      }
      return resetCredits === undefined
        ? { observedAt, metrics, failures }
        : { observedAt, metrics, resetCredits, failures };
    },

    async refresh(credential: StoredCredential): Promise<RefreshResult> {
      const secret = storedCodexCredentialSchema.parse(credential.secret);
      if (isNanahoCredential(secret)) {
        return { status: "not_refreshable" };
      }
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: secret.refreshToken,
        scope: "openid profile email",
      });
      let response: Response;
      try {
        response = await http(tokenUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body,
        });
      } catch {
        return {
          status: "transient",
          error: classified("provider_unavailable", "token endpoint unreachable"),
        };
      }
      if (response.ok) {
        const parsed = refreshResponseSchema.safeParse(await response.json().catch(() => null));
        if (!parsed.success)
          return {
            status: "transient",
            error: classified("invalid_response", "refresh response shape changed"),
          };
        const next: CodexCredential = {
          idToken: parsed.data.id_token ?? secret.idToken,
          accessToken: parsed.data.access_token,
          refreshToken: parsed.data.refresh_token ?? secret.refreshToken,
          accountId: secret.accountId,
        };
        return {
          status: "refreshed",
          credential: { secret: next, expiresAt: expiryOf(next.accessToken) },
        };
      }
      const error = refreshErrorSchema.safeParse(await response.json().catch(() => null));
      const code = error.success ? (error.data.error ?? "") : "";
      if (
        response.status === 400 ||
        response.status === 401 ||
        [
          "invalid_grant",
          "refresh_token_expired",
          "refresh_token_reused",
          "refresh_token_invalidated",
        ].includes(code)
      ) {
        return {
          status: "rejected",
          error: classified("authentication_required", refreshRejection(code, response.status)),
        };
      }
      if (response.status === 429) {
        return {
          status: "transient",
          error: classified("rate_limited", "token endpoint rate limited", retryAfterMs(response)),
        };
      }
      return {
        status: "transient",
        error: classified("provider_unavailable", `token endpoint returned ${response.status}`),
      };
    },

    supportedActions: ["consume_reset_credit"],

    /**
     * Consume one earned reset credit. Only the action service calls this, after the owner
     * confirmed the named credit and with the action row id as idempotency key. A network
     * failure after the request may have left is `uncertain`, as is a 5xx; nothing retries.
     */
    async performAction(
      credential: StoredCredential,
      request: ActionRequest,
    ): Promise<ActionResult> {
      if (request.creditId === null)
        return {
          status: "failed",
          error: classified("internal_error", "consume_reset_credit needs a credit id"),
        };
      const secret = storedCodexCredentialSchema.parse(credential.secret);
      if (isNanahoCredential(secret)) {
        return {
          status: "failed",
          error: classified(
            "unsupported_metric",
            "reset credit redemption is not supported for Nanaho Proxy accounts",
          ),
        };
      }
      let response: Response;
      try {
        response = await http(consumeResetCreditUrl, {
          method: "POST",
          headers: {
            ...resetCreditsHeaders(secret.accessToken, secret.accountId),
            "content-type": "application/json",
          },
          body: consumeResetCreditBody(request.creditId, request.idempotencyKey),
        });
      } catch {
        return {
          status: "uncertain",
          error: classified("provider_unavailable", "no response to the consume request"),
        };
      }
      if (response.ok) {
        const body = consumeResetCreditResponseSchema.safeParse(
          await response.json().catch(() => null),
        );
        return {
          status: "succeeded",
          providerReference: request.creditId,
          detail: body.success && body.data.windows_reset !== undefined ? "windows reset" : null,
        };
      }
      if (response.status === 401)
        return {
          status: "failed",
          error: classified("authentication_required", "consume returned 401"),
        };
      if (response.status === 403)
        return { status: "failed", error: classified("permission_denied", "consume returned 403") };
      if (response.status === 429)
        return {
          status: "failed",
          error: classified("rate_limited", "consume returned 429", retryAfterMs(response)),
        };
      if (response.status >= 500)
        return {
          status: "uncertain",
          error: classified("provider_unavailable", `consume returned ${response.status}`),
        };
      return {
        status: "failed",
        error: classified("invalid_response", `consume rejected with ${response.status}`),
      };
    },

    disconnect(): Promise<DisconnectResult> {
      // No documented revocation route for ChatGPT device tokens; the credential row is deleted locally.
      return Promise.resolve("local_only");
    },

    classify: classifyUnknown,
  };
}

/** Fixed wording for the refresh error codes Codex sends; the provider's own text never reaches the owner. */
const refreshRejections: Readonly<Record<string, string>> = {
  invalid_grant: "refresh rejected: the refresh token is no longer valid",
  refresh_token_expired: "refresh rejected: the refresh token expired",
  refresh_token_reused: "refresh rejected: the refresh token was already used",
  refresh_token_invalidated: "refresh rejected: the refresh token was revoked",
};

function refreshRejection(code: string, status: number): string {
  return Object.hasOwn(refreshRejections, code)
    ? refreshRejections[code]!
    : `refresh rejected: ${status}`;
}

/** Parse the two lines the CLI prints: a verification URL and a one-time code. */
export function parseDeviceStep(output: string): { url: string; code: string } | null {
  const url = /https:\/\/auth\.openai\.com\/codex\/device\S*/.exec(output)?.[0];
  const code = /\b([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\b/.exec(output)?.[1];
  return url && code ? { url, code } : null;
}

function metricsFrom(usage: UsageResponse, observedAt: number): MetricObservation[] {
  const metrics: MetricObservation[] = [];
  const windows: [string, UsageResponse["rate_limit"]][] = [["rate_limit", usage.rate_limit]];
  for (const extra of usage.additional_rate_limits ?? []) {
    const name = extra.limit_name ?? extra.metered_feature ?? "additional";
    windows.push([`additional.${name}`, extra.rate_limit]);
  }
  for (const [prefix, rateLimit] of windows) {
    for (const slot of ["primary_window", "secondary_window"] as const) {
      const window = rateLimit?.[slot];
      if (!window) continue;
      const seconds = window.limit_window_seconds;
      metrics.push({
        providerMetricKey: `${prefix}.${slot}`,
        kind: "quota_percentage",
        scope: seconds === undefined ? "window" : `window:${seconds}s`,
        valueText: window.used_percent === undefined ? null : String(window.used_percent),
        unit: "percent",
        resetsAt: resetsAtOf(window, observedAt),
        availability: window.used_percent === undefined ? "unknown" : "available",
        interface: "private",
      });
    }
  }
  if (usage.credits) {
    const balance = usage.credits.balance;
    metrics.push({
      providerMetricKey: "credits.balance",
      kind: "credits",
      scope: "account",
      valueText: balance === undefined ? null : String(balance),
      unit: "codex_credits",
      unlimited: usage.credits.unlimited ?? false,
      availability:
        balance === undefined && usage.credits.unlimited !== true ? "unknown" : "available",
      interface: "private",
    });
  }
  return metrics;
}

/** `reset_at` is an epoch second; when only `reset_after_seconds` is sent, it counts from when we observed. */
function resetsAtOf(
  window: { reset_at?: number | undefined; reset_after_seconds?: number | undefined },
  observedAt: number,
): number | null {
  if (window.reset_at !== undefined) return window.reset_at * 1000;
  if (window.reset_after_seconds !== undefined)
    return observedAt + window.reset_after_seconds * 1000;
  return null;
}

function resetCreditsFrom(
  credits: ReadonlyArray<{
    id?: string | undefined;
    status?: string | undefined;
    expires_at?: number | string | null | undefined;
    reset_type?: string | null | undefined;
    title?: string | null | undefined;
  }>,
): ResetCreditObservation[] {
  return credits.map((credit, index) => ({
    providerCreditId: credit.id ?? `credit-${index}`,
    eligible: credit.status === undefined || credit.status === "available",
    usable: credit.status === undefined || credit.status === "available",
    expiresAt: toMs(credit.expires_at ?? undefined),
    rawLabel:
      [credit.title ?? credit.reset_type ?? null, credit.status ?? null]
        .filter((part): part is string => part !== null)
        .join(", ") || null,
  }));
}

function nanahoMetricsFrom(account: NanahoAccount): MetricObservation[] {
  const metrics: MetricObservation[] = [];
  const has5h = account.usage_percent_5h !== undefined;
  const has7d = account.usage_percent_7d !== undefined;
  const window7dSeconds = account.usage_window_7d_seconds ?? 604_800;

  if (has5h) {
    metrics.push({
      providerMetricKey: "rate_limit.primary_window",
      kind: "quota_percentage",
      scope: "window:18000s",
      valueText: String(account.usage_percent_5h),
      unit: "percent",
      resetsAt: toMs(account.reset_5h_at),
      availability: "available",
      interface: "private",
    });
  }
  if (has7d) {
    metrics.push({
      providerMetricKey: has5h ? "rate_limit.secondary_window" : "rate_limit.primary_window",
      kind: "quota_percentage",
      scope: `window:${window7dSeconds}s`,
      valueText: String(account.usage_percent_7d),
      unit: "percent",
      resetsAt: toMs(account.reset_7d_at),
      availability: "available",
      interface: "private",
    });
  }
  if (account.usage_percent_spark !== undefined) {
    metrics.push({
      providerMetricKey: "additional.GPT-5.3-Codex-Spark.primary_window",
      kind: "quota_percentage",
      scope: "window:18000s",
      valueText: String(account.usage_percent_spark),
      unit: "percent",
      resetsAt: null,
      availability: "available",
      interface: "private",
    });
  }
  if (
    account.credits_valid === true &&
    (account.credits_balance !== undefined || account.credits_unlimited === true)
  ) {
    metrics.push({
      providerMetricKey: "credits.balance",
      kind: "credits",
      scope: "account",
      valueText: account.credits_balance === undefined ? null : String(account.credits_balance),
      unit: "codex_credits",
      unlimited: account.credits_unlimited ?? false,
      availability: "available",
      interface: "private",
    });
  }
  return metrics;
}

function resetInventoryMetric(count: number): MetricObservation {
  return {
    providerMetricKey: "reset_credits.available_count",
    kind: "reset_inventory",
    scope: "account",
    valueText: String(count),
    unit: "resets",
    availability: "available",
    interface: "private",
  };
}

/**
 * The member is the account and the ChatGPT account id is the workspace: Team members share a
 * ChatGPT account id. The member id falls back as the official CLI does, then to `sub`.
 */
function identityOf(credential: StoredCredential): Identity {
  const secret = codexCredentialSchema.parse(credential.secret);
  const claims = idTokenClaimsSchema.safeParse(decodeJwt(secret.idToken));
  const auth = claims.success ? claims.data["https://api.openai.com/auth"] : undefined;
  const workspaceId = secret.accountId ?? auth?.chatgpt_account_id ?? null;
  if (!workspaceId) {
    throw new ConnectorError("invalid_response", "the id token carries no ChatGPT account id");
  }
  const userId =
    auth?.chatgpt_user_id ?? auth?.user_id ?? (claims.success ? claims.data.sub : undefined);
  if (!userId) {
    throw new ConnectorError("invalid_response", "the id token carries no ChatGPT user id");
  }
  const email = claims.success ? claims.data.email : undefined;
  const plan = auth?.chatgpt_plan_type;
  return {
    providerAccountId: userId,
    workspaceId,
    label: [email ?? "Codex", plan ? `(${plan})` : ""].filter(Boolean).join(" "),
    assurance: "strong",
  };
}

function accountIdFromIdToken(idToken: string): string | null {
  const claims = idTokenClaimsSchema.safeParse(decodeJwt(idToken));
  return claims.success
    ? (claims.data["https://api.openai.com/auth"]?.chatgpt_account_id ?? null)
    : null;
}

function toMs(value: number | string | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value === "number") return value > 1e12 ? value : value * 1000;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}
