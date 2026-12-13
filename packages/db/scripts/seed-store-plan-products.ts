/**
 * Register the App Store subscription products against the plan
 * catalogue — the rows the RevenueCat webhook looks a purchase up in.
 *
 * The four products were created in App Store Connect on 2026-12-13
 * (subscription group "Clickefy Plans", id 22699231) and mirrored into
 * RevenueCat the same day. Their ids are permanent: Apple never lets a
 * product id be renamed or reused.
 *
 *   plan              product id                           US price
 *   basic/month       ai.clickefy.app.basic.monthly          $21.99
 *   creator/month     ai.clickefy.app.creator.monthly        $44.99
 *   pro/month         ai.clickefy.app.pro.monthly            $85.99
 *   ultimate/month    ai.clickefy.app.ultimate.monthly      $112.99
 *
 * Credits are NOT set here. They live on the `plans` row and are shared
 * with the web, which is what makes it impossible for the app to grant a
 * different allowance than the website for the same plan.
 *
 * `price_usd` is display only — the store is the truth for what a
 * customer is charged, in their own currency.
 *
 * Also retires what the placeholders left behind:
 *   - `plan_products` app_store rows `monthly` / `yearly` (inactive since
 *     2026-08-23; no storefront ever knew those ids). The pro/month one
 *     is replaced in place, the pro/year one is deleted.
 *   - the legacy `subscription_plans` rows Weekly / Monthly / Yearly are
 *     marked inactive. Nothing reads that table for purchases any more.
 *
 * Yearly plans stay off the stores, as they are not self-serve on the
 * web either.
 *
 * Usage (dry run first, always):
 *   DATABASE_URL=... pnpm tsx scripts/seed-store-plan-products.ts
 *   DATABASE_URL=... pnpm tsx scripts/seed-store-plan-products.ts --apply
 */

import { neon } from '@neondatabase/serverless';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}
const apply = process.argv.includes('--apply');
const sql = neon(url);

const PLATFORM = 'app_store';

const PRODUCTS: Array<{ tier: string; productId: string; priceUsd: number }> = [
  { tier: 'basic', productId: 'ai.clickefy.app.basic.monthly', priceUsd: 21.99 },
  { tier: 'creator', productId: 'ai.clickefy.app.creator.monthly', priceUsd: 44.99 },
  { tier: 'pro', productId: 'ai.clickefy.app.pro.monthly', priceUsd: 85.99 },
  { tier: 'ultimate', productId: 'ai.clickefy.app.ultimate.monthly', priceUsd: 112.99 },
];

/** Placeholder ids no storefront ever sold. */
const LEGACY_PRODUCT_IDS = ['weekly', 'monthly', 'yearly'];

async function main() {
  const host = new URL(url!.replace('postgresql://', 'https://')).hostname;
  console.log(`Target: ${host}`);
  console.log(apply ? 'Mode:   APPLY\n' : 'Mode:   DRY RUN (pass --apply to write)\n');

  for (const p of PRODUCTS) {
    const plan = (await sql`
      SELECT id, credits_per_period, is_active FROM plans
      WHERE tier = ${p.tier} AND "interval" = 'month'`) as Array<{
      id: string;
      credits_per_period: number;
      is_active: boolean;
    }>;
    if (plan.length !== 1) {
      throw new Error(`expected exactly one ${p.tier}/month plan, found ${plan.length}`);
    }
    const planId = plan[0]!.id;

    const existing = (await sql`
      SELECT store_product_id, price_usd, is_active FROM plan_products
      WHERE plan_id = ${planId}::uuid AND platform = ${PLATFORM}`) as Array<{
      store_product_id: string;
      price_usd: string | null;
      is_active: boolean;
    }>;

    const row = existing[0];
    const same =
      row &&
      row.store_product_id === p.productId &&
      Number(row.price_usd) === p.priceUsd &&
      row.is_active;
    const action = !row
      ? 'create'
      : same
        ? 'unchanged'
        : `replace '${row.store_product_id}' (active=${row.is_active})`;

    console.log(
      `${(p.tier + '/month').padEnd(16)}${p.productId.padEnd(36)}$${p.priceUsd
        .toFixed(2)
        .padStart(7)}  ${String(plan[0]!.credits_per_period).padStart(4)} cr   ${action}`,
    );

    if (!apply || same) continue;
    await sql`
      INSERT INTO plan_products (plan_id, platform, store_product_id, price_usd, is_active)
      VALUES (${planId}::uuid, ${PLATFORM}, ${p.productId}, ${p.priceUsd}, true)
      ON CONFLICT (plan_id, platform) DO UPDATE
        SET store_product_id = EXCLUDED.store_product_id,
            price_usd        = EXCLUDED.price_usd,
            is_active        = true,
            updated_at       = now()`;
  }

  // Whatever placeholder rows are left on this storefront once the real
  // ones are in place — today that is pro/year → 'yearly'.
  const strays = (await sql`
    SELECT pp.id, pp.store_product_id, pl.tier, pl."interval"
    FROM plan_products pp JOIN plans pl ON pl.id = pp.plan_id
    WHERE pp.platform = ${PLATFORM}
      AND pp.store_product_id = ANY(${LEGACY_PRODUCT_IDS})
      AND NOT (pl."interval" = 'month')`) as Array<{
    id: string;
    store_product_id: string;
    tier: string;
    interval: string;
  }>;
  for (const s of strays) {
    console.log(`\nplaceholder  ${s.tier}/${s.interval} → '${s.store_product_id}'   delete`);
    if (apply) await sql`DELETE FROM plan_products WHERE id = ${s.id}::uuid`;
  }

  const legacy = (await sql`
    SELECT store_product_id, display_name, is_active FROM subscription_plans
    WHERE store_product_id = ANY(${LEGACY_PRODUCT_IDS}) ORDER BY display_order`) as Array<{
    store_product_id: string;
    display_name: string;
    is_active: boolean;
  }>;
  for (const l of legacy) {
    console.log(
      `legacy plan  ${l.display_name.padEnd(8)} ('${l.store_product_id}')   ${
        l.is_active ? 'deactivate' : 'already inactive'
      }`,
    );
  }
  if (apply) {
    await sql`
      UPDATE subscription_plans SET is_active = false, updated_at = now()
      WHERE store_product_id = ANY(${LEGACY_PRODUCT_IDS}) AND is_active`;
  }

  if (!apply) {
    console.log('\nDry run — nothing written. Re-run with --apply.');
    return;
  }

  const after = (await sql`
    SELECT pl.tier, pl."interval", pl.credits_per_period, pp.store_product_id, pp.price_usd, pp.is_active
    FROM plan_products pp JOIN plans pl ON pl.id = pp.plan_id
    WHERE pp.platform = ${PLATFORM} ORDER BY pl.display_order`) as Array<Record<string, unknown>>;
  console.log(`\n✔ ${after.length} ${PLATFORM} product(s) registered:`);
  for (const r of after) {
    console.log(
      `   ${r.tier}/${r.interval} — ${r.store_product_id} — $${r.price_usd} — ${r.credits_per_period} cr — active=${r.is_active}`,
    );
  }
}

main().catch((err) => {
  console.error('\nFailed:', err);
  process.exit(1);
});
