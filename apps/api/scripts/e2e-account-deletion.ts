/**
 * End-to-end check of account deletion — the parts that touch money and
 * personal data, run for real against the DEV database and Stripe TEST
 * mode. Nothing here can reach production: it refuses any database that
 * is not the dev branch and any Stripe key that is not `sk_test_`.
 *
 *   cd apps/api
 *   DATABASE_URL=<dev url> STRIPE_SECRET_KEY=<sk_test_…> npx tsx scripts/e2e-account-deletion.ts
 *
 * What it proves, on a throwaway account it creates and removes:
 *   1. A live Stripe subscription is cancelled, the account goes back to
 *      free, and asking again finds nothing left to cancel.
 *   2. Closing the account erases NOTHING — email, name, prompts and
 *      files are all still there for the retention window — and silences
 *      its devices.
 *   3. The clean-up refuses a live account.
 *   4. After retention, the clean-up anonymises the identity and blanks
 *      the prompts, tool notes and project names, leaves file inputs
 *      byte-identical, and changes nothing on a second run.
 */

import { Client, neonConfig } from '@neondatabase/serverless';
import ws from 'ws';

import { createDb } from '@clickfy/db';

import {
  ACCOUNT_RETENTION_DAYS,
  cancelWebSubscription,
  retentionEndsAt,
  scrubDeletedAccount,
  silenceDevices,
} from '../src/lib/account-deletion';
import { makeStripe } from '../src/lib/stripe-client';
import type { AppEnv } from '../src/types';

neonConfig.webSocketConstructor = ws;

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY ?? '';
if (!DATABASE_URL.includes('ep-polished-heart')) {
  throw new Error('Refusing to run: DATABASE_URL is not the dev branch.');
}
if (!STRIPE_SECRET_KEY.startsWith('sk_test_')) {
  throw new Error('Refusing to run: STRIPE_SECRET_KEY is not a test-mode key.');
}

let failures = 0;
let checks = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  checks++;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `  → ${JSON.stringify(detail)}`}`);
}

async function main() {
  const sql = new Client(DATABASE_URL);
  await sql.connect();
  const db = createDb({ connectionString: DATABASE_URL, runtime: 'http' }) as AppEnv['Variables']['db'];
  const env = { STRIPE_SECRET_KEY } as AppEnv['Bindings'];
  const stripe = makeStripe(STRIPE_SECRET_KEY);

  const tag = Math.random().toString(36).slice(2, 10);
  const email = `deltest+${tag}@example.com`;
  let userId = '';
  let customerId = '';
  let productId = '';

  const one = async <T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T> =>
    (await sql.query(text, params)).rows[0] as T;

  const snapshot = async () =>
    one<{
      email: string;
      name: string | null;
      is_deleted: boolean;
      entitlement: string;
      subscription_platform: string | null;
      purge_assets_at: string | null;
      jobs_with_text: number;
      file_inputs_hash: string | null;
      tool_notes: number;
      named_projects: number;
      active_tokens: number;
    }>(
      `select u.email, u.name, u.is_deleted, u.entitlement, u.subscription_platform, u.purge_assets_at,
         (select count(*)::int from jobs j where j.user_id = u.id and exists (
            select 1 from jsonb_each(j.inputs) t where t.value->>'kind' = 'text' and coalesce(t.value->>'value','') <> '')) jobs_with_text,
         (select md5(string_agg(e.key || e.value::text, '' order by j.id, e.key))
            from jobs j, jsonb_each(j.inputs) e where j.user_id = u.id and e.value->>'kind' <> 'text') file_inputs_hash,
         (select count(*)::int from jobs j where j.user_id = u.id and j.options #> '{tool,notes}' is not null) tool_notes,
         (select count(*)::int from projects p where p.user_id = u.id and p.name <> 'Deleted') named_projects,
         (select count(*)::int from device_tokens d where d.user_id = u.id and d.is_active) active_tokens
       from users u where u.id = $1`,
      [userId],
    );

  try {
    // ── A throwaway account with something to lose ────────────────────
    userId = (
      await one<{ id: string }>(
        `insert into users (clerk_user_id, email, name, credits_balance)
         values ($1, $2, 'Deletion Test', 0) returning id`,
        [`deltest_${tag}`, email],
      )
    ).id;
    // Two jobs cloned from real ones, so the shapes are the real shapes:
    // one with a prompt and a file input, one carrying tool notes.
    await sql.query(
      `insert into jobs
       select (jsonb_populate_record(null::jobs, to_jsonb(j) || jsonb_build_object(
         'id', gen_random_uuid(), 'user_id', $1::uuid, 'idempotency_key', null, 'trigger_run_id', null,
         'inputs', jsonb_build_object(
            'prompt', jsonb_build_object('kind','text','value','a red fox in the snow'),
            'ref_0', jsonb_build_object('kind','image','r2Key','user-uploads/x/y.png','mimeType','image/png','sizeBytes',123)),
         'options', coalesce(j.options,'{}'::jsonb) || jsonb_build_object('tool', jsonb_build_object('kind','storyboard','notes','my private notes'))
       ))).*
       from jobs j limit 1`,
      [userId],
    );
    await sql.query(
      `insert into jobs
       select (jsonb_populate_record(null::jobs, to_jsonb(j) || jsonb_build_object(
         'id', gen_random_uuid(), 'user_id', $1::uuid, 'idempotency_key', null, 'trigger_run_id', null,
         'inputs', jsonb_build_object('prompt', jsonb_build_object('kind','text','value','second prompt'))
       ))).*
       from jobs j limit 1`,
      [userId],
    );
    await sql.query(`insert into projects (user_id, name) values ($1, 'Fox campaign')`, [userId]);
    await sql.query(
      `insert into device_tokens (user_id, expo_push_token, platform) values ($1, $2, 'ios')`,
      [userId, `ExponentPushToken[deltest-${tag}]`],
    );
    const start = await snapshot();
    check('fixture: 2 jobs with prompts, notes, a named project, an active device', start.jobs_with_text === 2 && start.tool_notes === 1 && start.named_projects === 1 && start.active_tokens === 1, start);

    // ── 1. Stripe: a real (test-mode) subscription gets cancelled ─────
    const customer = await stripe.customers.create({
      email,
      payment_method: 'pm_card_visa',
      invoice_settings: { default_payment_method: 'pm_card_visa' },
      metadata: { purpose: 'e2e-account-deletion' },
    });
    customerId = customer.id;
    const product = await stripe.products.create({ name: `e2e deletion ${tag}` });
    productId = product.id;
    const price = await stripe.prices.create({
      product: product.id,
      currency: 'usd',
      unit_amount: 100,
      recurring: { interval: 'month' },
    });
    const sub = await stripe.subscriptions.create({ customer: customer.id, items: [{ price: price.id }] });
    check('stripe: test subscription is active before deletion', sub.status === 'active', sub.status);
    await sql.query(
      `update users set stripe_customer_id = $2, subscription_platform = 'stripe', entitlement = 'basic' where id = $1`,
      [userId, customer.id],
    );

    const subscriber = { id: userId, stripeCustomerId: customer.id, subscriptionPlatform: 'stripe' as const };
    const first = await cancelWebSubscription(env, db, subscriber);
    check('cancel: reports one subscription cancelled', first.status === 'cancelled' && first.subscriptions === 1, first);
    const after = await stripe.subscriptions.retrieve(sub.id);
    check('cancel: Stripe says the subscription is canceled', after.status === 'canceled', after.status);
    const freed = await snapshot();
    check('cancel: account is back to free, no platform', freed.entitlement === 'free' && freed.subscription_platform === null, freed);
    const second = await cancelWebSubscription(env, db, { ...subscriber, subscriptionPlatform: null });
    check('cancel: asking again finds nothing to cancel', second.status === 'none', second);

    const none = await cancelWebSubscription(env, db, { id: userId, stripeCustomerId: null, subscriptionPlatform: null });
    check('cancel: no Stripe customer → nothing to do', none.status === 'none', none);
    const noKey = await cancelWebSubscription({} as AppEnv['Bindings'], db, subscriber);
    check('cancel: Stripe plan but no key → refuses (deletion must not proceed)', noKey.status === 'failed', noKey);
    const ghost = await cancelWebSubscription(env, db, { id: userId, stripeCustomerId: 'cus_doesNotExist123', subscriptionPlatform: null });
    check('cancel: customer unknown to Stripe → nothing to bill', ghost.status === 'none', ghost);

    // ── 3 (before closing). The clean-up refuses a live account ───────
    await scrubDeletedAccount(db, userId);
    const live = await snapshot();
    check('clean-up refuses a live account', live.email === email && live.jobs_with_text === 2 && live.named_projects === 1, live);

    // ── 2. Closing the account erases nothing ─────────────────────────
    const due = retentionEndsAt();
    await sql.query(`update users set is_deleted = true, purge_assets_at = $2 where id = $1`, [userId, due]);
    await silenceDevices(db, userId);
    const closed = await snapshot();
    const days = (Date.parse(String(closed.purge_assets_at)) - Date.now()) / 86_400_000;
    check('closed: flagged deleted', closed.is_deleted === true);
    check(`closed: clean-up is due in ${ACCOUNT_RETENTION_DAYS} days`, Math.abs(days - ACCOUNT_RETENTION_DAYS) < 0.01, days);
    check('closed: email and name are still there', closed.email === email && closed.name === 'Deletion Test', closed);
    check('closed: prompts, notes and project name are still there', closed.jobs_with_text === 2 && closed.tool_notes === 1 && closed.named_projects === 1, closed);
    check('closed: file inputs untouched', closed.file_inputs_hash === start.file_inputs_hash);
    check('closed: devices silenced', closed.active_tokens === 0, closed.active_tokens);
    const reuse = await one<{ ok: boolean }>(
      `select not exists (select 1 from users where lower(email) = lower($1) and is_deleted = false) ok`,
      [email],
    );
    check('closed: the same email is free to sign up again', reuse.ok === true);

    // ── 4. After retention: the clean-up ──────────────────────────────
    await scrubDeletedAccount(db, userId);
    const clean = await snapshot();
    check('cleaned: email anonymised, name gone', clean.email === `deleted-${userId}@anonymized.invalid` && clean.name === null, clean);
    check('cleaned: prompts blanked', clean.jobs_with_text === 0, clean.jobs_with_text);
    check('cleaned: tool notes removed', clean.tool_notes === 0, clean.tool_notes);
    check('cleaned: project names removed', clean.named_projects === 0, clean.named_projects);
    check('cleaned: file inputs byte-identical (the file purge needs their keys)', clean.file_inputs_hash === start.file_inputs_hash);
    const prompt = await one<{ p: unknown }>(`select inputs->'prompt' p from jobs where user_id = $1 limit 1`, [userId]);
    check('cleaned: a prompt input keeps its shape, with an empty value', JSON.stringify(prompt.p) === JSON.stringify({ kind: 'text', value: '' }), prompt.p);
    await scrubDeletedAccount(db, userId);
    const again = await snapshot();
    check('cleaned: a second run changes nothing', JSON.stringify(again) === JSON.stringify(clean));
  } finally {
    // ── Remove everything this run made ───────────────────────────────
    if (userId) await sql.query(`delete from users where id = $1`, [userId]);
    if (customerId) await stripe.customers.del(customerId).catch(() => undefined);
    if (productId) await stripe.products.update(productId, { active: false }).catch(() => undefined);
    const left = await one<{ n: number }>(`select count(*)::int n from users where email like 'deltest+%' or email like 'deleted-%@anonymized.invalid' and clerk_user_id like 'deltest_%'`);
    check('clean exit: no test account left behind', left.n === 0, left.n);
    await sql.end();
  }

  console.log(failures === 0 ? `\nALL CHECKS PASSED (${checks}/${checks})` : `\n${failures} of ${checks} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
