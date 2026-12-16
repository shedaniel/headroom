import { z } from "zod";

/** Shapes of every response and file the connector reads. A parse failure is `invalid_response`. */

/** `$CODEX_HOME/auth.json` as written by the official CLI. OPENAI_API_KEY logins are not accepted. */
export const authFileSchema = z.object({
  tokens: z.object({
    id_token: z.string().min(1),
    access_token: z.string().min(1),
    refresh_token: z.string().min(1),
    account_id: z.string().min(1).optional(),
  }),
  last_refresh: z.string().optional(),
});

/** The credential Headroom stores, derived from the auth file or a refresh. */
export const codexCredentialSchema = z.object({
  idToken: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  accountId: z.string().min(1).nullable(),
});
export type CodexCredential = z.infer<typeof codexCredentialSchema>;

/** Stored credential for an OpenAI account tracked through Nanaho Proxy's admin API. */
const nanahoProxyCredentialSchema = z.object({
  kind: z.literal("nanaho_proxy"),
  adminKey: z.string().min(1),
  accountId: z.number().int().positive(),
});
export type NanahoProxyCredential = z.infer<typeof nanahoProxyCredentialSchema>;

export const storedCodexCredentialSchema = z.union([
  nanahoProxyCredentialSchema,
  codexCredentialSchema,
]);
export type StoredCodexCredential = z.infer<typeof storedCodexCredentialSchema>;

/** Claims in the OpenAI id token. Only the fields Headroom reads. */
export const idTokenClaimsSchema = z.object({
  exp: z.number().int(),
  sub: z.string().optional(),
  email: z.string().optional(),
  "https://api.openai.com/auth": z
    .object({
      chatgpt_account_id: z.string().optional(),
      chatgpt_plan_type: z.string().optional(),
      chatgpt_user_id: z.string().optional(),
      user_id: z.string().optional(),
    })
    .optional(),
});

export const refreshResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  id_token: z.string().min(1).optional(),
});

export const refreshErrorSchema = z.object({
  error: z.string().optional(),
  error_description: z.string().optional(),
});

/**
 * An optional field that may also be null. The usage route sends null for parts a plan does not have (seen for
 * windows and model limits; other plans, such as Go, may do it elsewhere). Null reads as missing, so it becomes
 * unknown in the output, never a failed refresh.
 */
function maybe<T extends z.ZodType>(schema: T) {
  return schema.nullish().transform((value) => value ?? undefined);
}

const windowSchema = z
  .object({
    used_percent: maybe(z.number()),
    limit_window_seconds: maybe(z.number().int()),
    reset_at: maybe(z.number()),
    reset_after_seconds: maybe(z.number()),
  })
  .loose();

const rateLimitSchema = z
  .object({
    primary_window: maybe(windowSchema),
    secondary_window: maybe(windowSchema),
  })
  .loose();

/** `GET /wham/usage`. Loose everywhere: unknown fields are kept out of the normalized output, not rejected. */
export const usageResponseSchema = z
  .object({
    plan_type: maybe(z.string()),
    rate_limit: maybe(rateLimitSchema),
    additional_rate_limits: maybe(
      z.array(
        z
          .object({
            limit_name: maybe(z.string()),
            metered_feature: maybe(z.string()),
            rate_limit: maybe(rateLimitSchema),
          })
          .loose(),
      ),
    ),
    credits: maybe(
      z
        .object({
          balance: maybe(z.union([z.number(), z.string()])),
          has_credits: maybe(z.boolean()),
          unlimited: maybe(z.boolean()),
        })
        .loose(),
    ),
    rate_limit_reset_credits: maybe(z.object({ available_count: maybe(z.number().int()) }).loose()),
  })
  .loose();
export type UsageResponse = z.infer<typeof usageResponseSchema>;

/** `GET /wham/rate-limit-reset-credits`. Validated 2026-10-01: id, status, expiry, type and title per credit. */
export const resetCreditsResponseSchema = z
  .object({
    available_count: z.number().int().optional(),
    credits: z
      .array(
        z
          .object({
            id: z.string().optional(),
            status: z.string().optional(),
            expires_at: z.union([z.number(), z.string()]).nullable().optional(),
            reset_type: z.string().nullable().optional(),
            title: z.string().nullable().optional(),
            redeemed_at: z.union([z.number(), z.string()]).nullable().optional(),
          })
          .loose(),
      )
      .optional(),
  })
  .loose();

/** `POST /wham/rate-limit-reset-credits/consume`. Loose; the binary names `windows_reset` on the response. */
export const consumeResetCreditResponseSchema = z
  .object({ windows_reset: z.unknown().optional() })
  .loose();

/** One account entry from `GET /api/admin/accounts?channel=codex` or `GET /api/admin/accounts/:id`. */
export const nanahoAccountSchema = z
  .object({
    id: z.number().int().positive(),
    name: maybe(z.string()),
    email: maybe(z.string()),
    chatgpt_account_id: maybe(z.string()),
    effective_workspace_id: maybe(z.string()),
    plan_type: maybe(z.string()),
    account_type: maybe(z.string()),
    status: maybe(z.string()),
    enabled: maybe(z.boolean()),
    usage_percent_5h: maybe(z.number()),
    usage_percent_7d: maybe(z.number()),
    usage_percent_spark: maybe(z.number()),
    reset_5h_at: maybe(z.union([z.string(), z.number()])),
    reset_7d_at: maybe(z.union([z.string(), z.number()])),
    usage_window_7d_seconds: maybe(z.number().int()),
    rate_limit_reset_credits: maybe(z.number().int()),
    credits_valid: maybe(z.boolean()),
    credits_balance: maybe(z.union([z.number(), z.string()])),
    credits_has_credits: maybe(z.boolean()),
    credits_unlimited: maybe(z.boolean()),
  })
  .loose();
export type NanahoAccount = z.infer<typeof nanahoAccountSchema>;

export const nanahoAccountsListSchema = z
  .object({
    accounts: z.array(nanahoAccountSchema),
  })
  .loose();
