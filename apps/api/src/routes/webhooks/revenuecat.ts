/**
 * RevenueCat webhook handler.
 *
 * Configure in the RevenueCat dashboard → Project → Integrations →
 * Webhooks → New webhook:
 *   URL:    https://api.clickefy.ai/v1/webhooks/revenuecat
 *   Header: Authorization: Bearer <REVENUECAT_WEBHOOK_SECRET>
 *
 * Auth model: RC uses a STATIC bearer token rather than HMAC. We
 * constant-time-compare the inbound header against
 * `REVENUECAT_WEBHOOK_SECRET`.
 *
 * What each event does (the rule lives, tested, in
 * `@clickfy/types/store-subscription-policy`):
 *
 *   INITIAL_PURCHASE /     → a PAYMENT. Look the product up in
 *   RENEWAL                  `plan_products` (the same catalogue Stripe
 *                            uses, so web and mobile cannot grant
 *                            different amounts for one plan) and turn the
 *                            wallet over with `rolloverSubscriptionLots`
 *                            — carry on an upgrade, wipe on a renewal or
 *                            a downgrade, exactly as on the web.
 *   PRODUCT_CHANGE         → recorded only. RevenueCat calls it
 *                            "informative"; its `product_id` is the OLD
 *                            product. The change lands as its own RENEWAL
 *                            (at once for an upgrade, at the period end
 *                            for a downgrade).
 *   UNCANCELLATION         → auto-renew back on. Clears the booked end
 *                            date. No money moved, so no credits.
 *   CANCELLATION           → auto-renew off: remember when access ends.
 *                            With cancel_reason CUSTOMER_SUPPORT it is a
 *                            REFUND: revoke now (subscription) or claw
 *                            the credits back (pack).
 *   EXPIRATION             → back to free, the period's unspent allowance
 *                            forfeited, top-up clocks paused. Guarded so
 *                            it can only end a STORE subscription — never
 *                            a Stripe one or a comp — and never a period
 *                            newer than the one that expired.
 *   TRANSFER               → the store account's purchases moved to
 *                            another of our users. Tier, dates and the
 *                            UNSPENT part of the allowance move with it —
 *                            never a fresh allowance.
 *   NON_RENEWING_PURCHASE  → a credit pack: `credits + bonus_credits`
 *                            into the top-up bucket.
 *
 * Events from a store we do not sell through (RevenueCat's TEST_STORE,
 * PROMOTIONAL grants) are recorded and left alone.
 *
 * Idempotency & retries:
 *
 *   - `revenuecat_events.event_id` is UNIQUE. A replay of a
 *     SUCCESSFULLY processed event short-circuits (`deduped`).
 *   - A replay of a FAILED event re-processes it: on failure we record
 *     `processing_error` but leave `processed_at` NULL and return 500,
 *     so RC's retry schedule keeps re-driving the event until it lands
 *     (e.g. ops registers a missing product row). This is what makes a
 *     transient DB blip or a missing catalog row recoverable instead of
 *     a permanently lost paid grant.
 *
 * Sandbox:
 *
 *   TestFlight / sandbox purchases arrive with environment=SANDBOX.
 *   They are applied only while `RC_ALLOW_SANDBOX = "true"` (the
 *   TestFlight testing phase). At public launch the flag is flipped
 *   off and sandbox events are recorded but never grant anything —
 *   otherwise testers could farm real credits (sandbox renewals run
 *   on an accelerated clock).
 */

import { Hono } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';

import {
  creditPacks,
  payments,
  planProducts,
  plans,
  revenuecatEvents,
  users,
} from '@clickfy/db';
import {
  classifyStoreEvent,
  decideRollover,
  isStorePlatform,
  storeCashCents,
  storeGrantRef,
  storePlatformOf,
  storeProductIdCandidates,
  subscriptionLotExpiry,
  type PlanInterval,
  type StorePlatform,
  type UserEntitlement,
} from '@clickfy/types';

import {
  TOPUP_LIFETIME_MS,
  closeSubscriptionLots,
  grantCredits,
  pauseTopupClocks,
  resumeTopupClocks,
  revokeCredits,
  rolloverSubscriptionLots,
} from '../../lib/credit-grants';
import type { AppEnv } from '../../types';

type Db = AppEnv['Variables']['db'];
type RcEnvironment = 'SANDBOX' | 'PRODUCTION' | undefined;

export const revenuecatWebhookRoute = new Hono<AppEnv>();

interface RcSubscriberAttribute {
  value: string;
  updated_at_ms: number;
}

interface RcEventBody {
  event: {
    id: string;
    type: string;
    event_timestamp_ms: number;
    /** Absent on TRANSFER, which names users in the two arrays below. */
    app_user_id?: string;
    original_app_user_id?: string;
    aliases?: string[];
    transferred_from?: string[];
    transferred_to?: string[];
    /** APP_STORE | PLAY_STORE | TEST_STORE | PROMOTIONAL | STRIPE | … */
    store?: string;
    product_id?: string;
    /** PRODUCT_CHANGE only: the product being moved TO. */
    new_product_id?: string;
    /** The store's own id for this payment — the grant's idempotency key. */
    transaction_id?: string | null;
    original_transaction_id?: string | null;
    /** USD. Null when unknown, 0 for a free period, negative for a refund. */
    price?: number | null;
    entitlement_id?: string;
    entitlement_ids?: string[];
    expiration_at_ms?: number | null;
    purchased_at_ms?: number;
    price_in_purchased_currency?: number;
    currency?: string;
    /** UNSUBSCRIBE | BILLING_ERROR | DEVELOPER_INITIATED | PRICE_INCREASE | CUSTOMER_SUPPORT | UNKNOWN */
    cancel_reason?: string;
    environment?: 'SANDBOX' | 'PRODUCTION';
    subscriber_attributes?: Record<string, RcSubscriberAttribute>;
  };
  api_version?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Constant-time string compare. Avoids early-exit timing leaks that
 * could let an attacker brute-force the secret one byte at a time.
 */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

revenuecatWebhookRoute.post('/', async (c) => {
  const secret = c.env.REVENUECAT_WEBHOOK_SECRET;
  if (!secret) {
    return c.json(
      {
        error: {
          code: 'webhook_unconfigured',
          message:
            'REVENUECAT_WEBHOOK_SECRET is not set. Configure the secret before pointing RC here.',
        },
      },
      500,
    );
  }

  const authHeader = c.req.header('authorization') ?? '';
  const presented = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
  if (!presented || !safeEqual(presented, secret)) {
    console.warn('[rc webhook] auth failed');
    return c.json(
      { error: { code: 'invalid_signature', message: 'Webhook authorisation is invalid.' } },
      401,
    );
  }

  let body: RcEventBody;
  try {
    body = (await c.req.json()) as RcEventBody;
  } catch {
    return c.json({ error: { code: 'bad_json', message: 'Body is not valid JSON.' } }, 400);
  }

  const ev = body?.event;
  const action = ev?.type ? classifyStoreEvent(ev.type, ev.cancel_reason) : 'ignore';
  // A TRANSFER names its users in `transferred_from` / `transferred_to`
  // and carries no `app_user_id` at all; every other event must have one.
  const subjectId =
    ev?.app_user_id ?? (action === 'transfer' ? ev?.transferred_to?.[0] ?? ev?.transferred_from?.[0] : undefined);
  if (!ev?.id || !ev?.type || !subjectId || !ev?.event_timestamp_ms) {
    return c.json(
      { error: { code: 'malformed_event', message: 'Required event fields missing.' } },
      400,
    );
  }

  // Resolve the event to our internal user. Mobile calls
  // `Purchases.logIn(user.id)` after Clerk resolves, so `app_user_id`
  // should be our UUID. If the purchase happened a moment before that
  // (an anonymous `$RCAnonymousID:`), the UUID is in `aliases` instead —
  // RevenueCat's own advice is to search all three. Anything that is not
  // a UUID can never match and is skipped before it reaches a uuid cast.
  const candidateIds = [subjectId, ev.original_app_user_id, ...(ev.aliases ?? [])].filter(
    (id, i, all): id is string => typeof id === 'string' && UUID_RE.test(id) && all.indexOf(id) === i,
  );
  const isMatchableId = candidateIds.length > 0;
  const candidateRows = isMatchableId
    ? await c.var.db.query.users.findMany({ where: inArray(users.id, candidateIds) })
    : [];
  // In the order above: the id the event is addressed to wins.
  const userRow = candidateIds.map((id) => candidateRows.find((u) => u.id === id)).find(Boolean) ?? null;

  // Sandbox gate. During the TestFlight phase RC_ALLOW_SANDBOX="true"
  // lets test purchases exercise the full grant path; at public launch
  // the flag is removed and sandbox events are recorded but inert.
  const sandboxAllowed = c.env.RC_ALLOW_SANDBOX === 'true';
  const isSandbox = ev.environment === 'SANDBOX';

  // Idempotent audit insert. `onConflictDoNothing` means exactly one
  // delivery wins the insert even under concurrent duplicates.
  const inserted = await c.var.db
    .insert(revenuecatEvents)
    .values({
      eventId: ev.id,
      eventType: ev.type,
      appUserId: subjectId,
      userId: userRow?.id ?? null,
      productId: ev.product_id ?? null,
      entitlementId: ev.entitlement_id ?? ev.entitlement_ids?.[0] ?? null,
      payload: body as unknown as Record<string, unknown>,
      eventOccurredAt: new Date(ev.event_timestamp_ms),
    })
    .onConflictDoNothing({ target: revenuecatEvents.eventId })
    .returning();

  // Dedupe is PROCESSING-STATE-AWARE: a replay short-circuits only if
  // the prior attempt actually completed (`processed_at` set). A replay
  // of a failed attempt falls through and re-processes — this is RC's
  // retry schedule doing its job.
  let eventRowId: string;
  if (inserted.length > 0) {
    eventRowId = inserted[0]!.id;
  } else {
    const existing = await c.var.db.query.revenuecatEvents.findFirst({
      where: eq(revenuecatEvents.eventId, ev.id),
      columns: { id: true, processedAt: true },
    });
    if (!existing) {
      // Insert conflicted but the row is invisible — transient; let RC retry.
      return c.json({ error: { code: 'transient', message: 'Retry.' } }, 503);
    }
    if (existing.processedAt) {
      return c.json({ ok: true, deduped: true });
    }
    eventRowId = existing.id; // failed earlier — re-process now
  }

  const markProcessed = (note?: string) =>
    c.var.db
      .update(revenuecatEvents)
      .set({ processedAt: new Date(), processingError: note ?? null })
      .where(eq(revenuecatEvents.id, eventRowId));

  if (isSandbox && !sandboxAllowed) {
    await markProcessed('sandbox_ignored (RC_ALLOW_SANDBOX is off)');
    return c.json({ ok: true, applied: false, reason: 'sandbox_ignored' });
  }

  // Nothing to apply: closed out before the user lookup can ask RC to
  // retry an event we would only have recorded anyway.
  if (action === 'ignore' || action === 'product_change') {
    const note =
      action === 'product_change'
        ? `recorded only — ${ev.product_id ?? '?'} → ${ev.new_product_id ?? '?'} lands with its own RENEWAL`
        : `recorded only (${ev.type})`;
    await markProcessed(note);
    return c.json({ ok: true, applied: false, note });
  }

  // A purchase through a store we do not sell on. RevenueCat's own
  // TEST_STORE and PROMOTIONAL grants carry product ids that exist
  // nowhere in our catalogue; looking them up would throw and have RC
  // retry a non-purchase five times.
  const platform = storePlatformOf(ev.store);
  if (!platform && action !== 'transfer') {
    const note = `recorded only — store '${ev.store ?? 'unknown'}' is not one we sell through`;
    await markProcessed(note);
    return c.json({ ok: true, applied: false, note });
  }

  try {
    let note: string | undefined;

    if (action === 'transfer') {
      note = await applyTransfer({
        db: c.var.db,
        eventId: ev.id,
        environment: ev.environment,
        fromIds: ev.transferred_from ?? [],
        toIds: ev.transferred_to ?? [],
      });
      await markProcessed(note);
      return c.json({ ok: true, applied: true, note });
    }

    if (!userRow) {
      if (!isMatchableId) {
        // Anonymous / non-UUID id — a retry redelivers the same id, so
        // retrying is futile. Record and close out.
        await markProcessed('app_user_id is not a matchable internal user id');
        return c.json({ ok: true, applied: false, reason: 'unmatched_user' });
      }
      // Valid UUID with no row (user not provisioned yet). Leave the
      // event unprocessed and ask RC to retry — provisioning usually
      // lands within seconds.
      await c.var.db
        .update(revenuecatEvents)
        .set({ processingError: 'user not found (provisioning lag?) — retrying' })
        .where(eq(revenuecatEvents.id, eventRowId));
      return c.json({ error: { code: 'user_not_found', message: 'Retry.' } }, 503);
    }

    const storePlatform = platform as StorePlatform;

    switch (action) {
      case 'topup':
        await applyTopupPurchase({
          db: c.var.db,
          userId: userRow.id,
          productId: ev.product_id ?? null,
          environment: ev.environment,
          eventId: ev.id,
        });
        break;
      case 'grant':
        note = await applySubscriptionGrant({
          db: c.var.db,
          user: userRow,
          platform: storePlatform,
          productId: ev.product_id ?? null,
          expirationMs: ev.expiration_at_ms ?? null,
          purchasedAtMs: ev.purchased_at_ms ?? ev.event_timestamp_ms,
          transactionId: ev.transaction_id ?? null,
          priceUsd: ev.price ?? null,
          eventType: ev.type,
          environment: ev.environment,
          eventId: ev.id,
        });
        break;
      case 'cancel_scheduled':
        note = await applyAutoRenewChange({
          db: c.var.db,
          userId: userRow.id,
          // Access runs to the end of the period already paid for.
          cancelsAt: ev.expiration_at_ms ? new Date(ev.expiration_at_ms) : null,
          reason: ev.cancel_reason ?? 'UNKNOWN',
        });
        break;
      case 'uncancel':
        note = await applyAutoRenewChange({ db: c.var.db, userId: userRow.id, cancelsAt: null });
        break;
      case 'expire':
        note = await applySubscriptionExpire({
          db: c.var.db,
          userId: userRow.id,
          // Stale-event guard: an EXPIRATION whose expiry predates the
          // user's current period end belongs to a period that has since
          // been replaced, and must not end the newer one.
          eventExpirationMs: ev.expiration_at_ms ?? ev.event_timestamp_ms,
          force: false,
        });
        break;
      case 'refund':
        note = await applyRefundClawback({
          db: c.var.db,
          userId: userRow.id,
          platform: storePlatform,
          productId: ev.product_id ?? null,
          environment: ev.environment,
        });
        break;
    }

    await markProcessed(note);
    return c.json({ ok: true, applied: true, ...(note ? { note } : {}) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[rc webhook] processing failed', err);
    // Record the error but leave `processed_at` NULL and return 500 —
    // RC retries on its schedule and the state-aware dedupe above lets
    // the retry actually re-process. A paid grant is never lost to a
    // one-off failure or a not-yet-registered product row.
    await c.var.db
      .update(revenuecatEvents)
      .set({ processingError: message })
      .where(eq(revenuecatEvents.id, eventRowId));
    return c.json(
      { error: { code: 'processing_error', message: 'Processing failed; retry.' } },
      500,
    );
  }
});

/**
 * NON_RENEWING_PURCHASE → grant credit-pack credits into the topup bucket.
 *
 * The pack is looked up by `store_product_id`; an unknown productId
 * throws → 500 → RC retries until the admin registers the pack in
 * `/admin/credits/packs`, at which point the retry grants normally.
 */
async function applyTopupPurchase(args: {
  db: AppEnv['Variables']['db'];
  userId: string;
  productId: string | null;
  environment: 'SANDBOX' | 'PRODUCTION' | undefined;
  eventId: string;
}) {
  const { db, userId, productId, environment, eventId } = args;
  if (!productId) {
    throw new Error('NON_RENEWING_PURCHASE without product_id');
  }

  const pack = await db.query.creditPacks.findFirst({
    where: eq(creditPacks.storeProductId, productId),
  });
  if (!pack) {
    throw new Error(
      `unknown credit pack productId='${productId}' — register it in /admin/credits/packs`,
    );
  }

  const grant = pack.credits + pack.bonusCredits;
  if (grant <= 0) return;

  // Top-ups expire 12 months from purchase, and the clock is paused while
  // the user is unsubscribed (see `pauseTopupClocks`) so they never lose
  // time they could not spend.
  const expiresAt = new Date(Date.now() + TOPUP_LIFETIME_MS);

  await grantCredits(db, {
    userId,
    class: 'topup',
    kind: 'topup',
    amount: grant,
    expiresAt,
    reason: 'purchase',
    sourcePlatform: environment === 'SANDBOX' ? 'sandbox' : 'app_store',
    // The RC event id makes a redelivery a no-op at the database level,
    // on top of the handler's own dedupe.
    sourceRef: eventId,
    note: `RC topup ${productId} ${environment ?? 'PRODUCTION'}`.slice(0, 200),
    metadata: {
      storeProductId: productId,
      credits: pack.credits,
      bonusCredits: pack.bonusCredits,
      environment: environment ?? 'PRODUCTION',
    },
  });
}

/**
 * The plan a store product sells, from the SAME catalogue Stripe reads.
 *
 * `is_active` is deliberately not checked: a product withdrawn from sale
 * keeps renewing for the people already on it, and those renewals are
 * paid. Null when the id is not registered for this storefront.
 */
async function findStorePlan(db: Db, platform: StorePlatform, productId: string) {
  for (const candidate of storeProductIdCandidates(productId)) {
    const product = await db.query.planProducts.findFirst({
      where: and(eq(planProducts.platform, platform), eq(planProducts.storeProductId, candidate)),
    });
    if (!product) continue;
    const plan = await db.query.plans.findFirst({ where: eq(plans.id, product.planId) });
    if (!plan) throw new Error(`plan_products row points at a missing plan (${product.planId})`);
    return plan;
  }
  return null;
}

/**
 * A payment (INITIAL_PURCHASE / RENEWAL) → the plan's tier and a fresh
 * period of credits.
 *
 * The same shape as Stripe's `invoice.paid`, on purpose — one set of
 * rules for one product:
 *
 *   - the plan comes from `plan_products`; an unknown product THROWS, so
 *     RevenueCat retries and the grant heals the moment the row exists.
 *     It is never defaulted to some tier.
 *   - carry-or-wipe is `decideRollover` on the tier of the customer's
 *     LAST grant in our ledger: an upgrade keeps unspent credits, a
 *     renewal or a downgrade landing wipes them.
 *   - close + grant is ONE statement (`rolloverSubscriptionLots`), keyed
 *     on the store's transaction id, so a redelivery — or a second event
 *     describing the same payment — changes nothing.
 */
async function applySubscriptionGrant(args: {
  db: Db;
  user: typeof users.$inferSelect;
  platform: StorePlatform;
  productId: string | null;
  expirationMs: number | null;
  purchasedAtMs: number;
  transactionId: string | null;
  priceUsd: number | null;
  eventType: string;
  environment: RcEnvironment;
  eventId: string;
}): Promise<string | undefined> {
  const { db, user, platform, productId, expirationMs, environment } = args;
  const userId = user.id;

  if (!productId) throw new Error('subscription event without product_id');

  const plan = await findStorePlan(db, platform, productId);
  if (!plan) {
    throw new Error(
      `unknown ${platform} product '${productId}' — link it in plan_products before this can grant`,
    );
  }
  const tier = plan.tier as UserEntitlement;
  const interval = plan.interval as PlanInterval;

  // Stale-event guard: a delayed grant whose period already ended must not
  // re-upgrade an expired user (the twin of the EXPIRATION guard).
  if (expirationMs !== null && expirationMs <= Date.now()) {
    return 'skipped_stale_grant (period already over)';
  }
  const periodEnd = expirationMs ? new Date(expirationMs) : null;

  // The tier of the customer's most recent subscription grant, from our
  // own ledger — the same source the Stripe path uses.
  const prev = await db.execute<{ tier: string | null }>(sql`
    SELECT metadata->>'tier' AS tier
    FROM credit_ledger
    WHERE user_id = ${userId}::uuid AND reason = 'subscription_grant'
    ORDER BY created_at DESC
    LIMIT 1
  `);
  const prevRows = Array.isArray(prev) ? prev : ((prev as { rows?: unknown[] }).rows ?? []);
  const previousTier = ((prevRows[0] as { tier?: string | null } | undefined)?.tier ??
    null) as UserEntitlement | null;

  const decision = decideRollover(previousTier, tier);
  const sourceRef = storeGrantRef(args.transactionId, args.eventId);
  const env = environment ?? 'PRODUCTION';

  // Credits FIRST, then the user row — the order the Stripe path uses,
  // for the same reason: a retry after a half-failure finds the lot
  // already issued and only has the row left to finish.
  const rolled = await rolloverSubscriptionLots(db, {
    userId,
    allowance: plan.creditsPerPeriod,
    carry: decision === 'carry',
    expiresAt: subscriptionLotExpiry(interval, periodEnd),
    sourcePlatform: environment === 'SANDBOX' ? 'sandbox' : platform,
    sourceRef,
    note: `${platform} ${plan.tier}/${plan.interval}${environment === 'SANDBOX' ? ' (sandbox)' : ''}`,
    metadata: {
      storeProductId: productId,
      tier: plan.tier,
      interval: plan.interval,
      transactionId: args.transactionId,
      rcEventId: args.eventId,
      rcEventType: args.eventType,
      environment: env,
      allowance: plan.creditsPerPeriod,
      previousTier,
      decision,
    },
  });

  // Someone who already pays on the web and then buys in the app is now
  // paying twice. Neither store can see the other, so the app hides the
  // buy buttons — this is the trace for when that was not enough. The
  // purchase is honoured (it is paid); the note is for whoever has to
  // refund one of the two.
  const alsoOnStripe = user.subscriptionPlatform === 'stripe' && user.entitlement !== 'free';

  await db
    .update(users)
    .set({
      entitlement: tier as typeof users.$inferSelect.entitlement,
      subscriptionPlatform: platform,
      subscriptionProductId: productId,
      subscriptionRenewsAt: periodEnd,
      subscriptionExpiresAt: periodEnd,
      // A payment means auto-renew is on; any booked end date is void.
      subscriptionCancelsAt: null,
    })
    .where(eq(users.id, userId));

  const resumed = await resumeTopupClocks(db, userId);

  // Cash, for the dashboard — real money only, once per transaction.
  // Best-effort by contract: the grant has happened, and a bookkeeping
  // failure must not make RevenueCat retry a paid, granted event.
  const cents = storeCashCents(environment, args.priceUsd);
  if (cents !== null && rolled) {
    try {
      await db
        .insert(payments)
        .values({
          userId,
          platform,
          kind: 'subscription',
          externalId: sourceRef,
          paymentIntentId: null,
          amountCents: cents,
          currency: 'usd',
          creditsGranted: rolled.granted,
          productRef: productId,
          occurredAt: new Date(args.purchasedAtMs),
        })
        .onConflictDoNothing({ target: [payments.platform, payments.externalId] });
    } catch (err) {
      console.error('[rc webhook] recordPayment failed', { sourceRef, err: String(err) });
    }
  }

  const notes: string[] = [];
  if (!rolled) notes.push(`already granted for ${sourceRef} (replay)`);
  else {
    notes.push(`granted ${rolled.granted} (${plan.tier}, ${decision})`);
    if (rolled.carried > 0) notes.push(`carried ${rolled.carried} forward`);
    if (rolled.forfeited > 0) notes.push(`forfeited ${rolled.forfeited} unspent`);
  }
  if (resumed > 0) notes.push(`resumed ${resumed} topup clock(s)`);
  if (alsoOnStripe) notes.push('WARNING: user also holds a Stripe subscription — paying twice');
  return notes.join('; ');
}

/**
 * Auto-renew switched off (`cancelsAt` set) or back on (`cancelsAt` null).
 *
 * Only a date moves. Access, tier and credits are untouched in both
 * directions: a cancelled subscriber keeps what they paid for until the
 * period ends (EXPIRATION does the rest), and switching auto-renew back
 * on is not a payment.
 *
 * Applies only to a STORE subscription — the event must never write an
 * end date onto a Stripe subscription or a comp.
 */
async function applyAutoRenewChange(args: {
  db: Db;
  userId: string;
  cancelsAt: Date | null;
  reason?: string;
}): Promise<string> {
  const { db, userId, cancelsAt } = args;
  const result = await db.execute<{ id: string }>(sql`
    UPDATE users SET subscription_cancels_at = ${cancelsAt ? cancelsAt.toISOString() : null}::timestamptz
    WHERE users.id = ${userId}::uuid
      AND users.subscription_platform IN ('app_store', 'play_store')
    RETURNING users.id
  `);
  const rows = Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? []);
  if (rows.length === 0) return 'skipped (no store subscription on this account)';
  return cancelsAt
    ? `auto-renew off (${args.reason ?? 'UNKNOWN'}) — access ends ${cancelsAt.toISOString()}`
    : 'auto-renew back on — no charge, no credits';
}

/**
 * EXPIRATION → back to free, the period's unspent allowance forfeited,
 * top-up clocks paused.
 *
 * One guarded statement decides whether this event may end anything:
 *
 *   - STORE subscriptions only. Without this an Apple expiry could strip
 *     a customer who has since subscribed on the web, or a comp.
 *   - Monotonic: it fires only when the event's expiry is at or after the
 *     user's current `subscription_expires_at`. An EXPIRATION for a period
 *     that has already been replaced (an upgrade, a late delivery after a
 *     renewal) matches 0 rows and the paying customer keeps their plan.
 *
 * `force` (refund path) drops the monotonic guard — a refunded
 * subscription is revoked immediately regardless of period end.
 *
 * `topup_credits` is intentionally preserved: unspendable while free,
 * available again on resubscribe.
 */
async function applySubscriptionExpire(args: {
  db: Db;
  userId: string;
  eventExpirationMs: number;
  force: boolean;
}): Promise<string> {
  return (await endStoreSubscription(args)).note;
}

async function endStoreSubscription(args: {
  db: Db;
  userId: string;
  eventExpirationMs: number;
  force: boolean;
  /** Ledger note for the forfeited allowance; defaults by `force`. */
  reason?: string;
}): Promise<{ ended: boolean; forfeited: number; note: string }> {
  const { db, userId, eventExpirationMs, force } = args;

  const guard = force
    ? sql``
    : sql`AND (users.subscription_expires_at IS NULL OR users.subscription_expires_at <= ${new Date(eventExpirationMs).toISOString()}::timestamptz)`;

  const result = await db.execute<{ id: string }>(sql`
    UPDATE users SET
      entitlement = 'free',
      subscription_platform = NULL,
      subscription_product_id = NULL,
      subscription_renews_at = NULL,
      subscription_expires_at = NULL,
      subscription_cancels_at = NULL
    WHERE users.id = ${userId}::uuid
      AND users.entitlement NOT IN ('free', 'admin')
      AND users.subscription_platform IN ('app_store', 'play_store')
      ${guard}
    RETURNING users.id
  `);
  const rows = Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? []);
  if (rows.length === 0) {
    return {
      ended: false,
      forfeited: 0,
      note: 'skipped (no store subscription to end, or a newer period is active)',
    };
  }

  // The period's unspent allowance is forfeited.
  const forfeited = await closeSubscriptionLots(
    db,
    userId,
    args.reason ?? (force ? 'Store subscription refunded' : 'Store subscription expired'),
  );

  // Top-ups survive but become unspendable, so their clock is frozen
  // rather than burning time the user cannot use.
  const paused = await pauseTopupClocks(db, userId);

  const notes: string[] = [force ? 'subscription revoked' : 'subscription ended'];
  if (forfeited > 0) notes.push(`forfeited ${forfeited} unspent`);
  if (paused > 0) notes.push(`paused ${paused} topup clock(s)`);
  return { ended: true, forfeited, note: notes.join('; ') };
}

/**
 * TRANSFER → the store account's purchases now belong to another of our
 * users (same Apple ID, a different Clickefy account; RevenueCat's
 * "Transfer to new App User ID" behaviour).
 *
 * The subscription moves whole: tier, dates, and whatever is LEFT of the
 * period's allowance. Never a fresh allowance — that would let one
 * payment be collected twice by signing in and out — and never more than
 * the losing account actually gave up: it is ended FIRST, and the exact
 * amount its closed lots held is what the receiving account is granted.
 *
 * The price of that ordering: if the second half fails, the retry finds
 * nothing left to move and the receiving account waits for its next
 * renewal (addressed to it, granting normally). Losing a little in a
 * rare double failure is the right side to err on; minting is not.
 */
async function applyTransfer(args: {
  db: Db;
  eventId: string;
  environment: RcEnvironment;
  fromIds: string[];
  toIds: string[];
}): Promise<string> {
  const { db } = args;
  const fromIds = args.fromIds.filter((id) => UUID_RE.test(id));
  const toIds = args.toIds.filter((id) => UUID_RE.test(id));
  if (fromIds.length === 0) return 'transfer recorded — no internal user on the losing side';

  const fromRows = await db.query.users.findMany({ where: inArray(users.id, fromIds) });
  const source = fromRows.find(
    (u) => isStorePlatform(u.subscriptionPlatform) && u.entitlement !== 'free' && u.entitlement !== 'admin',
  );
  if (!source) return 'transfer recorded — losing side holds no store subscription';

  const moved = {
    entitlement: source.entitlement,
    subscriptionPlatform: source.subscriptionPlatform,
    subscriptionProductId: source.subscriptionProductId,
    subscriptionRenewsAt: source.subscriptionRenewsAt,
    subscriptionExpiresAt: source.subscriptionExpiresAt,
    subscriptionCancelsAt: source.subscriptionCancelsAt,
  };

  const ended = await endStoreSubscription({
    db,
    userId: source.id,
    eventExpirationMs: Date.now(),
    force: true,
    reason: 'Store subscription transferred to another account',
  });
  if (!ended.ended) return `transfer recorded — ${ended.note}`;

  const notes = [`moved ${moved.entitlement} off ${source.id}`];

  const target = toIds.length
    ? (await db.query.users.findMany({ where: inArray(users.id, toIds) })).find(
        // Never overwrite a plan the receiving account already pays for,
        // and never touch staff.
        (u) => u.entitlement === 'free',
      )
    : undefined;
  if (!target) {
    notes.push(`forfeited ${ended.forfeited} unspent — receiving side is not a free internal account`);
    return notes.join('; ');
  }

  await db.update(users).set(moved).where(eq(users.id, target.id));

  const lotEnd = moved.subscriptionExpiresAt;
  if (ended.forfeited > 0 && lotEnd && lotEnd.getTime() > Date.now()) {
    await rolloverSubscriptionLots(db, {
      userId: target.id,
      allowance: ended.forfeited,
      carry: false,
      expiresAt: lotEnd,
      sourcePlatform: args.environment === 'SANDBOX' ? 'sandbox' : (moved.subscriptionPlatform as string),
      sourceRef: `rc_transfer:${args.eventId}`,
      note: `${moved.subscriptionPlatform} ${moved.entitlement} transferred from another account`,
      metadata: {
        // The tier is what the next RENEWAL compares against.
        tier: moved.entitlement,
        storeProductId: moved.subscriptionProductId,
        transferredFrom: source.id,
        rcEventId: args.eventId,
        environment: args.environment ?? 'PRODUCTION',
        decision: 'transfer',
      },
    });
    notes.push(`onto ${target.id} with the ${ended.forfeited} unspent credits`);
  } else {
    notes.push(`onto ${target.id} — nothing unspent to move`);
  }
  await resumeTopupClocks(db, target.id);
  return notes.join('; ');
}

/**
 * Refund clawback (CANCELLATION with cancel_reason=CUSTOMER_SUPPORT).
 *
 *   Credit pack  → remove the pack's granted credits from the topup
 *                  bucket, clamped at the current topup balance (never
 *                  drives a bucket negative; if they already spent the
 *                  credits, we absorb the difference).
 *   Subscription → revoke the plan immediately (forced expire).
 *
 * Unknown product → throw → RC retries until the catalog row exists.
 */
async function applyRefundClawback(args: {
  db: Db;
  userId: string;
  platform: StorePlatform;
  productId: string | null;
  environment: RcEnvironment;
}): Promise<string | undefined> {
  const { db, userId, platform, productId, environment } = args;
  if (!productId) throw new Error('CUSTOMER_SUPPORT cancellation without product_id');

  const pack = await db.query.creditPacks.findFirst({
    where: eq(creditPacks.storeProductId, productId),
  });
  if (pack) {
    const grant = pack.credits + pack.bonusCredits;
    if (grant <= 0) return 'refund_noop (zero-credit pack)';

    // Clamped at what is actually left: if they already spent the credits
    // we absorb the difference rather than pushing them negative, which
    // the balance CHECK would reject anyway.
    const clawed = await revokeCredits(db, {
      userId,
      class: 'topup',
      amount: grant,
      reason: 'admin_adjust',
      note: `RC refund clawback ${productId}`.slice(0, 200),
      metadata: {
        rcRefund: true,
        storeProductId: productId,
        packGrant: grant,
        environment: environment ?? 'PRODUCTION',
      },
    });
    return `refund_clawback (${clawed} of ${grant} credits reclaimed)`;
  }

  const plan = await findStorePlan(db, platform, productId);
  if (plan) {
    const ended = await applySubscriptionExpire({
      db,
      userId,
      eventExpirationMs: Date.now(),
      force: true,
    });
    return `refund: ${ended}`;
  }

  throw new Error(`refund for unknown ${platform} product '${productId}' — register it in plan_products`);
}
