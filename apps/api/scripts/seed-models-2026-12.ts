/**
 * Seed the December 2026 models (studied 2026-12-16).
 *
 * PRICES follow the house rule, credits = ceil(usd × 1.5 / 0.10), on each
 * provider's own price page read 2026-12-16. The dollar figures live in
 * `PROVIDER_COST_BOOK`; `new-models-2026-12.test.ts` checks the same
 * numbers against it at several lengths and clip sizes. Video prices are
 * per 5 seconds. `_videoin` is the rate with a reference clip attached.
 *
 * The ROW is what makes a model visible, so run this LAST, after the
 * worker, API and web that know the model are live. Two families also
 * need the provider account to be ready, or every job fails (and refunds):
 *
 *   Seedance 2.6   activate both models in the Ark console
 *   Kling 4 / 4.5  the account's prepaid pack does not cover them: error
 *                  1102 "Account balance not enough" until topped up
 *
 * Until its row exists, a model flagged `comingSoon` in the API roster
 * (Seedance 2.6) shows greyed out in the web picker. Inserting the row
 * turns it on by itself, with no deploy.
 *
 * Nothing is written without `--apply`. Existing rows only get their
 * capabilities refreshed; status, credits and tier pricing are LEFT ALONE
 * unless `--reprice`. No other row is ever touched.
 *
 * Usage (from apps/api):
 *   DATABASE_URL=… pnpm tsx scripts/seed-models-2026-12.ts                    # dry run, all
 *   DATABASE_URL=… pnpm tsx scripts/seed-models-2026-12.ts --only=happy-wan,magi-2 --apply
 */

import { and, eq } from 'drizzle-orm';

import { createDb, providerModels } from '@clickfy/db';
import { MODEL_CAPABILITIES } from '@clickfy/providers';
import { providerCostUsd } from '@clickfy/types';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}
const apply = process.argv.includes('--apply');
const reprice = process.argv.includes('--reprice');
const only = process.argv
  .find((a) => a.startsWith('--only='))
  ?.slice('--only='.length)
  .split(',')
  .filter(Boolean);
const db = createDb({ connectionString: url, runtime: 'http' });

const PRICES: Record<string, Record<string, number>> = {
  'gemini-nano-banana-3': { '1K': 1, '2K': 1, '4K': 2, '8K': 6 },
  'gpt-image-2.6-sunburst': { low: 1, medium: 1, high: 2 },
  'gpt-image-2.6-flare': { low: 1, medium: 1, high: 2 },
  'dola-seedream-5-5-261028': { '2K': 1, '4K': 2 },
  'gemini-omni-1-2-flash': { '360p': 2, '720p': 6, '1080p': 8, '4k': 16 },
  'kling-v4-5-preview': { '480p': 4, pro: 15 },
  'kling-v4': { std: 12, pro: 18, '4k': 42, std_videoin: 8, pro_videoin: 11, '4k_videoin': 25 },
  'kling-v4-flash': { std: 8, std_videoin: 5 },
  'dreamina-seedance-2-6-261215': { '720p': 19, '1080p': 46, '4k': 73, '720p_videoin': 12, '1080p_videoin': 27, '4k_videoin': 46 },
  'dreamina-seedance-2-6-flash-261215': { '720p': 12, '1080p': 30, '720p_videoin': 8, '1080p_videoin': 19 },
  'happy-wan': { '480p': 4, '720p': 8, '1080p': 15 },
  'happy-wan-prime': { '480p': 6, '720p': 11, '1080p': 21 },
  'magi-2': { '1080p': 8 },
};

async function main() {
  const unknown = (only ?? []).filter((k) => !PRICES[k]);
  if (unknown.length) throw new Error(`not in this launch: ${unknown.join(', ')}`);
  const host = new URL(url!).host.split('.')[0];
  console.log(`${apply ? 'APPLY' : 'DRY RUN'} on ${host}`);

  for (const modelKey of only ?? Object.keys(PRICES)) {
    const cap = MODEL_CAPABILITIES[modelKey];
    if (!cap) throw new Error(`registry has no ${modelKey}`);
    const tierPricing = PRICES[modelKey]!;
    const mode = cap.modes!.default;
    const missing = cap.modes!.values.filter((m) => !tierPricing[m]);
    if (missing.length) throw new Error(`${modelKey} has no price for ${missing.join(', ')}`);
    const cost = providerCostUsd({ modelKey, mode, durationSeconds: cap.duration?.default });
    if (!cost) throw new Error(`cost book has no ${modelKey}`);
    const costPerCallUsd = cost.usd.toFixed(4);
    const costCredits = tierPricing[mode]!;

    const where = and(eq(providerModels.provider, cap.provider), eq(providerModels.modelKey, modelKey));
    const [existing] = await db
      .select({
        id: providerModels.id,
        status: providerModels.status,
        costCredits: providerModels.costCredits,
        tierPricing: providerModels.tierPricing,
      })
      .from(providerModels)
      .where(where)
      .limit(1);
    const action = existing ? (reprice ? 'update + reprice' : 'update capabilities only') : 'insert (preview)';
    console.log(`${cap.provider}/${modelKey} → ${action}  ${costCredits} cr  $${costPerCallUsd}  ${JSON.stringify(tierPricing)}`);
    if (existing) console.log('  existing:', JSON.stringify(existing));
    if (!apply) continue;

    const capabilities = JSON.parse(JSON.stringify(cap)) as Record<string, unknown>;
    if (!existing) {
      await db.insert(providerModels).values({
        provider: cap.provider,
        modelKey,
        displayName: cap.displayName,
        status: 'preview',
        capabilities,
        costPerCallUsd,
        costCredits,
        tierPricing,
      });
    } else {
      await db
        .update(providerModels)
        .set({
          displayName: cap.displayName,
          capabilities,
          ...(reprice ? { costPerCallUsd, costCredits, tierPricing } : {}),
        })
        .where(eq(providerModels.id, existing.id));
    }
    const [after] = await db
      .select({ status: providerModels.status, costCredits: providerModels.costCredits, tierPricing: providerModels.tierPricing })
      .from(providerModels)
      .where(where)
      .limit(1);
    console.log('  after:', JSON.stringify(after));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
