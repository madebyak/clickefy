/**
 * The December 2026 launch: what each new model must and must not send,
 * and that every price covers its real cost at the house markup.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { providerCostUsd, resolveCreditCost, type JobInputValue } from '@clickfy/types';

import { executeGeminiOmni } from './adapters/gemini-omni';
import { executeKlingApi2 } from './adapters/kling-api2';
import type { FalCompiledRequest } from './adapters/fal';
import { findCapabilities, getCapabilities } from './capabilities';
import { compile } from './compile';
import type {
  GeminiOmniCompiledRequest,
  KlingCompiledRequest,
  SeedreamCompiledRequest,
} from './compile-types';
import { buildCreateStage, type BuildCreateStageInput } from './create-stage';

afterEach(() => vi.unstubAllGlobals());

type Media = { kind: 'image' | 'video' | 'audio'; r2Key: string; mimeType: string; url: string; bytes?: Uint8Array };
const media = (kind: Media['kind'], name: string, bytes?: Uint8Array): Media => ({
  kind,
  r2Key: name,
  mimeType: kind === 'image' ? 'image/png' : kind === 'video' ? 'video/mp4' : 'audio/mpeg',
  url: `https://cdn.example/${name}`,
  ...(bytes ? { bytes } : {}),
});

function build(input: Omit<BuildCreateStageInput, 'prompt'> & { prompt?: string }, files: Record<string, Media> = {}) {
  const built = buildCreateStage({ prompt: 'A red kite over the sea.', ...input });
  return compile({
    stage: built.stage,
    templateInputs: built.templateInputs,
    inputValues: files as unknown as Record<string, JobInputValue>,
    previousOutputs: [],
    capabilities: getCapabilities(input.modelKey),
  } as Parameters<typeof compile>[0]);
}

describe('Kling 4.0', () => {
  it('sends text-only work to the omni endpoint with no audio and no multi_shot field', async () => {
    const { request } = build({ modelKey: 'kling-v4', duration: 30, mode: '4k', aspectRatio: '21:9' });
    const k = request as KlingCompiledRequest;
    expect(k.variant).toBe('omni');
    expect(k.model).toBe('kling-4.0');
    expect(k.multiShot).toBeUndefined();

    let sent: { url: string; body: Record<string, unknown> } | undefined;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify({ code: 0, data: { id: 't1' } }), { status: 200 });
    });
    await executeKlingApi2(k, { apiKey: 'x' });
    expect(sent!.url).toContain('/omni-video/kling-4.0');
    expect(sent!.body.settings).toEqual({ resolution: '4k', duration: 30, aspect_ratio: '21:9' });
  });

  it('keeps every reference clip, numbered the way the prompt names them', async () => {
    const { request, warnings } = build(
      {
        modelKey: 'kling-v4',
        prompt: 'Put @Image1 into the move of @Video2.',
        referenceCount: 3,
        referenceKinds: ['image', 'video', 'video'],
      },
      { ref_0: media('image', 'a.png'), ref_1: media('video', 'b.mp4'), ref_2: media('video', 'c.mp4') },
    );
    const k = request as KlingCompiledRequest;
    expect(warnings).toEqual([]);
    expect(k.prompt).toBe('Put @image_1 into the move of @video_2.');

    let body: { contents: Array<Record<string, unknown>>; settings: Record<string, unknown> } | undefined;
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ code: 0, data: { id: 't1' } }), { status: 200 });
    });
    await executeKlingApi2(k, { apiKey: 'x' });
    expect(body!.contents.slice(1)).toEqual([
      { type: 'refer_image', url: 'https://cdn.example/a.png', id: 'image_1' },
      { type: 'feature_video', url: 'https://cdn.example/b.mp4', id: 'video_1' },
      { type: 'feature_video', url: 'https://cdn.example/c.mp4', id: 'video_2' },
    ]);
    expect('audio' in body!.settings).toBe(false);
  });

  it('still sends audio: off on Kling 3 Omni, which has an off switch', async () => {
    const { request } = build({ modelKey: 'kling-v3-omni', duration: 5 });
    let settings: Record<string, unknown> = {};
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
      settings = JSON.parse(String(init.body)).settings;
      return new Response(JSON.stringify({ code: 0, data: { id: 't1' } }), { status: 200 });
    });
    await executeKlingApi2(request as KlingCompiledRequest, { apiKey: 'x' });
    expect(settings.audio).toBe('off');
    expect(settings.multi_shot).toBe(false);
  });

  it('drops an end frame on Flash, which has none', () => {
    const { request, warnings } = build(
      { modelKey: 'kling-v4-flash', hasStartFrame: true, hasEndFrame: true },
      { start_frame: media('image', 's.png'), end_frame: media('image', 'e.png') },
    );
    expect((request as KlingCompiledRequest).startImage?.r2Key).toBe('s.png');
    expect((request as KlingCompiledRequest).endImage).toBeUndefined();
    expect(warnings.some((w) => /last frame/.test(w.message))).toBe(true);
  });
});

describe('Kling 4.5 Preview', () => {
  const send = async (request: unknown) => {
    let sent: { url: string; body: Record<string, unknown> } | undefined;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify({ code: 0, data: { id: 't1' } }), { status: 200 });
    });
    await executeKlingApi2(request as KlingCompiledRequest, { apiKey: 'x' });
    return sent!;
  };

  it('sends a bare prompt and only documented settings from text', async () => {
    const { request, warnings } = build({ modelKey: 'kling-v4-5-preview', duration: 45, mode: '480p', aspectRatio: '9:16' });
    expect(warnings).toEqual([]);
    const { url, body } = await send(request);
    expect(url).toContain('/text-to-video/kling-4.5-preview');
    expect(body.prompt).toBe('A red kite over the sea.');
    expect('contents' in body).toBe(false);
    expect(body.settings).toEqual({ resolution: '480p', duration: 45, aspect_ratio: '9:16' });
  });

  it('sends start and end frames, and leaves the ratio to them', async () => {
    const { request } = build(
      { modelKey: 'kling-v4-5-preview', duration: 5, mode: 'pro', aspectRatio: '16:9', hasStartFrame: true, hasEndFrame: true },
      { start_frame: media('image', 's.png'), end_frame: media('image', 'e.png') },
    );
    const { url, body } = await send(request);
    expect(url).toContain('/image-to-video/kling-4.5-preview');
    expect((body.contents as Array<{ type: string }>).map((c) => c.type)).toEqual(['prompt', 'first_frame', 'last_frame']);
    expect(body.settings).toEqual({ resolution: '1080p', duration: 5 });
  });
});

describe('Gemini Omni 1.2', () => {
  const frames = { start_frame: media('image', 's.png'), end_frame: media('image', 'e.png') };

  it('sends the chosen length, and 1.1 still sends none', async () => {
    const r12 = build({ modelKey: 'gemini-omni-1-2-flash', duration: 15, mode: '4k', aspectRatio: '9:16' })
      .request as GeminiOmniCompiledRequest;
    expect(r12).toMatchObject({ model: 'gemini-omni-1.2-flash', durationSeconds: 15, resolution: '4k', task: 'text_to_video' });
    const r11 = build({ modelKey: 'gemini-omni-1-1-flash', duration: 15 }).request as GeminiOmniCompiledRequest;
    expect(r11.durationSeconds).toBeUndefined();

    let format: Record<string, unknown> = {};
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
      format = JSON.parse(String(init.body)).response_format;
      return new Response('{"error":{"message":"stop"}}', { status: 400 });
    });
    await expect(executeGeminiOmni(r12, { apiKey: 'x' })).rejects.toThrow();
    expect(format).toEqual({ type: 'video', aspect_ratio: '9:16', resolution: '4k', duration: '15s', delivery: 'uri' });
  });

  it('clamps a first+last frame pair to the 10 seconds the API allows', () => {
    const { request, warnings } = build(
      { modelKey: 'gemini-omni-1-2-flash', duration: 15, hasStartFrame: true, hasEndFrame: true },
      frames,
    );
    expect((request as GeminiOmniCompiledRequest).durationSeconds).toBe(10);
    expect((request as GeminiOmniCompiledRequest).task).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  it('tells one reference apart from a start frame', () => {
    const ref = build({ modelKey: 'gemini-omni-1-2-flash', referenceCount: 1 }, { ref_0: media('image', 'r.png') });
    expect((ref.request as GeminiOmniCompiledRequest).task).toBe('reference_to_video');
    const start = build({ modelKey: 'gemini-omni-1-2-flash', hasStartFrame: true }, frames);
    expect((start.request as GeminiOmniCompiledRequest).task).toBe('image_to_video');
  });
});

describe('Seedream 5.5', () => {
  const area = (size?: string) => size!.split('x').map(Number).reduce((a, b) => a * b, 1);
  const PRICE_BAND = 4_624_220;

  it('keeps 2K inside the cheap price band and 4K at the true 4K size', () => {
    for (const ratio of getCapabilities('dola-seedream-5-5-261028').sizing.mode === 'aspect'
      ? (getCapabilities('dola-seedream-5-5-261028').sizing as { values: readonly string[] }).values
      : []) {
      const low = build({ modelKey: 'dola-seedream-5-5-261028', mode: '2K', aspectRatio: ratio }).request as SeedreamCompiledRequest;
      const high = build({ modelKey: 'dola-seedream-5-5-261028', mode: '4K', aspectRatio: ratio }).request as SeedreamCompiledRequest;
      expect(area(low.size), ratio).toBeLessThanOrEqual(PRICE_BAND);
      expect(area(high.size), ratio).toBeLessThanOrEqual(8_294_400);
      expect(area(high.size), ratio).toBeGreaterThan(7_500_000);
    }
    const uhd = build({ modelKey: 'dola-seedream-5-5-261028', mode: '4K', aspectRatio: '16:9' }).request as SeedreamCompiledRequest;
    expect(uhd.size).toBe('3840x2160');
  });

  it('never sends the 4K keyword, which the API refuses', () => {
    // A 1600x900 PNG header is enough for the shape.
    const png = new Uint8Array(40);
    png.set([0x89, 0x50, 0x4e, 0x47]);
    new DataView(png.buffer).setUint32(16, 1600);
    new DataView(png.buffer).setUint32(20, 900);
    const auto = build({ modelKey: 'dola-seedream-5-5-261028', mode: '4K' }).request as SeedreamCompiledRequest;
    expect(auto.size).toBe('2880x2880');
    const withPhoto = build(
      { modelKey: 'dola-seedream-5-5-261028', mode: '4K', referenceCount: 1 },
      { ref_0: media('image', 'p.png', png) },
    ).request as SeedreamCompiledRequest;
    expect(withPhoto.size).toBe('3840x2160');
    const auto2k = build({ modelKey: 'dola-seedream-5-5-261028', mode: '2K' }).request as SeedreamCompiledRequest;
    expect(auto2k.size).toBe('2K');
    expect(auto2k.sequentialImageGeneration).toBeUndefined();
  });

  it('leaves 5.0 Pro exactly as it was', () => {
    const pro = build({ modelKey: 'dola-seedream-5-0-pro-260628' }).request as SeedreamCompiledRequest;
    expect(pro.size).toBe('2K');
  });
});

describe('Happy Wan and MAGI-2 (fal)', () => {
  it('routes by what is attached and sends clips and audio in their own fields', () => {
    const { request, warnings } = build(
      {
        modelKey: 'happy-wan-prime',
        prompt: 'Follow @Video1 with @Image1.',
        duration: 45,
        mode: '480p',
        aspectRatio: '9:16',
        referenceCount: 3,
        referenceKinds: ['image', 'video', 'audio'],
      },
      { ref_0: media('image', 'a.png'), ref_1: media('video', 'b.mp4'), ref_2: media('audio', 'c.mp3') },
    );
    expect(warnings).toEqual([]);
    const r = request as FalCompiledRequest;
    expect(r.endpoint).toBe('alibaba/happy-wan/prime/reference-to-video');
    expect(r.input).toEqual({
      prompt: 'Follow video 1 with image 1.',
      duration: 45,
      resolution: '480p',
      aspect_ratio: '9:16',
      reference_image_urls: ['https://cdn.example/a.png'],
      reference_video_urls: ['https://cdn.example/b.mp4'],
      reference_audio_urls: ['https://cdn.example/c.mp3'],
      audio: true,
      enable_safety_checker: true,
    });
  });

  it('a clip on its own still reaches the reference endpoint', () => {
    const { request } = build(
      { modelKey: 'magi-2', referenceCount: 1, referenceKinds: ['video'] },
      { ref_0: media('video', 'b.mp4') },
    );
    const r = request as FalCompiledRequest;
    expect(r.endpoint).toBe('sand-ai/magi-2/reference-to-video');
    expect(r.input.reference_video_urls).toEqual(['https://cdn.example/b.mp4']);
    expect('reference_image_urls' in r.input).toBe(false);
  });

  it('a start frame keeps its own shape on Happy Wan', () => {
    const { request } = build(
      { modelKey: 'happy-wan', hasStartFrame: true, aspectRatio: '16:9' },
      { start_frame: media('image', 's.png') },
    );
    const r = request as FalCompiledRequest;
    expect(r.endpoint).toBe('alibaba/happy-wan/image-to-video');
    expect(r.input.aspect_ratio).toBe('adaptive');
    expect(r.input.start_image_url).toBe('https://cdn.example/s.png');
  });
});

/**
 * The launch prices. `seed-models-2026-12.ts` writes the same numbers to
 * the database; this is what proves them against the cost book.
 */
const LAUNCH_PRICES: Record<string, Record<string, number>> = {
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

describe('launch prices', () => {
  it('every tier is priced, and every price holds the house markup at any length and clip', () => {
    for (const [modelKey, tiers] of Object.entries(LAUNCH_PRICES)) {
      const caps = findCapabilities(modelKey)!;
      expect(caps, modelKey).toBeDefined();
      for (const mode of caps.modes!.values) {
        expect(tiers[mode], `${modelKey} ${mode}`).toBeGreaterThan(0);
        const lengths = caps.duration ? [caps.duration.values[0]!, 5, 10, caps.duration.values.at(-1)!] : [undefined];
        const clips = caps.referenceVideo ? [0, 3, 10, caps.referenceVideo.maxTotalSeconds] : [0];
        for (const duration of lengths) {
          for (const inputVideoSeconds of clips) {
            const credits = resolveCreditCost({
              baseCredits: tiers[caps.modes!.default]!,
              tierPricing: tiers,
              mode,
              duration,
              defaultDuration: caps.duration?.default,
              inputVideoSeconds,
              inputVideoFactor: caps.inputVideoDurationFactor,
              inputVideoFloorRatio: caps.inputVideoFloorRatio,
            });
            const cost = providerCostUsd({ modelKey, mode, durationSeconds: duration, inputVideoSeconds })!;
            const label = `${modelKey} ${mode} ${duration}s clip ${inputVideoSeconds}s: ${credits} cr vs $${cost.usd}`;
            const markup = (credits * 0.1) / cost.usd;
            // 1.5x is the rule; a tier price rounds up, so it can only sit
            // above it, less a hair for token rounding.
            expect(markup, label).toBeGreaterThan(1.48);
          }
        }
      }
    }
  });
});
