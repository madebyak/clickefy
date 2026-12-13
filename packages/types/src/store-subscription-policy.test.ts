/**
 * Money logic for store purchases: which RevenueCat events grant, and
 * which only look like they should. The two cases that matter most are
 * the ones the first version of the webhook got wrong.
 */

import { describe, expect, it } from 'vitest';

import {
  classifyStoreEvent,
  isStorePlatform,
  storeCashCents,
  storeGrantRef,
  storePlatformOf,
  storeProductIdCandidates,
} from './store-subscription-policy';

describe('classifyStoreEvent', () => {
  it('grants on the two events that are payments', () => {
    expect(classifyStoreEvent('INITIAL_PURCHASE')).toBe('grant');
    expect(classifyStoreEvent('RENEWAL')).toBe('grant');
  });

  it('never grants on PRODUCT_CHANGE — its product_id is the plan being left', () => {
    expect(classifyStoreEvent('PRODUCT_CHANGE')).toBe('product_change');
  });

  it('never grants on UNCANCELLATION — no money moved', () => {
    expect(classifyStoreEvent('UNCANCELLATION')).toBe('uncancel');
  });

  it('tells a refund from an ordinary cancellation', () => {
    expect(classifyStoreEvent('CANCELLATION', 'CUSTOMER_SUPPORT')).toBe('refund');
    expect(classifyStoreEvent('CANCELLATION', 'UNSUBSCRIBE')).toBe('cancel_scheduled');
    expect(classifyStoreEvent('CANCELLATION', 'BILLING_ERROR')).toBe('cancel_scheduled');
    expect(classifyStoreEvent('CANCELLATION')).toBe('cancel_scheduled');
  });

  it('routes the rest', () => {
    expect(classifyStoreEvent('EXPIRATION')).toBe('expire');
    expect(classifyStoreEvent('TRANSFER')).toBe('transfer');
    expect(classifyStoreEvent('NON_RENEWING_PURCHASE')).toBe('topup');
  });

  it('records and ignores anything else, including events not invented yet', () => {
    expect(classifyStoreEvent('BILLING_ISSUE')).toBe('ignore');
    expect(classifyStoreEvent('SUBSCRIPTION_EXTENDED')).toBe('ignore');
    expect(classifyStoreEvent('TEST')).toBe('ignore');
    expect(classifyStoreEvent('SOMETHING_NEW')).toBe('ignore');
  });
});

describe('storePlatformOf', () => {
  it('maps the stores we sell through', () => {
    expect(storePlatformOf('APP_STORE')).toBe('app_store');
    expect(storePlatformOf('MAC_APP_STORE')).toBe('app_store');
    expect(storePlatformOf('PLAY_STORE')).toBe('play_store');
  });
  it('refuses the dashboard test store, promotionals and anything else', () => {
    expect(storePlatformOf('TEST_STORE')).toBeNull();
    expect(storePlatformOf('PROMOTIONAL')).toBeNull();
    expect(storePlatformOf('STRIPE')).toBeNull();
    expect(storePlatformOf(undefined)).toBeNull();
  });
});

describe('isStorePlatform', () => {
  it('is true only for the two app stores', () => {
    expect(isStorePlatform('app_store')).toBe(true);
    expect(isStorePlatform('play_store')).toBe(true);
    expect(isStorePlatform('stripe')).toBe(false);
    expect(isStorePlatform(null)).toBe(false);
  });
});

describe('storeProductIdCandidates', () => {
  it('yields an Apple id as it is', () => {
    expect(storeProductIdCandidates('ai.clickefy.app.pro.monthly')).toEqual([
      'ai.clickefy.app.pro.monthly',
    ]);
  });
  it('yields the full Google pair first, then the subscription id', () => {
    expect(storeProductIdCandidates('pro_month:p1m')).toEqual(['pro_month:p1m', 'pro_month']);
  });
});

describe('storeGrantRef', () => {
  it('uses the store transaction id, so one payment is one grant', () => {
    expect(storeGrantRef('2000000123456789', 'evt-1')).toBe('2000000123456789');
  });
  it('falls back to the event id', () => {
    expect(storeGrantRef(null, 'evt-1')).toBe('rc_event:evt-1');
    expect(storeGrantRef('  ', 'evt-1')).toBe('rc_event:evt-1');
  });
});

describe('storeCashCents', () => {
  it('records real money in cents', () => {
    expect(storeCashCents('PRODUCTION', 21.99)).toBe(2199);
    expect(storeCashCents('PRODUCTION', 112.99)).toBe(11299);
  });
  it('records nothing for sandbox, free periods, refunds or unknown prices', () => {
    expect(storeCashCents('SANDBOX', 21.99)).toBeNull();
    expect(storeCashCents('PRODUCTION', 0)).toBeNull();
    expect(storeCashCents('PRODUCTION', -21.99)).toBeNull();
    expect(storeCashCents('PRODUCTION', null)).toBeNull();
  });
});
