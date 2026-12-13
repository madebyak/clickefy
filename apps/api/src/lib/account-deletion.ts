/**
 * Deleting an account, in two moments.
 *
 * AT ONCE — the account stops:
 *   - A web subscription is cancelled (`cancelWebSubscription`), BEFORE
 *     anything else: Stripe must not charge an account nobody can sign in
 *     to. If Stripe cannot be reached the request fails and the account
 *     is left whole, so the user can try again. A store subscription is
 *     not ours to cancel — only the customer can, in the App Store / Play;
 *     the app says so before it asks for confirmation.
 *   - The row is flagged deleted (every request is refused from then on),
 *     the sign-in is removed, the devices are silenced.
 *
 * AFTER `ACCOUNT_RETENTION_DAYS` — the account is cleaned:
 *   - Until then NOTHING is erased. The email, name, prompts and files
 *     stay exactly as they were, visible to staff only, so that someone
 *     who misuses the service cannot wipe the evidence by deleting their
 *     account on the way out (founder's decision, 2026-12-13).
 *   - Then the retention sweep (`purge-assets.ts`) deletes the files and
 *     calls `scrubDeletedAccount`: identity anonymised, and the text the
 *     user wrote — prompts, tool notes, project names — blanked.
 *
 * The job, ledger and payment rows themselves stay for good: they are the
 * accounting record, and nothing in them identifies a person once the
 * email, name and text are gone.
 */

import { and, eq, sql } from 'drizzle-orm';

import { deviceTokens, users } from '@clickfy/db';
import { DEFAULT_USER_PREFERENCES } from '@clickfy/types';

import type { AppEnv } from '../types';
import { makeStripe } from './stripe-client';
import { endSubscriptionAccess } from './subscription-lifecycle';

type Db = AppEnv['Variables']['db'];

/**
 * How long a deleted account's data is kept, for staff only, before it is
 * cleaned. The privacy policy and the account-deletion page state this
 * number — change them together.
 */
export const ACCOUNT_RETENTION_DAYS = 21;

/** When an account deleted now is due to be cleaned. */
export function retentionEndsAt(now: Date = new Date()): Date {
  return new Date(now.getTime() + ACCOUNT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

/** Stripe subscription states that can still take money. */
const BILLABLE = new Set(['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete']);

export type WebCancelOutcome =
  /** No web subscription to cancel. */
  | { status: 'none' }
  | { status: 'cancelled'; subscriptions: number }
  /** Stripe could not be reached or refused. The caller must not delete. */
  | { status: 'failed'; reason: string };

/**
 * Cancel every billable Stripe subscription the user holds, immediately,
 * with no final invoice. Decided from STRIPE'S list, not from our own
 * `subscription_platform` column — a customer id is enough to look, and
 * a row that says "free" while Stripe says "active" is exactly the case
 * that must not slip through.
 */
export async function cancelWebSubscription(
  env: AppEnv['Bindings'],
  db: Db,
  user: Pick<typeof users.$inferSelect, 'id' | 'stripeCustomerId' | 'subscriptionPlatform'>,
): Promise<WebCancelOutcome> {
  if (!user.stripeCustomerId) return { status: 'none' };
  if (!env.STRIPE_SECRET_KEY) {
    // Without a key nothing can be billing through this deployment's
    // Stripe either — unless the row says otherwise.
    return user.subscriptionPlatform === 'stripe'
      ? { status: 'failed', reason: 'stripe_not_configured' }
      : { status: 'none' };
  }

  let cancelled = 0;
  try {
    const stripe = makeStripe(env.STRIPE_SECRET_KEY);
    const list = await stripe.subscriptions.list({
      customer: user.stripeCustomerId,
      status: 'all',
      limit: 20,
    });
    for (const sub of list.data) {
      if (!BILLABLE.has(sub.status)) continue;
      await stripe.subscriptions.cancel(sub.id, { invoice_now: false, prorate: false });
      cancelled++;
    }
  } catch (err) {
    const e = err as { code?: string; message?: string };
    // A customer that no longer exists (deleted in the dashboard, or a
    // sandbox id on live keys) has nothing left to bill.
    if (e?.code === 'resource_missing') return { status: 'none' };
    console.error('[account-deletion] Stripe cancel failed', { userId: user.id, err: String(err) });
    return { status: 'failed', reason: e?.code ?? 'stripe_error' };
  }

  if (cancelled === 0) return { status: 'none' };

  // Do not wait for `customer.subscription.deleted`: by the time it
  // arrives the account is gone. Close the period out now; the webhook
  // finds nothing left to do.
  if (user.subscriptionPlatform === 'stripe') {
    await endSubscriptionAccess(db, user.id, 'Account deleted');
  }
  return { status: 'cancelled', subscriptions: cancelled };
}

/**
 * Stop notifying a deleted account's devices. Runs at deletion: a job
 * that finishes afterwards must not push to a phone whose account is
 * closed.
 */
export async function silenceDevices(db: Db, userId: string): Promise<void> {
  await db
    .update(deviceTokens)
    .set({ isActive: false, updatedAt: new Date() })
    .where(eq(deviceTokens.userId, userId));
}

/**
 * Clean a deleted account once its retention has ended: anonymise who it
 * was and blank what they wrote. Called by the retention sweep, after
 * the files are gone.
 *
 *   - identity: email → a non-routable `.invalid` address scoped by user
 *     id (the column is NOT NULL), name and avatar cleared, preferences
 *     reset.
 *   - `jobs.inputs`: every text input's `value` (prompts, and the text
 *     fields of a template).
 *   - `jobs.options.tool.notes`: the notes typed into a tool.
 *   - `projects.name`: user-given, and often the first words of a prompt.
 *
 * Refuses a live account, and is idempotent — running it twice changes
 * nothing the second time.
 */
export async function scrubDeletedAccount(db: Db, userId: string): Promise<void> {
  const [row] = await db
    .update(users)
    .set({
      email: `deleted-${userId}@anonymized.invalid`,
      name: null,
      avatarUrl: null,
      preferences: DEFAULT_USER_PREFERENCES,
    })
    .where(and(eq(users.id, userId), eq(users.isDeleted, true)))
    .returning();
  if (!row) return; // not a deleted account — touch nothing

  await db.execute(sql`
    UPDATE jobs SET inputs = (
      SELECT COALESCE(
        jsonb_object_agg(
          e.key,
          CASE
            WHEN e.value->>'kind' = 'text' THEN jsonb_set(e.value, '{value}', '""'::jsonb)
            ELSE e.value
          END
        ),
        '{}'::jsonb
      )
      FROM jsonb_each(jobs.inputs) AS e
    )
    WHERE user_id = ${userId}::uuid
      AND EXISTS (
        SELECT 1 FROM jsonb_each(jobs.inputs) AS t
        WHERE t.value->>'kind' = 'text' AND COALESCE(t.value->>'value', '') <> ''
      )
  `);
  await db.execute(sql`
    UPDATE jobs SET options = options #- '{tool,notes}'
    WHERE user_id = ${userId}::uuid AND options #> '{tool,notes}' IS NOT NULL
  `);
  await db.execute(sql`
    UPDATE projects SET name = 'Deleted' WHERE user_id = ${userId}::uuid AND name <> 'Deleted'
  `);
}
