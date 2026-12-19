/**
 * Which app a request comes from, and the models only the website offers.
 *
 * The website's SDK client sends `X-Clickfy-Client: web`; the phone apps
 * send `ios/<version>` or `android/<version>` from 1.0.2 on, and nothing
 * before that. Anything that does not say `web` is treated as a phone
 * app, so a released build needs no update for a model to leave it.
 *
 * This is a label, not a lock: it keeps a model out of the phone apps'
 * picker and refuses their submissions, which is what the stores ask of
 * the apps they review. It is not an access control against someone who
 * sets the header by hand.
 */

import type { Context } from 'hono';

export const CLIENT_HEADER = 'X-Clickfy-Client';

/**
 * Models offered on the website only.
 *
 * Both produced graphic violence in the safety test of 2026-12-19, when
 * every other video model refused or toned the request down.
 */
export const WEB_ONLY_MODEL_KEYS: ReadonlySet<string> = new Set(['h3-max', 'kling-v4-5-preview']);

export function isWebClient(c: Context): boolean {
  return (c.req.header(CLIENT_HEADER) ?? '').trim().toLowerCase().startsWith('web');
}

/** Whether this request may see and use the model. Admins may, from anywhere (smoke tests). */
export function modelAllowedForClient(c: Context, modelKey: string, isAdmin = false): boolean {
  return !WEB_ONLY_MODEL_KEYS.has(modelKey) || isAdmin || isWebClient(c);
}
