/**
 * Create-flow model roster (v1).
 *
 * The prompt-first "create" flow only exposes a curated, priced subset of
 * the capability registry. This module is the single source of truth for:
 *   - which models are create-eligible (the allow-list),
 *   - their commercial display names (what the mobile dropdown shows),
 *   - each model's attachment UI shape,
 * merged at request time with the code capability registry (aspect ratios,
 * durations, image budget, prompt cap) and the DB price
 * (`provider_models.cost_credits`).
 *
 * Adding a model = one entry here (plus a priced `provider_models` row).
 */

import { aspectRatiosFor, findCapabilities, listDynamicModels, maxInputBytesFor, type ModelCapabilities } from '@clickfy/providers';

/**
 * How the mobile create screen renders image attachments for a model:
 *   - `references` — a grid of reference/subject images (Gemini image models).
 *   - `frames`     — a start frame (+ optional end frame) (Kling video).
 *   - `seedance`   — a "Frames ⇄ References" toggle (BytePlus forbids mixing).
 */
export type CreateAttachmentMode = 'references' | 'frames' | 'seedance';

interface CreateModelDef {
  modelKey: string;
  /**
   * Served by `/v1/models` but never offered in the composer's picker.
   *
   * A tool model is real and priced — the Upscale modal reads its credit
   * cost from the same endpoint every other price comes from — but it is
   * not something you choose and then type a prompt at. Leaving it out of
   * the roster entirely would hide its price too, and hard-coding that
   * price into the modal is exactly the drift this roster exists to
   * prevent.
   */
  toolOnly?: boolean;
  /** Commercial name shown in the picker (registry displayName is internal). */
  name: string;
  /**
   * Carries the picker's "New" badge. Set by hand on a launch and taken
   * off by hand when the next one lands — a date rule would quietly
   * expire the label on the day nobody is looking.
   */
  isNew?: boolean;
  /**
   * Announced, but not ours to sell yet. While the model has no live,
   * priced `provider_models` row, `/v1/models?comingSoon=1` lists it as a
   * teaser that cannot be picked. The row going live turns it into a
   * normal model by itself; drop the flag at the next tidy-up.
   */
  comingSoon?: boolean;
  attachments: CreateAttachmentMode;
  /** Image-to-video only — a start frame is mandatory (Kling 2.6). */
  requiresStartFrame: boolean;
  /** Whether an end/last frame slot is offered in v1. */
  supportsEndFrame: boolean;
}

/** The v1 roster, in dropdown display order (image first, then video, then audio). */
export const CREATE_MODEL_DEFS: readonly CreateModelDef[] = [
  // ── Audio (ElevenLabs) — served only when a client asks for kind=audio ──
  { modelKey: 'eleven-tts', name: 'Speech', attachments: 'references', requiresStartFrame: false, supportsEndFrame: false },
  { modelKey: 'eleven-sfx', name: 'Sound effects', attachments: 'references', requiresStartFrame: false, supportsEndFrame: false },
  { modelKey: 'eleven-sts', name: 'Voice changer', attachments: 'references', requiresStartFrame: false, supportsEndFrame: false },
  // Gemini image roster on the GA model keys. The `-preview` keys these
  // replaced are still registered in MODEL_CAPABILITIES (deprecated) so
  // existing template snapshots resolve, but they are deliberately absent
  // here — the create flow only ever offers current models.
  {
    modelKey: 'gemini-3-pro-image',
    name: 'Nano Banana Pro',
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'gemini-nano-banana-3',
    name: 'Nano Banana 3',
    isNew: true,
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'gemini-nano-banana-2.1',
    name: 'Nano Banana 2.1',
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'gemini-3.1-flash-image',
    name: 'Nano Banana 2',
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'gemini-3.1-flash-lite-image',
    name: 'Nano Banana 2 Lite',
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'gpt-image-2.6-sunburst',
    name: 'GPT Image 2.6 Sunburst',
    isNew: true,
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'gpt-image-2.6-flare',
    name: 'GPT Image 2.6 Flare',
    isNew: true,
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'gpt-image-2.5-sunburst',
    name: 'GPT Image 2.5 Sunburst',
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'gpt-image-2.5-flare',
    name: 'GPT Image 2.5 Flare',
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'gpt-image-2',
    name: 'GPT Image 2',
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'gemini-omni-1-2-flash',
    name: 'Gemini Omni 1.2',
    isNew: true,
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'gemini-omni-1-1-flash',
    name: 'Gemini Omni 1.1',
    // Frames ⇄ References, like Seedance: a start (+end) frame, or up to
    // three subject references. No duration picker (the API has none).
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'kling-v4-5-preview',
    name: 'Kling 4.5 Preview',
    isNew: true,
    attachments: 'frames',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'kling-v4',
    name: 'Kling 4',
    isNew: true,
    attachments: 'frames',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'kling-v4-flash',
    name: 'Kling 4 Flash',
    isNew: true,
    attachments: 'frames',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'kling-v3-omni',
    name: 'Kling 3 Omni',
    attachments: 'frames',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'kling-v3',
    name: 'Kling 3',
    attachments: 'frames',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'kling-v3-turbo',
    name: 'Kling 3 Turbo',
    attachments: 'frames',
    requiresStartFrame: false,
    // The turbo endpoint's `contents[]` takes prompt + first_frame only.
    supportsEndFrame: false,
  },
  {
    modelKey: 'kling-o1',
    name: 'Kling O1',
    attachments: 'frames',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'kling-v2-6',
    name: 'Kling 2.6',
    attachments: 'frames',
    // `first_frame` is required by the endpoint; `last_frame` is
    // optional and IS supported — this said false, which hid the end
    // frame slot on a model that accepts one.
    requiresStartFrame: true,
    supportsEndFrame: true,
  },
  {
    modelKey: 'kling-v2-5-turbo',
    name: 'Kling 2.5 Turbo',
    attachments: 'frames',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'dola-seedream-5-5-261028',
    name: 'Seedream 5.5',
    isNew: true,
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'seedream-4-0-250828',
    name: 'Seedream 4',
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'seedream-5-0-260128',
    name: 'Seedream 5 Lite',
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    modelKey: 'dola-seedream-5-0-pro-260628',
    name: 'Seedream 5 Pro',
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
  },
  {
    // Tool-only: opened from the Upscale modal, never picked in the
    // composer. It takes a clip and returns it larger — there is no
    // prompt to write and nothing to choose it *for*.
    modelKey: 'bytedance-upscaler',
    name: 'ByteDance Upscale',
    attachments: 'references',
    requiresStartFrame: false,
    supportsEndFrame: false,
    toolOnly: true,
  },
  {
    modelKey: 'dreamina-seedance-2-6-261215',
    name: 'Seedance 2.6',
    isNew: true,
    comingSoon: true,
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'dreamina-seedance-2-6-flash-261215',
    name: 'Seedance 2.6 Flash',
    isNew: true,
    comingSoon: true,
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'dreamina-seedance-2-5-260628',
    name: 'Seedance 2.5',
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'dreamina-seedance-2-5-flash-261115',
    name: 'Seedance 2.5 Flash',
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'dreamina-seedance-2-0-260128',
    name: 'Seedance 2',
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'dreamina-seedance-2-0-fast-260128',
    name: 'Seedance 2 Fast',
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'dreamina-seedance-2-0-mini-260615',
    name: 'Seedance 2 Mini',
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'happy-wan',
    name: 'Happy Wan',
    isNew: true,
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'happy-wan-prime',
    name: 'Happy Wan Prime',
    isNew: true,
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
  {
    modelKey: 'magi-2',
    name: 'MAGI-2',
    isNew: true,
    attachments: 'seedance',
    requiresStartFrame: false,
    supportsEndFrame: true,
  },
];

const DEF_BY_KEY = new Map(CREATE_MODEL_DEFS.map((d) => [d.modelKey, d]));

/**
 * A roster entry derived from a database-driven fal model.
 *
 * The static roster above is hand-written because each entry encodes a
 * UI decision. A dynamic model has to make those decisions from its
 * capabilities: image models take references; a video model with a
 * reference endpoint gets the Frames ⇄ References toggle (the Seedance
 * shape), one without gets frames only; a start frame is mandatory when
 * the model has no prompt-only endpoint.
 */
function dynamicCreateDef(caps: ModelCapabilities): CreateModelDef | undefined {
  const spec = caps.fal;
  if (!spec || caps.provider !== 'fal') return undefined;
  const isImage = caps.kind === 'image';
  return {
    modelKey: caps.modelKey,
    name: caps.displayName,
    attachments: isImage ? 'references' : spec.endpoints.reference ? 'seedance' : 'frames',
    requiresStartFrame: !isImage && !spec.endpoints.text && !!spec.endpoints.image,
    supportsEndFrame: !isImage && !!spec.input.endImageUrl,
  };
}

export function getCreateModelDef(modelKey: string): CreateModelDef | undefined {
  const fixed = DEF_BY_KEY.get(modelKey);
  if (fixed) return fixed;
  const caps = findCapabilities(modelKey);
  return caps ? dynamicCreateDef(caps) : undefined;
}

export function isCreateEligible(modelKey: string): boolean {
  return getCreateModelDef(modelKey) !== undefined;
}

/**
 * Every roster entry, static first (display order) then the dynamic
 * models in the order they were registered. `/v1/models` serves this.
 */
export function listCreateModelDefs(): CreateModelDef[] {
  const dynamic = listDynamicModels()
    .map(dynamicCreateDef)
    .filter((d): d is CreateModelDef => d !== undefined && !DEF_BY_KEY.has(d.modelKey));
  return [...CREATE_MODEL_DEFS, ...dynamic];
}

/**
 * Priced and runnable, but never OFFERED — not in the composer's picker
 * and not in the public pricing table.
 *
 * Three consumers read this roster for three different questions, and
 * the pricing page was the one that got missed: it listed the Video
 * Upscaler beside the generators, as though a plan's credits bought
 * "one video for 1 credit".
 */
export function isToolOnlyModel(modelKey: string): boolean {
  return DEF_BY_KEY.get(modelKey)?.toolOnly === true;
}

/** Conservative fallback prompt cap when a model omits `maxPromptChars`. */
export const DEFAULT_CREATE_PROMPT_CHARS = 2500;

/** The client-facing model DTO (mirrored in the SDK as `GenModel`). */
export interface CreateModelDTO {
  modelKey: string;
  provider: string;
  name: string;
  /** Picker "New" badge — see `CreateModelDef.isNew`. */
  isNew?: boolean;
  /** A teaser: shown greyed out, never selectable, `costCredits` 0. */
  comingSoon?: boolean;
  kind: 'image' | 'video' | 'audio';
  costCredits: number;
  maxPromptChars: number;
  aspectRatios: string[];
  /** Video durations in seconds; empty for image models. */
  durations: number[];
  /**
   * Kling O1: the collapsed duration list that applies while the
   * composer holds a start frame and nothing else — the picker filters
   * to it so the server never has to 422.
   */
  bareStartFrameDurations?: number[];
  /** The shorter duration list that applies while a first AND a last frame are attached (Gemini Omni 1.2). */
  framePairDurations?: number[];
  /**
   * The length `costCredits` is quoted at. Clients need it to show the
   * same price the server will charge — without it the composer can
   * only display the tier price and silently under-states any clip
   * longer than the default.
   */
  defaultDuration?: number;
  /** Total input-image budget. */
  maxImages: number;
  attachments: CreateAttachmentMode;
  requiresStartFrame: boolean;
  supportsEndFrame: boolean;
  /** Native-audio toggle (Kling 3 Omni `sound`). */
  supportsSound: boolean;
  /**
   * The minimum tier at which native audio actually plays (Kling 2.6:
   * 1080p only). Below it the compiler drops the audio rather than
   * upgrading the billed tier, so the composer must gate the toggle —
   * otherwise the user pays the silent price and gets a silent clip
   * with no explanation.
   */
  soundRequiresTier?: string;
  /**
   * Selectable quality tiers with their per-tier prices (models with
   * modes only — Kling std=720p / pro=1080p / 4k). Absent = fixed
   * quality at `costCredits`.
   *
   * `soundCostCredits` is the tier's price with native audio ON, where
   * the provider bills audio at a higher rate (Kling). Absent = sound
   * costs the same as silent at this tier.
   *
   * `videoInCostCredits` is the tier's price when the request carries an
   * input/reference video (Kling bills video-input at a 1.5x per-second
   * rate). Absent = no rate change for video input at this tier.
   */
  tiers?: {
    mode: string;
    label: string;
    costCredits: number;
    soundCostCredits?: number;
    videoInCostCredits?: number;
  }[];
  /** The pre-selected tier (what `costCredits` reflects). */
  defaultTier?: string;
  /**
   * The model's FULL `tier_pricing` map, served only for models whose
   * price key is composed from more than the tier.
   *
   * The Video Upscaler prices resolution x frame rate x enhancement tier
   * as one key (`4k_60_pro`), so `tiers[]` — one row per resolution —
   * cannot express it and the modal would have to hard-code the
   * multipliers to show a price. It reads the same map the server
   * charges from instead.
   */
  priceTable?: Record<string, number>;
  /**
   * The Video Upscaler's option surface: scene presets, enhancement
   * tiers, frame rates, fidelities, bit depths, and the defaults. The
   * modal draws its controls from this rather than from its own copy.
   */
  upscaleOptions?: {
    presets: string[];
    tiers: string[];
    fps: number[];
    fidelities: string[];
    bitDepths: number[];
    defaults: {
      resolution: string;
      preset: string;
      tier: string;
      fps: number;
      fidelity: string;
      bitDepth: number;
    };
  };
  /**
   * The provider ignores/forbids an explicit aspect ratio once a start
   * frame is attached (Kling omits the field; Seedance 2.5 accepts only
   * `adaptive`). The composer disables the ratio picker in that state so
   * it never shows a control that does nothing.
   */
  aspectLockedByStartFrame?: boolean;
  /**
   * Seedance: extra effective output-seconds billed per second of input
   * video — the composer's price preview must apply it exactly like the
   * server (`resolveCreditCost.inputVideoFactor`). Absent = input video
   * is priced via `videoInCostCredits` (Kling) or not accepted at all.
   */
  inputVideoFactor?: number;
  /** Feeds `resolveCreditCost.inputVideoFloorRatio` alongside `inputVideoFactor`. */
  inputVideoFloorRatio?: number;
  /**
   * Reference VIDEO clips the model accepts (Seedance). The composer
   * gates its attachment policy and pre-checks clip durations on this;
   * absent = the model takes no video references.
   */
  referenceVideo?: {
    max: number;
    maxTotalSeconds: number;
    minClipSeconds: number;
    maxClipSeconds: number;
  };
  /** Reference AUDIO clips (Seedance); absent = none accepted. */
  referenceAudio?: {
    max: number;
    maxTotalSeconds: number;
    minClipSeconds: number;
    maxClipSeconds: number;
  };
  /** Seedance 2.0 family: audio refs need an image/video alongside. */
  audioRefRequiresVisual?: boolean;
  /**
   * Seedance 2.5: the model takes `task: 'edit' | 'extend'` requests —
   * the composer offers its Edit/Extend modes only when this is true.
   */
  supportsVideoTasks?: boolean;
  /**
   * Draft mode: submit with `draft: true` for a preview at `tier`, then
   * `fromDraftJobId` for the final at `finalTier`, within `validDays` of
   * the draft. Absent = the model has no draft mode.
   */
  draft?: { tier: string; finalTier: string; validDays: number };
  /**
   * The model accepts reference images (`maxReferences > 0`) alongside
   * or instead of start/end frames — Kling 3 Omni and Kling O1. The web
   * composer offers a Frames ⇄ References switch when this is true;
   * `attachments` stays `frames` so older clients keep working unchanged.
   */
  supportsReferenceMode?: boolean;
  /** Reference-image budget (`refer_image`); 0 = frames only. */
  maxReferences: number;
  /** Kling 3 Omni / O1: the image budget once a video is attached (4). */
  maxReferencesWithVideo?: number;
  /** Kling 3 Omni / O1: native audio is off while a video reference is attached. */
  soundExcludesVideo?: boolean;
  /** Kling 3.0 family multi-shot storyboard limits; absent = unsupported. */
  multiShot?: { maxShots: number; maxCharsPerShot: number; minShotSeconds: number; toggleable: boolean };
  /** Image formats the provider accepts, when narrower than our uploads (Kling: jpeg/png). */
  acceptedImageMimes?: string[];
  /** Provider pixel constraints on input images (Kling: ≥300px, aspect 1:2.5–2.5:1). */
  imageConstraints?: { minEdge: number; maxEdge?: number; minAspect: number; maxAspect: number };
  /** Per-file input size ceilings the provider documents, by kind (bytes); absent kind = global upload ceiling only. */
  maxInputBytes?: { image?: number; video?: number; audio?: number };
  /** Audio models only: what the Audio page needs to build the form and quote the price. */
  audio?: {
    task: 'tts' | 'sfx' | 'sts';
    voices: boolean;
    maxChars?: number;
    duration?: { min: number; max: number; default: number };
    inputAudio?: boolean;
    expressive?: boolean;
    engines?: Array<{ id: string; label: string; hint: string; maxChars: number; tags?: boolean }>;
    defaultEngine?: string;
    /** The unit prices behind `resolveCreditCost`; the page quotes from these. */
    pricing: { per1kChars?: number; perMinute?: number; flat?: number };
  };
}

/**
 * Tier labels now live on the capability entry (different providers mean
 * different things by a tier — Kling resolution, Gemini image size,
 * OpenAI quality). Fall back to the key itself, which reads fine for the
 * resolution-style keys.
 */
function tierLabel(caps: { modes?: { labels?: Readonly<Record<string, string>> } }, key: string) {
  return caps.modes?.labels?.[key] ?? key;
}

/**
 * Build the client DTO for a create-eligible model by merging its roster
 * def, the code capability registry, and its DB price. Returns null if the
 * model isn't in the registry (misconfigured) — callers filter those out.
 */
export function buildCreateModelDTO(
  modelKey: string,
  costCredits: number,
  tierPricing?: Record<string, number> | null,
): CreateModelDTO | null {
  const def = getCreateModelDef(modelKey);
  const caps = findCapabilities(modelKey);
  if (!def || !caps) return null;

  // Shared accessor: pixel-sized models (GPT Image) carry their ratios
  // too, and the picker must show them.
  const aspectRatios = aspectRatiosFor(caps);
  const durations = caps.kind === 'video' && caps.duration ? [...caps.duration.values] : [];

  // Per-tier prices: absolute credits from `tier_pricing`, falling back
  // to the flat base for any tier the admin hasn't priced explicitly.
  const tiers = caps.modes
    ? caps.modes.values.map((m) => ({
        mode: m,
        label: tierLabel(caps, m),
        costCredits: tierPricing?.[m] ?? costCredits,
        // `${tier}_audio` / `${tier}_videoin` keys in the same
        // tier_pricing JSONB — see `resolveCreditCost`. Absent key =
        // no surcharge on that dimension.
        soundCostCredits: tierPricing?.[`${m}_audio`],
        videoInCostCredits: tierPricing?.[`${m}_videoin`],
      }))
    : undefined;

  return {
    modelKey,
    provider: caps.provider,
    name: def.name,
    kind: caps.kind,
    // Priced and returned, but not offered in the composer's picker.
    ...(def.toolOnly ? { toolOnly: true as const } : {}),
    ...(def.isNew ? { isNew: true as const } : {}),
    costCredits,
    maxPromptChars: caps.maxPromptChars ?? DEFAULT_CREATE_PROMPT_CHARS,
    aspectRatios,
    durations,
    bareStartFrameDurations: caps.bareStartFrameDurations
      ? [...caps.bareStartFrameDurations]
      : undefined,
    framePairDurations: caps.framePairDurations ? [...caps.framePairDurations] : undefined,
    defaultDuration: caps.kind === 'video' ? caps.duration?.default : undefined,
    maxImages: caps.maxImagesTotal,
    attachments: def.attachments,
    requiresStartFrame: def.requiresStartFrame,
    supportsEndFrame: def.supportsEndFrame,
    supportsSound: caps.supportsSound ?? false,
    soundRequiresTier: caps.nativeAudioRequiresTier,
    tiers,
    defaultTier: caps.modes?.default,
    // Only where the key is composite — every other model's prices are
    // fully described by `tiers[]` above.
    priceTable: caps.upscaleOptions && tierPricing ? { ...tierPricing } : undefined,
    upscaleOptions: caps.upscaleOptions
      ? {
          presets: [...caps.upscaleOptions.presets],
          tiers: [...caps.upscaleOptions.tiers],
          fps: [...caps.upscaleOptions.fps],
          fidelities: [...caps.upscaleOptions.fidelities],
          bitDepths: [...caps.upscaleOptions.bitDepths],
          defaults: { ...caps.upscaleOptions.defaults },
        }
      : undefined,
    aspectLockedByStartFrame:
      caps.kind === 'video' && (caps.provider === 'kling' || caps.framesRatioAdaptiveOnly === true)
        ? true
        : undefined,
    inputVideoFactor: caps.inputVideoDurationFactor,
    inputVideoFloorRatio: caps.inputVideoFloorRatio,
    referenceVideo: caps.referenceVideo ? { ...caps.referenceVideo } : undefined,
    referenceAudio: caps.referenceAudio ? { ...caps.referenceAudio } : undefined,
    audioRefRequiresVisual: caps.audioRefRequiresVisual,
    audio: caps.audio
      ? {
          task: caps.audio.task,
          voices: caps.audio.voices,
          maxChars: caps.audio.maxChars,
          duration: caps.audio.duration ? { ...caps.audio.duration } : undefined,
          inputAudio: caps.audio.inputAudio,
          expressive: Boolean(caps.audio.expressiveModelId),
          engines: caps.audio.engines ? caps.audio.engines.map((e) => ({ ...e })) : undefined,
          defaultEngine: caps.audio.defaultEngine,
          pricing: {
            per1kChars: tierPricing?.per_1k_chars,
            perMinute: tierPricing?.per_minute,
            flat: tierPricing?.flat,
          },
        }
      : undefined,
    supportsVideoTasks:
      caps.supportsOmniTaskType === true && caps.referenceVideo !== undefined
        ? true
        : undefined,
    draft: caps.draft ? { ...caps.draft } : undefined,
    supportsReferenceMode:
      def.attachments === 'frames' && caps.maxReferences > 0 ? true : undefined,
    maxReferences: caps.maxReferences,
    maxReferencesWithVideo: caps.maxReferencesWithVideo,
    soundExcludesVideo: caps.referenceVideoMutesAudio,
    multiShot: caps.multiShot ? { ...caps.multiShot } : undefined,
    acceptedImageMimes: caps.acceptedImageMimes ? [...caps.acceptedImageMimes] : undefined,
    imageConstraints: caps.imageConstraints ? { ...caps.imageConstraints } : undefined,
    maxInputBytes: maxInputBytesFor(caps),
  };
}
