/**
 * END-TO-END test of store subscriptions — simulated RevenueCat events
 * posted to the REAL webhook handler on a local API, DEV database.
 *
 * Run the local API first (`pnpm --filter @clickfy/api dev`, with
 * `apps/api/.dev.vars` on the dev branch) and register the products
 * (`seed-store-plan-products.ts --apply` against the same branch).
 *
 * The story it plays, and what must be true after each step — the same
 * founder rules as the web (2026-09-23), now on the App Store:
 *
 *   subscribe Basic            → basic, 190
 *   same payment delivered again, twice over → nothing moves
 *   spend 100; PRODUCT_CHANGE  → nothing moves (it is "informative")
 *   upgrade lands (RENEWAL Pro) → pro, 750 + 90 carried
 *   cancel then un-cancel      → only the end date moves; no credits
 *   renewal                    → wiped to 750
 *   downgrade lands            → basic, wiped to 190
 *   a stale EXPIRATION         → ignored
 *   a test-store purchase      → recorded, ignored
 *   an unknown product         → 500 (so RevenueCat retries), nothing moves
 *   a Stripe subscriber        → an Apple EXPIRATION cannot end their plan
 *   refund                     → free at once, allowance forfeited
 *   transfer to another account → tier and the UNSPENT credits move, nothing minted
 *
 * Ends by reconciling the wallet: lots = bucket, buckets = balance.
 *
 * REFUSES any database that is not the dev branch. Resets the fixture
 * users' subscription history at the start, so it is re-runnable.
 *
 * Usage:
 *   DATABASE_URL=<dev branch> RC_WEBHOOK_SECRET=<local secret> \
 *     pnpm tsx scripts/e2e-store-subscriptions.ts
 */
import { randomUUID } from 'node:crypto';

import { neon } from '@neondatabase/serverless';

const dbUrl = process.env.DATABASE_URL!;
const secret = process.env.RC_WEBHOOK_SECRET!;
const api = process.env.API_URL ?? 'http://localhost:8787';
if (!dbUrl?.includes('ep-polished-heart')) {
  console.error('REFUSING: not the dev branch');
  process.exit(1);
}
if (!secret) {
  console.error('RC_WEBHOOK_SECRET is not set');
  process.exit(1);
}
if (!/^http:\/\/(localhost|127\.0\.0\.1):/.test(api)) {
  console.error('REFUSING: API_URL is not local');
  process.exit(1);
}
const sql = neon(dbUrl);

const USER_ID = '6703dee1-e723-4bdd-8e9e-42ea9969bcde'; // webtest+clerk_test@example.com (dev)
const P = {
  basic: 'ai.clickefy.app.basic.monthly',
  creator: 'ai.clickefy.app.creator.monthly',
  pro: 'ai.clickefy.app.pro.monthly',
  ultimate: 'ai.clickefy.app.ultimate.monthly',
};
const DAY = 86_400_000;

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : ' — ' + JSON.stringify(detail)}`);
  if (!ok) failures++;
}

let txCounter = Date.now();
const newTx = () => String(2_000_000_000_000_000 + txCounter++);

interface Ev {
  type: string;
  product_id?: string;
  new_product_id?: string;
  expiration_at_ms?: number | null;
  transaction_id?: string;
  cancel_reason?: string;
  store?: string;
  app_user_id?: string;
  transferred_from?: string[];
  transferred_to?: string[];
  id?: string;
  price?: number;
}
async function send(ev: Ev, auth: string = `Bearer ${secret}`) {
  const now = Date.now();
  const body = {
    api_version: '1.0',
    event: {
      id: ev.id ?? randomUUID(),
      event_timestamp_ms: now,
      purchased_at_ms: now,
      environment: 'SANDBOX',
      store: 'APP_STORE',
      ...(ev.type === 'TRANSFER' ? {} : { app_user_id: ev.app_user_id ?? USER_ID, original_app_user_id: ev.app_user_id ?? USER_ID, aliases: [ev.app_user_id ?? USER_ID] }),
      entitlement_ids: ['paid_plan'],
      period_type: 'NORMAL',
      currency: 'USD',
      ...ev,
    },
  };
  const res = await fetch(`${api}/v1/webhooks/revenuecat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: auth },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, json, id: body.event.id };
}

async function user(id = USER_ID) {
  const [u] = await sql`SELECT entitlement::text, subscription_platform, subscription_product_id,
    subscription_expires_at, subscription_cancels_at, promo_credits, subscription_credits,
    topup_credits, credits_balance FROM users WHERE id = ${id}::uuid`;
  return u as any;
}
async function subLots(id = USER_ID) {
  return (await sql`SELECT amount_granted g, amount_remaining r, expires_at, source_ref, source_platform
    FROM credit_lots WHERE user_id=${id}::uuid AND class='subscription' ORDER BY created_at`) as any[];
}
async function ledgerTail(n = 2) {
  return (await sql`SELECT delta, reason::text, note, metadata FROM credit_ledger
    WHERE user_id=${USER_ID}::uuid ORDER BY created_at DESC, id DESC LIMIT ${n}`) as any[];
}
async function eventNote(eventId: string) {
  const [r] = await sql`SELECT processed_at, processing_error FROM revenuecat_events WHERE event_id = ${eventId}`;
  return r as any;
}
async function resetUser(id: string) {
  await sql`DELETE FROM revenuecat_events WHERE user_id = ${id}::uuid OR app_user_id = ${id}`;
  await sql`DELETE FROM payments WHERE user_id = ${id}::uuid AND platform IN ('app_store','play_store')`;
  await sql`DELETE FROM credit_ledger WHERE user_id = ${id}::uuid AND (bucket = 'subscription' OR reason IN ('subscription_grant','subscription_reset') OR note LIKE 'e2e:%')`;
  await sql`DELETE FROM credit_lots WHERE user_id = ${id}::uuid AND class = 'subscription'`;
  await sql`UPDATE users SET subscription_credits = 0, credits_balance = promo_credits + topup_credits WHERE id = ${id}::uuid`;
  await sql`UPDATE users SET entitlement='free', subscription_platform=NULL, subscription_product_id=NULL,
    subscription_renews_at=NULL, subscription_expires_at=NULL, subscription_cancels_at=NULL WHERE id = ${id}::uuid`;
}
const sameInstant = (a: unknown, ms: number) => a != null && new Date(a as string).getTime() === ms;

(async () => {
  // A second free account for the transfer step — any dev user that has
  // never held a plan.
  const [other] = (await sql`SELECT id FROM users
    WHERE entitlement = 'free' AND subscription_platform IS NULL AND id <> ${USER_ID}::uuid
      AND subscription_credits = 0 AND stripe_customer_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM credit_lots l WHERE l.user_id = users.id AND l.class = 'subscription')
      AND NOT EXISTS (SELECT 1 FROM credit_ledger g WHERE g.user_id = users.id AND (g.bucket = 'subscription' OR g.reason IN ('subscription_grant','subscription_reset')))
    ORDER BY created_at LIMIT 1`) as any[];
  if (!other) throw new Error('no second free dev user for the transfer step');
  const OTHER_ID = other.id as string;

  await resetUser(USER_ID);
  const before = await user();
  const otherBefore = await user(OTHER_ID);
  console.log('fixture before:', before);

  try {
    console.log('\n== 0. the door is locked ==');
    let r = await send({ type: 'INITIAL_PURCHASE', product_id: P.basic, expiration_at_ms: Date.now() + 30 * DAY, transaction_id: newTx() }, 'Bearer wrong');
    check('wrong secret → 401, nothing granted', r.status === 401 && (await user()).entitlement === 'free', r);

    console.log('\n== 1. subscribe Basic ==');
    const end1 = Date.now() + 30 * DAY;
    const tx1 = newTx();
    const first = await send({ type: 'INITIAL_PURCHASE', product_id: P.basic, expiration_at_ms: end1, transaction_id: tx1, price: 21.99 });
    let u = await user(); let lots = await subLots();
    check('200', first.status === 200 && first.json.applied === true, first);
    check('entitlement basic on app_store', u.entitlement === 'basic' && u.subscription_platform === 'app_store' && u.subscription_product_id === P.basic, u);
    check('sub bucket 190, promo untouched', u.subscription_credits === 190 && u.promo_credits === before.promo_credits, u);
    check('balance = promo + 190', u.credits_balance === before.promo_credits + 190, u);
    check('one lot 190 expiring at the period end, marked sandbox', lots.length === 1 && lots[0].g === 190 && sameInstant(lots[0].expires_at, end1) && lots[0].source_platform === 'sandbox' && lots[0].source_ref === tx1, lots);
    check('expires_at = period end', sameInstant(u.subscription_expires_at, end1), u);
    check('ledger grant carries the tier', (await ledgerTail(1))[0].metadata?.tier === 'basic', await ledgerTail(1));
    check('sandbox purchase wrote no cash row', ((await sql`SELECT count(*)::int n FROM payments WHERE user_id=${USER_ID}::uuid AND platform='app_store'`) as any[])[0].n === 0);

    console.log('\n== 2. the same payment, delivered again ==');
    r = await send({ id: first.id, type: 'INITIAL_PURCHASE', product_id: P.basic, expiration_at_ms: end1, transaction_id: tx1 });
    check('same event id → deduped', r.status === 200 && r.json.deduped === true, r);
    r = await send({ type: 'RENEWAL', product_id: P.basic, expiration_at_ms: end1, transaction_id: tx1 });
    u = await user(); lots = await subLots();
    check('a different event for the same transaction → still one lot, 190', r.status === 200 && lots.length === 1 && u.subscription_credits === 190, { r, u, lots });

    console.log('\n== 3. spend 100 (direct dev-DB edit); PRODUCT_CHANGE arrives ==');
    await sql`UPDATE credit_lots SET amount_remaining = amount_remaining - 100 WHERE user_id=${USER_ID}::uuid AND class='subscription' AND amount_remaining = 190`;
    await sql`UPDATE users SET subscription_credits = subscription_credits - 100, credits_balance = credits_balance - 100 WHERE id=${USER_ID}::uuid`;
    await sql`INSERT INTO credit_ledger (user_id, delta, reason, balance_after, bucket, note) SELECT id, -100, 'admin_adjust', credits_balance, 'subscription', 'e2e: simulated spend' FROM users WHERE id=${USER_ID}::uuid`;
    r = await send({ type: 'PRODUCT_CHANGE', product_id: P.basic, new_product_id: P.pro, expiration_at_ms: end1, transaction_id: newTx() });
    u = await user();
    check('PRODUCT_CHANGE is recorded only: still basic, still 90', r.status === 200 && r.json.applied === false && u.entitlement === 'basic' && u.subscription_credits === 90, { r, u });

    console.log('\n== 4. the upgrade lands as a RENEWAL for Pro ==');
    const end2 = Date.now() + 30 * DAY + 5000;
    r = await send({ type: 'RENEWAL', product_id: P.pro, expiration_at_ms: end2, transaction_id: newTx(), price: 85.99 });
    u = await user(); lots = await subLots();
    check('entitlement pro, product = pro', u.entitlement === 'pro' && u.subscription_product_id === P.pro, u);
    check('sub bucket 840 (750 + 90 carried)', u.subscription_credits === 840, u);
    check('balance = promo + 840', u.credits_balance === before.promo_credits + 840, u);
    check('old lot closed, new lot 840 expiring at the NEW period end', lots.length === 2 && lots[0].r === 0 && lots[1].g === 840 && sameInstant(lots[1].expires_at, end2), lots);
    let tail = await ledgerTail(2);
    const reset = tail.find((x) => x.reason === 'subscription_reset'); const grant = tail.find((x) => x.reason === 'subscription_grant');
    check('ledger: -90 carried reset + 840 grant (decision carry)', reset?.delta === -90 && reset?.metadata?.carried === true && grant?.delta === 840 && grant?.metadata?.decision === 'carry', tail);

    console.log('\n== 5. auto-renew off, then on again ==');
    r = await send({ type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE', product_id: P.pro, expiration_at_ms: end2 });
    u = await user();
    check('cancel: end date booked, still pro, still 840', sameInstant(u.subscription_cancels_at, end2) && u.entitlement === 'pro' && u.subscription_credits === 840, u);
    r = await send({ type: 'UNCANCELLATION', product_id: P.pro, expiration_at_ms: end2 });
    u = await user(); lots = await subLots();
    check('un-cancel: end date cleared, NO new credits, no new lot', u.subscription_cancels_at === null && u.subscription_credits === 840 && lots.length === 2, { u, lots });

    console.log('\n== 6. a plain renewal ==');
    const end3 = end2 + 30 * DAY;
    r = await send({ type: 'RENEWAL', product_id: P.pro, expiration_at_ms: end3, transaction_id: newTx() });
    u = await user(); lots = await subLots();
    check('wiped to 750', u.subscription_credits === 750 && u.entitlement === 'pro', u);
    tail = await ledgerTail(2);
    check('ledger: -840 forfeited (not carried) + 750 grant', tail.some((x) => x.delta === -840 && x.metadata?.carried === false) && tail.some((x) => x.delta === 750 && x.metadata?.decision === 'wipe'), tail);

    console.log('\n== 7. a downgrade lands as a RENEWAL for Basic ==');
    const end4 = end3 + 30 * DAY;
    r = await send({ type: 'RENEWAL', product_id: P.basic, expiration_at_ms: end4, transaction_id: newTx() });
    u = await user();
    check('basic, wiped to 190', u.entitlement === 'basic' && u.subscription_credits === 190 && u.subscription_product_id === P.basic, u);

    console.log('\n== 8. events that must change nothing ==');
    r = await send({ type: 'EXPIRATION', product_id: P.pro, expiration_at_ms: end2 });
    u = await user();
    check('an EXPIRATION for an older period is skipped', r.status === 200 && u.entitlement === 'basic' && u.subscription_credits === 190, { r, u });
    r = await send({ type: 'INITIAL_PURCHASE', store: 'TEST_STORE', product_id: 'monthly', expiration_at_ms: Date.now() + 30 * DAY, transaction_id: newTx() });
    u = await user();
    check('a test-store purchase is recorded only', r.status === 200 && r.json.applied === false && u.entitlement === 'basic' && u.subscription_credits === 190, { r, u });
    r = await send({ type: 'BILLING_ISSUE', product_id: P.basic, expiration_at_ms: end4 });
    check('BILLING_ISSUE is recorded only', r.status === 200 && r.json.applied === false && (await user()).entitlement === 'basic', r);
    r = await send({ type: 'RENEWAL', product_id: 'ai.clickefy.app.nonexistent', expiration_at_ms: end4 + DAY, transaction_id: newTx() });
    u = await user();
    const failed = await eventNote(r.id);
    check('an unknown product → 500, left unprocessed for a retry, nothing moves', r.status === 500 && failed.processed_at === null && /unknown app_store product/.test(failed.processing_error ?? '') && u.subscription_credits === 190, { r, failed, u });
    r = await send({ type: 'RENEWAL', product_id: P.basic, expiration_at_ms: Date.now() - 1000, transaction_id: newTx() });
    check('a grant whose period is already over is skipped', r.status === 200 && (await subLots()).length === 4, r);

    console.log('\n== 9. a web subscriber is out of reach of store events ==');
    await sql`UPDATE users SET subscription_platform='stripe', subscription_product_id='price_e2e' WHERE id=${USER_ID}::uuid`;
    r = await send({ type: 'EXPIRATION', product_id: P.basic, expiration_at_ms: end4 + 10 * DAY });
    u = await user();
    check('Apple EXPIRATION cannot end a Stripe plan', u.entitlement === 'basic' && u.subscription_platform === 'stripe' && u.subscription_credits === 190, u);
    r = await send({ type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE', product_id: P.basic, expiration_at_ms: end4 });
    check('nor book an end date on it', (await user()).subscription_cancels_at === null);
    r = await send({ type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT', product_id: P.basic, expiration_at_ms: end4 });
    check('nor refund-revoke it', (await user()).entitlement === 'basic', await user());
    await sql`UPDATE users SET subscription_platform='app_store', subscription_product_id=${P.basic} WHERE id=${USER_ID}::uuid`;

    console.log('\n== 10. refund ==');
    r = await send({ type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT', product_id: P.basic, expiration_at_ms: end4, price: -21.99 });
    u = await user(); lots = await subLots();
    check('free at once, platform cleared', u.entitlement === 'free' && u.subscription_platform === null && u.subscription_expires_at === null, u);
    check('allowance forfeited, promo intact', u.subscription_credits === 0 && u.promo_credits === before.promo_credits && u.credits_balance === before.promo_credits + before.topup_credits, u);
    check('every subscription lot closed', lots.every((l) => l.r === 0), lots);

    console.log('\n== 11. resubscribe Ultimate, then the store account moves to another user ==');
    const end5 = Date.now() + 30 * DAY;
    r = await send({ type: 'INITIAL_PURCHASE', product_id: P.ultimate, expiration_at_ms: end5, transaction_id: newTx() });
    u = await user();
    check('ultimate, 990', u.entitlement === 'ultimate' && u.subscription_credits === 990, u);
    await sql`UPDATE credit_lots SET amount_remaining = amount_remaining - 300 WHERE user_id=${USER_ID}::uuid AND class='subscription' AND amount_remaining = 990`;
    await sql`UPDATE users SET subscription_credits = subscription_credits - 300, credits_balance = credits_balance - 300 WHERE id=${USER_ID}::uuid`;
    await sql`INSERT INTO credit_ledger (user_id, delta, reason, balance_after, bucket, note) SELECT id, -300, 'admin_adjust', credits_balance, 'subscription', 'e2e: simulated spend' FROM users WHERE id=${USER_ID}::uuid`;
    const transfer = await send({ type: 'TRANSFER', transferred_from: [USER_ID], transferred_to: [OTHER_ID] });
    u = await user(); let o = await user(OTHER_ID);
    check('transfer accepted without an app_user_id', transfer.status === 200 && transfer.json.applied === true, transfer);
    check('losing account: free, nothing left', u.entitlement === 'free' && u.subscription_credits === 0 && u.subscription_platform === null, u);
    check('receiving account: tier + dates, on app_store', o.entitlement === 'ultimate' && o.subscription_platform === 'app_store' && o.subscription_product_id === P.ultimate && sameInstant(o.subscription_expires_at, end5), o);
    check('receiving account: exactly the 690 unspent, nothing minted', o.subscription_credits === 690 && o.credits_balance === otherBefore.credits_balance + 690, o);
    r = await send({ id: transfer.id, type: 'TRANSFER', transferred_from: [USER_ID], transferred_to: [OTHER_ID] });
    o = await user(OTHER_ID);
    check('the transfer delivered again changes nothing', r.json.deduped === true && o.subscription_credits === 690, { r, o });
    r = await send({ type: 'RENEWAL', app_user_id: OTHER_ID, product_id: P.ultimate, expiration_at_ms: end5 + 30 * DAY, transaction_id: newTx() } as Ev);
    o = await user(OTHER_ID);
    check('its next renewal wipes to 990 (same tier), not 990 + 690', o.subscription_credits === 990 && o.entitlement === 'ultimate', o);

    console.log('\n== 12. the wallet reconciles ==');
    const [recon] = (await sql`SELECT u.subscription_credits sc, u.credits_balance bal, u.promo_credits + u.subscription_credits + u.topup_credits buckets,
      (SELECT COALESCE(SUM(amount_remaining),0)::int FROM credit_lots WHERE user_id=u.id AND class='subscription') lot_sum,
      (SELECT COALESCE(SUM(delta),0)::int FROM credit_ledger WHERE user_id=u.id AND bucket='subscription') ledger_sum
      FROM users u WHERE u.id=${USER_ID}::uuid`) as any[];
    check('balance = sum of buckets', recon.bal === recon.buckets, recon);
    check('subscription bucket = open lots', recon.sc === recon.lot_sum, recon);
    check('subscription ledger sums to the bucket', recon.ledger_sum === recon.sc, recon);
    const unprocessed = (await sql`SELECT event_type, processing_error FROM revenuecat_events
      WHERE (user_id=${USER_ID}::uuid OR app_user_id IN (${USER_ID}, ${OTHER_ID})) AND processed_at IS NULL`) as any[];
    check('only the unknown-product event is left unprocessed', unprocessed.length === 1 && /nonexistent/.test(unprocessed[0].processing_error), unprocessed);
  } finally {
    await resetUser(USER_ID);
    // The second account was picked because it had never held a plan, so
    // every subscription row it has now is this run's.
    await resetUser(OTHER_ID);
  }

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('\nFailed:', err);
  process.exit(1);
});
