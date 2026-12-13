/**
 * Store-subscription policy — what a RevenueCat webhook event means for a
 * subscriber, decided in one place and tested.
 *
 * ── WHAT EACH EVENT REALLY IS (RevenueCat docs, read 2026-12-13) ─────
 *
 *   INITIAL_PURCHASE   a first payment for a subscription.
 *   RENEWAL            a later payment. After an App Store UPGRADE this
 *                      arrives at once, "alongside" the PRODUCT_CHANGE;
 *                      after a DOWNGRADE it arrives at the period end.
 *   PRODUCT_CHANGE     "should be considered informative, and does not
 *                      mean that the product change has gone into effect".
 *                      Its `product_id` is the OLD product. Granting on it
 *                      — which this handler used to do — re-issues the
 *                      plan the customer is leaving.
 *   UNCANCELLATION     auto-renew switched back on. No payment, no new
 *                      period. Granting on it would mint an allowance
 *                      every time someone toggled the switch in Settings.
 *   CANCELLATION       auto-renew switched off — or, with
 *                      `cancel_reason = CUSTOMER_SUPPORT`, a refund.
 *   EXPIRATION         access is over.
 *   TRANSFER           the store account's purchases moved to another of
 *                      our users. Carries `transferred_from` /
 *                      `transferred_to` and NO `app_user_id`.
 *
 * So money events grant, and nothing else does. That is the whole rule.
 */

export type StorePlatform = 'app_store' | 'play_store';

export type StoreEventAction =
  /** A payment landed: turn the wallet over to the new period. */
  | 'grant'
  /** A one-time purchase (credit pack). */
  | 'topup'
  /** Recorded only — the change lands with its own RENEWAL. */
  | 'product_change'
  /** Auto-renew off: remember when access ends, change nothing else. */
  | 'cancel_scheduled'
  /** Auto-renew back on: forget the end date, change nothing else. */
  | 'uncancel'
  /** The store refunded the purchase: revoke now. */
  | 'refund'
  | 'expire'
  | 'transfer'
  /** Recorded only. */
  | 'ignore';

export function classifyStoreEvent(
  type: string,
  cancelReason?: string | null,
): StoreEventAction {
  switch (type) {
    case 'INITIAL_PURCHASE':
    case 'RENEWAL':
      return 'grant';
    case 'NON_RENEWING_PURCHASE':
      return 'topup';
    case 'PRODUCT_CHANGE':
      return 'product_change';
    case 'UNCANCELLATION':
      return 'uncancel';
    case 'CANCELLATION':
      return cancelReason === 'CUSTOMER_SUPPORT' ? 'refund' : 'cancel_scheduled';
    case 'EXPIRATION':
      return 'expire';
    case 'TRANSFER':
      return 'transfer';
    default:
      // BILLING_ISSUE, SUBSCRIPTION_PAUSED, SUBSCRIPTION_EXTENDED, TEST,
      // and whatever RevenueCat adds next.
      return 'ignore';
  }
}

/**
 * Which of OUR storefronts a RevenueCat `store` value is.
 *
 * Null for everything we do not sell through — notably `TEST_STORE` (the
 * dashboard's built-in test store, whose product ids exist nowhere in
 * our catalogue) and `PROMOTIONAL` (an entitlement granted by hand in the
 * dashboard). Those must be recorded and left alone: looking them up as
 * a plan would fail and have RevenueCat retry a non-purchase five times.
 */
export function storePlatformOf(store: string | null | undefined): StorePlatform | null {
  if (store === 'APP_STORE' || store === 'MAC_APP_STORE') return 'app_store';
  if (store === 'PLAY_STORE') return 'play_store';
  return null;
}

export function isStorePlatform(platform: string | null | undefined): platform is StorePlatform {
  return platform === 'app_store' || platform === 'play_store';
}

/**
 * The ids a store product may be registered under, most specific first.
 *
 * Google Play reports a subscription as `<subscription_id>:<base_plan_id>`
 * (products set up after February 2023), so a catalogue row may hold
 * either the full pair or just the subscription id. Apple ids have no
 * colon and yield themselves.
 */
export function storeProductIdCandidates(productId: string): string[] {
  const colon = productId.indexOf(':');
  if (colon <= 0) return [productId];
  return [productId, productId.slice(0, colon)];
}

/**
 * The idempotency key for a grant.
 *
 * The STORE's transaction id, not RevenueCat's event id: one payment is
 * one transaction however many events describe it, so a payment can never
 * be granted twice even if two different event types both resolve to
 * "grant". The event id is the fallback for a payload without one.
 */
export function storeGrantRef(
  transactionId: string | null | undefined,
  eventId: string,
): string {
  const tx = transactionId?.trim();
  return tx ? tx : `rc_event:${eventId}`;
}

/**
 * USD cents received for a store event, for the cash ledger — or null
 * when there is nothing to record.
 *
 * Sandbox purchases move no money. `price` is RevenueCat's USD figure:
 * null when unknown, 0 for a free period, negative for a refund.
 */
export function storeCashCents(
  environment: string | null | undefined,
  priceUsd: number | null | undefined,
): number | null {
  if (environment === 'SANDBOX') return null;
  if (typeof priceUsd !== 'number' || !Number.isFinite(priceUsd) || priceUsd <= 0) return null;
  return Math.round(priceUsd * 100);
}
