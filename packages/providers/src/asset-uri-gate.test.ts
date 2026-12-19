/**
 * Which models may be handed `asset://<id>` in place of a file URL.
 *
 * The jobs worker swaps a verified person photo's URL for its BytePlus
 * library reference before a job compiles. Only Seedance's video API
 * resolves that scheme; Seedream sits under the same `seedance` provider
 * tag and rejects it (`InvalidParameter: invalid url specified`). While
 * the worker asked the provider alone, every Seedream job carrying a
 * registered person photo failed: 31 in production, 2026-10-19 → 12-01.
 */

import { describe, expect, it } from 'vitest';

import { MODEL_CAPABILITIES, acceptsArkAssetUri, findCapabilities } from './capabilities';

const registry = Object.entries(MODEL_CAPABILITIES);

describe('acceptsArkAssetUri', () => {
  it('refuses the Seedream models that failed in production', () => {
    for (const key of ['dola-seedream-5-0-pro-260628', 'seedream-4-0-250828']) {
      const caps = findCapabilities(key);
      expect(caps, key).toBeDefined();
      // The trap: same provider tag as Seedance video.
      expect(caps!.provider, key).toBe('seedance');
      expect(acceptsArkAssetUri(caps), key).toBe(false);
    }
  });

  it('refuses every image model under the seedance provider tag', () => {
    const seedream = registry.filter(([, c]) => c.provider === 'seedance' && c.kind === 'image');
    expect(seedream.length).toBeGreaterThan(0);
    for (const [key, caps] of seedream) expect(acceptsArkAssetUri(caps), key).toBe(false);
  });

  it('accepts every Seedance video model', () => {
    const seedance = registry.filter(([, c]) => c.provider === 'seedance' && c.kind === 'video');
    expect(seedance.map(([key]) => key)).toEqual(
      expect.arrayContaining(['dreamina-seedance-2-0-260128', 'dreamina-seedance-2-5-260628']),
    );
    for (const [key, caps] of seedance) expect(acceptsArkAssetUri(caps), key).toBe(true);
  });

  it('refuses every model of every other provider, video included', () => {
    const others = registry.filter(([, c]) => c.provider !== 'seedance');
    expect(others.some(([, c]) => c.kind === 'video')).toBe(true);
    for (const [key, caps] of others) expect(acceptsArkAssetUri(caps), key).toBe(false);
  });

  it('refuses a model it knows nothing about', () => {
    expect(acceptsArkAssetUri(findCapabilities('no-such-model'))).toBe(false);
    expect(acceptsArkAssetUri(undefined)).toBe(false);
    expect(acceptsArkAssetUri(null)).toBe(false);
  });
});
