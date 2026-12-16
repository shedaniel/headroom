/**
 * Every URL, header and constant the Codex connector uses. Nothing else in the
 * connector may name a provider endpoint. Sources: docs/providers/codex.md.
 */

/** Public OAuth client id of the Codex CLI; needed for token refresh. Source-inspected in CLIProxyAPI. */
export const clientId = "app_EMoamEEZ73f0CkXaXp7hrann";

export const tokenUrl = "https://auth.openai.com/oauth/token";
export const usageUrl = "https://chatgpt.com/backend-api/wham/usage";
export const resetCreditsUrl = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";

/** Nanaho Proxy (Codex2API) admin endpoints for reading proxied OpenAI accounts. */
const nanahoBaseUrl = "https://api2.0000528.xyz";
export const nanahoAdminPageUrl = `${nanahoBaseUrl}/admin/accounts`;
export const nanahoAccountsListUrl = `${nanahoBaseUrl}/api/admin/accounts?channel=codex`;
export function nanahoAccountUrl(accountId: number): string {
  return `${nanahoBaseUrl}/api/admin/accounts/${accountId}`;
}
export function nanahoResetCreditsUrl(accountId: number): string {
  return `${nanahoBaseUrl}/api/admin/accounts/${accountId}/reset-credits`;
}
export function nanahoHeaders(adminKey: string): Record<string, string> {
  return {
    "x-admin-key": adminKey,
    accept: "application/json",
    "user-agent": "Headroom",
  };
}
/**
 * Consumes the selected earned reset credit. Source-inspected in the official Codex
 * backend client's rate_limit_resets.rs and contract test on 2026-10-23 (dossier S8/S9).
 * The action row id is sent as redeem_request_id. Live redemption remains unvalidated;
 * only the owner may validate it from the dashboard.
 */
export const consumeResetCreditUrl = `${resetCreditsUrl}/consume`;
export function consumeResetCreditBody(creditId: string, idempotencyKey: string): string {
  return JSON.stringify({
    credit_id: creditId,
    redeem_request_id: idempotencyKey,
  });
}

/** Headers the official clients send; the reset-credits route expects the desktop originator. */
export function usageHeaders(
  accessToken: string,
  accountId: string | null,
): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    accept: "application/json",
    "user-agent": "Headroom",
    ...(accountId ? { "chatgpt-account-id": accountId } : {}),
  };
}

export function resetCreditsHeaders(
  accessToken: string,
  accountId: string | null,
): Record<string, string> {
  return {
    ...usageHeaders(accessToken, accountId),
    "openai-beta": "codex-1",
    originator: "Codex Desktop",
  };
}

/** The official CLI, its headless login command, and the file it writes. */
export const cli = {
  command: ["codex", "login", "--device-auth"],
  homeVariable: "CODEX_HOME",
  credentialFile: "auth.json",
  /** The CLI says the one-time code expires in fifteen minutes. */
  timeoutMs: 15 * 60 * 1000,
} as const;
