/**
 * /v1/users — current-user endpoints.
 *
 *   GET  /me           — canonical "who am I + plan + preferences"
 *   PATCH /me          — update name / locale / preferences
 *   POST /me/avatar    — upload (or replace) the profile photo
 *
 * Email is intentionally NOT writable here. Email changes must go
 * through Clerk's verified flow; the webhook in `routes/webhooks/clerk.ts`
 * reflects the new value back into Neon.
 *
 * Identity (`name`, `avatarUrl`) is two-sided: Clerk is the source of
 * truth, and we mirror via webhook. PATCH/avatar handlers therefore
 * write to Neon AND push to Clerk so the round-trip is consistent even
 * if the webhook is delayed.
 */

import { createClerkClient } from '@clerk/backend';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { eq } from 'drizzle-orm';
import { z } from 'zod';

import {
  withPreferenceDefaults,
  type MeResponse,
  DEFAULT_USER_PREFERENCES,
  type UserPreferences,
  applyAiConsentPatch,
} from '@clickfy/types';
import { users } from '@clickfy/db';

import type { AppEnv } from '../types';
import { withAuth, withCurrentUser } from '../middleware/with-auth';
import { byClerkUserId, withRateLimit } from '../middleware/with-rate-limit';
import { cancelWebSubscription, eraseUserText } from '../lib/account-deletion';

export const usersRoute = new Hono<AppEnv>();

// ─── Zod schemas ────────────────────────────────────────────────────

const appearancePatchSchema = z
  .object({
    mode: z.enum(['system', 'light', 'dark']).optional(),
    accent: z.enum(['green', 'violet', 'coral', 'citrus', 'ocean']).optional(),
  })
  .strict();

const notificationsPatchSchema = z
  .object({
    jobCompleted: z.boolean().optional(),
    productUpdates: z.boolean().optional(),
    tipsAndTutorials: z.boolean().optional(),
  })
  .strict();

const preferencesPatchSchema = z
  .object({
    appearance: appearancePatchSchema.optional(),
    notifications: notificationsPatchSchema.optional(),
    // `{ version }` records AI data-sharing consent (time stamped here,
    // never taken from the client); `null` withdraws it.
    aiConsent: z
      .object({ version: z.string().min(1).max(16) })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

const updateProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    locale: z.enum(['en', 'ar']).optional(),
    preferences: preferencesPatchSchema.optional(),
  })
  .strict();

// ─── Helpers ────────────────────────────────────────────────────────

function toMeResponse(row: typeof users.$inferSelect): MeResponse {
  return {
    id: row.id,
    clerkUserId: row.clerkUserId,
    email: row.email,
    name: row.name,
    avatarUrl: row.avatarUrl,
    locale: row.locale,
    entitlement: row.entitlement,
    creditsBalance: row.creditsBalance,
    // Same projection `GET /v1/credits/me` performs off the same row —
    // see the `MeResponse` docblock for why it is duplicated here. The
    // spendability rule MUST stay in lockstep with `routes/credits.ts`.
    creditBuckets: {
      promo: row.promoCredits,
      subscription: row.subscriptionCredits,
      topup: row.topupCredits,
    },
    topupSpendable: row.entitlement !== 'free',
    subscriptionRenewsAt: row.subscriptionRenewsAt?.toISOString() ?? null,
    subscriptionExpiresAt: row.subscriptionExpiresAt?.toISOString() ?? null,
    /** Set when a cancellation is booked: access ends here, no further charge. */
    subscriptionCancelsAt: row.subscriptionCancelsAt?.toISOString() ?? null,
    // WHERE the subscription lives. Neither Apple nor Stripe can see the
    // other's, so this is the only way a client knows whether it may sell
    // an upgrade itself or must send the user back to the other platform.
    subscriptionPlatform: row.subscriptionPlatform ?? null,
    subscriptionProductId: row.subscriptionProductId ?? null,
    preferences: withPreferenceDefaults(row.preferences),
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
  };
}

/**
 * Splits a free-form display name into Clerk's `firstName` / `lastName`.
 * Single-word names go entirely into `firstName` with `lastName = ''`.
 */
function splitName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/);
  if (parts.length <= 1) return { firstName: parts[0] ?? '', lastName: '' };
  const last = parts.pop()!;
  return { firstName: parts.join(' '), lastName: last };
}

// ─── Routes ─────────────────────────────────────────────────────────

usersRoute.get(
  '/me',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_READ, byClerkUserId),
  withCurrentUser(),
  (c) => {
    return c.json({ data: toMeResponse(c.var.user!) });
  },
);

usersRoute.patch(
  '/me',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_WRITE, byClerkUserId),
  withCurrentUser(),
  zValidator('json', updateProfileSchema),
  async (c) => {
    const current = c.var.user!;
    const body = c.req.valid('json');

    // Deep-merge the preference patch onto the current row so callers
    // only have to send the fields they're changing. `withPreferenceDefaults`
    // also guards against stale rows that pre-date a key.
    const currentPrefs = withPreferenceDefaults(current.preferences);
    const nextPrefs: UserPreferences = body.preferences
      ? {
          appearance: {
            ...currentPrefs.appearance,
            ...(body.preferences.appearance ?? {}),
          },
          notifications: {
            ...currentPrefs.notifications,
            ...(body.preferences.notifications ?? {}),
          },
          aiConsent: applyAiConsentPatch(currentPrefs.aiConsent, body.preferences.aiConsent),
        }
      : currentPrefs;

    // Mirror the name update to Clerk so identity stays consistent across
    // surfaces (Clerk-hosted UIs, JWT claims, etc.). We swallow Clerk
    // errors so a flaky Clerk API doesn't block our own DB write —
    // worst case the webhook reconciles us later.
    if (body.name !== undefined && body.name !== current.name) {
      if (c.env.CLERK_SECRET_KEY) {
        try {
          const clerk = createClerkClient({ secretKey: c.env.CLERK_SECRET_KEY });
          const { firstName, lastName } = splitName(body.name);
          await clerk.users.updateUser(current.clerkUserId, { firstName, lastName });
        } catch (err) {
          console.error('[users.patch] Clerk name sync failed (continuing):', err);
        }
      } else {
        console.warn('[users.patch] CLERK_SECRET_KEY missing — skipping Clerk name sync');
      }
    }

    const [updated] = await c.var.db
      .update(users)
      .set({
        ...(body.name !== undefined && { name: body.name }),
        ...(body.locale !== undefined && { locale: body.locale }),
        ...(body.preferences !== undefined && { preferences: nextPrefs }),
      })
      .where(eq(users.id, current.id))
      .returning();

    if (!updated) {
      return c.json(
        { error: { code: 'update_failed', message: 'User row could not be updated.' } },
        500,
      );
    }

    return c.json({ data: toMeResponse(updated) });
  },
);

// ─── Avatar upload ──────────────────────────────────────────────────

const AVATAR_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const AVATAR_MAX_BYTES = 4 * 1024 * 1024; // 4MB
const AVATAR_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

usersRoute.post(
  '/me/avatar',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_WRITE, byClerkUserId),
  withCurrentUser(),
  async (c) => {
    const bucket = c.env.UPLOADS;
    if (!bucket) {
      return c.json(
        { error: { code: 'r2_not_configured', message: 'Uploads bucket binding missing.' } },
        503,
      );
    }

    const form = await c.req.formData();
    const entry = form.get('file');

    interface UploadedFile {
      name: string;
      type: string;
      size: number;
      stream(): ReadableStream<Uint8Array>;
    }
    const isUploadedFile = (v: unknown): v is UploadedFile =>
      typeof v === 'object' &&
      v !== null &&
      typeof (v as { stream?: unknown }).stream === 'function' &&
      typeof (v as { size?: unknown }).size === 'number';

    if (!isUploadedFile(entry)) {
      return c.json(
        { error: { code: 'invalid_file', message: 'Missing `file` field.' } },
        400,
      );
    }
    if (!AVATAR_MIME.has(entry.type)) {
      return c.json(
        {
          error: {
            code: 'invalid_mime',
            message: `Allowed types: ${[...AVATAR_MIME].join(', ')}.`,
          },
        },
        400,
      );
    }
    if (entry.size > AVATAR_MAX_BYTES) {
      return c.json(
        {
          error: {
            code: 'file_too_large',
            message: `Max avatar size is ${AVATAR_MAX_BYTES / 1024 / 1024}MB.`,
          },
        },
        413,
      );
    }

    const current = c.var.user!;
    const ext = AVATAR_EXT[entry.type] ?? 'bin';
    // One stable folder per user so future cleanup (delete-account) is
    // a single `bucket.list({ prefix: 'avatars/<id>/' })`. We still use
    // a fresh uuid for the file name so old cached URLs invalidate.
    const key = `avatars/${current.id}/${crypto.randomUUID()}.${ext}`;

    await bucket.put(key, entry.stream(), {
      httpMetadata: {
        contentType: entry.type,
        cacheControl: 'public, max-age=31536000, immutable',
      },
      customMetadata: {
        uploadedBy: current.id,
        originalName: entry.name,
      },
    });

    const origin = new URL(c.req.url).origin;
    const url = `${origin}/v1/uploads/${key}`;

    // Note: we deliberately don't push the avatar back to Clerk. The
    // mobile + admin apps read avatars exclusively from `users.avatar_url`
    // (this DB row), so the R2 URL is the user-facing truth. Clerk's
    // own `image_url` will only update when the user changes it via
    // Clerk's hosted UI, in which case our webhook reconciles us.

    const [updated] = await c.var.db
      .update(users)
      .set({ avatarUrl: url })
      .where(eq(users.id, current.id))
      .returning();

    if (!updated) {
      return c.json(
        { error: { code: 'update_failed', message: 'Could not persist avatar.' } },
        500,
      );
    }

    return c.json({ data: toMeResponse(updated) });
  },
);

// ─── Account deletion (App Store guideline 5.1.1(v)) ────────────────
//
// DELETE /v1/users/me
//
// Apple and Google both require any app that lets users sign up to
// also let them DELETE their account from inside the app — not a
// redirect to a website, not "email support". Failing this is a
// straight rejection during review.
//
// What we do here, in order:
//
//   0. Cancel a web (Stripe) subscription. If that fails, stop: nothing
//      is deleted. See `lib/account-deletion.ts`.
//
//   1. Soft-delete in Neon. `is_deleted = true`, PII scrubbed (email
//      anonymised, name/avatar nulled, preferences reset), and the text
//      the user wrote — prompts, notes, project names — blanked.
//      Historical FKs (jobs, credit_ledger, admin_audit_log) are
//      preserved so ledger integrity isn't broken.
//
//   2. Schedule asset purge. `purge_assets_at = now + 30d` — the
//      existing retention cron will then drop their R2 outputs.
//      The 30-day window gives us a recovery path for accidental
//      deletions (today: manual; tomorrow: a "restore within 30d"
//      flow if we ever want one).
//
//   3. Tell Clerk to delete the user. This invalidates active
//      sessions across all their devices. If Clerk itself errors
//      we swallow it — the row is already marked deleted, so all
//      subsequent requests will 401 via `withCurrentUser` even if
//      the token is still nominally valid for a few seconds.
//
// Sign in with Apple token revocation (Apple guideline 5.1.1(v) / TN3194):
// Apple requires revoking the Apple token on deletion ONLY IF the app holds
// the refresh/access token or authorization code. We authenticate Apple via
// Clerk, so the Apple grant + tokens are held by CLERK, not us — the native
// `authorizationCode` is single-use and consumed by Clerk during sign-in, so
// we never possess a revocable token. Per Apple's own guidance, when you
// don't hold the token you satisfy the requirement by deleting the account
// data (done above) and removing the account. `clerk.users.deleteUser()`
// below removes the Clerk user that owns the Apple connection. This is the
// compliant path for a Clerk-managed Sign in with Apple integration.
//
// Once a row is marked deleted, every protected route returns
// `account_deleted` 401, so this endpoint is naturally one-shot:
// a second call from the same session can't reach the handler.
usersRoute.delete(
  '/me',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_WRITE, byClerkUserId),
  withCurrentUser(),
  async (c) => {
    const current = c.var.user!;
    const purgeAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    // 0. Stop the billing FIRST. A web subscription that outlives its
    //    account charges someone who can no longer sign in to stop it, so
    //    if Stripe cannot be reached nothing is deleted and the user is
    //    told to try again. (A store subscription is not ours to cancel;
    //    the app warns about it before asking for confirmation.)
    const web = await cancelWebSubscription(c.env, c.var.db, current);
    if (web.status === 'failed') {
      return c.json(
        {
          error: {
            code: 'subscription_cancel_failed',
            message:
              'We could not cancel your subscription, so your account was not deleted. Please try again in a moment.',
          },
        },
        503,
      );
    }

    // Email is `unique not null` in the schema, so we can't just null
    // it. We anonymise to a non-routable .invalid TLD scoped by user id
    // — guarantees uniqueness, signals intent in logs, and the RFC
    // 2606 reserved TLD ensures no real address ever collides.
    await c.var.db
      .update(users)
      .set({
        isDeleted: true,
        purgeAssetsAt: purgeAt,
        email: `deleted-${current.id}@anonymized.invalid`,
        name: null,
        avatarUrl: null,
        // Includes the AI data-sharing consent: it ends with the account.
        preferences: DEFAULT_USER_PREFERENCES,
      })
      .where(eq(users.id, current.id));

    // The text they typed goes now, not with the 30-day file purge. Not
    // allowed to fail the request: the account IS deleted at this point,
    // and the purge cron is the backstop for anything left behind.
    try {
      await eraseUserText(c.var.db, current.id);
    } catch (err) {
      console.error('[users.delete] eraseUserText failed:', err);
    }

    if (c.env.CLERK_SECRET_KEY) {
      try {
        const clerk = createClerkClient({ secretKey: c.env.CLERK_SECRET_KEY });
        await clerk.users.deleteUser(current.clerkUserId);
      } catch (err) {
        // Don't fail the request — the row is already marked deleted
        // and all subsequent traffic will be rejected. Clerk-side
        // cleanup will be reconciled by the user.deleted webhook on
        // its retry schedule (or the next manual reconciliation).
        console.error('[users.delete] Clerk deleteUser failed:', err);
      }
    } else {
      console.warn('[users.delete] CLERK_SECRET_KEY missing — Clerk row not deleted');
    }

    return c.body(null, 204);
  },
);
