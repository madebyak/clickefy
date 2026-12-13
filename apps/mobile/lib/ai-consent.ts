/**
 * AI data-sharing consent (App Store Guideline 5.1.2(i), effective
 * 2025-11-13, and Google Play's AI content policy): we must obtain the
 * user's explicit permission before sending their inputs (photos, videos,
 * audio, prompts) to third-party AI providers.
 *
 * We gate this just-in-time at the first "Generate" tap — the moment the
 * user's content is about to be sent to a provider — rather than as an
 * onboarding wall, so consent is tied directly to the data-sharing action.
 *
 * WHERE IT IS KEPT
 *   - On the ACCOUNT (`preferences.aiConsent`, via `PATCH /v1/users/me`):
 *     the record of it. Follows the user to a new phone and to the web,
 *     and is what "withdraw" actually withdraws.
 *   - On the DEVICE: a copy, so the gate answers instantly and works
 *     offline — and so nothing breaks if the account write fails. The
 *     device copy alone is enough to proceed; the account copy alone is
 *     too.
 *
 * WITHDRAWAL must hold even when the account write fails (offline), so it
 * also leaves a device marker that outranks any older account record.
 * And it must reach the user's OTHER devices: a device copy that the
 * account once confirmed ("synced") stops counting the moment the account
 * says there is no consent. A copy the account never confirmed (offline,
 * or an API that predates the field) stands on its own.
 *
 * Versioned: when the providers or what is shared change materially,
 * `AI_CONSENT_VERSION` (in @clickfy/types, shared with the server) is
 * bumped and everyone is asked again.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { AI_CONSENT_VERSION, type AiConsentRecord, type MeResponse } from '@clickfy/types';

import { getSDK } from './sdk';

export const CONSENT_VERSION = AI_CONSENT_VERSION;

const givenKey = (userId: string) => `clickfy:ai-consent:${CONSENT_VERSION}:${userId}`;
const withdrawnKey = (userId: string) => `clickfy:ai-consent-withdrawn:${CONSENT_VERSION}:${userId}`;

/** The device copy: when it was given, and whether the account confirmed it. */
interface LocalConsent {
  at: string;
  synced: boolean;
}

function parseLocal(raw: string | null): LocalConsent | null {
  if (!raw) return null;
  // Older builds stored the bare timestamp.
  if (!raw.startsWith('{')) return { at: raw, synced: false };
  try {
    const v = JSON.parse(raw) as Partial<LocalConsent>;
    return typeof v.at === 'string' ? { at: v.at, synced: v.synced === true } : null;
  } catch {
    return null;
  }
}

/** The account record, when it is for the disclosure currently shown. */
function currentRecord(record: AiConsentRecord | null | undefined): AiConsentRecord | null {
  return record && record.version === CONSENT_VERSION ? record : null;
}

/**
 * When this user agreed to the current disclosure, or null if they have
 * not (or have withdrawn).
 *
 * `accountRecord` is `me.preferences.aiConsent` — pass `undefined` while
 * `/me` has not loaded: "not known yet" must never read as "withdrawn".
 */
export async function getAiConsentDate(
  userId: string,
  accountRecord?: AiConsentRecord | null,
): Promise<string | null> {
  if (!userId) return null;
  try {
    const local = parseLocal(await AsyncStorage.getItem(givenKey(userId)));
    const record = currentRecord(accountRecord);
    if (local) {
      // The account confirmed this copy once and now holds none: consent
      // was withdrawn on another device. It ends here too.
      if (local.synced && accountRecord !== undefined && !record) {
        await AsyncStorage.removeItem(givenKey(userId));
        return null;
      }
      return local.at;
    }

    if (!record) return null;
    // A withdrawal made on this device that the account has not heard
    // about yet outranks the account's older record.
    const withdrawnAt = await AsyncStorage.getItem(withdrawnKey(userId));
    if (withdrawnAt && withdrawnAt >= record.acceptedAt) return null;
    // Given on another device: remember it here too.
    const copy: LocalConsent = { at: record.acceptedAt, synced: true };
    await AsyncStorage.setItem(givenKey(userId), JSON.stringify(copy));
    return record.acceptedAt;
  } catch {
    // Storage failure → treat as "not consented" so we ask again rather
    // than silently proceed without permission.
    return null;
  }
}

/** Whether this user has accepted the current-version AI disclosure. */
export async function hasAiConsent(
  userId: string,
  accountRecord?: AiConsentRecord | null,
): Promise<boolean> {
  return (await getAiConsentDate(userId, accountRecord)) != null;
}

/**
 * Record the user's acceptance — on the device now, on the account too.
 *
 * Returns the account as the server now has it (put it in the `/me`
 * cache so the two never disagree), or null when the account write did
 * not happen. A failed account write never stops the generation the user
 * just agreed to: the device copy stands on its own.
 */
export async function setAiConsent(userId: string): Promise<MeResponse | null> {
  if (!userId) return null;
  const at = new Date().toISOString();
  try {
    await AsyncStorage.setItem(givenKey(userId), JSON.stringify({ at, synced: false }));
    await AsyncStorage.removeItem(withdrawnKey(userId));
  } catch {
    // Best-effort: if the write fails the user simply re-consents next time.
  }
  try {
    const me = await getSDK().user.updateProfile({
      preferences: { aiConsent: { version: CONSENT_VERSION } },
    });
    // Only an answer that carries the record counts as confirmation.
    if (currentRecord(me.preferences?.aiConsent)) {
      await AsyncStorage.setItem(givenKey(userId), JSON.stringify({ at, synced: true }));
      return me;
    }
  } catch {
    // Offline, or an API that predates the field.
  }
  return null;
}

/**
 * Withdraw consent. The next generation shows the disclosure again and
 * nothing is sent until the user agrees. Returns false only if the device
 * itself could not record it.
 */
export async function withdrawAiConsent(userId: string): Promise<boolean> {
  if (!userId) return false;
  try {
    await AsyncStorage.removeItem(givenKey(userId));
    await AsyncStorage.setItem(withdrawnKey(userId), new Date().toISOString());
  } catch {
    return false;
  }
  try {
    await getSDK().user.updateProfile({ preferences: { aiConsent: null } });
  } catch {
    // The device marker keeps the withdrawal in force here regardless.
  }
  return true;
}
