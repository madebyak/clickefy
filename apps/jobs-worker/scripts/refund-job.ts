/**
 * Refund ONE job by hand, with the exact statement the worker uses.
 *
 * For a job that failed through no fault of the customer but was never
 * refunded — a failure code that was not on the refundable list at the
 * time, a worker that died between "failed" and "refund". Running the
 * worker's own statement means the credits go back the same way they
 * would have: to the lot they came from, one ledger row per bucket.
 *
 * Safe to run twice: the statement refuses when a refund row already
 * exists for the job, and the ledger's unique index backs that up.
 * Refuses a job that did not fail.
 *
 * Usage (dry run first, always):
 *   DATABASE_URL=... pnpm tsx scripts/refund-job.ts <job-id>
 *   DATABASE_URL=... pnpm tsx scripts/refund-job.ts <job-id> --apply
 */

import { sql, type SQL } from 'drizzle-orm';

import { createDb } from '@clickfy/db';

import { refundStatement } from '../src/lib/refund-sql';

const url = process.env.DATABASE_URL;
const jobId = process.argv[2];
const apply = process.argv.includes('--apply');
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}
if (!jobId || !/^[0-9a-f-]{36}$/i.test(jobId)) {
  console.error('usage: refund-job.ts <job-id> [--apply]');
  process.exit(1);
}

const db = createDb({ connectionString: url, runtime: 'http' });

async function query<T>(statement: SQL): Promise<T[]> {
  const result = await db.execute(statement);
  return (Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])) as T[];
}

async function main() {
  console.log(`Target: ${new URL(url!.replace('postgresql://', 'https://')).hostname}`);
  console.log(apply ? 'Mode:   APPLY\n' : 'Mode:   DRY RUN (pass --apply to write)\n');

  const [job] = await query<Record<string, unknown>>(sql`
    SELECT id, user_id, status::text AS status, error->>'code' AS code, created_at
    FROM jobs WHERE id = ${jobId}::uuid`);
  if (!job) throw new Error('no such job');
  const ledger = await query<{ delta: number; reason: string; bucket: string | null }>(sql`
    SELECT delta, reason::text AS reason, bucket FROM credit_ledger
    WHERE job_id = ${jobId}::uuid ORDER BY created_at`);
  const charged = ledger.filter((l) => l.reason === 'job_charge').reduce((n, l) => n - l.delta, 0);
  const refunded = ledger.filter((l) => l.reason === 'refund').reduce((n, l) => n + l.delta, 0);

  console.log(`job      ${job.id}`);
  console.log(`status   ${job.status} (${job.code ?? 'no error code'}), created ${job.created_at}`);
  console.log(`charged  ${charged} credit(s)   already refunded ${refunded}`);

  if (job.status !== 'failed') throw new Error('REFUSING: the job did not fail');
  if (refunded > 0 || charged === 0) {
    console.log('\nNothing to do.');
    return;
  }
  if (!apply) {
    console.log(`\nDry run — would return ${charged} credit(s). Re-run with --apply.`);
    return;
  }

  const rows = await query(refundStatement(jobId!));
  if (rows.length === 0) throw new Error('the refund statement changed nothing');
  // The apps read this flag to tell the user their credits came back.
  await query(sql`
    UPDATE jobs SET error = COALESCE(error, '{}'::jsonb) || '{"refunded": true}'::jsonb
    WHERE id = ${jobId}::uuid`);
  const [after] = await query<{ credits_balance: number }>(sql`
    SELECT credits_balance FROM users WHERE id = ${job.user_id as string}::uuid`);
  console.log(`\n✔ refunded — ${rows.length} ledger row(s). Balance now ${after?.credits_balance}.`);
}

main().catch((err) => {
  console.error('\nFailed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
