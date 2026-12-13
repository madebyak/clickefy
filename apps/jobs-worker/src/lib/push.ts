/**
 * Thin client that proxies push-fan-out through the Worker.
 *
 * The Worker owns the `device_tokens` table + the Expo HTTP client; the
 * jobs-worker just POSTs a "ping user X with this title/body" envelope
 * and lets the Worker resolve tokens + handle DeviceNotRegistered.
 *
 * Auth: the same `INTERNAL_API_SECRET` we use for /v1/outputs/internal.
 *
 * Never throws, and never takes longer than `PUSH_TIMEOUT_MS`: a missed
 * push is materially less bad than a refund-loop on a job that's already
 * done. But callers MUST `await` it. Until 2026-12-13 they did not
 * (`void pushUser(...)` as the task's last act): the run ended, its
 * connection closed, and the Worker cancelled the request ~70 ms in —
 * after writing the inbox row, before reaching Expo. Every job push
 * was lost that way.
 */

import { logger } from '@trigger.dev/sdk';

import { env } from '../env';

export interface PushUserArgs {
  userId: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

/** The Worker answers in well under a second; this only bounds a hang. */
const PUSH_TIMEOUT_MS = 10_000;

export async function pushUser(args: PushUserArgs): Promise<void> {
  try {
    const res = await fetch(`${env.WORKER_API_URL}/v1/internal/push/user`, {
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-secret': env.INTERNAL_API_SECRET,
      },
      body: JSON.stringify(args),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      logger.warn('push-user-failed', {
        userId: args.userId,
        status: res.status,
        body: text.slice(0, 200),
      });
      return;
    }
    // Read the answer to the end: the Worker has finished by then.
    const answer = await res.text().catch(() => '');
    logger.info('push-user-sent', { userId: args.userId, answer: answer.slice(0, 200) });
  } catch (err) {
    logger.warn('push-user-threw', {
      userId: args.userId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
