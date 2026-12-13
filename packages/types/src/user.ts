/**
 * User — profile, plan, and preferences for an end user.
 *
 * Mirrors `packages/db/src/schema/users.ts`. Defined here (not in
 * `@clickfy/db`) so the admin and mobile apps can consume it without
 * pulling in Drizzle.
 *
 * Dates arrive as ISO strings over the wire and stay as strings until a
 * presentation layer parses them.
 */

export type UserLocale = 'en' | 'ar';

/**
 * What a user is entitled to. Mirrors the `entitlement` enum in the
 * database (migration 0030).
 *
 * `pro_max` is RETIRED — replaced by `ultimate` and no longer written
 * anywhere. It remains in the union only because Postgres cannot drop an
 * enum value without rewriting every table that uses it, so old rows
 * could in principle still carry it.
 */
export type UserEntitlement =
  | 'free'
  | 'basic'
  | 'creator'
  | 'pro'
  | 'ultimate'
  | 'pro_max'
  | 'admin';

/**
 * The paid tiers, cheapest first. This is the ladder: its ORDER is what
 * decides whether a plan change is an upgrade or a downgrade, so the two
 * must never be assumed from price — a yearly Basic costs more than a
 * monthly Ultimate.
 */
export const PAID_TIERS = ['basic', 'creator', 'pro', 'ultimate'] as const;
export type PaidTier = (typeof PAID_TIERS)[number];

/**
 * The entitlements an admin may ASSIGN, in ladder order.
 *
 * `pro_max` is excluded (retired), and so is `admin` — that is a role
 * granted through the team screen, not a plan someone can be put on.
 *
 * Every admin surface should render THIS list rather than its own copy.
 * Three of them had drifted to `['free', 'pro', 'pro_max']`, which meant
 * that after the four-tier migration an admin could not grant Basic,
 * Creator or Ultimate at all, while still being offered a tier that no
 * longer exists.
 */
export const ASSIGNABLE_ENTITLEMENTS = ['free', ...PAID_TIERS] as const;
export type AssignableEntitlement = (typeof ASSIGNABLE_ENTITLEMENTS)[number];

/**
 * Where an entitlement sits on the ladder. Free is 0, the paid tiers climb
 * from 1, and `admin` sits above everything.
 *
 * `pro_max` ranks with `ultimate`, the tier that replaced it, so a legacy
 * row compares sensibly instead of falling off the bottom.
 */
export function tierRank(entitlement: UserEntitlement): number {
  if (entitlement === 'admin') return PAID_TIERS.length + 1;
  if (entitlement === 'pro_max') return PAID_TIERS.indexOf('ultimate') + 1;
  const i = (PAID_TIERS as readonly string[]).indexOf(entitlement);
  return i === -1 ? 0 : i + 1;
}

/** Which direction a move from one tier to another goes. */
export function planDirection(
  from: UserEntitlement,
  to: UserEntitlement,
): 'current' | 'upgrade' | 'downgrade' {
  const a = tierRank(from);
  const b = tierRank(to);
  if (a === b) return 'current';
  return b > a ? 'upgrade' : 'downgrade';
}

export type ThemeMode = 'system' | 'light' | 'dark';

/**
 * Accent palette key. Kept aligned with `packages/ui/src/tokens/accents.ts`.
 * If a new accent ships in the UI package, add it here too — the API's
 * Zod validator will reject anything unknown otherwise.
 */
export type ThemeAccent = 'green' | 'violet' | 'coral' | 'citrus' | 'ocean';

/**
 * Per-user appearance preferences. Stored server-side so a user's
 * theme/accent follows them across devices.
 */
export interface UserAppearancePreferences {
  mode: ThemeMode;
  accent: ThemeAccent;
}

/**
 * Per-user notification preferences. We default everything ON so existing
 * users keep getting transactional emails; users can opt out from the
 * profile screen.
 */
export interface UserNotificationPreferences {
  /** Push/email when a generation job completes. */
  jobCompleted: boolean;
  /** Product announcements, new templates, paywall promos. */
  productUpdates: boolean;
  /** "How to get the most out of Clickfy" content. */
  tipsAndTutorials: boolean;
}

/**
 * The AI data-sharing disclosure a consent refers to. Bump it when the
 * list of providers, or what is sent to them, changes materially — a
 * record for an older version no longer counts and the user is asked
 * again.
 *
 *   v1  Google, Kling, BytePlus (device-only, never reached the server)
 *   v2  + OpenAI, fal, ElevenLabs; audio named among the inputs
 */
export const AI_CONSENT_VERSION = 'v2';

/**
 * The user's agreement to have their inputs sent to third-party AI
 * providers (App Store 5.1.2(i), Google Play AI-generated content
 * policy). Kept on the account, not just the device, so there is a
 * record of it, so it follows the user to a new phone, and so
 * withdrawing it is a real act. `acceptedAt` is stamped by the server.
 */
export interface AiConsentRecord {
  version: string;
  acceptedAt: string;
}

export interface UserPreferences {
  appearance: UserAppearancePreferences;
  notifications: UserNotificationPreferences;
  /** Null until given, and again after it is withdrawn. */
  aiConsent: AiConsentRecord | null;
}

/**
 * Canonical defaults — the API stamps this onto the row when a user is
 * created and any reader uses it to backfill missing keys (forward
 * compatibility when we add new toggles in a later release).
 */
export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  appearance: {
    mode: 'system',
    accent: 'green',
  },
  notifications: {
    jobCompleted: true,
    productUpdates: true,
    tipsAndTutorials: true,
  },
  aiConsent: null,
};

/**
 * Deep-merge helper: takes whatever shape we read from the DB (possibly
 * a partial / outdated structure from an older client) and fills in any
 * missing keys with the current defaults. Pure — does not mutate input.
 */
export function withPreferenceDefaults(
  partial: Partial<UserPreferences> | null | undefined,
): UserPreferences {
  return {
    appearance: {
      ...DEFAULT_USER_PREFERENCES.appearance,
      ...(partial?.appearance ?? {}),
    },
    notifications: {
      ...DEFAULT_USER_PREFERENCES.notifications,
      ...(partial?.notifications ?? {}),
    },
    aiConsent: partial?.aiConsent ?? null,
  };
}

/**
 * Patch shape — what `PATCH /v1/users/me` accepts. Every section is
 * optional, and within each section every key is optional. The server
 * deep-merges the patch onto the current row.
 */
export interface UserPreferencesPatch {
  appearance?: Partial<UserAppearancePreferences>;
  notifications?: Partial<UserNotificationPreferences>;
  /**
   * `{ version }` records consent to that version of the disclosure (the
   * server stamps the time); `null` withdraws it. Omitted = unchanged.
   */
  aiConsent?: { version: string } | null;
}

/**
 * The `aiConsent` value a patch leaves behind. One function so the
 * server and the apps' optimistic caches cannot drift apart.
 */
export function applyAiConsentPatch(
  current: AiConsentRecord | null,
  patch: UserPreferencesPatch['aiConsent'],
  now: Date = new Date(),
): AiConsentRecord | null {
  if (patch === undefined) return current;
  if (patch === null) return null;
  // Agreeing again to the version already on record keeps the original
  // date — the record says when consent was first given.
  if (current && current.version === patch.version) return current;
  return { version: patch.version, acceptedAt: now.toISOString() };
}

/**
 * Body for `PATCH /v1/users/me`. Email is intentionally absent — email
 * changes must go through Clerk's verified flow and are reflected back
 * via the webhook. Avatar is updated through a dedicated upload endpoint.
 */
export interface UpdateProfileInput {
  name?: string;
  locale?: UserLocale;
  preferences?: UserPreferencesPatch;
}

/**
 * Per-bucket credit balances. Mirrors the three `users` columns whose
 * sum is `creditsBalance` (enforced by the `users_balance_matches_buckets`
 * CHECK constraint). See `CreditBucket` in `@clickfy/db` for what each
 * bucket means and when it is spendable.
 */
export interface CreditBuckets {
  promo: number;
  subscription: number;
  topup: number;
}

/**
 * `GET /v1/users/me` response payload (the `data` field of the envelope).
 * The shape returned to mobile + admin clients.
 *
 * `creditBuckets` / `topupSpendable` are the same values `GET /v1/credits/me`
 * returns. They live here too because both endpoints are pure projections
 * of the SAME already-loaded `users` row — a client that wanted the
 * breakdown was paying for a second request and a second DB read to
 * re-fetch a row it had just received. Web derives its credit menu from
 * this response; `/v1/credits/me` stays for mobile and remains the
 * canonical endpoint for the standalone credits screen.
 */
export interface MeResponse {
  id: string;
  clerkUserId: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  locale: UserLocale;
  entitlement: UserEntitlement;
  creditsBalance: number;
  creditBuckets: CreditBuckets;
  /** False for free users — the top-up bucket is locked until they resubscribe. */
  topupSpendable: boolean;
  subscriptionRenewsAt: string | null;
  subscriptionExpiresAt: string | null;
  /** Set once a cancellation is booked (here or in Stripe's portal): access
   *  ends at this instant and nothing more is charged. Null while the plan
   *  continues. */
  subscriptionCancelsAt: string | null;
  /**
   * WHERE the subscription lives: 'stripe' | 'app_store' | 'play_store',
   * or null when there isn't one.
   *
   * Neither Apple nor Stripe can see the other's subscriptions, so this is
   * the only way a client knows whether it may sell an upgrade itself or
   * must send the user back to the platform that owns the subscription —
   * which is what stops someone paying twice for the same plan.
   */
  subscriptionPlatform: 'stripe' | 'app_store' | 'play_store' | null;
  /** The exact product they are on, so a paywall can mark it as current. */
  subscriptionProductId: string | null;
  preferences: UserPreferences;
  createdAt: string;
  lastSeenAt: string;
}

// ─── Admin: users management ────────────────────────────────────────

/**
 * Reasons a row can land in `credit_ledger`. Mirror of the DB enum in
 * `packages/db/src/schema/enums.ts`.
 */
export type CreditReason =
  | 'purchase'
  | 'subscription_grant'
  | 'job_charge'
  | 'refund'
  | 'admin_adjust'
  | 'signup_bonus'
  | 'daily_free'
  | 'weekly_refresh'
  | 'broadcast_grant'
  | 'subscription_reset'
  | 'voice_charge';

/**
 * Single row in the admin users table. Augments the Neon `users` row
 * with cheap-to-compute aggregates the dashboard surfaces by default.
 */
export interface AdminUserListItem {
  id: string;
  clerkUserId: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  locale: UserLocale;
  entitlement: UserEntitlement;
  creditsBalance: number;
  subscriptionRenewsAt: string | null;
  subscriptionExpiresAt: string | null;
  isDeleted: boolean;
  purgeAssetsAt: string | null;
  createdAt: string;
  lastSeenAt: string;

  /** Lifetime jobs count (all statuses). */
  jobsCount: number;
  /**
   * Lifetime credits spent, expressed as a positive integer.
   * Derived as `-SUM(delta) WHERE delta < 0` so refunds + admin grants
   * don't deflate the spend metric.
   */
  creditsSpent: number;
}

export interface AdminUserListResponse {
  data: AdminUserListItem[];
  nextCursor: string | null;
  total: number | null;
}

/**
 * Subset of Clerk's user record we actually surface in the detail
 * drawer. Pulled live from `@clerk/backend` per request — so reflects
 * current state (banned, MFA, etc.) without webhook lag.
 */
export interface AdminUserClerkSnapshot {
  id: string;
  primaryEmail: string | null;
  primaryEmailVerified: boolean;
  primaryPhone: string | null;
  imageUrl: string | null;
  username: string | null;
  banned: boolean;
  locked: boolean;
  twoFactorEnabled: boolean;
  passwordEnabled: boolean;
  totpEnabled: boolean;
  externalAccounts: Array<{
    provider: string;
    emailAddress: string | null;
  }>;
  lastSignInAt: string | null;
  lastActiveAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Lightweight job summary embedded in the user detail drawer. */
export interface AdminUserJobSummary {
  id: string;
  /** Null for prompt-first "create" jobs, which have no template. */
  templateId: string | null;
  templateTitle: string | null;
  status: 'queued' | 'processing' | 'completed' | 'failed' | 'purged';
  createdAt: string;
  completedAt: string | null;
}

export interface AdminCreditLedgerEntry {
  id: string;
  delta: number;
  reason: CreditReason;
  balanceAfter: number;
  jobId: string | null;
  revenueCatTransactionId: string | null;
  note: string | null;
  createdAt: string;
}

export interface AdminUserDetail extends AdminUserListItem {
  preferences: UserPreferences;
  /** Null when Clerk lookup fails (e.g. user was hard-deleted in Clerk). */
  clerk: AdminUserClerkSnapshot | null;
  recentJobs: AdminUserJobSummary[];
  recentLedger: AdminCreditLedgerEntry[];
}

/** Body for `POST /v1/admin/users/:id/credits`. */
export interface AdjustCreditsInput {
  /** Signed integer. Positive grants credits, negative deducts. */
  delta: number;
  /** Optional human-readable note persisted on the ledger row. */
  note?: string;
}

/** Body for `PATCH /v1/admin/users/:id/entitlement`. */
export interface SetEntitlementInput {
  entitlement: UserEntitlement;
}
