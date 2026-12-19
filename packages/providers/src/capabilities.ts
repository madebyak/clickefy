/**
 * `MODEL_CAPABILITIES` — source of truth for what each AI model supports.
 *
 * The admin form reads from this registry to render the right config
 * controls (aspect-ratio dropdown vs. pixel dimensions; durations for
 * video models; how many references the model accepts). The
 * prompt-compiler reads from it to validate stage configs and to pick
 * the right image-addressing strategy (`ordinal` text-part labels for
 * Gemini, `@image_N` for Kling Omni, etc.).
 *
 * Adding a new model is a one-file change:
 *   1. Add an entry below.
 *   2. Add a runtime adapter under `src/adapters/` (when wired in
 *      Phase 6) that maps `CompiledRequest` → the provider HTTP call.
 *
 * Removing a model: prefer setting `status: 'deprecated'` rather than
 * deleting the row so older `template_versions` snapshots still
 * resolve.
 */

import type {
  Provider,
  UpscaleBitDepth,
  UpscaleFidelity,
  UpscaleFps,
  UpscalePreset,
  UpscaleResolution,
  UpscaleTier,
} from '@clickfy/types';
import {
  UPSCALE_BIT_DEPTHS,
  UPSCALE_DEFAULTS,
  UPSCALE_FIDELITIES,
  UPSCALE_FPS,
  UPSCALE_PRESETS,
  UPSCALE_RESOLUTIONS,
  UPSCALE_TIERS,
} from '@clickfy/types';

import type { FalSpec } from './fal-spec';

/** What the model produces. Drives which arm of `CompiledRequest` is built. */
export type ModelKind = 'image' | 'video' | 'audio';

/** How the model addresses dimensions in its API call. */
export type SizingMode =
  /** `aspectRatio` string + optional `imageSize` enum (Gemini / Imagen / Kling). */
  | {
      mode: 'aspect';
      values: readonly string[];
      resolutions?: readonly string[];
      /**
       * The keyword to use when nothing pins the size — no ratio chosen
       * ("Auto") and no tier requested. Must be one of `resolutions`.
       * Without it the first listed resolution is used, which is the
       * SMALLEST on every model that lists them ascending.
       */
      defaultResolution?: string;
    }
  /** Pixel-based `WIDTHxHEIGHT` + optional preset list (GPT Image 2). */
  | {
      mode: 'pixels';
      presets: readonly string[];
      /**
       * Aspect ratios offered in the picker. Pixel-sized models still
       * need these: users choose a shape, not a pixel count, and the
       * compiler solves each ratio into exact dimensions that satisfy
       * the constraints below. Without it the model shows no ratio
       * control at all.
       */
      aspectRatios?: readonly string[];
      /** Constraint: every edge divisible by this multiple. */
      divisibleBy: number;
      maxEdge: number;
      minPixels: number;
      maxPixels: number;
    };

/**
 * How the model expects references to be addressed from the prompt.
 *
 *  - `ordinal`   → "the first image / the second image" — Gemini-style.
 *                  We emit a text part before each image with the role
 *                  preamble; the prompt can also embed `{{ref:<key>}}`
 *                  tokens which we substitute with "the Nth image"
 *                  textually for clarity.
 *  - `at`        → `@image_N` literal embedded in the prompt string
 *                  itself — Kling Omni / O1.
 *                  Kling's own docs give the form `@image_1`, `@Zhang`,
 *                  `@video_1`. An earlier `<<<image_N>>>` spelling here
 *                  came from third-party API mirrors, not Kuaishou, and
 *                  the model does not recognise it — references written
 *                  that way were silently ignored.
 *  - `none`      → model does not accept reference images (Imagen).
 */
export type RefAddressingStyle = 'ordinal' | 'at' | 'none';

export type ModelStatus = 'active' | 'preview' | 'deprecated';

/**
 * Per-model capability declaration. The shape is intentionally narrow:
 * everything here drives concrete decisions in the compiler or the
 * admin UI. Anything that's "nice to know" but not actionable goes in
 * `notes` instead of growing the schema.
 */
export interface ModelCapabilities {
  provider: Provider;
  modelKey: string;
  /**
   * The id actually sent to the provider, when it differs from `modelKey`.
   *
   * `modelKey` is our STABLE INTERNAL identifier: it is written into
   * `jobs.model_key`, into every `template_versions.snapshot`, and into
   * `provider_models` rows. Those are immutable history — renaming one
   * would mean rewriting audit data, and any snapshot we missed would
   * fail `findCapabilities()` with `unknown_model` (a non-refundable
   * error code, so users would be charged for the outage).
   *
   * `apiModelId` decouples that from the provider's own naming, which is
   * NOT stable — vendors retire preview aliases on their own schedule.
   * Set it to re-point an existing key at a new upstream id without
   * touching a single row.
   *
   * Defaults to `modelKey` when unset.
   */
  apiModelId?: string;
  displayName: string;
  status: ModelStatus;
  kind: ModelKind;

  sizing: SizingMode;

  /** Number of outputs the model can produce per call. */
  outputs: { min: number; max: number; default: number };

  /** Video-only. Seconds. */
  duration?: { values: readonly number[]; default: number };

  /**
   * Video-only: the billed length is the attached SOURCE clip's, not a
   * chosen output length.
   *
   * True for transforms — a model that takes a video in and returns the
   * same video changed (the upscaler; Seedance's `edit` task reaches the
   * same place through its own branch). The route feeds the probed clip
   * duration to `resolveCreditCost` instead of the model's reference
   * length, because that is what the provider bills us for.
   */
  billsSourceDuration?: boolean;

  /**
   * The Video Upscaler's non-resolution option surface, served to
   * clients so the modal draws itself from the roster.
   *
   * Not generalised into "every model's extra knobs": one model has
   * these, and a shape invented for a second model that does not exist
   * yet would be a guess. The vocabularies themselves live in
   * `@clickfy/types` (the request schema and the price key need them).
   */
  upscaleOptions?: {
    presets: readonly UpscalePreset[];
    tiers: readonly UpscaleTier[];
    fps: readonly UpscaleFps[];
    fidelities: readonly UpscaleFidelity[];
    bitDepths: readonly UpscaleBitDepth[];
    defaults: {
      resolution: UpscaleResolution;
      preset: UpscalePreset;
      tier: UpscaleTier;
      fps: UpscaleFps;
      fidelity: UpscaleFidelity;
      bitDepth: UpscaleBitDepth;
    };
  };

  /**
   * Kling O1: with a bare first frame — no last frame, no reference
   * images, no elements — the endpoint collapses the legal durations to
   * this list (documented as "5 or 10 only"). Enforced as a create-flow
   * 422 and a composer filter; the compiler clamps down as a safety net
   * for template stages.
   */
  bareStartFrameDurations?: readonly number[];

  /**
   * The legal durations when BOTH a first and a last frame are attached,
   * on models that shorten the range for that case (Gemini Omni 1.2: 3–10 s
   * of its 3–15). Same treatment as `bareStartFrameDurations`: a 422 on
   * submit, a filtered picker, and a clamp in the compiler for templates.
   */
  framePairDurations?: readonly number[];

  /**
   * Kling 4.0: sound is part of every clip and has no off switch. The
   * text/image endpoints have no `settings.audio` field at all, and the
   * omni endpoint's enum is `native | original`, so the adapter must leave
   * the field out rather than send `off`. Declared with `supportsSound`
   * absent: there is nothing for the user to toggle.
   */
  audioAlwaysOn?: boolean;

  /** Quality preset (GPT Image 2). */
  quality?: { values: readonly string[]; default: string };

  /**
   * fal models only: the declarative request mapping that lets the
   * generic fal compiler build this model's body, and the endpoint per
   * task. A fal model WITHOUT this (the Video Upscaler) needs a compile
   * branch of its own. Rows carrying it may live in the database rather
   * than this file — see `registerDynamicCapabilities`.
   */
  fal?: FalSpec;

  /** Optional negative-prompt support (Kling). */
  negativePrompt?: boolean;

  /** How the prompt should address images. */
  refAddressing: RefAddressingStyle;

  /** Max reference images (admin-uploaded). 0 means no refs. */
  maxReferences: number;

  /** Max input/subject images (user-uploaded + stage outputs). */
  maxSubjects: number;

  /** Total input image budget (refs + subjects combined). */
  maxImagesTotal: number;

  /** Does this model accept start/end frame pairs? (Kling) */
  acceptsStartEndImage?: boolean;

  /**
   * Kling only: how many library Elements a request may cite.
   *
   * Elements are persistent Kling-side entities, not uploads — see
   * `KlingElementRef`. 3.0 documents a hard cap of 3; Omni and O1 share
   * one budget with reference images (7 normally, 4 once a reference
   * video is involved), so the number here is their ceiling in the
   * simple case. 0 or absent means the endpoint does not accept them.
   */
  maxElements?: number;

  /**
   * Kling Omni / O1 only: the endpoints refuse Elements and a
   * first+last frame pair in the same request. Documented as "Using
   * first+last frames: Elements are not supported."
   */
  elementsExcludeEndFrame?: boolean;

  /**
   * Kling only: the minimum quality tier at which native audio is
   * available. Kling 2.6 documents `audio=native` as 1080p-only; the
   * 3.0 family has no such restriction.
   *
   * The tier is also the billed unit, so the compiler resolves the
   * conflict by dropping the audio rather than silently upgrading the
   * resolution — serving a tier the user was not charged for is a
   * revenue leak, and serving a cheaper one is a shortfall.
   */
  nativeAudioRequiresTier?: string;

  /**
   * Kling only: the minimum quality tier required when BOTH a first and
   * a last frame are supplied.
   *
   * Kling 2.6 and 2.5 Turbo both document first+last-frame generation as
   * 1080p-only; the 3.0 family has no such restriction. Resolved the
   * same way as `nativeAudioRequiresTier` — the tier is the billed unit,
   * so the compiler drops the END FRAME rather than silently upgrading
   * the resolution the user paid for.
   */
  endFrameRequiresTier?: string;

  /**
   * Kling only: the value `settings.audio` takes when sound is ON.
   *
   * Not cosmetic — the enum differs by model. 2.6 / 3.0 / 3.0 Omni use
   * `native` ("audio matching the visuals"); O1 uses `original` ("retains
   * the original sound of the reference video"), and rejects `native`.
   * Defaults to `native`.
   */
  soundOnValue?: 'native' | 'original';

  /**
   * Kling only: which endpoint family serves the model.
   *
   *   - `omni`     → `POST /omni-video/<id>` (3.0 Omni, O1): typed
   *                  `contents[]` with frames, `refer_image`, videos and
   *                  elements.
   *   - `standard` → `/text-to-video/<id>` and `/image-to-video/<id>`.
   *
   * Explicit because the compiler used to infer it from the model NAME
   * containing "omni", which routed Kling O1 to `/image-to-video/kling-o1`
   * — an endpoint that does not exist — and dropped its reference images
   * on the way. Defaults to `standard`.
   */
  klingEndpoint?: 'omni' | 'standard';

  /**
   * Kling 3.0 family: multi-shot prompts.
   *
   * Kling documents a prompt grammar — `shot 1, 5, <text>; shot 2, 5,
   * <text>;` — with 1–6 shots, each ≥1s and ≤512 characters, whose
   * durations must sum to the clip length, plus a `settings.multi_shot`
   * switch (default TRUE upstream) on the endpoints that expose it. It is
   * not billed separately: a six-shot 15s clip costs what a one-shot 15s
   * clip costs. `toggleable` is whether the endpoint has the settings
   * field at all — 3.0 and 3.0 Omni do, 3.0 Turbo documents the grammar
   * but not the switch. Absent = the model does not support multi-shot.
   */
  multiShot?: {
    maxShots: number;
    maxCharsPerShot: number;
    minShotSeconds: number;
    toggleable: boolean;
  };

  /**
   * Image formats the provider accepts as frames / references, when
   * narrower than what our uploads take. Kling documents `.jpg/.jpeg/.png`
   * only; a WebP or HEIC start frame is debited and then rejected
   * upstream. Absent = every image type the upload route allows.
   */
  acceptedImageMimes?: readonly string[];

  /**
   * Pixel constraints on input images, where the provider documents
   * them. Kling: each side ≥300px and an aspect between 1:2.5 and 2.5:1.
   * Seedance: each side 300–6000px, aspect 0.4–2.5 (its own rejections,
   * verbatim: "expected the width to be at least 300px", "at most
   * 6000px", "aspect ratio to be between 0.39 and 2.50"). Checked at
   * attach time in the apps and again at submit by the API, so the
   * refusal is instant and free instead of a failed job.
   */
  imageConstraints?: { minEdge: number; maxEdge?: number; minAspect: number; maxAspect: number };

  /**
   * Per-file input size ceilings the provider documents, in bytes. Absent
   * kinds fall back to the provider's own line (`maxInputBytesFor`), and a
   * provider that documents none leaves the upload route's global ceiling
   * as the only limit. Seedance and Seedream: 30 MB images; Kling and
   * OpenAI: 50 MB; Gemini documents no per-file limit (a 32 MB request
   * was accepted in a probe on 2026-10-29).
   */
  maxInputBytes?: { image?: number; video?: number; audio?: number };

  /**
   * Kling O1: "When using both the first and last frames, no additional
   * reference images can be added." The compiler drops the references
   * (with a warning) rather than the end frame, mirroring
   * `elementsExcludeEndFrame`.
   */
  endFrameExcludesReferences?: boolean;

  /**
   * Kling Omni / O1: the reference-image budget once a video is attached.
   * Both endpoints document 7 images without a video and 4 with one
   * ("With a reference video + multi-image elements: the total number of
   * reference images and multi-image elements must not exceed 4").
   * Absent = `maxReferences` applies regardless.
   */
  maxReferencesWithVideo?: number;

  /**
   * Kling Omni / O1: a reference video and native audio cannot share a
   * request ("the audio parameter can only be off in this case"). The
   * compiler drops the audio, the API bills none, and the composer
   * gates the toggle while a clip is attached.
   */
  referenceVideoMutesAudio?: boolean;

  /**
   * Kling only: route this model through the API 2.0 client
   * (`adapters/kling-api2.ts`) instead of the legacy one.
   *
   * Per-model rather than global so the two generations can run side by
   * side and models move over one at a time. It travels WITH
   * `apiModelId`, which on API 2.0 is the URL path segment
   * (`kling-2.6`) rather than a body field — setting one without the
   * other sends the wrong model id to the wrong host.
   *
   * Kling 3.0 Turbo and O1 exist only on API 2.0, so they are always
   * flagged.
   */
  klingApi2?: boolean;

  /**
   * Seedream: does the model accept an `output_format` parameter?
   *
   * Not "does it support png" — Seedream 4.x rejects the FIELD itself
   * with `InvalidParameter: the parameter output_format is not supported
   * by the current model`, even when set to its own default of jpeg.
   * Only the 5.x line accepts it. Verified against the live API
   * 2026-08-15.
   */
  supportsOutputFormat?: boolean;

  /**
   * Seedream: does the model accept the `sequential_image_generation`
   * parameter at all?
   *
   * Same trap as `supportsOutputFormat`: 5.0 Pro rejects the FIELD itself
   * — `InvalidParameter: the parameter 'sequential_image_generation' is not
   * supported by the current model` — even when set to `disabled`. Every
   * 5.0 Pro job in production failed on exactly this (16 of 16, Sept
   * 2026). BytePlus documents the field for 5.0 lite, 4.5 and 4.0 only.
   */
  supportsSequentialGeneration?: boolean;

  /**
   * Can the model generate native audio (sfx / ambient / dialogue) via
   * an on/off switch? (Kling v3 Omni `sound`; Seedance uses its own
   * `generateAudio` config path.) Drives the create-flow sound toggle.
   */
  supportsSound?: boolean;

  /**
   * Selectable, separately-priced tiers. Absent = one fixed quality.
   *
   * The tier KEY is provider-specific and is what the user is billed on
   * (`provider_models.tier_pricing[key]`, absolute credits) and what the
   * compiler turns into the provider's own parameter:
   *
   *   Kling      std | pro | 4k        → `mode` (720p / 1080p / 4K)
   *   Gemini     1K | 2K | 4K | 512    → `imageConfig.imageSize`
   *   OpenAI     low | medium | high   → `quality`
   *
   * `labels` supplies the user-facing text; without it the key is shown
   * verbatim. Kling's keys are opaque (`std`) so they need labels;
   * Gemini's resolutions read fine as-is.
   *
   * `default` is what pre-tier clients — which never send a quality —
   * are both charged and served, so changing it changes a price.
   *
   * ⚠️ For Kling ONLY, the mere PRESENCE of this field also marks the
   * model text-to-video capable (compile.ts). Adding tiers to a Kling
   * model therefore changes endpoint selection; for every other provider
   * it is purely a pricing/UI concern.
   */
  modes?: {
    values: readonly string[];
    default: string;
    labels?: Readonly<Record<string, string>>;
  };

  /**
   * Max prompt length in CHARACTERS for the user-facing "create" flow.
   *
   * Optional because it's only meaningful where the app lets an end-user
   * type a raw prompt (the mobile create screen). Values reflect provider
   * limits: Kling caps the API at 2 500 chars; Gemini image models are
   * token-based and effectively unbounded for a mobile box, so we set a
   * comfortable soft cap; Seedance's is `SEEDANCE_MAX_PROMPT_CHARS`
   * (22 000, probed live — see that constant). When omitted, the
   * client falls back to a conservative default. Templates ignore this
   * (their prompts are admin-authored).
   */
  maxPromptChars?: number;
  /**
   * Audio models (ElevenLabs). `task` picks the endpoint; `voices` says
   * the request carries a voice id; `duration` is the sound-effect length
   * range in seconds; `inputAudio` means one uploaded recording is the
   * input (voice changer). `expressiveModelId` is the alternative model
   * for the "expressive" switch (eleven_v3).
   */
  audio?: {
    task: 'tts' | 'sfx' | 'sts';
    voices: boolean;
    maxChars?: number;
    duration?: { min: number; max: number; default: number };
    inputAudio?: boolean;
    expressiveModelId?: string;
    /**
     * Speech engines the user may pick (the provider's model ids). The
     * page shows them as a dropdown; `defaultEngine` is preselected.
     * Each carries its own text ceiling and whether it reads audio tags
     * like [laughs].
     */
    engines?: ReadonlyArray<{ id: string; label: string; hint: string; maxChars: number; tags?: boolean }>;
    defaultEngine?: string;
  };

  /**
   * Seedance: does the model accept a `seed` body parameter?
   *
   * BytePlus documents `seed` for 1.5 pro / 1.0 pro / 1.0 pro fast ONLY.
   * The 2.x line does not take it, and the video API validates the body
   * strictly, so sending it risks a hard rejection on a job we have
   * already debited. Absent = never send it.
   */
  supportsSeed?: boolean;

  /**
   * Seedance: does the model accept a `camera_fixed` body parameter?
   *
   * Same story as `supportsSeed` — documented for 1.5 pro / 1.0 pro /
   * 1.0 pro fast only, and additionally unsupported in reference-image
   * scenarios even there. Absent = never send it.
   */
  supportsCameraFixed?: boolean;

  /**
   * Seedance: the model forces `ratio: 'adaptive'` whenever a first or
   * first+last frame is supplied, because it preserves the first frame's
   * own aspect ratio.
   *
   * Documented for Seedance 2.5 (the 2.0 series still accepts an
   * explicit ratio alongside frames). Sending a concrete ratio with a
   * frame on such a model is an invalid request — after the debit.
   */
  framesRatioAdaptiveOnly?: boolean;

  /**
   * Seedance 2.5: supports `omni_reference_task_type`, which moves
   * task-shape validation from an async failure (already queued, already
   * charged) to a synchronous rejection at submit time.
   */
  supportsOmniTaskType?: boolean;

  /**
   * Seedance Draft mode: a cheap preview first, then the final video
   * generated FROM that preview's provider task id.
   *
   * The draft is a normal task with `draft: true`, served and billed at
   * `tier` only. The final sends nothing but the draft's task id and a
   * resolution, served and billed at `finalTier` only — BytePlus reuses
   * the draft's prompt, references, ratio, duration and audio setting,
   * and rejects the request if any of them is sent again. A draft's id
   * stops working `validDays` after it was created. Absent = no draft
   * mode.
   */
  draft?: { tier: string; finalTier: string; validDays: number };

  /**
   * Reference VIDEO input budget.
   *
   * Seedance (`role: reference_video`), verbatim from the BytePlus API
   * reference + per-family tutorials (2026-08-30): 2.5 takes 0-10 clips,
   * 2-30s each, ≤30s combined; the 2.0 family takes 0-3 clips, 2-15s
   * each, ≤15s combined. mp4/mov, ≤200MB (our upload cap of 25MB binds
   * first). Mutually exclusive with start/end frames — the existing
   * Frames ⇄ References split already models that.
   *
   * Kling Omni / O1 (`feature_video` — a motion / camera / next-shot
   * reference; the endpoints' `base_video` edit input is not wired), from
   * kling.ai/document-api (2026-10-04): ONE clip, mp4/mov, ≤200MB,
   * 24-60fps; 3-15.5s on 3.0 Omni, 3-10s on O1. Dimension rules
   * (≥700px a side, O1 ≤2160px) are the provider's to enforce.
   *
   * Absent = the model does not accept reference video.
   */
  referenceVideo?: {
    max: number;
    maxTotalSeconds: number;
    minClipSeconds: number;
    maxClipSeconds: number;
  };

  /**
   * Seedance: reference AUDIO input budget (`role: reference_audio`).
   * Same doc source: 2.5 takes 0-10 clips ≤30s combined; 2.0 family
   * 0-3 clips ≤15s combined. wav/mp3, ≤15MB per clip. Drives voice
   * timbre for prompt-written dialogue and music/SFX placement.
   */
  referenceAudio?: {
    max: number;
    maxTotalSeconds: number;
    minClipSeconds: number;
    maxClipSeconds: number;
  };

  /**
   * Seedance 2.0 family: audio references require at least one visual
   * reference (image or video) in the same request — audio-only input
   * is a 2.5-exclusive capability.
   */
  audioRefRequiresVisual?: boolean;

  /**
   * Seedance: extra effective output-seconds billed per second of INPUT
   * video (reference_video). Feeds `resolveCreditCost`'s
   * `inputVideoFactor`. Absent = input video adds no per-second charge
   * (Kling swaps to a `${tier}_videoin` per-second rate instead, which
   * does not depend on the input clip's length at all).
   *
   * This is 1.0, and it used to be 0.6 — same arithmetic, moved to the
   * right place. BytePlus charges (input + output) x pixels x fps at a
   * per-token rate about 0.6x the silent one whenever a request carries
   * video. The old model kept the FULL silent rate and counted each input
   * second as 0.6 of an output second, which happens to agree for short
   * sources and drifts apart for long ones. The discount now lives in the
   * `${tier}_videoin` price (0.6x the silent tier, exactly as Kling's
   * keys work) and every input second counts in full — so the charge
   * tracks the provider's own formula at any length.
   *
   * Verified against BytePlus's published examples at three points, all
   * landing on the catalogue's markup: 30s source + 5s output, 4s + 15s
   * (where their minimum binds rather than the formula), and 15s + 15s.
   */
  inputVideoDurationFactor?: number;

  /**
   * The least clip length billed, as a share of the output length. Feeds
   * `resolveCreditCost`'s `inputVideoFloorRatio`; absent = BytePlus's 2/3.
   */
  inputVideoFloorRatio?: number;

  /**
   * Seedream: the model's `size` field also accepts an explicit
   * `WIDTHxHEIGHT` (BytePlus "Method 2"), which is the ONLY way to pin
   * an exact aspect ratio — there is no `aspect_ratio` parameter, and a
   * ratio described in prose is a suggestion the model often ignores.
   *
   * Both constraints must hold simultaneously: `width * height` inside
   * the pixel range, and `width / height` inside the ratio range. Note
   * the pixel bound applies to the PRODUCT, not to either edge.
   */
  pixelSizing?: {
    minPixels: number;
    maxPixels: number;
    /** Inclusive width/height bounds, e.g. 1/16 … 16. */
    minRatio: number;
    maxRatio: number;
    /** Where inside the range to aim — bigger is better up to the cap. */
    targetPixels: number;
    /** A different aim per billed tier (`config.mode`), where size is priced (Seedream 5.5). */
    targetPixelsByMode?: Readonly<Record<string, number>>;
    /** Round both edges to this multiple. */
    divisibleBy: number;
  };

  /** Admin-facing description shown next to the model picker. */
  notes?: string;
}

/* ── Registry ──────────────────────────────────────────────────────── */

/** Every whole second from `from` to `to`, inclusive. */
function wholeSeconds(from: number, to: number): readonly number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

const GEMINI_ASPECT_RATIOS = [
  '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9',
] as const;

const GEMINI_31_FLASH_EXTRA = ['1:4', '4:1', '1:8', '8:1'] as const;

const GEMINI_RESOLUTIONS = ['1K', '2K', '4K'] as const;
/** Nano Banana 3 adds 8K. */
const GEMINI_NB3_RESOLUTIONS = ['1K', '2K', '4K', '8K'] as const;
const GEMINI_31_RESOLUTIONS = ['512', '1K', '2K', '4K'] as const;

const IMAGEN_ASPECT_RATIOS = ['1:1', '3:4', '4:3', '9:16', '16:9'] as const;

/**
 * GPT Image 2 ratios. Ordered widest-portrait → widest-landscape so the
 * picker reads as a spectrum. Bounded by OpenAI's 1:3–3:1 constraint.
 */
const OPENAI_ASPECT_RATIOS = [
  '1:3', '9:21', '9:16', '2:3', '3:4', '4:5',
  '1:1',
  '5:4', '4:3', '3:2', '16:9', '21:9', '3:1',
] as const;

const KLING_ASPECT_RATIOS = ['16:9', '9:16', '1:1'] as const;
/** Every Kling endpoint page: "Image format support: .jpg, .jpeg, .png." */
const KLING_IMAGE_MIMES = ['image/jpeg', 'image/png'] as const;
/** Every Kling endpoint page: ≥300px each side, aspect within 1:2.5–2.5:1. */
const KLING_IMAGE_CONSTRAINTS = { minEdge: 300, minAspect: 1 / 2.5, maxAspect: 2.5 } as const;
/** BytePlus Seedance input images: 300–6000px a side, aspect 0.4–2.5 (its own 400s, 2026-09/10). */
const SEEDANCE_IMAGE_CONSTRAINTS = { minEdge: 300, maxEdge: 6000, minAspect: 0.4, maxAspect: 2.5 } as const;
/** Kling 3.0 / 3.0 Omni: grammar + `settings.multi_shot`. */
const KLING_MULTI_SHOT = { maxShots: 6, maxCharsPerShot: 512, minShotSeconds: 1, toggleable: true } as const;
/** Kling 3.0 Turbo: documents the grammar but exposes no switch. */
const KLING_MULTI_SHOT_NO_TOGGLE = { ...KLING_MULTI_SHOT, toggleable: false } as const;
/**
 * Per Kling's own docs, `aspect_ratio` is NOT honored by v2-master
 * and v2.5-turbo — it was added in v2.6 and v3 Omni. For models that
 * lock the output to a single aspect, surface that single value so
 * the admin form renders a non-interactive read-only "16:9 (locked)"
 * row instead of pretending you can pick.
 */
const KLING_FIXED_ASPECT = ['16:9'] as const;
/** v2 family (2.5-turbo, 2.6, v2-master): only 5s and 10s. */
const KLING_DURATIONS = [5, 10] as const;
/**
 * Kling 3.0 family (3.0, 3.0 Omni, 3.0 Turbo): every whole second from
 * 3 to 15. The previous `[3, 5, 8, 10, 15]` list was a guess from a
 * third-party mirror and made 8 of the 13 legal values unreachable.
 */
/** Kling O1 tops out at 10s, unlike the rest of the 3.0 family. */
const KLING_O1_DURATIONS = [3, 4, 5, 6, 7, 8, 9, 10] as const;

/** Kling 4.0: every whole second 3–30; 4.0 Flash stops at 20. */
const KLING_4_DURATIONS = wholeSeconds(3, 30);
const KLING_4_FLASH_DURATIONS = wholeSeconds(3, 20);
const KLING_45_DURATIONS = wholeSeconds(3, 45);
/** Kling 4.0 family, on every endpoint. */
const KLING_4_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const;
/**
 * Kling 4.0 allows 26,000 characters of English or 11,000 of any other
 * language, mixed in proportion. One number has to serve Arabic too.
 */
const KLING_4_MAX_PROMPT_CHARS = 11_000;

const KLING_3_DURATIONS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;

/**
 * Seedance 2.0 (BytePlus ModelArk) constants.
 *
 * Aspect ratios: the API accepts six ratios + `'adaptive'`. We expose
 * the named ratios in the admin UI; templates that want "match the
 * input image's aspect" use `'adaptive'`.
 *
 * Resolutions are NOT uniform across the line, and getting this wrong
 * costs real money: an unsupported resolution is rejected by the API
 * *after* we have already debited credits. Only Seedance 2.0 Standard
 * goes above 720p. (`2K` was never a valid value — the top tier is
 * `4k`.)
 *
 * Durations: every whole second in the model's range, plus `-1` meaning
 * "let the model choose". Previously fixed at 5/10 to keep the picker
 * tidy, which silently hid most of the range.
 *
 * Reference limits per BytePlus docs (2.0 series):
 *   - up to 9 image references per request
 *   - up to 3 video references per request
 *   - up to 3 audio references per request
 */
const SEEDANCE_ASPECT_RATIOS = [
  '16:9', '9:16', '4:3', '3:4', '21:9', '1:1', 'adaptive',
] as const;
/** Seedance 2.0 Standard only. */
const SEEDANCE_RESOLUTIONS_FULL = ['480p', '720p', '1080p', '4k'] as const;
/** Seedance 2.0 Fast and 2.0 Mini cap at 720p. */
const SEEDANCE_RESOLUTIONS_SD = ['480p', '720p'] as const;
/**
 * Seedance 2.5. 1080p shipped 2026-08-14 (10-bit / H.265) and is a
 * separately-priced tier — see `price-models-2026-08.ts`.
 */
const SEEDANCE_RESOLUTIONS_25 = ['480p', '720p', '1080p'] as const;
/** Seedance 2.6: no 480p. Flash stops at 1080p. */
const SEEDANCE_RESOLUTIONS_26 = ['720p', '1080p', '4k'] as const;
const SEEDANCE_RESOLUTIONS_26_FLASH = ['720p', '1080p'] as const;
/** Seedance 2.0 series: [4, 15]. */
const SEEDANCE_DURATIONS = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] as const;
/** Seedance 2.5: [4, 30]. */
/**
 * Prompt cap for the whole Seedance video line.
 *
 * BytePlus publishes no hard limit, only advice ("no more than 500
 * Chinese characters or 1,000 English words" — past that the model "may
 * ignore details"). Probed live on 2026-12-02: a 22,000-character prompt
 * rendered on all five models, in English and in Arabic (Arabic is the
 * heavier case: 39,581 bytes); 30,000 and 60,000 characters rendered on
 * 2.5 Flash too. Prompt length does not change what a clip costs — the
 * bill is output tokens only.
 *
 * So 22,000 is a product choice, not the provider's ceiling: customers
 * were writing to the old 8,000 cap (7% of jobs within 500 characters
 * of it) and storyboarded 30-second prompts with per-reference notes
 * need the room. If this is raised again, raise the request envelope in
 * `apps/api/src/lib/job-schemas.ts` with it.
 */
export const SEEDANCE_MAX_PROMPT_CHARS = 22_000;

const SEEDANCE_25_DURATIONS = [
  4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
] as const;

/**
 * Seedream — the IMAGE line on the same BytePlus ModelArk account.
 *
 * Ratios: Seedream has no `aspect_ratio` parameter at all. It infers the
 * shape from the prompt and reports what it produced in `data[].size`
 * (verified: asking for `1K` returned 1152x864, not a square). We still
 * declare the standard ratio menu because the compiler embeds the chosen
 * ratio into the prompt text — that is the only lever the API gives us.
 *
 * Resolutions differ per model and are NOT interchangeable:
 *   4.0      1K / 2K / 4K   — the only model accepting ~1 MP
 *   4.5      2K / 4K        — rejects anything under ~3.69 MP
 *   5.0 lite 2K / 3K / 4K   — same floor as 4.5
 *   5.0 pro  1K / 1.5K / 2K — cannot do 4K
 */
const SEEDREAM_ASPECT_RATIOS = [
  '1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9',
] as const;

/** Happy Wan: 2–45 s. */
const HAPPY_WAN_DURATIONS = wholeSeconds(2, 45);
/** One field map for Happy Wan and Happy Wan Prime: the schemas are identical (read 2026-12-16). */
const HAPPY_WAN_INPUT: FalSpec['input'] = {
  prompt: 'prompt',
  aspectRatio: { field: 'aspect_ratio' },
  mode: { field: 'resolution' },
  duration: { field: 'duration', as: 'number' },
  imageUrl: 'start_image_url',
  endImageUrl: 'end_image_url',
  referenceImages: { field: 'reference_image_urls', max: 50 },
  referenceVideos: { field: 'reference_video_urls', max: 10 },
  referenceAudios: { field: 'reference_audio_urls', max: 10 },
  // Sound costs nothing extra; a silent clip is a prompt away.
  extra: { audio: true, enable_safety_checker: true },
};

export const MODEL_CAPABILITIES: Record<string, ModelCapabilities> = {
  // ── Gemini (Nano Banana family) ─────────────────────────────────────
  //
  // Marketing names are aliases; the GA api ids are the `gemini-*-image`
  // strings (2.1 broke the pattern: `gemini-nano-banana-2.1`). Verified
  // live 2026-08-15 against our AI Studio key; 2.1 on 2026-10-06.
  //
  // The two `-preview` keys further down are LEGACY: they stay registered
  // because ~250 template snapshots have them frozen in, and they now
  // re-point at these same GA endpoints via `apiModelId`. New templates
  // and every create-flow pick should use the keys in this block.
  'gemini-3-pro-image': {
    provider: 'gemini',
    modelKey: 'gemini-3-pro-image',
    displayName: 'Nano Banana Pro',
    status: 'active',
    kind: 'image',
    sizing: {
      mode: 'aspect',
      values: GEMINI_ASPECT_RATIOS,
      resolutions: GEMINI_RESOLUTIONS,
    },
    outputs: { min: 1, max: 4, default: 1 },
    refAddressing: 'ordinal',
    // 6 object + 5 character + 3 style refs.
    maxReferences: 14,
    maxSubjects: 14,
    maxImagesTotal: 14,
    maxPromptChars: 5000,
    // 1K and 2K are the same price upstream ($0.134); 4K nearly doubles
    // it ($0.24), so resolution has to be a priced choice.
    modes: { values: ['1K', '2K', '4K'], default: '1K' },
    notes: 'Highest quality: best text rendering, style references, up to 4K.',
  },
  // Released 2026-10-06 as the successor to Nano Banana 2, which Google
  // deprecated the same day (shutdown 2026-10-29). Same request shape as
  // the rest of the family — verified live on `generateContent` with
  // `imageConfig`: the 14 ratios below are the exact enum the API echoed
  // back, `512` is rejected ("not supported for this model"), and a 16:9
  // 1K call returned image/jpeg. Half of Nano Banana 2's per-image price
  // ($0.0336 / $0.0504 / $0.113 at 1K / 2K / 4K).
  'gemini-nano-banana-2.1': {
    provider: 'gemini',
    modelKey: 'gemini-nano-banana-2.1',
    displayName: 'Nano Banana 2.1',
    status: 'active',
    kind: 'image',
    sizing: {
      mode: 'aspect',
      values: [...GEMINI_ASPECT_RATIOS, ...GEMINI_31_FLASH_EXTRA],
      resolutions: GEMINI_RESOLUTIONS,
    },
    outputs: { min: 1, max: 4, default: 1 },
    refAddressing: 'ordinal',
    // 10 object + 4 character refs, same as Nano Banana 2.
    maxReferences: 14,
    maxSubjects: 14,
    maxImagesTotal: 14,
    maxPromptChars: 5000,
    // No 0.5K tier on 2.1. Each tier is its own price.
    modes: { values: ['1K', '2K', '4K'], default: '1K' },
    notes:
      'Successor to Nano Banana 2: better realism and text, fixed panoramic tiling, half the price. 1K–4K, 14 ratios.',
  },
  // Google's newest image model (GA 2026-12-08). The same request as 2.1
  // with an 8K tier and a thinking step that runs at its MEDIUM default.
  // $0.0336 / $0.0504 / $0.113 / $0.3402 at 1K / 2K / 4K / 8K.
  'gemini-nano-banana-3': {
    provider: 'gemini',
    modelKey: 'gemini-nano-banana-3',
    displayName: 'Nano Banana 3',
    status: 'active',
    kind: 'image',
    sizing: {
      mode: 'aspect',
      values: [...GEMINI_ASPECT_RATIOS, ...GEMINI_31_FLASH_EXTRA],
      resolutions: GEMINI_NB3_RESOLUTIONS,
    },
    outputs: { min: 1, max: 4, default: 1 },
    refAddressing: 'ordinal',
    // 10 object + 4 character refs.
    maxReferences: 14,
    maxSubjects: 14,
    maxImagesTotal: 14,
    maxPromptChars: 5000,
    modes: { values: GEMINI_NB3_RESOLUTIONS, default: '1K' },
    notes: "Google's newest image model: 1K to 8K, 14 ratios, up to 14 reference images.",
  },
  'gemini-3.1-flash-image': {
    provider: 'gemini',
    modelKey: 'gemini-3.1-flash-image',
    displayName: 'Nano Banana 2',
    status: 'active',
    kind: 'image',
    sizing: {
      mode: 'aspect',
      // Only model in the family that accepts the ultra-wide/tall ratios.
      values: [...GEMINI_ASPECT_RATIOS, ...GEMINI_31_FLASH_EXTRA],
      resolutions: GEMINI_31_RESOLUTIONS,
    },
    outputs: { min: 1, max: 4, default: 1 },
    refAddressing: 'ordinal',
    // 10 object + 4 character refs.
    maxReferences: 14,
    maxSubjects: 14,
    maxImagesTotal: 14,
    maxPromptChars: 5000,
    // Every tier is a different price: $0.045 / $0.067 / $0.101 / $0.151.
    modes: {
      values: ['512', '1K', '2K', '4K'],
      default: '1K',
      labels: { '512': '0.5K' },
    },
    // Deprecated by Google on 2026-10-06, shutdown 2026-10-29 — replacement
    // is `gemini-nano-banana-2.1`. Kept active until templates are moved.
    notes: 'Balanced default: widest aspect + resolution range, 0.5K–4K. Google shuts it down 2026-10-29.',
  },
  'gemini-3.1-flash-lite-image': {
    provider: 'gemini',
    modelKey: 'gemini-3.1-flash-lite-image',
    displayName: 'Nano Banana 2 Lite',
    status: 'active',
    kind: 'image',
    sizing: {
      mode: 'aspect',
      // Lite is 1K-only and sticks to the 10 standard ratios — it does NOT
      // take the ultra-wide set. Single-value `resolutions` renders the
      // control read-only rather than offering a choice that would 400.
      values: GEMINI_ASPECT_RATIOS,
      resolutions: ['1K'],
    },
    outputs: { min: 1, max: 4, default: 1 },
    refAddressing: 'ordinal',
    // Highest object-reference budget in the family (14), no character refs.
    maxReferences: 14,
    maxSubjects: 14,
    maxImagesTotal: 14,
    maxPromptChars: 5000,
    notes: 'Cheapest and fastest (sub-2s). 1K only, no search grounding.',
  },

  'gemini-2.5-flash-image': {
    provider: 'gemini',
    modelKey: 'gemini-2.5-flash-image',
    displayName: 'Nano Banana (Gemini 2.5 Flash Image)',
    status: 'deprecated',
    kind: 'image',
    sizing: { mode: 'aspect', values: GEMINI_ASPECT_RATIOS },
    outputs: { min: 1, max: 4, default: 1 },
    refAddressing: 'ordinal',
    // Up to 3 images total works best per Google's own guidance.
    maxReferences: 3,
    maxSubjects: 3,
    maxImagesTotal: 3,
    notes: 'Older Nano Banana. Cheaper but lower fidelity than Nano Banana 2.',
  },
  // ── LEGACY preview keys ─────────────────────────────────────────────
  // Kept registered so the ~250 template snapshots that reference them
  // still resolve; `apiModelId` re-points them at the GA endpoints above.
  // `deprecated` hides them from new pickers without breaking old work —
  // never delete a model entry (see the header note).
  'gemini-3.1-flash-image-preview': {
    provider: 'gemini',
    modelKey: 'gemini-3.1-flash-image-preview',
    // GA id is `gemini-3.1-flash-image` — same reasoning as Pro above.
    apiModelId: 'gemini-3.1-flash-image',
    displayName: 'Nano Banana 2 (legacy preview key)',
    status: 'deprecated',
    kind: 'image',
    sizing: {
      mode: 'aspect',
      values: [...GEMINI_ASPECT_RATIOS, ...GEMINI_31_FLASH_EXTRA],
      resolutions: GEMINI_31_RESOLUTIONS,
    },
    outputs: { min: 1, max: 4, default: 1 },
    refAddressing: 'ordinal',
    // 10 high-fidelity object refs + 4 character refs, 14 total.
    maxReferences: 14,
    maxSubjects: 14,
    maxImagesTotal: 14,
    // Token-based limit is huge (~131K input tokens); comfortable mobile cap.
    maxPromptChars: 5000,
    notes: 'Fast tier of Gemini 3 image. Best for high-volume generation.',
  },
  'gemini-3-pro-image-preview': {
    provider: 'gemini',
    modelKey: 'gemini-3-pro-image-preview',
    // Google GA'd this model as `gemini-3-pro-image`; the `-preview`
    // alias still resolves today but is on a vendor retirement path we
    // don't control, and 221 published templates have it frozen into
    // their version snapshots. Re-point the call, keep the key.
    // Verified 2026-08-15: both ids return an identical response shape
    // (candidates[].content.parts[].inlineData, image/jpeg, finishReason STOP).
    apiModelId: 'gemini-3-pro-image',
    displayName: 'Nano Banana Pro (legacy preview key)',
    status: 'deprecated',
    kind: 'image',
    sizing: {
      mode: 'aspect',
      values: GEMINI_ASPECT_RATIOS,
      resolutions: GEMINI_RESOLUTIONS,
    },
    outputs: { min: 1, max: 4, default: 1 },
    refAddressing: 'ordinal',
    // 6 object + 5 character refs, 14 total.
    maxReferences: 14,
    maxSubjects: 14,
    maxImagesTotal: 14,
    // Token-based limit is huge (~65K input tokens); comfortable mobile cap.
    maxPromptChars: 5000,
    notes: 'Highest quality. Slower & more expensive. Up to 4K outputs.',
  },

  // ── Imagen 4 (Google text-to-image) ─────────────────────────────────
  'imagen-4.0-generate-001': {
    provider: 'gemini',
    modelKey: 'imagen-4.0-generate-001',
    displayName: 'Imagen 4',
    // Google retires all Imagen 4 models 2026-08-17. Zero templates
    // reference them and both were unpriced (0 credits), so this is a
    // no-op for users — deprecated rather than deleted so any snapshot
    // that ever named them still resolves instead of failing
    // `unknown_model` (a non-refundable error code).
    status: 'deprecated',
    kind: 'image',
    sizing: { mode: 'aspect', values: IMAGEN_ASPECT_RATIOS },
    outputs: { min: 1, max: 4, default: 1 },
    refAddressing: 'none',
    maxReferences: 0,
    maxSubjects: 0,
    maxImagesTotal: 0,
    notes: 'Pure text-to-image — does not accept any input images.',
  },
  'imagen-4.0-fast-generate-001': {
    provider: 'gemini',
    modelKey: 'imagen-4.0-fast-generate-001',
    displayName: 'Imagen 4 Fast',
    // Google retires all Imagen 4 models 2026-08-17. Zero templates
    // reference them and both were unpriced (0 credits), so this is a
    // no-op for users — deprecated rather than deleted so any snapshot
    // that ever named them still resolves instead of failing
    // `unknown_model` (a non-refundable error code).
    status: 'deprecated',
    kind: 'image',
    sizing: { mode: 'aspect', values: IMAGEN_ASPECT_RATIOS },
    outputs: { min: 1, max: 4, default: 1 },
    refAddressing: 'none',
    maxReferences: 0,
    maxSubjects: 0,
    maxImagesTotal: 0,
    notes: 'Fast tier of Imagen 4. Lower latency, slightly lower fidelity.',
  },

  // ── Kling v2 family (legacy, single-image i2v) ──────────────────────
  // v2.6 was the breaking-change release that *added* `aspect_ratio`
  // and audio support; v2-master and v2.5-turbo still lock output to
  // their input's aspect or 16:9.
  'kling-v2-6': {
    provider: 'kling',
    modelKey: 'kling-v2-6',
    // API 2.0 puts the model in the URL path, not the body.
    apiModelId: 'kling-2.6',
    klingApi2: true,
    displayName: 'Kling V2.6',
    status: 'active',
    kind: 'video',
    sizing: { mode: 'aspect', values: KLING_ASPECT_RATIOS },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: KLING_DURATIONS, default: 5 },
    // API 2.0 has no `negative_prompt` field: the new per-model docs
    // don't list it and the adapter never sent it, so this flag being
    // true only produced an admin control whose value was silently
    // dropped on the wire. False on every `klingApi2` model until a
    // live probe proves the new API accepts the field.
    negativePrompt: false,
    refAddressing: 'none',
    maxReferences: 0,
    // Two images: `contents[]` accepts first_frame + last_frame. This was
    // 1, which capped `subjects` at one and made `endImage` — read as
    // `subjects[1]` by the compiler — permanently undefined, so the end
    // frame could never be sent however the admin configured the stage.
    maxSubjects: 2,
    maxImagesTotal: 2,
    acceptsStartEndImage: true,
    // 720p / 1080p only — 2.6 has no 4k tier, unlike 3.0.
    modes: {
      values: ['std', 'pro'],
      default: 'std',
      labels: { std: '720p', pro: '1080p' },
    },
    // 2.6 is the release that added native audio (`settings.audio`).
    // Upstream forces 1080p both when audio is on and when both frames
    // are used.
    supportsSound: true,
    nativeAudioRequiresTier: 'pro',
    endFrameRequiresTier: 'pro',
    acceptedImageMimes: KLING_IMAGE_MIMES,
    imageConstraints: KLING_IMAGE_CONSTRAINTS,
    // Kling API hard-caps the prompt at 2 500 characters.
    maxPromptChars: 2500,
    notes:
      'First v2 model to honor aspect_ratio (16:9, 9:16, 1:1) and the first with native audio. Native audio and first+last-frame both require 1080p.',
  },
  'kling-v2-5-turbo': {
    provider: 'kling',
    modelKey: 'kling-v2-5-turbo',
    // API 2.0 puts the model in the URL path, not the body.
    apiModelId: 'kling-2.5-turbo',
    klingApi2: true,
    displayName: 'Kling V2.5 Turbo',
    status: 'active',
    kind: 'video',
    // `/text-to-video/kling-2.5-turbo` documents `aspect_ratio` 16:9 |
    // 9:16 | 1:1 (default 16:9). With a first frame the field is omitted
    // and the output follows the frame — the adapter already does that —
    // so the previous single-value lock only ever blocked vertical T2V.
    sizing: { mode: 'aspect', values: KLING_ASPECT_RATIOS },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: KLING_DURATIONS, default: 5 },
    // See the kling-v2-6 note — API 2.0 has no negative_prompt field.
    negativePrompt: false,
    refAddressing: 'none',
    maxReferences: 0,
    // first_frame + last_frame, same as 2.6. See the note there for why
    // this being 1 silently disabled every end frame.
    maxSubjects: 2,
    maxImagesTotal: 2,
    acceptsStartEndImage: true,
    modes: {
      values: ['std', 'pro'],
      default: 'std',
      labels: { std: '720p', pro: '1080p' },
    },
    // No `settings.audio` on this endpoint — 2.6 is the first with it.
    endFrameRequiresTier: 'pro',
    acceptedImageMimes: KLING_IMAGE_MIMES,
    imageConstraints: KLING_IMAGE_CONSTRAINTS,
    maxPromptChars: 2500,
    notes:
      'aspect_ratio applies to text-to-video only (16:9, 9:16, 1:1); with a first frame the output mirrors the image. No native audio. First+last frame forces 1080p.',
  },
  'kling-v2-master': {
    provider: 'kling',
    modelKey: 'kling-v2-master',
    displayName: 'Kling V2 Master',
    // Kuaishou retires 2.0 Master (with the whole 1.x/2.1 legacy line)
    // on 2026-09-15 — new calls will fail after that date. Verified
    // 2026-08-27: zero templates, version snapshots, or jobs reference
    // it, so deprecating is a pure catalog cleanup.
    status: 'deprecated',
    kind: 'video',
    sizing: { mode: 'aspect', values: KLING_FIXED_ASPECT },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: KLING_DURATIONS, default: 5 },
    negativePrompt: true,
    refAddressing: 'none',
    maxReferences: 0,
    maxSubjects: 1,
    maxImagesTotal: 1,
    acceptsStartEndImage: true,
    notes: 'Does NOT support aspect_ratio — output mirrors input image aspect.',
  },

  // ── Kling v3 Omni (unified multimodal) ──────────────────────────────
  'kling-v3-omni': {
    provider: 'kling',
    modelKey: 'kling-v3-omni',
    // API 2.0 puts the model in the URL path, not the body.
    apiModelId: 'kling-3.0-omni',
    klingApi2: true,
    klingEndpoint: 'omni',
    displayName: 'Kling 3 Omni',
    status: 'preview',
    kind: 'video',
    sizing: { mode: 'aspect', values: KLING_ASPECT_RATIOS },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: KLING_3_DURATIONS, default: 5 },
    // See the kling-v2-6 note — API 2.0 has no negative_prompt field.
    negativePrompt: false,
    refAddressing: 'at',
    // The omni endpoint caps `image_list` at 7 entries TOTAL (start/end
    // frames included), 4 once a reference video is attached. Was 9
    // before the 2026 docs pass.
    maxReferences: 7,
    maxReferencesWithVideo: 4,
    maxSubjects: 2,
    maxImagesTotal: 7,
    acceptsStartEndImage: true,
    // One reference clip (`feature_video`: motion / camera / next-shot),
    // 3-15.5s per the 3.0 Omni page. With it the endpoint requires
    // `multi_shot: true` and `audio: off`; the compiler pins both.
    referenceVideo: { max: 1, maxTotalSeconds: 15.5, minClipSeconds: 3, maxClipSeconds: 15.5 },
    referenceVideoMutesAudio: true,
    // Shares the 7-image budget with reference images (4 with a video).
    maxElements: 7,
    elementsExcludeEndFrame: true,
    // Native audio via the `sound: on|off` request field.
    supportsSound: true,
    multiShot: KLING_MULTI_SHOT,
    acceptedImageMimes: KLING_IMAGE_MIMES,
    imageConstraints: KLING_IMAGE_CONSTRAINTS,
    // Quality tiers — default `pro` matches what the adapter has always
    // sent, so pre-tier clients keep exactly their old behavior + price.
    modes: {
      values: ['std', 'pro', '4k'],
      default: 'pro',
      labels: { std: '720p', pro: '1080p', '4k': '4K' },
    },
    // 3.0 family: "should not exceed 3072 characters" (2500 recommended).
    maxPromptChars: 3072,
    notes:
      'Unified text-to-video + image-to-video + multi-reference with optional native audio. One reference video (feature_video, 3-15.5s). Modes std (720p) / pro (1080p) / 4k. Prompt addresses references as @image_1, @image_2, @video_1.',
  },

  // ── Kling v3 (base) ─────────────────────────────────────────────────
  // Drop-in tier upgrade on the classic text2video/image2video
  // endpoints — same request shape as the v2 family with `model_name:
  // "kling-v3"`. Conservative capability set: the 3-ratio /5|10s config
  // is the cross-source-verified subset (mirrors conflict on wider
  // ratio/duration claims; widen only after a live check). Audio on the
  // base endpoints has a conflicting field name across mirrors — NOT
  // wired (Omni is the sound-capable pick).
  'kling-v3': {
    provider: 'kling',
    modelKey: 'kling-v3',
    // API 2.0 puts the model in the URL path, not the body.
    apiModelId: 'kling-3.0',
    klingApi2: true,
    displayName: 'Kling 3',
    status: 'preview',
    kind: 'video',
    sizing: { mode: 'aspect', values: KLING_ASPECT_RATIOS },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: KLING_3_DURATIONS, default: 5 },
    // See the kling-v2-6 note — API 2.0 has no negative_prompt field.
    negativePrompt: false,
    // `POST /image-to-video/kling-3.0` accepts `contents[{type:'element'}]`
    // addressed from the prompt as `@name`, capped at 3 by the docs.
    // Elements are pre-registered library entities rather than
    // per-request uploads, so they are NOT interchangeable with our
    // GenerationReference images and `maxReferences` stays 0.
    refAddressing: 'at',
    maxReferences: 0,
    maxElements: 3,
    // first_frame + last_frame. Was 1, which made the end frame
    // unreachable and — because the admin gates its whole reference
    // block on capability — is why Kling 3 showed neither control.
    maxSubjects: 2,
    maxImagesTotal: 2,
    acceptsStartEndImage: true,
    // `settings.audio: native | off`, confirmed on both the t2v and i2v
    // pages. Previously unwired: the field name conflicted across
    // third-party mirrors and was left out pending a first-party source.
    supportsSound: true,
    multiShot: KLING_MULTI_SHOT,
    acceptedImageMimes: KLING_IMAGE_MIMES,
    imageConstraints: KLING_IMAGE_CONSTRAINTS,
    // Quality tiers — default `pro` (1080p) anchors the sell price.
    modes: {
      values: ['std', 'pro', '4k'],
      default: 'pro',
      labels: { std: '720p', pro: '1080p', '4k': '4K' },
    },
    // 3.0 family: "should not exceed 3072 characters" (2500 recommended).
    maxPromptChars: 3072,
    notes:
      'Kling 3.0. first_frame + optional last_frame; up to 3 library Elements (not yet wired). Native audio via settings.audio. Modes std (720p) / pro (1080p) / 4k. Text-to-video works with no input image.',
  },

  // ── Kling 4.5 Preview ───────────────────────────────────────────────
  // API beta since 2026-12-15 (docs and free probes, 2026-12-16). Text,
  // first frame, or first + last frame on `/text-to-video` and
  // `/image-to-video`; there is no omni endpoint, and `refer_image` and
  // `element` are refused, so no references of any kind. 480p or 1080p.
  // The docs list no sound setting, so none is sent or offered.
  // Not wired: `/draft-to-video`, which re-renders a 480p take at 1080p.
  'kling-v4-5-preview': {
    provider: 'kling',
    modelKey: 'kling-v4-5-preview',
    apiModelId: 'kling-4.5-preview',
    klingApi2: true,
    displayName: 'Kling 4.5 Preview',
    status: 'preview',
    kind: 'video',
    sizing: { mode: 'aspect', values: KLING_4_ASPECT_RATIOS },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: KLING_45_DURATIONS, default: 5 },
    negativePrompt: false,
    refAddressing: 'at',
    maxReferences: 0,
    maxSubjects: 2,
    maxImagesTotal: 2,
    acceptsStartEndImage: true,
    audioAlwaysOn: true,
    acceptedImageMimes: KLING_IMAGE_MIMES,
    imageConstraints: KLING_IMAGE_CONSTRAINTS,
    maxInputBytes: { image: 30 * 1024 * 1024 },
    modes: {
      values: ['480p', 'pro'],
      default: 'pro',
      labels: { '480p': '480p', pro: '1080p' },
    },
    // 52,000 characters in English, 22,000 otherwise; the lower one holds
    // for every language.
    maxPromptChars: 22_000,
    notes:
      'Kling 4.5 Preview (beta): 3–45 s at 480p or 1080p, from text, a start frame, or a start + end frame. No references.',
  },

  // ── Kling 4.0 ───────────────────────────────────────────────────────
  // One model on `/omni-video/kling-4.0`, which covers text, first/last
  // frame, reference images and reference clips in one shape (docs read
  // 2026-12-16). Against 3.0 Omni: up to 30 s, up to five reference clips
  // (30 s in all), frames and references can be combined, six ratios, and
  // NO `multi_shot` field and NO way to turn sound off.
  // Not wired: HDR, middle frames, Elements, voices, base_video editing.
  'kling-v4': {
    provider: 'kling',
    modelKey: 'kling-v4',
    apiModelId: 'kling-4.0',
    klingApi2: true,
    klingEndpoint: 'omni',
    displayName: 'Kling 4.0',
    status: 'active',
    kind: 'video',
    sizing: { mode: 'aspect', values: KLING_4_ASPECT_RATIOS },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: KLING_4_DURATIONS, default: 5 },
    negativePrompt: false,
    refAddressing: 'at',
    maxReferences: 10,
    maxSubjects: 2,
    maxImagesTotal: 10,
    acceptsStartEndImage: true,
    referenceVideo: { max: 5, maxTotalSeconds: 30, minClipSeconds: 3, maxClipSeconds: 30 },
    audioAlwaysOn: true,
    // With a clip attached Kling bills output + input seconds at the lower
    // `_videoin` rate, the input counting for at least the output length.
    inputVideoDurationFactor: 1.0,
    inputVideoFloorRatio: 1,
    acceptedImageMimes: KLING_IMAGE_MIMES,
    imageConstraints: KLING_IMAGE_CONSTRAINTS,
    maxInputBytes: { image: 30 * 1024 * 1024, video: 200 * 1024 * 1024 },
    modes: {
      values: ['std', 'pro', '4k'],
      default: 'pro',
      labels: { std: '720p', pro: '1080p', '4k': '4K' },
    },
    maxPromptChars: KLING_4_MAX_PROMPT_CHARS,
    notes:
      'Kling 4.0: 3–30 s with sound, first + last frame, up to 10 reference images and 5 reference clips. 720p / 1080p / 4K.',
  },
  'kling-v4-flash': {
    provider: 'kling',
    modelKey: 'kling-v4-flash',
    apiModelId: 'kling-4.0-flash',
    klingApi2: true,
    klingEndpoint: 'omni',
    displayName: 'Kling 4.0 Flash',
    status: 'active',
    kind: 'video',
    sizing: { mode: 'aspect', values: KLING_4_ASPECT_RATIOS },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: KLING_4_FLASH_DURATIONS, default: 5 },
    negativePrompt: false,
    refAddressing: 'at',
    maxReferences: 10,
    // `last_frame` is not in this endpoint's enum.
    maxSubjects: 1,
    maxImagesTotal: 10,
    acceptsStartEndImage: false,
    referenceVideo: { max: 5, maxTotalSeconds: 20, minClipSeconds: 3, maxClipSeconds: 20 },
    audioAlwaysOn: true,
    inputVideoDurationFactor: 1.0,
    inputVideoFloorRatio: 1,
    acceptedImageMimes: KLING_IMAGE_MIMES,
    imageConstraints: KLING_IMAGE_CONSTRAINTS,
    maxInputBytes: { image: 30 * 1024 * 1024, video: 200 * 1024 * 1024 },
    modes: { values: ['std'], default: 'std', labels: { std: '720p' } },
    maxPromptChars: KLING_4_MAX_PROMPT_CHARS,
    notes:
      'The fast, cheaper Kling 4.0: 720p, 3–20 s with sound, start frame, up to 10 reference images and 5 reference clips. No end frame.',
  },

  // ── Kling 3.0 Turbo ─────────────────────────────────────────────────
  // The cheapest, most constrained member of the 3.0 family: its
  // `contents[]` accepts ONLY `prompt` and `first_frame`. No last frame,
  // no elements, no audio, no 4k. Everything omitted below is omitted
  // because the endpoint does not document it, not because it is
  // untested.
  'kling-v3-turbo': {
    provider: 'kling',
    modelKey: 'kling-v3-turbo',
    apiModelId: 'kling-3.0-turbo',
    klingApi2: true,
    displayName: 'Kling 3 Turbo',
    status: 'preview',
    kind: 'video',
    sizing: { mode: 'aspect', values: KLING_ASPECT_RATIOS },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: KLING_3_DURATIONS, default: 5 },
    // See the kling-v2-6 note — API 2.0 has no negative_prompt field.
    negativePrompt: false,
    refAddressing: 'none',
    maxReferences: 0,
    maxSubjects: 1,
    maxImagesTotal: 1,
    // Explicitly false: `last_frame` is not in this endpoint's enum.
    acceptsStartEndImage: false,
    multiShot: KLING_MULTI_SHOT_NO_TOGGLE,
    acceptedImageMimes: KLING_IMAGE_MIMES,
    imageConstraints: KLING_IMAGE_CONSTRAINTS,
    modes: {
      values: ['std', 'pro'],
      default: 'std',
      labels: { std: '720p', pro: '1080p' },
    },
    // I2V page caps the prompt at 2500; the T2V page allows 3072. The
    // stricter bound wins because one field serves both variants.
    maxPromptChars: 2500,
    notes:
      'Kling 3.0 Turbo. First frame only — no end frame, no elements, no native audio, no 4k. Durations 3-15s.',
  },

  // ── Kling O1 ────────────────────────────────────────────────────────
  // Same omni-style `contents[]` as 3.0 Omni (frames, refer_image,
  // feature_video, base_video, element) on `/omni-video/kling-o1`, but
  // capped at 1080p / 10s, and its audio switch means "keep the source
  // video's sound" rather than "generate matching audio".
  'kling-o1': {
    provider: 'kling',
    modelKey: 'kling-o1',
    apiModelId: 'kling-o1',
    klingApi2: true,
    klingEndpoint: 'omni',
    displayName: 'Kling O1',
    status: 'preview',
    kind: 'video',
    sizing: { mode: 'aspect', values: KLING_ASPECT_RATIOS },
    outputs: { min: 1, max: 1, default: 1 },
    // 3-10s, unlike the 3-15s of the rest of the 3.0 family.
    duration: { values: KLING_O1_DURATIONS, default: 5 },
    // A first frame with no other reference collapses the legal
    // durations to 5s/10s — see the field's doc.
    bareStartFrameDurations: [5, 10],
    // See the kling-v2-6 note — API 2.0 has no negative_prompt field.
    negativePrompt: false,
    refAddressing: 'at',
    // Reference images ride the same 7-image budget as Omni (4 with a
    // video); Elements are library entities and not wired yet.
    maxReferences: 7,
    maxReferencesWithVideo: 4,
    maxSubjects: 2,
    maxImagesTotal: 7,
    acceptsStartEndImage: true,
    // One reference clip (`feature_video`), 3-10s. O1 has no `multi_shot`
    // field; the docs' feature_video example runs with `audio: off`.
    referenceVideo: { max: 1, maxTotalSeconds: 10, minClipSeconds: 3, maxClipSeconds: 10 },
    referenceVideoMutesAudio: true,
    maxElements: 7,
    elementsExcludeEndFrame: true,
    // "When using both the first and last frames, no additional
    // reference images can be added."
    endFrameExcludesReferences: true,
    acceptedImageMimes: KLING_IMAGE_MIMES,
    imageConstraints: KLING_IMAGE_CONSTRAINTS,
    supportsSound: true,
    // O1 rejects `native`; its enum is `original | off`.
    soundOnValue: 'original',
    modes: {
      values: ['std', 'pro'],
      // 720p, matching the endpoint's own default and the cheapest tier.
      default: 'std',
      labels: { std: '720p', pro: '1080p' },
    },
    maxPromptChars: 2500,
    notes:
      'Kling O1 on /omni-video. Frames + reference images + reference videos. Audio switch keeps the source video sound (original), it does not synthesise. 720p/1080p, 3-10s.',
  },

  // ── Seedance 2.0 (BytePlus ModelArk, dreamina-seedance family) ──────
  // Video model with optional native audio generation (sfx, ambient,
  // dialogue with lip-sync). Supports T2V, I2V, first/last frame
  // bookends, and multimodal references (images / videos / audio).
  // All inputs are sent via the `content[]` array on
  // POST /api/v3/contents/generations/tasks; ordering inside the array
  // determines first_frame vs last_frame vs reference_image when
  // combined with the per-item `role` field.
  //
  // `refAddressing: 'ordinal'` — role tags on the content array carry the
  // structural meaning and ordinal prose ("the first image") is what the
  // compiler emits. BytePlus's own examples DO use a positional `@Image1`
  // / `@Video1` token, which is a different spelling from Kling's
  // `@image_1`; switching to it is a behaviour change we have no evidence
  // is an improvement, so it stays a documented option rather than a
  // silent swap. (Unlike Kling, the ordinal form here was never broken.)
  //
  // Note `generate_audio` defaults to TRUE upstream. We always send it
  // explicitly so a silent default cannot bill us for audio nobody asked
  // for; `supportsSound` is what exposes the toggle to users.
  'dreamina-seedance-2-0-260128': {
    provider: 'seedance',
    modelKey: 'dreamina-seedance-2-0-260128',
    displayName: 'Seedance 2.0 (Standard)',
    status: 'preview',
    kind: 'video',
    sizing: {
      mode: 'aspect',
      values: SEEDANCE_ASPECT_RATIOS,
      resolutions: SEEDANCE_RESOLUTIONS_FULL,
    },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: SEEDANCE_DURATIONS, default: 5 },
    refAddressing: 'ordinal',
    maxReferences: 9,
    maxSubjects: 2, // first_frame + optional last_frame
    maxImagesTotal: 9,
    acceptsStartEndImage: true,
    supportsSound: true,
    inputVideoDurationFactor: 1.0,
    imageConstraints: SEEDANCE_IMAGE_CONSTRAINTS,
    referenceVideo: { max: 3, maxTotalSeconds: 15, minClipSeconds: 2, maxClipSeconds: 15 },
    referenceAudio: { max: 3, maxTotalSeconds: 15, minClipSeconds: 2, maxClipSeconds: 15 },
    audioRefRequiresVisual: true,
    // Exact cap unpublished; safe default matching the video peers.
    // Resolution is a PRICED tier here, not a free-form config: BytePlus
    // bills per second and the rate spans 11x between 480p and 4K, so a
    // single flat price either loses money at the top or is absurd at
    // the bottom. Keys are the resolution strings the API accepts.
    modes: {
      values: ['480p', '720p', '1080p', '4k'],
      default: '720p',
      labels: { '4k': '4K' },
    },
    maxPromptChars: SEEDANCE_MAX_PROMPT_CHARS,
    notes:
      'BytePlus Seedance 2.0 Standard — the only model in the line above 720p (480p/720p/1080p/4k). T2V, I2V, first/last frame, up to 9 references, native audio with lip-sync. 4–15s. Reference images and start/end frames cannot be combined.',
  },
  'dreamina-seedance-2-0-fast-260128': {
    provider: 'seedance',
    modelKey: 'dreamina-seedance-2-0-fast-260128',
    displayName: 'Seedance 2.0 Fast',
    status: 'preview',
    kind: 'video',
    sizing: {
      mode: 'aspect',
      values: SEEDANCE_ASPECT_RATIOS,
      // NOT the same ladder as Standard: Fast tops out at 720p. Offering
      // 1080p/4k here produced a provider rejection *after* the debit.
      resolutions: SEEDANCE_RESOLUTIONS_SD,
    },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: SEEDANCE_DURATIONS, default: 5 },
    refAddressing: 'ordinal',
    maxReferences: 9,
    maxSubjects: 2,
    maxImagesTotal: 9,
    acceptsStartEndImage: true,
    supportsSound: true,
    inputVideoDurationFactor: 1.0,
    imageConstraints: SEEDANCE_IMAGE_CONSTRAINTS,
    referenceVideo: { max: 3, maxTotalSeconds: 15, minClipSeconds: 2, maxClipSeconds: 15 },
    referenceAudio: { max: 3, maxTotalSeconds: 15, minClipSeconds: 2, maxClipSeconds: 15 },
    audioRefRequiresVisual: true,
    modes: {
      values: ['480p', '720p'],
      default: '720p',
    },
    maxPromptChars: SEEDANCE_MAX_PROMPT_CHARS,
    notes:
      'Fast tier of Seedance 2.0 — ~20% cheaper, slightly lower fidelity. 480p/720p only, unlike Standard. Otherwise the same parameter surface.',
  },

  // ── Seedance 2.5 ────────────────────────────────────────────────────
  // The capability jump over 2.0: 30-second output, 30 reference
  // images, and reference VIDEO and AUDIO alongside images. Same
  // endpoint and key as the rest of the ModelArk line.
  //
  // `duration` documents a default of -1 ("model picks a length in
  // range"). We default the picker to 5s instead: -1 makes the cost of a
  // generation unknowable before it runs, and we debit up front. -1 stays
  // legal for templates that want it.
  'dreamina-seedance-2-5-260628': {
    provider: 'seedance',
    modelKey: 'dreamina-seedance-2-5-260628',
    displayName: 'Seedance 2.5',
    status: 'preview',
    kind: 'video',
    sizing: {
      mode: 'aspect',
      values: SEEDANCE_ASPECT_RATIOS,
      resolutions: SEEDANCE_RESOLUTIONS_25,
    },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: SEEDANCE_25_DURATIONS, default: 5 },
    refAddressing: 'ordinal',
    maxReferences: 30,
    maxSubjects: 2, // first_frame + optional last_frame
    maxImagesTotal: 30,
    acceptsStartEndImage: true,
    supportsSound: true,
    inputVideoDurationFactor: 1.0,
    imageConstraints: SEEDANCE_IMAGE_CONSTRAINTS,
    referenceVideo: { max: 10, maxTotalSeconds: 30, minClipSeconds: 2, maxClipSeconds: 30 },
    referenceAudio: { max: 10, maxTotalSeconds: 30, minClipSeconds: 2, maxClipSeconds: 30 },
    // A first / first+last frame makes 2.5 preserve that frame's own
    // aspect ratio; `ratio` then only accepts `adaptive`. Sending a
    // concrete ratio alongside a frame is rejected — after the debit.
    framesRatioAdaptiveOnly: true,
    supportsOmniTaskType: true,
    // 2.5 only in this line — the 2.0 series has no Draft mode.
    draft: { tier: '480p', finalTier: '1080p', validDays: 7 },
    modes: {
      values: SEEDANCE_RESOLUTIONS_25,
      default: '720p',
    },
    maxPromptChars: SEEDANCE_MAX_PROMPT_CHARS,
    notes:
      'BytePlus Seedance 2.5. Up to 30s and 30 reference images, plus reference video (<=10, <=30s total) and reference audio (<=10 clips, <=30s total). 480p/720p/1080p (1080p is 10-bit H.265). Also supports edit and extend task types via omni_reference_task_type. Billed per second of output.',
  },
  // ── Seedance 2.5 Flash ──────────────────────────────────────────────
  // The fast, cheaper tier of 2.5 (BytePlus, API live 2026-11-15). Same
  // request surface and task types as 2.5 — text, first/last frame,
  // omni reference, edit, extend, native audio, 4–30s — with four
  // documented differences (ModelArk tutorial 2607688, pricing page,
  // read 2026-11-19):
  //   - 480p and 720p only. No 1080p, no 4K.
  //   - No Draft mode ("Seedance 2.5 flash does not support Draft mode").
  //   - Smaller reference budget: 10 images, 5 videos, 5 audio clips
  //     (2.5: 30 / 10 / 10).
  //   - $7.0 per million tokens, $4.3 with a video input (2.5: $10.7 /
  //     $6.4) — about two thirds of the price.
  // BytePlus publishes no speed figure; third-party runs put a 10s clip
  // at roughly 80–150s against 170–280s for 2.5.
  //
  // The account has to ACTIVATE the model in the Ark console first;
  // until then every request is a 404 `ModelNotOpen`.
  'dreamina-seedance-2-5-flash-261115': {
    provider: 'seedance',
    modelKey: 'dreamina-seedance-2-5-flash-261115',
    displayName: 'Seedance 2.5 Flash',
    status: 'preview',
    kind: 'video',
    sizing: {
      mode: 'aspect',
      values: SEEDANCE_ASPECT_RATIOS,
      // 1080p here would be a provider rejection AFTER the debit.
      resolutions: SEEDANCE_RESOLUTIONS_SD,
    },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: SEEDANCE_25_DURATIONS, default: 5 },
    refAddressing: 'ordinal',
    maxReferences: 10,
    maxSubjects: 2, // first_frame + optional last_frame
    maxImagesTotal: 10,
    acceptsStartEndImage: true,
    supportsSound: true,
    inputVideoDurationFactor: 1.0,
    imageConstraints: SEEDANCE_IMAGE_CONSTRAINTS,
    referenceVideo: { max: 5, maxTotalSeconds: 30, minClipSeconds: 2, maxClipSeconds: 30 },
    referenceAudio: { max: 5, maxTotalSeconds: 30, minClipSeconds: 2, maxClipSeconds: 30 },
    framesRatioAdaptiveOnly: true,
    supportsOmniTaskType: true,
    // No `draft`: the API refuses `draft: true` on this model.
    modes: {
      values: SEEDANCE_RESOLUTIONS_SD,
      default: '720p',
    },
    maxPromptChars: SEEDANCE_MAX_PROMPT_CHARS,
    notes:
      'BytePlus Seedance 2.5 Flash. The fast, cheaper tier of 2.5: up to 30s, 480p/720p, up to 10 reference images plus reference video (<=5, <=30s total) and reference audio (<=5 clips, <=30s total). No 1080p, no Draft mode. Billed per second of output.',
  },
  // ── Seedance 2.6 and 2.6 Flash ─────────────────────────────────────
  // ModelArk, 2026-12-15. 2.5's request surface (text, frames, omni
  // reference, edit, extend, sound, 4–30 s) with no 480p tier; 2.6 adds
  // 4K. BytePlus has not published the reference limits, so these are the
  // 2.5 / 2.5 Flash budgets, which no newer model has gone below.
  // Draft mode is listed for 2.6 without its tiers, so it is left off.
  // Until the account activates them every request is a 404 `ModelNotOpen`.
  'dreamina-seedance-2-6-261215': {
    provider: 'seedance',
    modelKey: 'dreamina-seedance-2-6-261215',
    displayName: 'Seedance 2.6',
    status: 'preview',
    kind: 'video',
    sizing: { mode: 'aspect', values: SEEDANCE_ASPECT_RATIOS, resolutions: SEEDANCE_RESOLUTIONS_26 },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: SEEDANCE_25_DURATIONS, default: 5 },
    refAddressing: 'ordinal',
    maxReferences: 30,
    maxSubjects: 2,
    maxImagesTotal: 30,
    acceptsStartEndImage: true,
    supportsSound: true,
    inputVideoDurationFactor: 1.0,
    imageConstraints: SEEDANCE_IMAGE_CONSTRAINTS,
    referenceVideo: { max: 10, maxTotalSeconds: 30, minClipSeconds: 2, maxClipSeconds: 30 },
    referenceAudio: { max: 10, maxTotalSeconds: 30, minClipSeconds: 2, maxClipSeconds: 30 },
    framesRatioAdaptiveOnly: true,
    supportsOmniTaskType: true,
    modes: { values: SEEDANCE_RESOLUTIONS_26, default: '720p', labels: { '4k': '4K' } },
    maxPromptChars: SEEDANCE_MAX_PROMPT_CHARS,
    notes:
      'BytePlus Seedance 2.6. Up to 30 s at 720p / 1080p / 4K, with reference images, video and audio, edit and extend. No 480p.',
  },
  'dreamina-seedance-2-6-flash-261215': {
    provider: 'seedance',
    modelKey: 'dreamina-seedance-2-6-flash-261215',
    displayName: 'Seedance 2.6 Flash',
    status: 'preview',
    kind: 'video',
    sizing: { mode: 'aspect', values: SEEDANCE_ASPECT_RATIOS, resolutions: SEEDANCE_RESOLUTIONS_26_FLASH },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: SEEDANCE_25_DURATIONS, default: 5 },
    refAddressing: 'ordinal',
    maxReferences: 10,
    maxSubjects: 2,
    maxImagesTotal: 10,
    acceptsStartEndImage: true,
    supportsSound: true,
    inputVideoDurationFactor: 1.0,
    imageConstraints: SEEDANCE_IMAGE_CONSTRAINTS,
    referenceVideo: { max: 5, maxTotalSeconds: 30, minClipSeconds: 2, maxClipSeconds: 30 },
    referenceAudio: { max: 5, maxTotalSeconds: 30, minClipSeconds: 2, maxClipSeconds: 30 },
    framesRatioAdaptiveOnly: true,
    supportsOmniTaskType: true,
    modes: { values: SEEDANCE_RESOLUTIONS_26_FLASH, default: '720p' },
    maxPromptChars: SEEDANCE_MAX_PROMPT_CHARS,
    notes: 'The fast, cheaper tier of Seedance 2.6: 720p / 1080p, up to 30 s. No 480p, no 4K.',
  },

  // ── fal: Happy Wan (Alibaba) and MAGI-2 (Sand AI) ───────────────────
  // Spec-driven, so the generic fal compiler builds them. They live here
  // rather than as database rows because the roster's "New" badge and the
  // tests both need a code entry.
  'happy-wan': {
    provider: 'fal',
    modelKey: 'happy-wan',
    displayName: 'Happy Wan',
    status: 'active',
    kind: 'video',
    sizing: { mode: 'aspect', values: SEEDANCE_ASPECT_RATIOS },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: HAPPY_WAN_DURATIONS, default: 5 },
    // The endpoint reads "Image 1" / "Video 1" in the prompt, which is the
    // prose form our tokens translate to.
    refAddressing: 'ordinal',
    // The API takes 50; 30 is the most any of our models offers.
    maxReferences: 30,
    maxSubjects: 2,
    maxImagesTotal: 30,
    acceptsStartEndImage: true,
    // With a frame attached the clip keeps the frame's own shape.
    framesRatioAdaptiveOnly: true,
    referenceVideo: { max: 10, maxTotalSeconds: 45, minClipSeconds: 2, maxClipSeconds: 45 },
    referenceAudio: { max: 10, maxTotalSeconds: 45, minClipSeconds: 2, maxClipSeconds: 45 },
    maxInputBytes: { video: 100 * 1024 * 1024, audio: 15 * 1024 * 1024 },
    // A reference clip's seconds are billed on top of the output, at its
    // real length (no minimum).
    inputVideoDurationFactor: 1.0,
    inputVideoFloorRatio: 0,
    // The API takes 25,000; same ceiling as Seedance, for the same reason.
    maxPromptChars: SEEDANCE_MAX_PROMPT_CHARS,
    modes: { values: ['480p', '720p', '1080p'], default: '720p' },
    fal: {
      endpoints: {
        text: 'alibaba/happy-wan/text-to-video',
        image: 'alibaba/happy-wan/image-to-video',
        reference: 'alibaba/happy-wan/reference-to-video',
      },
      input: HAPPY_WAN_INPUT,
    },
    notes: 'Alibaba Happy Wan: 2–45 s with sound, frames, or up to 30 images, 10 clips and 10 audio references.',
  },
  'happy-wan-prime': {
    provider: 'fal',
    modelKey: 'happy-wan-prime',
    displayName: 'Happy Wan Prime',
    status: 'active',
    kind: 'video',
    sizing: { mode: 'aspect', values: SEEDANCE_ASPECT_RATIOS },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: HAPPY_WAN_DURATIONS, default: 5 },
    // The endpoint reads "Image 1" / "Video 1" in the prompt, which is the
    // prose form our tokens translate to.
    refAddressing: 'ordinal',
    // The API takes 50; 30 is the most any of our models offers.
    maxReferences: 30,
    maxSubjects: 2,
    maxImagesTotal: 30,
    acceptsStartEndImage: true,
    // With a frame attached the clip keeps the frame's own shape.
    framesRatioAdaptiveOnly: true,
    referenceVideo: { max: 10, maxTotalSeconds: 45, minClipSeconds: 2, maxClipSeconds: 45 },
    referenceAudio: { max: 10, maxTotalSeconds: 45, minClipSeconds: 2, maxClipSeconds: 45 },
    maxInputBytes: { video: 100 * 1024 * 1024, audio: 15 * 1024 * 1024 },
    // A reference clip's seconds are billed on top of the output, at its
    // real length (no minimum).
    inputVideoDurationFactor: 0.6,
    inputVideoFloorRatio: 0,
    // The API takes 25,000; same ceiling as Seedance, for the same reason.
    maxPromptChars: SEEDANCE_MAX_PROMPT_CHARS,
    modes: { values: ['480p', '720p', '1080p'], default: '720p' },
    fal: {
      endpoints: {
        text: 'alibaba/happy-wan/prime/text-to-video',
        image: 'alibaba/happy-wan/prime/image-to-video',
        reference: 'alibaba/happy-wan/prime/reference-to-video',
      },
      input: HAPPY_WAN_INPUT,
    },
    notes: 'The same Happy Wan, rendered faster, at a higher price per second.',
  },
  'magi-2': {
    provider: 'fal',
    modelKey: 'magi-2',
    displayName: 'MAGI-2',
    status: 'active',
    kind: 'video',
    sizing: { mode: 'aspect', values: ['16:9', '9:16', '4:3', '3:4', '21:9', '1:1'] },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: wholeSeconds(4, 30), default: 5 },
    refAddressing: 'ordinal',
    maxReferences: 10,
    maxSubjects: 2,
    maxImagesTotal: 10,
    acceptsStartEndImage: true,
    // Reference clips are not billed, so no `inputVideoDurationFactor`.
    referenceVideo: { max: 5, maxTotalSeconds: 30, minClipSeconds: 2, maxClipSeconds: 30 },
    referenceAudio: { max: 5, maxTotalSeconds: 30, minClipSeconds: 2, maxClipSeconds: 30 },
    maxPromptChars: 15_000,
    // One fixed output size; the single tier exists so the picker says so.
    modes: { values: ['1080p'], default: '1080p' },
    fal: {
      endpoints: {
        text: 'sand-ai/magi-2/text-to-video',
        image: 'sand-ai/magi-2/image-to-video',
        reference: 'sand-ai/magi-2/reference-to-video',
      },
      input: {
        prompt: 'prompt',
        aspectRatio: { field: 'aspect_ratio' },
        duration: { field: 'duration', as: 'number' },
        imageUrl: 'image_url',
        endImageUrl: 'end_image_url',
        referenceImages: { field: 'reference_image_urls', max: 10 },
        referenceVideos: { field: 'reference_video_urls', max: 5 },
        referenceAudios: { field: 'reference_audio_urls', max: 5 },
        seed: 'seed',
        extra: { generate_audio: true, enable_safety_checker: true },
      },
    },
    notes: 'Sand AI MAGI-2: 1080p with sound, 4–30 s, frames or up to 10 images, 5 clips and 5 audio references.',
  },

  // Cheapest tier of the 2.0 line. Same parameter surface as Fast.
  'dreamina-seedance-2-0-mini-260615': {
    provider: 'seedance',
    modelKey: 'dreamina-seedance-2-0-mini-260615',
    displayName: 'Seedance 2.0 Mini',
    status: 'preview',
    kind: 'video',
    sizing: {
      mode: 'aspect',
      values: SEEDANCE_ASPECT_RATIOS,
      resolutions: SEEDANCE_RESOLUTIONS_SD,
    },
    outputs: { min: 1, max: 1, default: 1 },
    duration: { values: SEEDANCE_DURATIONS, default: 5 },
    refAddressing: 'ordinal',
    maxReferences: 9,
    maxSubjects: 2,
    maxImagesTotal: 9,
    acceptsStartEndImage: true,
    supportsSound: true,
    inputVideoDurationFactor: 1.0,
    imageConstraints: SEEDANCE_IMAGE_CONSTRAINTS,
    referenceVideo: { max: 3, maxTotalSeconds: 15, minClipSeconds: 2, maxClipSeconds: 15 },
    referenceAudio: { max: 3, maxTotalSeconds: 15, minClipSeconds: 2, maxClipSeconds: 15 },
    audioRefRequiresVisual: true,
    modes: {
      values: ['480p', '720p'],
      default: '720p',
    },
    maxPromptChars: SEEDANCE_MAX_PROMPT_CHARS,
    notes:
      'Cheapest tier of the Seedance 2.0 line. 480p/720p, 4-15s, up to 9 references. Same parameter surface as Fast.',
  },

  // ── Seedream (BytePlus ModelArk — image line) ───────────────────────
  //
  // Same provider tag, host and API key as Seedance video; only the path
  // differs (`/images/generations`, synchronous). All ids live-probed
  // 2026-08-15 and confirmed valid + activated on our account.
  //
  // Model ids MUST carry their date stamp — ModelArk documents no undated
  // alias, and `dola-seedream-5-0-lite-260128` (the spelling on Google's,
  // sorry, BytePlus's own deprecation page) returns NotFound. The `dola-`
  // prefix belongs to 5.0 pro alone.
  'seedream-4-0-250828': {
    provider: 'seedance',
    modelKey: 'seedream-4-0-250828',
    displayName: 'Seedream 4.0',
    status: 'active',
    kind: 'image',
    // The only Seedream that accepts ~1 MP; 4.5 and 5.0-lite floor at
    // ~3.69 MP. Flat price across every tier.
    // 2K when no ratio pins the size: the price is flat per image, and 2K
    // matches the ~2048² `targetPixels` every chosen ratio is solved to —
    // "Auto" used to fall back to 1K, the smallest.
    sizing: {
      mode: 'aspect',
      values: SEEDREAM_ASPECT_RATIOS,
      resolutions: ['1K', '2K', '4K'],
      defaultResolution: '2K',
    },
    // `size` doubles as an exact WIDTHxHEIGHT field — the only lever that
    // actually pins the aspect ratio (there is no `aspect_ratio` param and
    // a ratio written into the prompt is routinely ignored). Price is flat
    // per image regardless of dimensions, so aiming at ~2048² costs the
    // same as the 1K keyword this used to fall back to.
    pixelSizing: {
      minPixels: 921_600,
      maxPixels: 16_777_216,
      minRatio: 1 / 16,
      maxRatio: 16,
      targetPixels: 4_194_304,
      divisibleBy: 16,
    },
    outputs: { min: 1, max: 15, default: 1 },
    refAddressing: 'ordinal',
    maxReferences: 14,
    maxSubjects: 14,
    maxImagesTotal: 14,
    maxPromptChars: 2500,
    // 4.x rejects the `output_format` field outright — see the flag's doc.
    supportsOutputFormat: false,
    supportsSequentialGeneration: true,
    notes: 'Cheapest Seedream. Only one accepting 1K. jpeg output only.',
  },
  'dola-seedream-5-0-pro-260628': {
    provider: 'seedance',
    modelKey: 'dola-seedream-5-0-pro-260628',
    displayName: 'Seedream 5.0 Pro',
    status: 'active',
    kind: 'image',
    // 1K / 1.5K / 2K only — the one Seedream with NO 4K. Its pixel
    // ceiling (4,624,220) sits just above 2048², so the 2K default is
    // reachable and anything larger is not.
    // 2K is BytePlus's documented default for this model, and the tier its
    // credit price is set at; the old "first listed" fallback served 1K
    // for the full 2K price whenever the ratio was left on Auto.
    sizing: {
      mode: 'aspect',
      values: SEEDREAM_ASPECT_RATIOS,
      resolutions: ['1K', '1.5K', '2K'],
      defaultResolution: '2K',
    },
    pixelSizing: {
      minPixels: 921_600,
      maxPixels: 4_624_220,
      minRatio: 1 / 16,
      maxRatio: 16,
      // 2048² — the model's own default keyword (2K) and the tier the
      // price is set at ($0.09 above 1.5K; $0.045 at or below).
      targetPixels: 4_194_304,
      divisibleBy: 16,
    },
    // `sequential_image_generation` is NOT available on 5.0 pro — one
    // image per call, unlike the rest of the family. The field must not
    // even be SENT (no `supportsSequentialGeneration` here), see its doc.
    outputs: { min: 1, max: 1, default: 1 },
    refAddressing: 'ordinal',
    // Documented max is 10 (the rest of the family takes 14). Also the
    // only Seedream that BILLS input images — $0.003 each from the 2nd —
    // which is why its credit price carries headroom over a bare 2x.
    maxReferences: 10,
    maxSubjects: 10,
    maxImagesTotal: 10,
    maxPromptChars: 2500,
    supportsOutputFormat: true,
    notes:
      'Top Seedream: strongest quality/instruction-following. 1K-2K only (no 4K), max 10 refs, input images billed from the 2nd. Supports layer decomposition (not wired).',
  },
  // Seedream 5.5 (ModelArk, activated on our account; limits probed
  // 2026-12-16). Takes 5.0 Pro's request. Two things differ:
  //   - the pixel ceiling is 8,294,400, so true 4K (3840x2160) is
  //     reachable, but ONLY as an exact size: the `4K` keyword is refused.
  //   - price is banded by output pixels ($0.035 up to 4.62 MP, $0.079
  //     above) and every input image bills $0.008.
  'dola-seedream-5-5-261028': {
    provider: 'seedance',
    modelKey: 'dola-seedream-5-5-261028',
    displayName: 'Seedream 5.5',
    status: 'active',
    kind: 'image',
    sizing: {
      mode: 'aspect',
      values: SEEDREAM_ASPECT_RATIOS,
      resolutions: ['1K', '1.5K', '2K'],
      defaultResolution: '2K',
    },
    pixelSizing: {
      minPixels: 921_600,
      maxPixels: 8_294_400,
      minRatio: 1 / 16,
      maxRatio: 16,
      targetPixels: 4_194_304,
      targetPixelsByMode: { '2K': 4_194_304, '4K': 8_294_400 },
      divisibleBy: 16,
    },
    // No `sequential_image_generation`, as on 5.0 Pro.
    outputs: { min: 1, max: 1, default: 1 },
    refAddressing: 'ordinal',
    maxReferences: 10,
    maxSubjects: 10,
    maxImagesTotal: 10,
    maxPromptChars: 5000,
    supportsOutputFormat: true,
    modes: { values: ['2K', '4K'], default: '2K' },
    notes: 'Newest Seedream: 2K or true 4K, up to 10 reference images (each one is billed).',
  },
  'seedream-5-0-260128': {
    provider: 'seedance',
    modelKey: 'seedream-5-0-260128',
    displayName: 'Seedream 5.0 Lite',
    status: 'active',
    kind: 'image',
    sizing: {
      mode: 'aspect',
      values: SEEDREAM_ASPECT_RATIOS,
      resolutions: ['2K', '3K', '4K'],
      defaultResolution: '2K',
    },
    // Same story as 4.0, but this model FLOORS at ~3.69 MP — a 1024x1024
    // that looks perfectly reasonable is a hard error here, which is why
    // the bounds live in the registry rather than in the compiler.
    pixelSizing: {
      minPixels: 3_686_400,
      maxPixels: 16_777_216,
      minRatio: 1 / 16,
      maxRatio: 16,
      targetPixels: 4_194_304,
      divisibleBy: 16,
    },
    outputs: { min: 1, max: 15, default: 1 },
    refAddressing: 'ordinal',
    maxReferences: 14,
    maxSubjects: 14,
    maxImagesTotal: 14,
    maxPromptChars: 2500,
    supportsOutputFormat: true,
    supportsSequentialGeneration: true,
    notes: 'Best all-round Seedream: png output, up to 4K, multi-image.',
  },

  // ── OpenAI ──────────────────────────────────────────────────────────
  /**
   * Video Upscaler — ByteDance, via fal.
   *
   * The first model here that GENERATES NOTHING. It takes a clip and
   * returns the same clip larger, so several of the fields below are
   * zero rather than small: no prompt, no references, no aspect ratio,
   * no duration choice. The output's shape and length are the source's,
   * because anything else would be a different video.
   *
   * `duration` is deliberately ABSENT rather than an allow-list. The
   * length is whatever the uploaded file is, and offering a picker would
   * be a lie — the same reasoning that pins Seedance `edit` to its source
   * clip. Cost still scales with length, via `billsSourceDuration`: the
   * API probes the upload and bills the real seconds.
   *
   * `modes` are the TARGET resolutions, and they DO change the price —
   * 2K is twice 1080p and 4K is four times it, with a further doubling
   * at 60fps and a TENFOLD multiplier on the `pro` tier. All three
   * dimensions collapse into one `tier_pricing` key via
   * `upscalePriceKey` (`4k_60_pro`), which is why the modes list can
   * stay a plain resolution picker.
   *
   * (An earlier note here claimed resolution was free, from an invoice
   * line that happened to be a 1080p job — the one resolution where the
   * multiplier is 1. fal's own pricing note is the source now.)
   *
   * SLOW. A 10-second clip to 1080p measured 242 seconds of inference,
   * about 24x realtime, and `pro` is slower still. The poll budget for
   * fal is set accordingly, and the UI must treat this as a background
   * job rather than a wait.
   */
  'bytedance-upscaler': {
    provider: 'fal',
    modelKey: 'bytedance-upscaler',
    apiModelId: 'fal-ai/bytedance-upscaler/upscale/video',
    displayName: 'ByteDance Upscale',
    status: 'active',
    kind: 'video',
    // The source decides the frame. Declared as an aspect mode with no
    // values because there is nothing to choose, and the compiler sends
    // no size field at all.
    sizing: { mode: 'aspect', values: [] },
    outputs: { min: 1, max: 1, default: 1 },
    /**
     * An EMPTY value list with a default: nothing for the user to pick,
     * but a reference length for the price to scale from.
     *
     * `resolveCreditCost` multiplies by `duration / defaultDuration`, and
     * `billsSourceDuration` makes the API pass the PROBED length of the
     * uploaded clip as `duration`. So the catalogue stores the price of
     * five seconds and every other length falls out of it — which is
     * exactly how fal bills us, per second of source video.
     */
    duration: { values: [], default: 5 },
    /**
     * The length billed is the SOURCE clip's, not a chosen output
     * length. Without this the route fell back to the model's reference
     * duration and charged five seconds' worth for a sixty-second
     * upload — the price shown in the modal and the price charged were
     * different numbers.
     */
    billsSourceDuration: true,
    // Target resolution. 6K and 8K are offered (the model does them) but
    // fal publishes prices only to 4K — see UPSCALE_RESOLUTIONS for how
    // their catalogue entries are derived, and verify them on a real
    // invoice line before leaning on them.
    modes: {
      values: [...UPSCALE_RESOLUTIONS],
      default: UPSCALE_DEFAULTS.resolution,
      labels: { '1080p': '1080p', '2k': '2K', '4k': '4K', '6k': '6K', '8k': '8K' },
    },
    /**
     * The rest of the option surface — scene preset, enhancement tier,
     * frame rate, fidelity, bit depth.
     *
     * Declared here so `/v1/models` serves it and the modal draws itself
     * from the roster rather than from its own copy of the lists. The
     * vocabularies live in `@clickfy/types` because the request schema
     * and the price key need them too.
     */
    upscaleOptions: {
      presets: [...UPSCALE_PRESETS],
      tiers: [...UPSCALE_TIERS],
      fps: [...UPSCALE_FPS],
      fidelities: [...UPSCALE_FIDELITIES],
      bitDepths: [...UPSCALE_BIT_DEPTHS],
      defaults: { ...UPSCALE_DEFAULTS },
    },
    refAddressing: 'none',
    maxReferences: 0,
    maxSubjects: 0,
    maxImagesTotal: 0,
    // No prompt. The job route exempts tools from the empty-prompt rule.
    maxPromptChars: 0,
    // Exactly one clip, and the cap is a COST cap as much as a technical
    // one: at 24x realtime a long upload is a long wait and a real bill.
    referenceVideo: { max: 1, maxTotalSeconds: 60, minClipSeconds: 1, maxClipSeconds: 60 },
    notes:
      'Upscales an existing clip to 1080p-8K. Billed on the source duration, the target resolution, the frame rate and the enhancement tier.',
  },

  'gpt-image-2': {
    provider: 'openai',
    modelKey: 'gpt-image-2',
    // Pin the dated snapshot on the wire so a silent upstream revision
    // can't change output or price under us; `gpt-image-2` alone floats.
    apiModelId: 'gpt-image-2-2026-04-21',
    displayName: 'GPT Image 2',
    status: 'active',
    kind: 'image',
    // Pixel-sized rather than aspect-ratio'd — the only model in the
    // roster that works this way. Constraints are OpenAI's documented
    // limits and were already correct in the original stub.
    sizing: {
      mode: 'pixels',
      presets: ['1024x1024', '1536x1024', '1024x1536'],
      // Every ratio inside OpenAI's 1:3–3:1 window. Each solves to exact
      // dimensions with 0% ratio error (see `resolvePixelSize`), so these
      // are true shapes rather than approximations. 1:4/4:1 and beyond
      // are deliberately absent — they are outside the limit and would be
      // rejected after the credits were spent.
      aspectRatios: OPENAI_ASPECT_RATIOS,
      divisibleBy: 16,
      maxEdge: 3840,
      minPixels: 655_360,
      maxPixels: 8_294_400,
    },
    // The API documents n up to 10, but the count is not confirmed for
    // this model specifically and each image is billed, so we keep the
    // same one-image-per-job contract as every other provider.
    outputs: { min: 1, max: 1, default: 1 },
    // Quality spans a 35x price range ($0.006 low → $0.211 high), so it
    // is a genuine user-facing choice rather than a fixed setting.
    quality: { values: ['low', 'medium', 'high'], default: 'medium' },
    refAddressing: 'ordinal',
    maxReferences: 16,
    maxSubjects: 16,
    maxImagesTotal: 16,
    // Docs say 32,000 characters; keep the roster's comfortable cap.
    maxPromptChars: 5000,
    // $0.006 / $0.053 / $0.211 — a 35x span, so this must be user-visible.
    // Mirrors `quality.values`; `modes` is the priced/billable view of it.
    modes: {
      values: ['low', 'medium', 'high'],
      default: 'medium',
      labels: { low: 'Draft', medium: 'Standard', high: 'High' },
    },
    notes: 'Strongest text rendering. Quality tier drives a 35x price swing.',
  },
  'gpt-image-2.5-sunburst': {
    provider: 'openai',
    modelKey: 'gpt-image-2.5-sunburst',
    // Dated snapshot pinned, as for GPT Image 2 — the bare alias floats.
    apiModelId: 'gpt-image-2.5-sunburst-2026-09-08',
    displayName: 'GPT Image 2.5 Sunburst',
    status: 'active',
    kind: 'image',
    sizing: {
      mode: 'pixels',
      presets: ['1024x1024', '1536x1024', '1024x1536'],
      aspectRatios: OPENAI_ASPECT_RATIOS,
      divisibleBy: 16,
      maxEdge: 3840,
      minPixels: 655_360,
      maxPixels: 8_294_400,
    },
    outputs: { min: 1, max: 1, default: 1 },
    quality: { values: ['low', 'medium', 'high'], default: 'medium' },
    refAddressing: 'ordinal',
    maxReferences: 16,
    maxSubjects: 16,
    maxImagesTotal: 16,
    maxPromptChars: 5000,
    modes: {
      values: ['low', 'medium', 'high'],
      default: 'medium',
      labels: { low: 'Draft', medium: 'Standard', high: 'High' },
    },
    notes: "OpenAI's most capable image model (Sept 2026). Token-priced like GPT Image 2.",
  },
  'gpt-image-2.5-flare': {
    provider: 'openai',
    modelKey: 'gpt-image-2.5-flare',
    // Dated snapshot pinned, as for GPT Image 2 — the bare alias floats.
    apiModelId: 'gpt-image-2.5-flare-2026-09-08',
    displayName: 'GPT Image 2.5 Flare',
    status: 'active',
    kind: 'image',
    sizing: {
      mode: 'pixels',
      presets: ['1024x1024', '1536x1024', '1024x1536'],
      aspectRatios: OPENAI_ASPECT_RATIOS,
      divisibleBy: 16,
      maxEdge: 3840,
      minPixels: 655_360,
      maxPixels: 8_294_400,
    },
    outputs: { min: 1, max: 1, default: 1 },
    quality: { values: ['low', 'medium', 'high'], default: 'medium' },
    refAddressing: 'ordinal',
    maxReferences: 16,
    maxSubjects: 16,
    maxImagesTotal: 16,
    maxPromptChars: 5000,
    modes: {
      values: ['low', 'medium', 'high'],
      default: 'medium',
      labels: { low: 'Draft', medium: 'Standard', high: 'High' },
    },
    notes: "OpenAI's fast everyday image model (Sept 2026). Same token prices, lower latency.",
  },
  'gpt-image-2.6-sunburst': {
    provider: 'openai',
    modelKey: 'gpt-image-2.6-sunburst',
    // OpenAI publishes no dated snapshot for 2.6 yet, so the alias is the
    // only id there is. Pin one here as soon as it exists.
    displayName: 'GPT Image 2.6 Sunburst',
    status: 'active',
    kind: 'image',
    sizing: {
      mode: 'pixels',
      presets: ['1024x1024', '1536x1024', '1024x1536'],
      aspectRatios: OPENAI_ASPECT_RATIOS,
      divisibleBy: 16,
      maxEdge: 3840,
      minPixels: 655_360,
      maxPixels: 8_294_400,
    },
    outputs: { min: 1, max: 1, default: 1 },
    quality: { values: ['low', 'medium', 'high'], default: 'medium' },
    refAddressing: 'ordinal',
    maxReferences: 16,
    maxSubjects: 16,
    maxImagesTotal: 16,
    maxPromptChars: 5000,
    modes: {
      values: ['low', 'medium', 'high'],
      default: 'medium',
      labels: { low: 'Draft', medium: 'Standard', high: 'High' },
    },
    notes: "OpenAI's most capable image model (Dec 2026), for detailed work and editing.",
  },
  'gpt-image-2.6-flare': {
    provider: 'openai',
    modelKey: 'gpt-image-2.6-flare',
    // OpenAI publishes no dated snapshot for 2.6 yet, so the alias is the
    // only id there is. Pin one here as soon as it exists.
    displayName: 'GPT Image 2.6 Flare',
    status: 'active',
    kind: 'image',
    sizing: {
      mode: 'pixels',
      presets: ['1024x1024', '1536x1024', '1024x1536'],
      aspectRatios: OPENAI_ASPECT_RATIOS,
      divisibleBy: 16,
      maxEdge: 3840,
      minPixels: 655_360,
      maxPixels: 8_294_400,
    },
    outputs: { min: 1, max: 1, default: 1 },
    quality: { values: ['low', 'medium', 'high'], default: 'medium' },
    refAddressing: 'ordinal',
    maxReferences: 16,
    maxSubjects: 16,
    maxImagesTotal: 16,
    maxPromptChars: 5000,
    modes: {
      values: ['low', 'medium', 'high'],
      default: 'medium',
      labels: { low: 'Draft', medium: 'Standard', high: 'High' },
    },
    notes: "OpenAI's fast everyday image model (Dec 2026). Same token prices, lower latency.",
  },

  // ── Google video ────────────────────────────────────────────────────
  /**
   * Gemini Omni Flash 1.1 — Google's video model, called DIRECTLY on the
   * Gemini API (not via fal; founder's decision 2026-10-05).
   *
   * No `duration`: the API has no length control — the model picks 3–10 s
   * from the prompt. The composer therefore shows no duration picker and
   * the price is per clip at the tier (assumes a typical ~8 s clip; the
   * real token count is logged per call for cost tracking).
   *
   * Tiers are the API's `resolution` values. 360p and 720p are measured
   * (1,931 and 5,792 video tokens per second at $17.50/M); 1080p and 4K
   * are offered once their token rates are measured on the smoke test.
   */
  // Placed above 1.1's entry; see the note on `gemini-omni-1-1-flash`.
  'gemini-omni-1-2-flash': {
    provider: 'gemini',
    modelKey: 'gemini-omni-1-2-flash',
    apiModelId: 'gemini-omni-1.2-flash',
    displayName: 'Gemini Omni 1.2',
    status: 'active',
    kind: 'video',
    sizing: { mode: 'aspect', values: ['16:9', '9:16'] },
    outputs: { min: 1, max: 1, default: 1 },
    // Unlike 1.1, the length is a request field (`response_format.duration`),
    // so this model prices by the second like every other one.
    duration: { values: wholeSeconds(3, 15), default: 5 },
    framePairDurations: wholeSeconds(3, 10),
    refAddressing: 'ordinal',
    maxReferences: 6,
    maxSubjects: 2,
    maxImagesTotal: 6,
    acceptsStartEndImage: true,
    maxPromptChars: 5000,
    modes: {
      values: ['360p', '720p', '1080p', '4k'],
      default: '720p',
      labels: { '4k': '4K' },
    },
    notes:
      'Google video with native audio, 3–15 s, up to 6 reference images. 1080p and 4K are upscaled from 720p. Replaces Omni 1.1.',
  },
  'gemini-omni-1-1-flash': {
    provider: 'gemini',
    modelKey: 'gemini-omni-1-1-flash',
    apiModelId: 'gemini-omni-1.1-flash',
    displayName: 'Gemini Omni 1.1',
    status: 'active',
    kind: 'video',
    sizing: { mode: 'aspect', values: ['16:9', '9:16'] },
    outputs: { min: 1, max: 1, default: 1 },
    refAddressing: 'ordinal',
    maxReferences: 3,
    maxSubjects: 3,
    maxImagesTotal: 3,
    acceptsStartEndImage: true,
    maxPromptChars: 2500,
    modes: {
      values: ['360p', '720p', '1080p'],
      default: '720p',
      labels: { '360p': '360p', '720p': '720p', '1080p': '1080p' },
    },
    notes: 'Google video with native audio; length chosen by the model (3–10 s).',
  },

  // ── ElevenLabs (Phase 2, Audio section) ───────────────────────────
  'eleven-tts': {
    provider: 'elevenlabs',
    modelKey: 'eleven-tts',
    apiModelId: 'eleven_multilingual_v2',
    displayName: 'ElevenLabs Speech',
    status: 'active',
    kind: 'audio',
    sizing: { mode: 'aspect', values: [] },
    outputs: { min: 1, max: 1, default: 1 },
    refAddressing: 'ordinal',
    maxReferences: 0,
    maxSubjects: 0,
    maxImagesTotal: 0,
    maxPromptChars: 10000,
    audio: {
      task: 'tts',
      voices: true,
      maxChars: 10000,
      expressiveModelId: 'eleven_v3',
      defaultEngine: 'eleven_v4',
      // Verified against GET /v1/models on 2026-10-09: ids, ceilings and languages.
      engines: [
        { id: 'eleven_v4', label: 'Eleven v4', hint: 'Newest, most expressive · 85 languages · audio tags', maxChars: 10000, tags: true },
        { id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo', hint: 'v4 quality, faster', maxChars: 10000, tags: true },
        { id: 'eleven_v3', label: 'Eleven v3', hint: 'Expressive · 74 languages · audio tags', maxChars: 5000, tags: true },
        { id: 'eleven_multilingual_v2', label: 'Multilingual v2', hint: 'Stable classic · 29 languages', maxChars: 10000 },
        { id: 'eleven_flash_v2_5', label: 'Flash v2.5', hint: 'Fastest · 32 languages', maxChars: 40000 },
      ],
    },
    notes: 'Text to speech, up to 85 languages including Arabic. Billed per character.',
  },
  'eleven-sfx': {
    provider: 'elevenlabs',
    modelKey: 'eleven-sfx',
    apiModelId: 'eleven_text_to_sound_v2',
    displayName: 'ElevenLabs Sound Effects',
    status: 'active',
    kind: 'audio',
    sizing: { mode: 'aspect', values: [] },
    outputs: { min: 1, max: 1, default: 1 },
    refAddressing: 'ordinal',
    maxReferences: 0,
    maxSubjects: 0,
    maxImagesTotal: 0,
    maxPromptChars: 450,
    audio: { task: 'sfx', voices: false, duration: { min: 0.5, max: 30, default: 5 } },
    notes: 'Sound effect from a description, 0.5–30 s.',
  },
  'eleven-sts': {
    provider: 'elevenlabs',
    modelKey: 'eleven-sts',
    apiModelId: 'eleven_multilingual_sts_v2',
    displayName: 'ElevenLabs Voice Changer',
    status: 'active',
    kind: 'audio',
    sizing: { mode: 'aspect', values: [] },
    outputs: { min: 1, max: 1, default: 1 },
    refAddressing: 'ordinal',
    maxReferences: 1,
    maxSubjects: 0,
    maxImagesTotal: 0,
    maxPromptChars: 0,
    referenceAudio: { max: 1, maxTotalSeconds: 300, minClipSeconds: 1, maxClipSeconds: 300 },
    audio: { task: 'sts', voices: true, inputAudio: true },
    notes: 'Re-voices an uploaded recording (≤ 5 min, ≤ 50 MB) in the chosen voice.',
  },
};

/**
 * Look up a model's capabilities. Throws if the key isn't known so the
 * caller surfaces a 4xx with a clear message instead of crashing later.
 */
export function getCapabilities(modelKey: string): ModelCapabilities {
  const cap = MODEL_CAPABILITIES[modelKey] ?? DYNAMIC_CAPABILITIES[modelKey];
  if (!cap) {
    throw new Error(
      `Unknown model "${modelKey}". Add it to MODEL_CAPABILITIES in @clickfy/providers/capabilities.ts.`,
    );
  }
  return cap;
}

/** Optional accessor — returns `undefined` instead of throwing. */
const INPUT_MB = 1024 * 1024;
/** What each provider documents per input file; a model's own `maxInputBytes` overrides per kind. */
const PROVIDER_INPUT_BYTES: Record<ModelCapabilities['provider'], { image?: number; video?: number; audio?: number }> = {
  seedance: { image: 30 * INPUT_MB, video: 200 * INPUT_MB, audio: 15 * INPUT_MB },
  kling: { image: 50 * INPUT_MB, video: 200 * INPUT_MB },
  openai: { image: 50 * INPUT_MB },
  gemini: {},
  fal: {},
  elevenlabs: {},
};

/** The per-file size ceilings that apply to a model, by input kind; a kind absent here has only the global upload ceiling. */
export function maxInputBytesFor(
  caps: Pick<ModelCapabilities, 'provider' | 'maxInputBytes'>,
): { image?: number; video?: number; audio?: number } {
  return { ...PROVIDER_INPUT_BYTES[caps.provider], ...caps.maxInputBytes };
}

export function findCapabilities(modelKey: string): ModelCapabilities | undefined {
  return MODEL_CAPABILITIES[modelKey] ?? DYNAMIC_CAPABILITIES[modelKey];
}

/**
 * May this model's request name a file in BytePlus's asset library
 * (`asset://<id>`) in place of the file's URL?
 *
 * Only Seedance's video task API resolves that scheme. Seedream shares
 * the `seedance` provider tag, host and key, but its `image` field takes
 * http(s) and data URLs only and answers `InvalidParameter: invalid url
 * specified` to anything else — so the provider tag alone is not the
 * test. Every other provider has never heard of the scheme.
 */
export function acceptsArkAssetUri(
  caps: Pick<ModelCapabilities, 'provider' | 'kind'> | null | undefined,
): boolean {
  return caps?.provider === 'seedance' && caps.kind === 'video';
}

// ─── Dynamic (database-driven) models ───────────────────────────────
//
// The code registry above is the type system and the source of truth
// for every provider that needs bespoke compile logic. fal models that
// carry a `fal` spec need none, so they can be rows in `provider_models`
// instead: added, priced, enabled and retired from the admin panel with
// no deploy. The API and the worker load those rows (validated) and
// register them here; every lookup consults code first, then this map,
// so a code entry always wins over a row with the same key.

const DYNAMIC_CAPABILITIES: Record<string, ModelCapabilities> = {};

/** Replace the dynamic set wholesale. Called by the loaders, never by compile code. */
export function registerDynamicCapabilities(list: readonly ModelCapabilities[]): void {
  for (const key of Object.keys(DYNAMIC_CAPABILITIES)) delete DYNAMIC_CAPABILITIES[key];
  for (const cap of list) {
    if (!MODEL_CAPABILITIES[cap.modelKey]) DYNAMIC_CAPABILITIES[cap.modelKey] = cap;
  }
}

/** The dynamic models currently registered, in registration order. */
export function listDynamicModels(): ModelCapabilities[] {
  return Object.values(DYNAMIC_CAPABILITIES);
}

/** All currently-active models, filtered by provider. */
/**
 * Aspect ratios a model offers, regardless of how it sizes internally.
 *
 * Aspect-mode models list them directly; pixel-mode models (GPT Image)
 * carry them alongside their pixel constraints. Three call sites need
 * this — the roster DTO, submission validation and the compiler — and
 * they must agree, or the picker offers a ratio the API then rejects.
 */
export function aspectRatiosFor(caps: ModelCapabilities): string[] {
  if (caps.sizing.mode === 'aspect') return [...caps.sizing.values];
  return [...(caps.sizing.aspectRatios ?? [])];
}

export function listActiveModels(provider?: Provider): ModelCapabilities[] {
  return [...Object.values(MODEL_CAPABILITIES), ...Object.values(DYNAMIC_CAPABILITIES)].filter(
    (m) => m.status !== 'deprecated' && (!provider || m.provider === provider),
  );
}
