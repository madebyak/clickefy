/**
 * What deleting an account has to take care of, beyond flagging the row.
 *
 * Two things were missing from `DELETE /v1/users/me`, and both are the
 * kind a store reviewer — or a customer — finds:
 *
 *   1. A WEB SUBSCRIPTION KEPT BILLING. The account was gone and Stripe
 *      went on charging the card every month. `cancelWebSubscription`
 *      cancels it now, and it runs BEFORE anything is deleted: if Stripe
 *      cannot be reached the request fails and the account is left whole,
 *      so the user can try again. Deleting first and failing to cancel
 *      would leave someone paying for an account they cannot sign in to.
 *
 *      A store subscription cannot be cancelled by us — only the customer
 *      can, in the App Store / Play. The app says so before it asks for
 *      confirmation (`profile.danger.confirmStore*`).
 *
 *   2. THE PROMPTS STAYED. Uploaded files and outputs are purged by the
 *      retention cron, but the text a user typed lived on in `jobs.inputs`
 *      under an anonymised account. `eraseUserText` blanks it, along with
 *      the other free text they wrote (tool notes, project names), and
 *      silences their devices.
 *
 * The job, ledger and payment rows themselves stay: they are the
 * accounting record, and nothing in them identifies a person once the
 * email, name and text are gone.
 */

import { eq, sql } from 'drizzle-orm';

import { deviceTokens, users } from '@clickfy/db';

import type { AppEnv } from '../types';
import { makeStripe } from './stripe-client';
import { endSubscriptionAccess } from './subscription-lifecycle';

type Db = AppEnv['Variables']['db'];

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
 * Blank the text a user wrote, and stop notifying their devices.
 *
 *   - `jobs.inputs`: every text input's `value` (prompts, and the text
 *     fields of a template). File inputs are left for the purge cron,
 *     which needs their storage keys to delete the files.
 *   - `jobs.options.tool.notes`: the notes typed into a tool.
 *   - `projects.name`: user-given, and often the first words of a prompt.
 *   - device tokens: deactivated, so a finishing job cannot push to a
 *     phone whose account no longer exists.
 *
 * Idempotent — running it on an already-erased user changes nothing.
 */
export async function eraseUserText(db: Db, userId: string): Promise<void> {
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
  await db
    .update(deviceTokens)
    .set({ isActive: false, updatedAt: new Date() })
    .where(eq(deviceTokens.userId, userId));
}
