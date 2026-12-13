/**
 * Clerk webhook handler — keeps Neon's `users` table in sync with Clerk.
 *
 * Configure in Clerk dashboard → Webhooks → Add endpoint:
 *   URL: https://<your-worker>/v1/webhooks/clerk
 *   Subscribe to: user.created, user.updated, user.deleted
 *
 * The signing secret (`whsec_…`) is set as `CLERK_WEBHOOK_SECRET` via
 * `wrangler secret put`. We verify every payload's Svix signature before
 * trusting it — without this, an attacker could call this endpoint
 * directly to provision admin users.
 *
 * Idempotency: we use `onConflictDoUpdate` on the unique `clerk_user_id`
 * so Clerk's at-least-once retries are safe.
 */

import { Hono } from 'hono';
import { Webhook } from 'svix';
import { and, eq, sql } from 'drizzle-orm';

import { creditLedger, grantPolicies, users } from '@clickfy/db';

import type { AppEnv } from '../../types';
import { grantCredits } from '../../lib/credit-grants';
import { cancelWebSubscription, retentionEndsAt, silenceDevices } from '../../lib/account-deletion';
import { resolveOrLinkUser } from '../../lib/provision-user';

export const clerkWebhookRoute = new Hono<AppEnv>();

interface ClerkEmail {
  id: string;
  email_address: string;
}

interface ClerkUserData {
  id: string;
  email_addresses?: ClerkEmail[];
  primary_email_address_id?: string;
  first_name?: string | null;
  last_name?: string | null;
  image_url?: string;
  username?: string | null;
}

interface ClerkEvent {
  type: 'user.created' | 'user.updated' | 'user.deleted' | string;
  data: ClerkUserData & { deleted?: boolean };
}

/**
 * Welcome-bonus fallback if the `grant_policies` row is missing or
 * disabled. Set to 0 so a misconfigured DB never accidentally hands out
 * credits — the canonical amount lives in `grant_policies` where kind =
 * 'welcome' and is managed from `/admin/credits/grants`.
 */
const WELCOME_BONUS_FALLBACK = 0;

function pickPrimaryEmail(data: ClerkUserData): string | null {
  if (!data.email_addresses?.length) return null;
  const primary = data.email_addresses.find((e) => e.id === data.primary_email_address_id);
  return (primary ?? data.email_addresses[0])?.email_address ?? null;
}

function pickName(data: ClerkUserData): string | null {
  const composed = [data.first_name, data.last_name].filter(Boolean).join(' ').trim();
  return composed || data.username || null;
}

clerkWebhookRoute.post('/', async (c) => {
  const secret = c.env.CLERK_WEBHOOK_SECRET;
  if (!secret) {
    return c.json(
      {
        error: {
          code: 'webhook_unconfigured',
          message:
            'CLERK_WEBHOOK_SECRET is not set. Configure the secret before pointing Clerk here.',
        },
      },
      500,
    );
  }

  const rawBody = await c.req.text();
  const headers = {
    'svix-id': c.req.header('svix-id') ?? '',
    'svix-timestamp': c.req.header('svix-timestamp') ?? '',
    'svix-signature': c.req.header('svix-signature') ?? '',
  };

  let event: ClerkEvent;
  try {
    const wh = new Webhook(secret);
    event = wh.verify(rawBody, headers) as ClerkEvent;
  } catch (err) {
    console.warn('[clerk webhook] signature verification failed', err);
    return c.json(
      { error: { code: 'invalid_signature', message: 'Webhook signature is invalid.' } },
      400,
    );
  }

  const data = event.data;

  if (event.type === 'user.created') {
    const email = pickPrimaryEmail(data);
    if (!email) {
      console.warn('[clerk webhook] user.created had no email', data.id);
      return c.json({ ok: true, skipped: 'no email' });
    }

    // Resolve the identity: re-link a returning user's existing row (one
    // who signed up under the old Clerk instance) by verified email, or
    // create a fresh row. See `resolveOrLinkUser` for the safety rationale.
    const result = await resolveOrLinkUser(c.var.db, {
      clerkUserId: data.id,
      email,
      name: pickName(data),
      avatarUrl: data.image_url ?? null,
    });

    if (!result) {
      return c.json(
        { error: { code: 'upsert_failed', message: 'User upsert returned no row.' } },
        500,
      );
    }

    const user = result.user;

    // Welcome bonus — granted only to genuinely NEW users, exactly once,
    // idempotently (the ledger lookup is a second guard). A re-linked
    // returning user keeps whatever balance their existing row already
    // had and must not receive a fresh signup bonus. Amount is read from
    // `grant_policies` so the operator can change it from
    // `/admin/credits/grants` without a deploy.
    const existingBonus = result.created
      ? await c.var.db.query.creditLedger.findFirst({
          where: and(eq(creditLedger.userId, user.id), eq(creditLedger.reason, 'signup_bonus')),
        })
      : { id: 'skip-relinked' };

    if (!existingBonus) {
      const policy = await c.var.db.query.grantPolicies.findFirst({
        where: and(eq(grantPolicies.kind, 'welcome'), eq(grantPolicies.isActive, true)),
      });
      const amount = policy?.amount ?? WELCOME_BONUS_FALLBACK;

      if (amount > 0) {
        // One atomic statement: lot + projection + ledger. The previous
        // UPDATE-then-INSERT pair could credit a brand-new user and then
        // fail before writing the row that explains where it came from.
        // Welcome credits never expire, so no `expiresAt`.
        await grantCredits(c.var.db, {
          userId: user.id,
          class: 'promo',
          kind: 'welcome',
          amount,
          reason: 'signup_bonus',
          sourcePlatform: 'system',
          // Keyed on the user's own id: if Clerk redelivers `user.created`
          // the second grant collides on the lot's unique index and is
          // ignored, so the ledger lookup above stops being the only guard.
          sourceRef: `welcome:${user.id}`,
          metadata: { policyKind: 'welcome' },
        });
      }
    }

    return c.json({ ok: true, userId: user.id, relinked: result.relinked });
  }

  if (event.type === 'user.updated') {
    const email = pickPrimaryEmail(data);
    // Avatar reconciliation: only adopt Clerk's `image_url` if the user
    // hasn't uploaded a custom one to our R2 bucket. Avatars served via
    // `/v1/uploads/avatars/…` are user-owned and must not be clobbered by
    // a routine Clerk profile sync.
    const existing = await c.var.db.query.users.findFirst({
      where: eq(users.clerkUserId, data.id),
    });
    const isOurR2Avatar =
      !!existing?.avatarUrl && existing.avatarUrl.includes('/v1/uploads/avatars/');
    await c.var.db
      .update(users)
      .set({
        ...(email && { email }),
        name: pickName(data),
        ...(isOurR2Avatar ? {} : { avatarUrl: data.image_url ?? null }),
      })
      .where(eq(users.clerkUserId, data.id));
    return c.json({ ok: true });
  }

  if (event.type === 'user.deleted') {
    // The Clerk identity is gone. Usually that is OUR doing — the last
    // step of `DELETE /v1/users/me` — and the row is already closed with
    // its retention date set: leave it exactly as it is. Re-stamping
    // would restart the clock, and scrubbing here would erase, minutes
    // after deletion, the data that is kept for `ACCOUNT_RETENTION_DAYS`
    // so misuse can be looked into (see `lib/account-deletion.ts`).
    //
    // When the user was removed in Clerk directly (dashboard, or Clerk's
    // own account UI), this is the only notice we get: close the account
    // here on the same terms.
    //
    // Idempotent — Clerk retries this webhook on a backoff schedule.
    const row = await c.var.db.query.users.findFirst({
      where: eq(users.clerkUserId, data.id),
      columns: { id: true, isDeleted: true, stripeCustomerId: true, subscriptionPlatform: true },
    });
    if (!row) return c.json({ ok: true });

    if (!row.isDeleted) {
      await c.var.db
        .update(users)
        .set({ isDeleted: true, purgeAssetsAt: retentionEndsAt() })
        .where(eq(users.id, row.id));
      try {
        await silenceDevices(c.var.db, row.id);
      } catch (err) {
        console.error('[clerk.user.deleted] silenceDevices failed:', err);
      }
    }

    // Stripe must not go on charging an account nobody can sign in to.
    // After an in-app delete this finds nothing left to cancel. A Stripe
    // failure answers 500 so Clerk delivers again and the cancel is
    // retried — the row is already closed either way.
    const web = await cancelWebSubscription(c.env, c.var.db, row);
    if (web.status === 'failed' && web.reason !== 'stripe_not_configured') {
      return c.json(
        { error: { code: 'subscription_cancel_failed', message: 'Stripe cancel failed; retry.' } },
        500,
      );
    }
    return c.json({ ok: true });
  }

  return c.json({ ok: true, ignored: event.type });
});
