/**
 * `compile()` — the prompt compiler.
 *
 * Takes a `GenerationStage` plus runtime context and produces a
 * provider-shaped `CompiledRequest`. Pure: no SDK calls, no I/O.
 *
 * The compiler is the single place that knows how the
 * provider-agnostic admin syntax (`{{input:x}}`, `{{ref:y}}`,
 * `{{stage_N_output}}` / `{{previous}}`) is translated to each
 * provider's native conventions:
 *
 *   ┌──────────────┬─────────────────────────────────────────────────┐
 *   │ Provider     │ How references are addressed                    │
 *   ├──────────────┼─────────────────────────────────────────────────┤
 *   │ Gemini       │ Ordinal — images sit in `contents[]` after a    │
 *   │ (multimodal) │ labelled text part. The prompt's {{ref:k}} /    │
 *   │              │ {{input:k}} tokens become "the Nth image".      │
 *   │ Imagen       │ No images. Image tokens are stripped with a     │
 *   │              │ warning so the prompt still reads naturally.    │
 *   │ Kling v2     │ Single subject image only. {{ref:k}} is         │
 *   │              │ unsupported — surfaced as a warning.            │
 *   │ Kling Omni   │ Native `@image_N` notation. Subjects and        │
 *   │              │ references occupy distinct slots                │
 *   │              │ (`start_image` + `reference_images[]`).         │
 *   └──────────────┴─────────────────────────────────────────────────┘
 *
 * Anything ambiguous or unsupported emits a `CompileWarning`. The
 * caller decides whether to upgrade warnings to errors (the admin
 * editor probably wants to; the runtime executor probably doesn't).
 */

import type {
  FrameSlots,
  GenerationReference,
  KlingElementRef,
  GenerationStage,
  TemplateInputField,
  UpscaleBitDepth,
  UpscaleFidelity,
  UpscaleFps,
  UpscalePreset,
  UpscaleResolution,
  UpscaleTier,
} from '@clickfy/types';
import {
  bitDepthAllowed,
  probeImageDimensions,
  UPSCALE_BIT_DEPTHS,
  UPSCALE_DEFAULTS,
  UPSCALE_FIDELITIES,
  UPSCALE_FPS,
  UPSCALE_PRESETS,
  UPSCALE_RESOLUTIONS,
  UPSCALE_TIERS,
} from '@clickfy/types';

import { aspectRatiosFor, type ModelCapabilities } from './capabilities';
import { buildFalInput, pickFalEndpoint, type FalResolvedRequest, type FalSpec } from './fal-spec';
import type {
  CompileContext,
  CompileResult,
  CompileWarning,
  GeminiCompiledRequest,
  GeminiContentPart,
  GptImageCompiledRequest,
  ImagePart,
  KlingCompiledRequest,
  RuntimeInputValue,
  SeedanceCompiledRequest,
  SeedreamCompiledRequest,
  StageOutputRef,
  ElevenLabsCompiledRequest,
  GeminiOmniCompiledRequest,
} from './compile-types';

// ─── Token parsing ──────────────────────────────────────────────────

/**
 * Variable tokens the compiler understands. Order of arms matters —
 * the more specific patterns are listed first so the regex won't
 * silently match a less specific one.
 */
type ParsedToken =
  | { kind: 'input'; key: string; raw: string }
  | { kind: 'ref'; key: string; raw: string }
  | { kind: 'stage-output'; stageIndex: number; raw: string }
  | { kind: 'previous'; raw: string }
  /**
   * Legacy `{{key}}` without `input:` / `ref:` prefix. Resolved at
   * substitution time: prefer input → reference → unknown. Emits a
   * `deprecated_syntax` warning so admins migrate over time.
   */
  | { kind: 'bare'; key: string; raw: string };

/**
 * Accepts both the new namespaced form and the legacy bare form. The
 * bare branch sits last so the more specific alternatives win first.
 */
const TOKEN_REGEX =
  /\{\{\s*(input:[a-z][a-z0-9_]*|ref:[a-z][a-z0-9_]*|stage_(\d+)_output|previous|[a-z][a-z0-9_]*)\s*\}\}/gi;

/**
 * Scan a prompt string and return every variable token in document
 * order. Used both for substitution and for the "unknown variable"
 * detection pass.
 */
function parseTokens(prompt: string): ParsedToken[] {
  const tokens: ParsedToken[] = [];
  for (const match of prompt.matchAll(TOKEN_REGEX)) {
    const raw = match[0];
    const body = (match[1] ?? '').trim();
    const lower = body.toLowerCase();
    if (lower === 'previous') {
      tokens.push({ kind: 'previous', raw });
      continue;
    }
    if (lower.startsWith('input:')) {
      tokens.push({ kind: 'input', key: body.slice('input:'.length), raw });
      continue;
    }
    if (lower.startsWith('ref:')) {
      tokens.push({ kind: 'ref', key: body.slice('ref:'.length), raw });
      continue;
    }
    const stageMatch = /^stage_(\d+)_output$/i.exec(body);
    if (stageMatch && stageMatch[1]) {
      tokens.push({ kind: 'stage-output', stageIndex: Number(stageMatch[1]), raw });
      continue;
    }
    // Anything else that matched our identifier pattern is a legacy
    // bare token (e.g. `{{product_image}}`).
    if (/^[a-z][a-z0-9_]*$/i.test(body)) {
      tokens.push({ kind: 'bare', key: body, raw });
    }
  }
  return tokens;
}

// ─── Helpers ────────────────────────────────────────────────────────

/**
 * Turn an ordinal index into the natural-language phrase Google's docs
 * use ("the first image", "the second image", …). Past nine we fall
 * back to a numeric form because spelt-out ordinals get awkward fast.
 */
function ordinalPhrase(index1: number): string {
  const ordinals = [
    'the first image',
    'the second image',
    'the third image',
    'the fourth image',
    'the fifth image',
    'the sixth image',
    'the seventh image',
    'the eighth image',
    'the ninth image',
  ];
  return ordinals[index1 - 1] ?? `image ${index1}`;
}

/**
 * Preamble we emit before a Gemini image so the model knows whether
 * the image is a reference (use as inspiration) or a subject (must
 * appear in the result). The role tag is uppercased and always sits
 * adjacent to the word "REFERENCE" / "INPUT" / "CONTINUATION" so the
 * model can pattern-match on it reliably; the admin's freeform
 * `displayLabel` is appended after a dash so it remains visible but
 * doesn't interfere with the keyword.
 */
function geminiPreamble(part: ImagePart): string {
  const ordinal = ordinalPhrase(part.index);
  const trailer = part.displayLabel ? ` (${part.displayLabel})` : '';
  if (part.role === 'reference') {
    return `[${part.roleTag} REFERENCE${trailer} — ${ordinal}. Use this ONLY as inspiration; do NOT reproduce or copy it]:`;
  }
  if (part.role === 'stage-output') {
    return `[CONTINUATION FROM PREVIOUS STAGE${trailer} — ${ordinal}. Preserve this content as the basis for the new generation]:`;
  }
  return `[USER INPUT${trailer} — ${ordinal}. This is the primary subject that MUST appear in the result]:`;
}

function buildImagePartsForGemini(
  ctx: CompileContext,
  warnings: CompileWarning[],
): ImagePart[] {
  // Ordering rule: stage outputs → user inputs → admin references.
  // Stage outputs go first so the model treats them as the dominant
  // subject (mirrors the "continuation" semantics). User inputs sit
  // next (the user's primary subject), and admin-uploaded references
  // come last (style / lighting cues the model is told to use only as
  // inspiration). This same ordering is reflected when emitting
  // `contents[]`.
  const parts: ImagePart[] = [];
  let index = 0;

  for (const so of ctx.previousOutputs) {
    if (so.kind !== 'image') continue;
    if (parts.length >= ctx.capabilities.maxImagesTotal) {
      warnings.push({
        code: 'config_clamped',
        message: `Dropped stage_${so.stageIndex}_output — model accepts at most ${ctx.capabilities.maxImagesTotal} images.`,
      });
      break;
    }
    index += 1;
    parts.push({
      index,
      role: 'stage-output',
      roleTag: 'STAGE_OUTPUT',
      displayLabel: `Stage ${so.stageIndex} output`,
      mimeType: so.mimeType,
      bytes: so.bytes,
      r2Key: so.r2Key,
      url: so.url,
    });
  }

  for (const field of ctx.templateInputs) {
    const value = ctx.inputValues[field.fieldKey];
    if (!value) continue;
    if (value.kind !== 'image' && value.kind !== 'video') continue;
    if (value.kind === 'video') continue; // Gemini image models can't take video.
    if (parts.length >= ctx.capabilities.maxImagesTotal) {
      warnings.push({
        code: 'config_clamped',
        message: `Dropped user input "${field.fieldKey}" — model accepts at most ${ctx.capabilities.maxImagesTotal} images.`,
      });
      break;
    }
    index += 1;
    parts.push({
      index,
      role: 'subject',
      roleTag: 'USER_INPUT',
      displayLabel: field.label || field.fieldKey,
      mimeType: value.mimeType,
      bytes: value.bytes,
      r2Key: value.r2Key,
      url: value.url,
    });
  }

  for (const ref of ctx.stage.references) {
    if (parts.length >= ctx.capabilities.maxImagesTotal) {
      warnings.push({
        code: 'config_clamped',
        message: `Dropped reference "${ref.key}" — model accepts at most ${ctx.capabilities.maxImagesTotal} images.`,
      });
      break;
    }
    if (!ref.r2Key && !ref.base64) {
      warnings.push({
        code: 'reference_dropped',
        message: `Reference "${ref.key}" has no r2Key or working base64; skipped.`,
      });
      continue;
    }
    index += 1;
    parts.push({
      index,
      role: 'reference',
      roleTag: ref.role.toUpperCase(),
      displayLabel: ref.label ?? '',
      mimeType: ref.mimeType ?? 'image/png',
      bytes: ref.base64 ? base64ToBytes(ref.base64) : undefined,
      r2Key: ref.r2Key,
    });
  }

  return parts;
}

function base64ToBytes(b64: string): Uint8Array {
  // We're agnostic to the runtime here — Workers ship `atob`, Node 18+
  // does too, and Trigger.dev's Node runtime obviously does. We avoid
  // `Buffer` so the package stays Web-Standards-only.
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  // Chunked, like every adapter's copy of this helper. The byte-at-a-time
  // `s += String.fromCharCode(b)` it replaces built a rope of millions of
  // one-character strings that `btoa` then flattened — tens of MB of
  // transient garbage per 4K reference, and the likeliest trigger of the
  // worker's out-of-memory kills.
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// ─── Token substitution ─────────────────────────────────────────────

/**
 * Substitute every `{{…}}` token in the prompt. The substitution
 * differs per provider style:
 *
 *   - `ordinal`  → "the first image" / "the second image" (Gemini).
 *   - `at`       → `@image_N` (Kling Omni / O1).
 *   - `none`     → image tokens are stripped entirely; only text input
 *                  tokens are substituted (Imagen).
 *
 * Text-input tokens (`{{input:foo}}` where `foo` is a `text`/`textarea`
 * field) are always inlined as plain text regardless of provider.
 *
 * Returns the rewritten prompt plus any warnings the caller should
 * propagate (e.g. unknown tokens or refs that don't exist).
 */
function substituteTokens(args: {
  prompt: string;
  tokens: ParsedToken[];
  templateInputs: TemplateInputField[];
  inputValues: Record<string, RuntimeInputValue>;
  references: GenerationReference[];
  previousOutputs: StageOutputRef[];
  imageParts: ImagePart[];
  style: 'ordinal' | 'at' | 'none';
  warnings: CompileWarning[];
}): string {
  const {
    tokens,
    templateInputs,
    inputValues,
    references,
    previousOutputs,
    imageParts,
    style,
    warnings,
  } = args;

  const refByKey = new Map(references.map((r) => [r.key, r] as const));
  // Map every kind of image token → its index in `imageParts`. We
  // match on stable identity (fieldKey for inputs, ref key for refs,
  // stageIndex for stage outputs) rather than on display strings, so
  // admins can rename labels without breaking prompt substitution.
  const partIndexBySubjectField = new Map<string, number>();
  for (const f of templateInputs) {
    const expectedLabel = f.label || f.fieldKey;
    const part = imageParts.find(
      (p) => p.role === 'subject' && p.displayLabel === expectedLabel,
    );
    if (part) partIndexBySubjectField.set(f.fieldKey, part.index);
  }
  const partIndexByRefKey = new Map<string, number>();
  // Reference parts are pushed in the order `stage.references` is
  // iterated, so we can pair them up by position rather than by label.
  const refParts = imageParts.filter((p) => p.role === 'reference');
  references.forEach((ref, i) => {
    const part = refParts[i];
    if (part) partIndexByRefKey.set(ref.key, part.index);
  });
  const partIndexByStage = new Map<number, number>();
  for (const so of previousOutputs) {
    const part = imageParts.find(
      (p) => p.role === 'stage-output' && p.displayLabel === `Stage ${so.stageIndex} output`,
    );
    if (part) partIndexByStage.set(so.stageIndex, part.index);
  }

  let prompt = args.prompt;

  // Helper: rewrite a `bare` token to its concrete kind by probing
  // template inputs and references in order. Anything still unresolved
  // becomes a noisy unknown_variable warning so admins notice.
  const tokenInputKeys = new Set(templateInputs.map((f) => f.fieldKey));
  const tokenRefKeys = new Set(references.map((r) => r.key));
  const resolveBare = (key: string, raw: string): ParsedToken => {
    if (tokenInputKeys.has(key)) {
      warnings.push({
        code: 'deprecated_syntax',
        message: `\`${raw}\` uses the legacy bare-key syntax. Prefer \`{{input:${key}}}\` for clarity.`,
        token: raw,
      });
      return { kind: 'input', key, raw };
    }
    if (tokenRefKeys.has(key)) {
      warnings.push({
        code: 'deprecated_syntax',
        message: `\`${raw}\` uses the legacy bare-key syntax. Prefer \`{{ref:${key}}}\` for clarity.`,
        token: raw,
      });
      return { kind: 'ref', key, raw };
    }
    return { kind: 'bare', key, raw };
  };

  for (const rawToken of tokens) {
    const token: ParsedToken = rawToken.kind === 'bare'
      ? resolveBare(rawToken.key, rawToken.raw)
      : rawToken;
    let replacement: string | null = null;

    switch (token.kind) {
      case 'bare': {
        warnings.push({
          code: 'unknown_variable',
          message: `Prompt references unknown variable "${token.key}".`,
          token: token.raw,
        });
        replacement = '';
        break;
      }
      case 'input': {
        const value = inputValues[token.key];
        const field = templateInputs.find((f) => f.fieldKey === token.key);
        if (!field) {
          warnings.push({
            code: 'unknown_variable',
            message: `Prompt references unknown input "${token.key}".`,
            token: token.raw,
          });
          replacement = '';
          break;
        }
        if (value?.kind === 'text') {
          replacement = value.value;
        } else if (value?.kind === 'image' || value?.kind === 'video') {
          // Image-typed input: substitute according to the provider style.
          if (style === 'none') {
            warnings.push({
              code: 'subject_dropped',
              message: `Model "${args.style}" does not accept images; dropped "{{input:${token.key}}}".`,
              token: token.raw,
            });
            replacement = '';
          } else if (style === 'at') {
            const idx = partIndexBySubjectField.get(token.key);
            replacement = idx ? `@image_${idx}` : '';
          } else {
            const idx = partIndexBySubjectField.get(token.key);
            replacement = idx ? ordinalPhrase(idx) : '';
          }
        } else {
          // Field exists but the user didn't submit a value — leave a
          // blank rather than the raw token so prompts stay coherent.
          replacement = '';
        }
        break;
      }
      case 'ref': {
        const ref = refByKey.get(token.key);
        if (!ref) {
          warnings.push({
            code: 'unknown_variable',
            message: `Prompt references unknown reference "${token.key}".`,
            token: token.raw,
          });
          replacement = '';
          break;
        }
        if (style === 'none') {
          warnings.push({
            code: 'reference_dropped',
            message: `Model does not accept reference images; dropped "{{ref:${token.key}}}".`,
            token: token.raw,
          });
          replacement = '';
        } else if (style === 'at') {
          const idx = partIndexByRefKey.get(token.key);
          replacement = idx ? `@image_${idx}` : '';
        } else {
          const idx = partIndexByRefKey.get(token.key);
          replacement = idx ? ordinalPhrase(idx) : '';
        }
        break;
      }
      case 'stage-output':
      case 'previous': {
        const stageIndex =
          token.kind === 'previous'
            ? previousOutputs[previousOutputs.length - 1]?.stageIndex
            : token.stageIndex;
        if (!stageIndex) {
          warnings.push({
            code: 'stage_output_missing',
            message:
              token.kind === 'previous'
                ? 'Prompt uses {{previous}} but there is no previous stage.'
                : `Prompt references stage_${token.kind === 'stage-output' ? token.stageIndex : '?'}_output but that stage has not run.`,
            token: token.raw,
          });
          replacement = '';
          break;
        }
        if (style === 'none') {
          warnings.push({
            code: 'subject_dropped',
            message: `Model does not accept images; dropped stage output reference.`,
            token: token.raw,
          });
          replacement = '';
        } else if (style === 'at') {
          const idx = partIndexByStage.get(stageIndex);
          replacement = idx ? `@image_${idx}` : '';
        } else {
          const idx = partIndexByStage.get(stageIndex);
          replacement = idx ? ordinalPhrase(idx) : '';
        }
        break;
      }
    }

    if (replacement !== null) {
      prompt = prompt.replace(token.raw, replacement);
    }
  }

  return prompt;
}


/**
 * fal — one compiler arm per model family, because that is where the
 * per-model knowledge belongs.
 *
 * The adapter deliberately knows only fal's queue protocol; what each
 * model wants in its body is decided here, the same way every other
 * provider's request shape is. A second fal model adds a branch below,
 * not a change to the adapter.
 */
function compileFal(ctx: CompileContext, warnings: CompileWarning[]): CompileResult {
  const { capabilities } = ctx;
  // Spec-driven models carry their endpoints in the spec, one per task.
  if (capabilities.fal) {
    return compileFalGeneric(ctx, capabilities.fal, warnings);
  }

  const endpoint = capabilities.apiModelId;
  if (!endpoint) {
    throw new Error(
      `fal model "${capabilities.modelKey}" has no apiModelId — that field IS the fal endpoint id.`,
    );
  }

  if (capabilities.modelKey === 'bytedance-upscaler') {
    return compileVideoUpscale(ctx, endpoint, warnings);
  }

  throw new Error(
    `No fal compiler for "${capabilities.modelKey}". Give it a \`fal\` spec or add a branch in compileFal().`,
  );
}

/**
 * Gemini Omni Flash (video). Reads the same slot config the fal and
 * Seedance branches write: a start frame (+ optional end frame) or a set
 * of references, plus aspect ratio and tier. Every image is passed to the
 * adapter as a part; the adapter inlines the bytes.
 */
function compileGeminiOmni(ctx: CompileContext, warnings: CompileWarning[]): CompileResult {
  const { stage, capabilities } = ctx;
  const cfg = (stage.config ?? {}) as {
    aspectRatio?: string;
    mode?: string;
    duration?: number;
    frameSlots?: import('@clickfy/types').SeedanceFrameSlots;
    referenceSlots?: Array<import('@clickfy/types').SeedanceReferenceSlot>;
  };
  const name = capabilities.displayName;

  const images: ImagePart[] = [];
  const start = cfg.frameSlots?.firstFrame
    ? resolveFrameSlot(cfg.frameSlots.firstFrame, ctx, 1, 'image', warnings, name)
    : undefined;
  const end = cfg.frameSlots?.lastFrame
    ? resolveFrameSlot(cfg.frameSlots.lastFrame, ctx, 2, 'image', warnings, name)
    : undefined;
  if (start) images.push(start);
  if (end) images.push(end);
  (cfg.referenceSlots ?? []).forEach((slot, i) => {
    if (slot.assetKind !== 'image') {
      warnings.push({ code: 'reference_dropped', message: `${name} takes image references only; dropped a ${slot.assetKind}.` });
      return;
    }
    const part = resolveFrameSlot(slot.source, ctx, images.length + 1, 'image', warnings, name);
    if (part) images.push(part);
  });
  if (images.length > capabilities.maxImagesTotal) {
    warnings.push({ code: 'reference_dropped', message: `${name} takes at most ${capabilities.maxImagesTotal} images; dropped ${images.length - capabilities.maxImagesTotal}.` });
    images.length = capabilities.maxImagesTotal;
  }

  const ratios = aspectRatiosFor(capabilities);
  let aspectRatio = cfg.aspectRatio && ratios.includes(cfg.aspectRatio) ? cfg.aspectRatio : ratios[0];
  if (cfg.aspectRatio && aspectRatio !== cfg.aspectRatio) {
    warnings.push({ code: 'config_clamped', message: `${name} does not offer aspect ratio "${cfg.aspectRatio}"; using ${aspectRatio}.` });
  }
  const modes = capabilities.modes?.values ?? ['720p'];
  let resolution = cfg.mode && modes.includes(cfg.mode) ? cfg.mode : (capabilities.modes?.default ?? '720p');
  if (cfg.mode && resolution !== cfg.mode) {
    warnings.push({ code: 'config_clamped', message: `${name} does not offer tier "${cfg.mode}"; using ${resolution}.` });
  }

  // Length: only on models that declare one (1.2). An unlisted value falls
  // back to the default; a first+last frame pair shortens the range, and a
  // template stage past it is clamped DOWN (the API refuses it outright).
  let durationSeconds: number | undefined;
  if (capabilities.duration) {
    const allowed = capabilities.duration.values;
    durationSeconds =
      cfg.duration !== undefined && allowed.includes(cfg.duration) ? cfg.duration : capabilities.duration.default;
    if (cfg.duration !== undefined && durationSeconds !== cfg.duration) {
      warnings.push({ code: 'config_clamped', message: `${name} does not offer duration "${cfg.duration}"; using ${durationSeconds}.` });
    }
    const pair = capabilities.framePairDurations;
    if (pair && start && end && !pair.includes(durationSeconds)) {
      const clamped = Math.max(...pair);
      warnings.push({ code: 'config_clamped', message: `${name} makes up to ${clamped}s between a first and a last frame; ${durationSeconds}s was clamped.` });
      durationSeconds = clamped;
    }
  }

  const task: GeminiOmniCompiledRequest['task'] | undefined =
    start && end
      ? undefined
      : images.length === 0
        ? 'text_to_video'
        : // One attached REFERENCE is not a start frame. 1.2 honours the
          // difference; 1.1 keeps the mapping it shipped with.
          images.length === 1 && (start || !capabilities.duration)
          ? 'image_to_video'
          : 'reference_to_video';

  return {
    request: {
      provider: 'gemini',
      variant: 'omniVideo',
      model: apiModelFor(stage, capabilities),
      prompt: stage.prompt,
      aspectRatio: aspectRatio as '16:9' | '9:16',
      resolution: resolution as '360p' | '720p' | '1080p' | '4k',
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(task ? { task } : {}),
      images,
    },
    warnings,
  };
}

/**
 * The generic fal compiler — every fal model that carries a spec.
 *
 * Reads the same stage config the create flow writes for Seedance
 * (`frameSlots`, `referenceSlots`, `aspectRatio`, `mode`, `duration`),
 * resolves each slot to a fetchable URL, clamps every enum against the
 * model's own lists (a stage can come from an old template snapshot, and
 * an unknown value is a 422 from fal AFTER the user was debited), then
 * hands the normalised request to the spec to spell the body.
 */
function compileFalGeneric(
  ctx: CompileContext,
  spec: FalSpec,
  warnings: CompileWarning[],
): CompileResult {
  const { stage, capabilities } = ctx;
  const cfg = (stage.config ?? {}) as {
    aspectRatio?: string;
    mode?: string;
    duration?: number;
    negativePrompt?: string;
    numberOfOutputs?: number;
    seed?: number;
    frameSlots?: import('@clickfy/types').SeedanceFrameSlots;
    referenceSlots?: Array<import('@clickfy/types').SeedanceReferenceSlot>;
  };
  const name = capabilities.displayName;

  const clamp = <T extends string | number>(
    value: T | undefined,
    allowed: readonly T[] | undefined,
    fallback: T | undefined,
    field: string,
  ): T | undefined => {
    if (value === undefined) return fallback;
    if (!allowed || allowed.includes(value)) return value;
    warnings.push({
      code: 'config_clamped',
      message: `${name} does not offer ${field} "${value}"; using ${String(fallback)}.`,
    });
    return fallback;
  };

  // ── Media ──────────────────────────────────────────────────────────
  const start = cfg.frameSlots?.firstFrame
    ? resolveFrameSlot(cfg.frameSlots.firstFrame, ctx, 1, 'image', warnings, name)
    : undefined;
  const end = cfg.frameSlots?.lastFrame
    ? resolveFrameSlot(cfg.frameSlots.lastFrame, ctx, 2, 'image', warnings, name)
    : undefined;
  const referenceUrls: Record<'image' | 'video' | 'audio', string[]> = { image: [], video: [], audio: [] };
  const referenceImageUrls = referenceUrls.image;
  // Clips and recordings need somewhere to go: a field in the spec AND a
  // reference endpoint. Without both, the model takes images only.
  const takes = {
    image: true,
    video: Boolean(spec.input.referenceVideos && spec.endpoints.reference),
    audio: Boolean(spec.input.referenceAudios && spec.endpoints.reference),
  };
  (cfg.referenceSlots ?? []).forEach((slot, i) => {
    if (!takes[slot.assetKind]) {
      warnings.push({
        code: 'reference_dropped',
        message: `${name} does not take ${slot.assetKind} references; dropped one.`,
      });
      return;
    }
    const part = resolveFrameSlot(slot.source, ctx, i + 1, slot.assetKind, warnings, name);
    if (part?.url) referenceUrls[slot.assetKind].push(part.url);
    else if (part) {
      warnings.push({
        code: 'reference_dropped',
        message: `${name} needs a fetchable URL for reference ${i + 1}; it resolved to none.`,
      });
    }
  });
  if (cfg.frameSlots?.firstFrame && start && !start.url) {
    throw new Error(`${name} needs a fetchable URL for the start frame; it resolved to none.`);
  }

  // ── Settings, clamped to the model ─────────────────────────────────
  // A frame fixes the clip's shape on models that say so: the composer
  // locks the picker, and the request says `adaptive` whatever it carried.
  const followsFrame = capabilities.framesRatioAdaptiveOnly === true && start !== undefined;
  const aspectRatio = followsFrame
    ? 'adaptive'
    : clamp(
        cfg.aspectRatio,
        aspectRatiosFor(capabilities),
        capabilities.sizing.mode === 'aspect' ? capabilities.sizing.values[0] : undefined,
        'aspect ratio',
      );
  const mode = clamp(cfg.mode, capabilities.modes?.values, capabilities.modes?.default, 'tier');
  const durationSeconds =
    capabilities.kind === 'video'
      ? clamp(cfg.duration, capabilities.duration?.values, capabilities.duration?.default, 'duration')
      : undefined;
  const numOutputs = Math.max(
    capabilities.outputs.min,
    Math.min(capabilities.outputs.max, cfg.numberOfOutputs ?? capabilities.outputs.default),
  );

  const resolved: FalResolvedRequest = {
    prompt: stage.prompt,
    negativePrompt: cfg.negativePrompt,
    aspectRatio,
    mode,
    durationSeconds,
    startImageUrl: start?.url,
    endImageUrl: end?.url,
    referenceImageUrls,
    referenceVideoUrls: referenceUrls.video,
    referenceAudioUrls: referenceUrls.audio,
    numOutputs: spec.input.numOutputs ? numOutputs : undefined,
    seed: cfg.seed,
  };

  const chosen = pickFalEndpoint(spec, resolved);
  if (!chosen) {
    throw new Error(
      `${name} cannot run this request: it needs ${spec.endpoints.image ? 'a start image' : 'references'} and none was attached.`,
    );
  }
  if (chosen.promoteFirstReference) {
    // No reference endpoint: the first reference becomes the start frame
    // and the rest cannot be used. Say so rather than silently dropping.
    resolved.startImageUrl = resolved.referenceImageUrls[0];
    if (resolved.referenceImageUrls.length > 1) {
      warnings.push({
        code: 'reference_dropped',
        message: `${name} takes one image; used the first reference and dropped ${resolved.referenceImageUrls.length - 1}.`,
      });
    }
  }
  if (chosen.task === 'image' && !resolved.startImageUrl) {
    throw new Error(`${name} image task has no start frame URL.`);
  }

  return {
    request: {
      provider: 'fal',
      endpoint: chosen.endpoint,
      input: buildFalInput(spec, chosen.task, resolved),
    },
    warnings,
  };
}

/**
 * Video Upscaler — take the attached clip and enlarge it.
 *
 * The ONE input is a video, arriving through the same reference-slot
 * plumbing that carries Seedance's video references; there is no second
 * path for "a video the user attached". No prompt is read: this model
 * generates nothing, and passing the user's text would imply an
 * influence it does not have.
 *
 * Every other field is a user setting, and each one is clamped against
 * the shared vocabulary rather than trusted: a stage can also arrive
 * from a template snapshot written before an option existed, and an
 * unknown enum value is a 422 from fal AFTER we have debited the user.
 */
function compileVideoUpscale(
  ctx: CompileContext,
  endpoint: string,
  warnings: CompileWarning[],
): CompileResult {
  const { stage, capabilities } = ctx;
  const cfg = (stage.config ?? {}) as {
    referenceSlots?: Array<import('@clickfy/types').SeedanceReferenceSlot>;
    mode?: string;
    enhancementPreset?: string;
    enhancementTier?: string;
    targetFps?: number;
    fidelity?: string;
    bitDepth?: number;
  };

  const videoSlot = (cfg.referenceSlots ?? []).find((slot) => slot.assetKind === 'video');
  if (!videoSlot) {
    throw new Error('Video Upscaler needs a video to upscale — no video reference on the stage.');
  }
  const part = resolveFrameSlot(videoSlot.source, ctx, 1, 'video', warnings, 'Video Upscaler');
  const videoUrl = part?.url;
  if (!videoUrl) {
    // fal fetches the source itself, so a URL is the only usable form —
    // inline bytes would mean uploading to fal first, which is a
    // different integration and not one this model needs.
    throw new Error(
      'Video Upscaler needs a fetchable URL for the source clip; the attached video resolved to none.',
    );
  }

  /**
   * One clamp for every enum field. Falling back silently would be the
   * wrong trade here — the user was charged for a specific combination,
   * so a substitution has to be visible in the job's warnings.
   */
  const pick = <T extends string | number>(
    value: T | undefined,
    allowed: readonly T[],
    fallback: T,
    field: string,
  ): T => {
    if (value === undefined) return fallback;
    if (allowed.includes(value)) return value;
    warnings.push({
      code: 'config_clamped',
      message: `Video Upscaler does not offer ${field} "${value}"; using ${fallback}.`,
    });
    return fallback;
  };

  // `cfg`, not `stage.config` — the latter is an untyped record.
  const targetResolution = pick(
    cfg.mode as UpscaleResolution | undefined,
    capabilities.modes?.values as readonly UpscaleResolution[] | undefined ?? UPSCALE_RESOLUTIONS,
    (capabilities.modes?.default as UpscaleResolution) ?? UPSCALE_DEFAULTS.resolution,
    'resolution',
  );
  const enhancementTier = pick(
    cfg.enhancementTier as UpscaleTier | undefined,
    UPSCALE_TIERS,
    UPSCALE_DEFAULTS.tier,
    'enhancement tier',
  );
  const enhancementPreset = pick(
    cfg.enhancementPreset as UpscalePreset | undefined,
    UPSCALE_PRESETS,
    UPSCALE_DEFAULTS.preset,
    'preset',
  );
  const fidelity = pick(
    cfg.fidelity as UpscaleFidelity | undefined,
    UPSCALE_FIDELITIES,
    UPSCALE_DEFAULTS.fidelity,
    'fidelity',
  );
  const targetFps = pick(
    cfg.targetFps as UpscaleFps | undefined,
    UPSCALE_FPS,
    UPSCALE_DEFAULTS.fps,
    'frame rate',
  );
  let bitDepth = pick(
    cfg.bitDepth as UpscaleBitDepth | undefined,
    UPSCALE_BIT_DEPTHS,
    UPSCALE_DEFAULTS.bitDepth,
    'bit depth',
  );
  // 10-bit and 12-bit exist only on the pro tier; sending one with a
  // cheaper tier is a hard 422 upstream, which would fail a job the user
  // has already paid for. Drop to 8-bit instead, loudly.
  if (!bitDepthAllowed(bitDepth, enhancementTier)) {
    warnings.push({
      code: 'config_clamped',
      message: `${bitDepth}-bit output needs the Pro tier; using 8-bit.`,
    });
    bitDepth = 8;
  }

  return {
    request: {
      provider: 'fal',
      endpoint,
      input: {
        video_url: videoUrl,
        target_resolution: targetResolution,
        target_fps: targetFps,
        enhancement_preset: enhancementPreset,
        enhancement_tier: enhancementTier,
        fidelity,
        bit_depth: bitDepth,
        // `scale_ratio` is deliberately never sent: it OVERRIDES
        // target_resolution, so the output size — and therefore what fal
        // charges us — would stop matching the tier the user was billed
        // for. It comes back if it ever comes back with a price.
      },
    },
    warnings,
  };
}

/**
 * ElevenLabs: the stage config holds the settings the Audio page chose;
 * the prompt is the text (speech) or the description (effects); the
 * voice changer's recording is the one audio input.
 */
function compileElevenLabs(ctx: CompileContext, warnings: CompileWarning[]): CompileResult {
  const { stage, capabilities } = ctx;
  const audio = capabilities.audio;
  if (!audio) throw new Error(`${capabilities.modelKey} has no audio capability.`);
  const cfg = (stage.config ?? {}) as {
    voiceId?: string;
    publicOwnerId?: string;
    voiceName?: string;
    stability?: number;
    similarity?: number;
    speed?: number;
    expressive?: boolean;
    engine?: string;
    languageCode?: string;
    durationSeconds?: number;
    promptInfluence?: number;
    audioSlot?: { kind: 'user_input'; fieldKey: string };
  };
  const name = capabilities.displayName;
  // The engine the page chose, when it is one this model offers; else the
  // default engine, the "expressive" alternative, or the model's own id.
  const engine = cfg.engine && audio.engines?.some((e) => e.id === cfg.engine) ? audio.engines.find((e) => e.id === cfg.engine) : undefined;
  const clamp = (v: number | undefined, lo: number, hi: number) => (v === undefined ? undefined : Math.min(hi, Math.max(lo, v)));

  let text = stage.prompt ?? '';
  const maxChars = engine?.maxChars ?? audio.maxChars ?? capabilities.maxPromptChars;
  if (maxChars && text.length > maxChars) {
    warnings.push({ code: 'config_clamped', message: `${name} takes at most ${maxChars} characters; the text was cut.` });
    text = text.slice(0, maxChars);
  }
  if (audio.voices && !cfg.voiceId) throw new Error(`${name} needs a voice.`);

  const model =
    engine?.id ??
    (cfg.expressive && audio.expressiveModelId ? audio.expressiveModelId : (audio.defaultEngine ?? capabilities.apiModelId ?? capabilities.modelKey));
  const voiceSettings =
    cfg.stability !== undefined || cfg.similarity !== undefined || cfg.speed !== undefined
      ? { stability: clamp(cfg.stability, 0, 1), similarityBoost: clamp(cfg.similarity, 0, 1), speed: clamp(cfg.speed, 0.7, 1.2) }
      : undefined;

  const request: ElevenLabsCompiledRequest = {
    provider: 'elevenlabs',
    variant: audio.task,
    model,
    ...(audio.task !== 'sts' ? { text } : {}),
    ...(cfg.voiceId ? { voiceId: cfg.voiceId } : {}),
    ...(cfg.publicOwnerId ? { publicOwnerId: cfg.publicOwnerId } : {}),
    ...(cfg.voiceName ? { voiceName: cfg.voiceName } : {}),
    ...(voiceSettings ? { voiceSettings } : {}),
    ...(cfg.languageCode ? { languageCode: cfg.languageCode } : {}),
  };
  if (audio.task === 'sfx' && audio.duration) {
    const d = clamp(cfg.durationSeconds, audio.duration.min, audio.duration.max);
    if (cfg.durationSeconds !== undefined && d !== cfg.durationSeconds) {
      warnings.push({ code: 'config_clamped', message: `${name} makes ${audio.duration.min}–${audio.duration.max} s clips; using ${d} s.` });
    }
    if (d !== undefined) request.durationSeconds = d;
    const influence = clamp(cfg.promptInfluence, 0, 1);
    if (influence !== undefined) request.promptInfluence = influence;
  }
  if (audio.task === 'sts') {
    const slot = cfg.audioSlot;
    const value = slot ? ctx.inputValues[slot.fieldKey] : undefined;
    if (!value || value.kind !== 'audio') throw new Error(`${name} needs an audio recording to convert.`);
    request.audio = { bytes: value.bytes, url: value.url, mimeType: value.mimeType };
  }
  return { request, warnings };
}

// ─── Top-level compiler ─────────────────────────────────────────────

function isImagen(model: string): boolean {
  return model.toLowerCase().startsWith('imagen');
}

/**
 * Compile a single stage into a provider-shaped request. The caller
 * is responsible for actually performing the HTTP call — typically via
 * `packages/providers/src/adapters/*` once those land.
 */
export function compile(ctx: CompileContext): CompileResult {
  const { stage, capabilities } = ctx;
  const warnings: CompileWarning[] = [];
  const tokens = parseTokens(stage.prompt);

  if (capabilities.provider === 'gemini') {
    return capabilities.kind === 'video'
      ? compileGeminiOmni(ctx, warnings)
      : compileGemini(ctx, tokens, warnings);
  }
  if (capabilities.provider === 'kling') {
    return compileKling(ctx, tokens, warnings);
  }
  if (capabilities.provider === 'openai') {
    return compileOpenAI(ctx, tokens, warnings);
  }
  if (capabilities.provider === 'fal') {
    return compileFal(ctx, warnings);
  }
  if (capabilities.provider === 'elevenlabs') {
    return compileElevenLabs(ctx, warnings);
  }
  if (capabilities.provider === 'seedance') {
    // One vendor, two product lines: Seedream (image) is a synchronous
    // `/images/generations` call, Seedance (video) is a submit-and-poll
    // task. They share nothing but the host and key, so they get separate
    // compilers rather than a forest of conditionals in one.
    return capabilities.kind === 'image'
      ? compileSeedream(ctx, tokens, warnings)
      : compileSeedance(ctx, tokens, warnings);
  }
  throw new Error(`No compiler implementation for provider "${capabilities.provider}".`);
}

/**
 * The model id to put on the wire.
 *
 * `stage.model` is our internal key, frozen into template snapshots and
 * job rows; it is deliberately never renamed. When the provider's own id
 * for that model changes (a preview alias reaching GA, say), the registry
 * carries `apiModelId` and we send that instead. Falls back to the stage's
 * own value, which is the case for every model whose upstream id matches.
 */
function apiModelFor(stage: GenerationStage, capabilities: ModelCapabilities): string {
  return capabilities.apiModelId ?? stage.model;
}

// ─── Gemini compiler ────────────────────────────────────────────────

function compileGemini(
  ctx: CompileContext,
  tokens: ParsedToken[],
  warnings: CompileWarning[],
): CompileResult {
  const { stage, capabilities } = ctx;

  // Imagen variant: pure text-to-image. Strip image tokens entirely.
  if (isImagen(stage.model) || capabilities.refAddressing === 'none') {
    const prompt = substituteTokens({
      prompt: stage.prompt,
      tokens,
      templateInputs: ctx.templateInputs,
      inputValues: ctx.inputValues,
      references: stage.references,
      previousOutputs: ctx.previousOutputs,
      imageParts: [],
      style: 'none',
      warnings,
    });

    // Surface any refs we dropped wholesale.
    if (stage.references.length > 0) {
      warnings.push({
        code: 'reference_dropped',
        message: `Model "${stage.model}" ignores reference images; ${stage.references.length} dropped.`,
      });
    }

    const request: GeminiCompiledRequest = {
      provider: 'gemini',
      variant: 'generateImages',
      model: apiModelFor(stage, capabilities),
      prompt,
      contents: [],
      imageConfig: extractAspect(stage, capabilities),
      numberOfOutputs: extractNumberOfOutputs(stage, capabilities),
      responseModalities: ['IMAGE'],
      imageParts: [],
    };
    return { request, warnings };
  }

  // Multimodal Gemini (Nano Banana family).
  const imageParts = buildImagePartsForGemini(ctx, warnings);
  const prompt = substituteTokens({
    prompt: stage.prompt,
    tokens,
    templateInputs: ctx.templateInputs,
    inputValues: ctx.inputValues,
    references: stage.references,
    previousOutputs: ctx.previousOutputs,
    imageParts,
    style: 'ordinal',
    warnings,
  });

  const contents: GeminiContentPart[] = [];
  for (const part of imageParts) {
    contents.push({ text: geminiPreamble(part) });
    // Inline data is only emitted if the executor has the bytes; the
    // adapter is responsible for fetching from R2 when only `r2Key` is
    // present and then patching `inlineData.data` into the part.
    if (part.bytes) {
      contents.push({
        inlineData: { mimeType: part.mimeType, data: bytesToBase64(part.bytes) },
      });
    } else {
      contents.push({
        inlineData: { mimeType: part.mimeType, data: '' },
      });
    }
  }
  contents.push({ text: prompt });

  // Warn about refs / inputs that were never referenced. The check is
  // intentionally lenient: an admin might include a reference purely
  // for style transfer without naming it in the prompt — that's valid.
  // We only warn when there's clearly no way the image could matter
  // (i.e. the prompt contains no image tokens at all).
  const tokenKinds = new Set(tokens.map((t) => t.kind));
  if (!tokenKinds.has('ref') && !tokenKinds.has('input') && !tokenKinds.has('stage-output') && !tokenKinds.has('previous') && imageParts.length > 0) {
    warnings.push({
      code: 'unused_reference',
      message: `Prompt does not address any of the ${imageParts.length} attached images.`,
    });
  }

  const request: GeminiCompiledRequest = {
    provider: 'gemini',
    variant: 'generateContent',
    model: apiModelFor(stage, capabilities),
    prompt,
    contents,
    imageConfig: extractAspect(stage, capabilities),
    numberOfOutputs: extractNumberOfOutputs(stage, capabilities),
    responseModalities: ['IMAGE'],
    imageParts,
  };
  return { request, warnings };
}

// ─── Kling compiler ─────────────────────────────────────────────────

function compileKling(
  ctx: CompileContext,
  tokens: ParsedToken[],
  warnings: CompileWarning[],
): CompileResult {
  const { stage, capabilities } = ctx;
  // Endpoint family is a capability fact, not a naming convention: the
  // old `model.includes('omni')` test sent Kling O1 to
  // `/image-to-video/kling-o1` (which does not exist) and threw its
  // reference images away on the way.
  const isOmni = capabilities.klingEndpoint === 'omni';

  // ── Frames ────────────────────────────────────────────────────
  //
  // Preferred: explicit `config.frameSlots`, the same binding shape
  // Seedance uses — the admin names which input fills the first frame
  // and which fills the last.
  //
  // Fallback: positional. Stage outputs first, then user image inputs,
  // in declaration order; the first becomes the start frame and the
  // second the end frame. Every Kling template authored before slots
  // existed relies on this, so it stays — but it is a guess, and it
  // guesses wrong the moment the admin wants the SECOND user input as
  // the start frame.
  const explicitFrames = (stage.config as { frameSlots?: FrameSlots }).frameSlots;
  const hasExplicitFrames = Boolean(explicitFrames?.firstFrame || explicitFrames?.lastFrame);
  // Create flow: user inputs that are REFERENCES (`refer_image`), named
  // explicitly so they are never mistaken for a positional start/end
  // frame. Presence of the list, even empty, opts out of the positional
  // guess entirely — the create stage always states its bindings.
  const cfgReferenceInputs = (stage.config as { referenceInputs?: unknown }).referenceInputs;
  const referenceInputs = Array.isArray(cfgReferenceInputs)
    ? cfgReferenceInputs.filter((k): k is string => typeof k === 'string')
    : undefined;
  const positional = !hasExplicitFrames && referenceInputs === undefined;

  const subjects: ImagePart[] = [];
  let subjectIndex = 0;

  for (const so of positional ? ctx.previousOutputs : []) {
    if (so.kind !== 'image') continue;
    if (subjects.length >= capabilities.maxSubjects) break;
    subjectIndex += 1;
    subjects.push({
      index: subjectIndex,
      role: 'stage-output',
      roleTag: 'STAGE_OUTPUT',
      displayLabel: `Stage ${so.stageIndex} output`,
      mimeType: so.mimeType,
      bytes: so.bytes,
      r2Key: so.r2Key,
      url: so.url,
    });
  }
  for (const field of positional ? ctx.templateInputs : []) {
    const v = ctx.inputValues[field.fieldKey];
    if (!v || v.kind !== 'image') continue;
    if (subjects.length >= capabilities.maxSubjects) {
      warnings.push({
        code: 'config_clamped',
        message: `Kling ${stage.model} accepts ${capabilities.maxSubjects} subject image(s); "${field.fieldKey}" dropped.`,
      });
      break;
    }
    subjectIndex += 1;
    subjects.push({
      index: subjectIndex,
      role: 'subject',
      roleTag: 'USER_INPUT',
      displayLabel: field.label || field.fieldKey,
      mimeType: v.mimeType,
      bytes: v.bytes,
      r2Key: v.r2Key,
      url: v.url,
    });
  }

  if (hasExplicitFrames) {
    if (explicitFrames!.firstFrame) {
      const part = resolveFrameSlot(
        explicitFrames!.firstFrame,
        ctx,
        subjects.length + 1,
        'image',
        warnings,
        'Kling',
      );
      if (part) subjects.push(part);
    }
    if (explicitFrames!.lastFrame) {
      if (!capabilities.acceptsStartEndImage) {
        warnings.push({
          code: 'config_clamped',
          message: `${stage.model} does not accept a last frame; the lastFrame slot was dropped.`,
        });
      } else {
        const part = resolveFrameSlot(
          explicitFrames!.lastFrame,
          ctx,
          subjects.length + 1,
          'image',
          warnings,
          'Kling',
        );
        // A last frame with no first frame is rejected by every Kling
        // endpoint ("last-frame-only video generation is not
        // supported"), so hold the slot rather than shifting it up.
        if (part && subjects.length === 0) {
          warnings.push({
            code: 'config_clamped',
            message: `${stage.model} cannot generate from a last frame alone; bind a first frame too.`,
          });
        } else if (part) {
          subjects.push(part);
        }
      }
    }
  }

  // ── Elements ──────────────────────────────────────────────────
  //
  // Library entities, not uploads: the stage stores the id Kling issued
  // and the name the prompt addresses (`@Zhang`). Validated here rather
  // than at the adapter because the caps that bound them — the count,
  // and the mutual exclusion with an end frame — are model facts.
  const configuredElements =
    (stage.config as { elements?: KlingElementRef[] }).elements ?? [];
  const maxElements = capabilities.maxElements ?? 0;
  let elements: KlingElementRef[] = [];
  if (configuredElements.length > 0) {
    if (maxElements === 0) {
      warnings.push({
        code: 'reference_dropped',
        message: `${stage.model} does not accept Kling Elements; ${configuredElements.length} dropped.`,
      });
    } else if (capabilities.elementsExcludeEndFrame && subjects.length > 1) {
      // Omni / O1: "Using first+last frames: Elements are not
      // supported." Dropping the elements rather than the end frame is
      // the conservative read — the frames are the stronger statement
      // of intent, and an element silently missing from a shot is more
      // recoverable than a shot that ends somewhere unasked for.
      warnings.push({
        code: 'config_clamped',
        message: `${stage.model} cannot combine Elements with a first+last frame pair; ${configuredElements.length} element(s) dropped. Remove the last frame to use them.`,
      });
    } else {
      elements = configuredElements.filter((e) => e.elementId && e.name);
      if (elements.length < configuredElements.length) {
        warnings.push({
          code: 'reference_dropped',
          message: `${configuredElements.length - elements.length} element(s) skipped — missing an id or a name.`,
        });
      }
      if (elements.length > maxElements) {
        warnings.push({
          code: 'config_clamped',
          message: `${stage.model} accepts at most ${maxElements} Element(s); ${elements.length - maxElements} dropped.`,
        });
        elements = elements.slice(0, maxElements);
      }
    }
  }

  // References. Empty array for v2 (which doesn't accept them) plus a
  // warning if the admin attached any. Two sources: admin references on
  // the template stage, and the create flow's explicit `referenceInputs`
  // (user uploads bound by field key).
  const refs: ImagePart[] = [];
  const referenceVideos: ImagePart[] = [];
  const referenceCount = stage.references.length + (referenceInputs?.length ?? 0);
  if (!isOmni && referenceCount > 0) {
    warnings.push({
      code: 'reference_dropped',
      message: `Kling ${stage.model} does not accept reference images; ${referenceCount} dropped. Use Kling 3 Omni or Kling O1 for multi-reference flows.`,
    });
  }
  if (isOmni && capabilities.endFrameExcludesReferences && subjects.length > 1 && referenceCount > 0) {
    // O1: "When using both the first and last frames, no additional
    // reference images can be added." The frames are the stronger
    // statement of intent, so they win and the references go, loudly.
    warnings.push({
      code: 'config_clamped',
      message: `${stage.model} cannot combine reference images with a first+last frame pair; ${referenceCount} reference(s) dropped. Remove the last frame to use them.`,
    });
  } else if (isOmni) {
    // The one reference clip the omni endpoints take (`feature_video`).
    // Bound first so the image budget below already knows whether it
    // shrinks (7 → 4 with a video).
    const videoInputs = (referenceInputs ?? []).filter((k) => ctx.inputValues[k]?.kind === 'video');
    const videoBudget = capabilities.referenceVideo?.max ?? 0;
    if (videoInputs.length > videoBudget) {
      warnings.push({
        code: 'config_clamped',
        message:
          videoBudget === 0
            ? `${stage.model} does not accept a reference video; ${videoInputs.length} dropped.`
            : `${stage.model} accepts ${videoBudget === 1 ? 'one video' : `${videoBudget} videos`}; ${videoInputs.length - videoBudget} dropped.`,
      });
    }
    for (const fieldKey of videoInputs.slice(0, videoBudget)) {
      const v = ctx.inputValues[fieldKey];
      if (v?.kind !== 'video') continue;
      const field = ctx.templateInputs.find((f) => f.fieldKey === fieldKey);
      referenceVideos.push({
        // Per-kind position, matching the `@video_N` the prompt uses.
        index: referenceVideos.length + 1,
        role: 'reference',
        roleTag: 'USER_INPUT',
        displayLabel: field?.label || fieldKey,
        mimeType: v.mimeType,
        bytes: v.bytes,
        r2Key: v.r2Key,
        url: v.url,
      });
    }
    const maxRefs =
      referenceVideos.length > 0 && capabilities.maxReferencesWithVideo !== undefined
        ? Math.min(capabilities.maxReferences, capabilities.maxReferencesWithVideo)
        : capabilities.maxReferences;

    let refIndex = subjects.length;
    for (const fieldKey of referenceInputs ?? []) {
      const v = ctx.inputValues[fieldKey];
      if (v?.kind === 'video') continue; // bound above
      if (refs.length >= maxRefs) {
        warnings.push({
          code: 'config_clamped',
          message: referenceVideos.length > 0
            ? `${stage.model} accepts at most ${maxRefs} reference images alongside a video; "${fieldKey}" dropped.`
            : `${stage.model} accepts at most ${maxRefs} references; "${fieldKey}" dropped.`,
        });
        break;
      }
      if (!v || v.kind !== 'image') {
        warnings.push({
          code: 'unknown_variable',
          message: `Kling reference bound to user input "${fieldKey}" — no image provided.`,
          token: fieldKey,
        });
        continue;
      }
      refIndex += 1;
      const field = ctx.templateInputs.find((f) => f.fieldKey === fieldKey);
      refs.push({
        index: refIndex,
        role: 'reference',
        roleTag: 'USER_INPUT',
        displayLabel: field?.label || fieldKey,
        mimeType: v.mimeType,
        bytes: v.bytes,
        r2Key: v.r2Key,
        url: v.url,
      });
    }
    for (const ref of stage.references) {
      if (refs.length >= maxRefs) {
        warnings.push({
          code: 'config_clamped',
          message: `Kling Omni accepts at most ${maxRefs} references; "${ref.key}" dropped.`,
        });
        break;
      }
      if (!ref.r2Key && !ref.base64) {
        warnings.push({
          code: 'reference_dropped',
          message: `Reference "${ref.key}" has no r2Key or base64; skipped.`,
        });
        continue;
      }
      refIndex += 1;
      refs.push({
        index: refIndex,
        role: 'reference',
        roleTag: ref.role.toUpperCase(),
        displayLabel: ref.label ?? '',
        mimeType: ref.mimeType ?? 'image/png',
        bytes: ref.base64 ? base64ToBytes(ref.base64) : undefined,
        r2Key: ref.r2Key,
      });
    }
  }

  const imageParts: ImagePart[] = [...subjects, ...refs];

  const prompt = substituteTokens({
    prompt: stage.prompt,
    tokens,
    templateInputs: ctx.templateInputs,
    inputValues: ctx.inputValues,
    references: stage.references,
    previousOutputs: ctx.previousOutputs,
    imageParts,
    // The capability is the source of truth — O1 declares `at` and was
    // getting ordinal prose because this branch tested the name instead.
    style: capabilities.refAddressing === 'at' ? 'at' : 'ordinal',
    warnings,
  });

  // Only emit `aspectRatio` when the model actually honors it. A
  // single-value capability list (e.g. v2-master locked to its input
  // aspect) means "don't send the field at all"; if the admin somehow
  // configured a different one, surface a warning so they know it
  // would have been ignored.
  const cfgAspect =
    typeof stage.config.aspectRatio === 'string' ? stage.config.aspectRatio : undefined;
  // Narrow on the sizing mode before reading `.values` — the pixels
  // arm carries `presets` instead. Today every Kling capability is
  // aspect-mode, but the type-guard keeps us honest when GPT Image 2
  // (pixels mode) lands.
  const aspectSizing = capabilities.sizing.mode === 'aspect' ? capabilities.sizing : undefined;
  const supportsAspect = aspectSizing !== undefined && aspectSizing.values.length > 1;
  let aspectFromConfig: string | undefined;
  if (supportsAspect && aspectSizing) {
    if (cfgAspect && !aspectSizing.values.includes(cfgAspect)) {
      warnings.push({
        code: 'config_clamped',
        message: `Aspect ratio "${cfgAspect}" is not supported by ${stage.model}; falling back to the model default. Allowed: ${aspectSizing.values.join(', ')}.`,
      });
      aspectFromConfig = undefined;
    } else {
      aspectFromConfig = cfgAspect;
    }
  } else if (cfgAspect) {
    warnings.push({
      code: 'config_clamped',
      message: `${stage.model} does not honor aspect_ratio; the field will be omitted from the request.`,
    });
  }
  let duration =
    typeof stage.config.duration === 'number'
      ? stage.config.duration
      : capabilities.duration?.default;
  // Kling O1: a bare first frame (no last frame, no references, no
  // elements) collapses the legal durations to 5s/10s. The create flow
  // rejects this at submit; for template stages, clamp DOWN with a
  // warning — the duration is the billed unit, so serving longer than
  // charged is not ours to give, and the provider would hard-reject the
  // unclamped value after the debit anyway.
  const bare = capabilities.bareStartFrameDurations;
  if (
    bare &&
    typeof duration === 'number' &&
    !bare.includes(duration) &&
    subjects.length === 1 &&
    refs.length === 0 &&
    referenceVideos.length === 0 &&
    configuredElements.length === 0
  ) {
    const clamped = [...bare].reverse().find((d) => d <= duration!) ?? bare[0]!;
    warnings.push({
      code: 'config_clamped',
      message: `${stage.model} only supports ${bare.join('s/')}s clips with a bare start frame; duration ${duration}s was clamped to ${clamped}s.`,
    });
    duration = clamped;
  }
  const cfgScale =
    typeof stage.config.cfgScale === 'number' ? stage.config.cfgScale : undefined;
  const mode = typeof stage.config.mode === 'string'
    ? (stage.config.mode as 'standard' | 'pro' | 'std' | '4k' | '480p')
    : undefined;
  // Gated on the capability flag: API 2.0 models have no
  // `negative_prompt` field (their adapter never sent it — the value
  // was silently dropped on the wire for every current Kling model), so
  // a configured one gets a loud warning instead of a quiet no-op.
  const cfgNegative =
    typeof stage.config.negativePrompt === 'string' && stage.config.negativePrompt.length > 0
      ? stage.config.negativePrompt
      : undefined;
  let negativePrompt: string | undefined;
  if (capabilities.negativePrompt) {
    negativePrompt = cfgNegative;
  } else if (cfgNegative) {
    warnings.push({
      code: 'config_clamped',
      message: `${stage.model} does not support a negative prompt; the field will be omitted from the request.`,
    });
  }
  // Native audio (`sound: on|off` on the omni endpoint). Only emitted
  // for sound-capable models; a truthy config on a non-capable model
  // gets a soft warning instead of a silently-ignored wire field.
  const cfgSound = stage.config.sound === true || stage.config.sound === 'on';
  let soundEnabled: boolean | undefined;
  if (capabilities.audioAlwaysOn) {
    // Kling 4.0: every clip has sound; there is no setting to send.
  } else if (capabilities.supportsSound) {
    soundEnabled = cfgSound ? true : undefined;
  } else if (cfgSound) {
    warnings.push({
      code: 'config_clamped',
      message: `${stage.model} does not support native audio; \`sound\` will be omitted from the request.`,
    });
  }

  // Endpoint variant: Omni has its own route; on the classic endpoints a
  // prompt-only run goes to text2video — but ONLY for models that can do
  // t2v (the v3 family, discriminated by having quality `modes`). The
  // i2v-only v2 family keeps image2video so a missing subject still
  // surfaces the adapter's clear "requires a subject image" error
  // instead of a confusing provider 4xx.
  const supportsTextToVideo = !isOmni && capabilities.modes !== undefined;

  // Native audio is gated behind a minimum tier on some models (Kling
  // 2.6: 1080p only). The tier is what the user was BILLED for, so it is
  // not ours to upgrade — quietly serving 1080p when they paid for 720p
  // loses the difference on every job. Drop the audio and say why.
  // A stage with no explicit tier runs at the model's default one, so the
  // tier rules below must read that default: template stages never set
  // `mode`, and eight 2.6 template runs went out with an end frame at
  // 720p — "model/resolution(kling-v2-6/720p) is not supported with last
  // frame" — after the debit.
  const effectiveMode = mode ?? capabilities.modes?.default;
  let audioEnabled = soundEnabled;
  const audioTier = capabilities.nativeAudioRequiresTier;
  if (audioEnabled && audioTier && effectiveMode && effectiveMode !== audioTier) {
    const label = capabilities.modes?.labels?.[audioTier] ?? audioTier;
    warnings.push({
      code: 'config_clamped',
      message: `${stage.model} only generates native audio at the ${label} tier; this stage is billed at "${effectiveMode}", so audio was turned off. Select ${label} to keep the sound.`,
    });
    audioEnabled = undefined;
  }

  // Same rule, same reasoning, for the end frame: Kling 2.6 and 2.5
  // Turbo both generate first+last-frame video at 1080p only. Dropping
  // the end frame keeps the user on the tier they paid for; upgrading
  // the resolution would hand them output we did not charge for.
  let endFrame = capabilities.acceptsStartEndImage ? subjects[1] : undefined;
  const endTier = capabilities.endFrameRequiresTier;
  if (endFrame && endTier && effectiveMode && effectiveMode !== endTier) {
    const label = capabilities.modes?.labels?.[endTier] ?? endTier;
    warnings.push({
      code: 'config_clamped',
      message: `${stage.model} only supports a first+last frame pair at the ${label} tier; this stage is billed at "${effectiveMode}", so the end frame was dropped. Select ${label} to keep it.`,
    });
    endFrame = undefined;
  }

  // ── Multi-shot ─────────────────────────────────────────────────
  //
  // `config.shots` is a storyboard: `[{ seconds, text }]`. On models
  // that support it the prompt becomes Kling's documented grammar —
  // `shot 1, 5, <text>; shot 2, 5, <text>;` — with the constraints the
  // docs state (1–6 shots, each ≥1s and ≤512 chars, durations summing to
  // the clip length) enforced here rather than discovered as a provider
  // 400 after the debit. Off-model, the shot texts are joined into one
  // plain prompt with a warning, so a template copied across models
  // still generates something rather than nothing.
  const cfgShots = (stage.config as { shots?: unknown }).shots;
  const shotsIn = Array.isArray(cfgShots)
    ? cfgShots
        .map((raw) => {
          const r = raw as { seconds?: unknown; text?: unknown };
          return {
            seconds: typeof r.seconds === 'number' ? Math.max(1, Math.round(r.seconds)) : 0,
            text: typeof r.text === 'string' ? r.text.trim() : '',
          };
        })
        .filter((s) => s.text.length > 0)
    : [];
  let finalPrompt = prompt;
  let multiShot: boolean | undefined = capabilities.multiShot?.toggleable ? false : undefined;
  if (shotsIn.length > 1) {
    const ms = capabilities.multiShot;
    if (!ms) {
      warnings.push({
        code: 'config_clamped',
        message: `${stage.model} does not support multi-shot prompts; the ${shotsIn.length} shots were joined into one prompt.`,
      });
      finalPrompt = [prompt, ...shotsIn.map((s) => s.text)].filter(Boolean).join(' ');
    } else {
      let shots = shotsIn;
      if (shots.length > ms.maxShots) {
        warnings.push({
          code: 'config_clamped',
          message: `${stage.model} supports at most ${ms.maxShots} shots; ${shots.length - ms.maxShots} dropped.`,
        });
        shots = shots.slice(0, ms.maxShots);
      }
      shots = shots.map((s) => {
        if (s.text.length > ms.maxCharsPerShot) {
          warnings.push({
            code: 'config_clamped',
            message: `A shot prompt exceeded ${ms.maxCharsPerShot} characters and was truncated.`,
          });
        }
        return {
          seconds: Math.max(ms.minShotSeconds, s.seconds || ms.minShotSeconds),
          text: s.text.slice(0, ms.maxCharsPerShot),
        };
      });
      // The shot durations must sum to the clip length. Rebalance rather
      // than reject: keep the user's proportions, fix the total.
      if (typeof duration === 'number') {
        const total = shots.reduce((acc, s) => acc + s.seconds, 0);
        if (total !== duration) {
          const scaled = shots.map((s) => Math.max(ms.minShotSeconds, Math.floor((s.seconds / total) * duration)));
          let remainder = duration - scaled.reduce((a, b) => a + b, 0);
          for (let i = 0; remainder !== 0 && i < scaled.length * 4; i++) {
            const idx = i % scaled.length;
            if (remainder > 0) {
              scaled[idx]! += 1;
              remainder -= 1;
            } else if (scaled[idx]! > ms.minShotSeconds) {
              scaled[idx]! -= 1;
              remainder += 1;
            }
          }
          warnings.push({
            code: 'config_clamped',
            message: `Shot durations summed to ${total}s but the clip is ${duration}s; rebalanced to ${scaled.join('/')}s.`,
          });
          shots = shots.map((s, i) => ({ ...s, seconds: scaled[i]! }));
        }
      }
      finalPrompt = shots.map((s, i) => `shot ${i + 1}, ${s.seconds}, ${s.text}`).join('; ') + ';';
      if (ms.toggleable) multiShot = true;
    }
  }

  // ── Reference video constraints ────────────────────────────────
  //
  // Quoted from the 3.0 Omni page for `feature_video`: "Native audio
  // generation is not supported and the audio parameter can only be
  // off", and multi-shot "can only be true" (the docs' own example sends
  // `multi_shot: true`). Both are hard rejects upstream — after the
  // debit — so the offending setting is dropped here, loudly. O1 has no
  // multi_shot field (`toggleable` undefined), so only the audio rule
  // applies there.
  if (referenceVideos.length > 0) {
    if (audioEnabled && capabilities.referenceVideoMutesAudio) {
      warnings.push({
        code: 'config_clamped',
        message: `${stage.model} cannot generate audio alongside a reference video; audio was turned off.`,
      });
      audioEnabled = undefined;
    }
    if (capabilities.multiShot?.toggleable) multiShot = true;
  }

  const variant: KlingCompiledRequest['variant'] = isOmni
    ? 'omni'
    : !subjects[0] && supportsTextToVideo
      ? 'text2video'
      : 'image2video';

  // `/text-to-video/*` takes a bare `prompt` string and no `contents[]`
  // at all, so it has nowhere to put an Element. Without this the
  // elements would be silently dropped at the adapter and the prompt
  // would keep an `@name` token pointing at nothing.
  if (elements.length > 0 && variant === 'text2video') {
    warnings.push({
      code: 'config_clamped',
      message: `${stage.model} can only use Elements on an image-to-video request; bind a first frame, or the ${elements.length} element(s) are ignored.`,
    });
    elements = [];
  }

  const request: KlingCompiledRequest = {
    provider: 'kling',
    variant,
    api2: capabilities.klingApi2,
    soundOnValue: capabilities.soundOnValue,
    model: apiModelFor(stage, capabilities),
    prompt: finalPrompt,
    negativePrompt,
    aspectRatio: aspectFromConfig,
    duration,
    mode,
    cfgScale,
    soundEnabled: audioEnabled,
    multiShot,
    ...(elements.length > 0 ? { elements } : {}),
    startImage: subjects[0],
    endImage: endFrame,
    referenceImages: refs.length > 0 ? refs : undefined,
    referenceVideo: referenceVideos[0],
    ...(referenceVideos.length > 1 ? { moreReferenceVideos: referenceVideos.slice(1) } : {}),
    ...(capabilities.audioAlwaysOn ? { audioAlwaysOn: true } : {}),
  };
  return { request, warnings };
}

// ─── Helpers ────────────────────────────────────────────────────────

function extractAspect(
  stage: GenerationStage,
  capabilities: ModelCapabilities,
): GeminiCompiledRequest['imageConfig'] {
  if (capabilities.sizing.mode !== 'aspect') return undefined;
  const cfg = stage.config;
  const aspect = typeof cfg.aspectRatio === 'string' ? cfg.aspectRatio : undefined;
  // For Gemini the priced tier IS the resolution, so `mode` wins over a
  // stage-authored `imageSize`: the user was billed for that exact tier
  // and must be served it.
  const tier =
    capabilities.modes && typeof cfg.mode === 'string' && capabilities.modes.values.includes(cfg.mode)
      ? cfg.mode
      : undefined;
  const imageSize = tier ?? (typeof cfg.imageSize === 'string' ? cfg.imageSize : undefined);
  if (!aspect && !imageSize) return undefined;
  return { aspectRatio: aspect, imageSize };
}

function extractNumberOfOutputs(
  stage: GenerationStage,
  capabilities: ModelCapabilities,
): number {
  const raw = stage.config.numberOfOutputs;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(capabilities.outputs.min, Math.min(capabilities.outputs.max, Math.trunc(raw)));
  }
  return capabilities.outputs.default;
}

// ─── OpenAI compiler (GPT Image 2) ──────────────────────────────────

/**
 * Resolve a pixel-mode `size` string.
 *
 * Every other provider in the roster is aspect-ratio based, so nothing
 * existed for this arm — `extractAspect()` returns undefined for pixels
 * mode, which is why an unresolved size would previously have sailed
 * past validation unchallenged.
 *
 * Accepts, in order of preference:
 *   1. an explicit `WIDTHxHEIGHT` that satisfies every documented
 *      constraint (each edge divisible by 16, total pixels in range,
 *      aspect between 1:3 and 3:1, longest edge ≤ maxEdge);
 *   2. an aspect-ratio string mapped onto the closest preset, so a
 *      template authored against ratio-based models still works;
 *   3. the model's first preset.
 */
/**
 * Largest valid `WIDTHxHEIGHT` for a target ratio, or null when the
 * ratio cannot be expressed at all.
 *
 * Both edges must land on the provider's multiple, stay inside the edge
 * cap, and keep total pixels within range. We walk candidate heights and
 * keep the one with the smallest ratio error, breaking ties toward a
 * target area chosen to match the model's own presets — so output size
 * stays consistent whichever shape is picked.
 */
/**
 * The constraint set a `WIDTHxHEIGHT` must satisfy. Both OpenAI's
 * pixel-mode sizing and Seedream's `pixelSizing` reduce to this shape, so
 * one solver serves both.
 */
interface PixelBounds {
  divisibleBy: number;
  maxEdge: number;
  minPixels: number;
  maxPixels: number;
  minRatio: number;
  maxRatio: number;
  targetPixels: number;
}

function solvePixelSize(ratio: number, bounds: PixelBounds): string | null {
  // Outside the provider's ratio window no pixel count can help.
  if (ratio > bounds.maxRatio || ratio < bounds.minRatio) return null;
  const { divisibleBy: step, maxEdge, minPixels, maxPixels, targetPixels } = bounds;

  let best: { size: string; err: number; areaGap: number } | null = null;
  for (let h = step; h <= maxEdge; h += step) {
    const w = Math.round((ratio * h) / step) * step;
    if (w < step || w > maxEdge) continue;
    const pixels = w * h;
    if (pixels < minPixels || pixels > maxPixels) continue;
    const err = Math.abs(w / h - ratio) / ratio;
    const areaGap = Math.abs(pixels - targetPixels);
    if (!best || err < best.err - 1e-9 || (Math.abs(err - best.err) < 1e-9 && areaGap < best.areaGap)) {
      best = { size: `${w}x${h}`, err, areaGap };
    }
  }
  return best?.size ?? null;
}

/** OpenAI's pixel-mode sizing, expressed as `PixelBounds`. */
function boundsFromPixelSizing(
  sizing: Extract<ModelCapabilities['sizing'], { mode: 'pixels' }>,
): PixelBounds {
  return {
    divisibleBy: sizing.divisibleBy,
    maxEdge: sizing.maxEdge,
    minPixels: sizing.minPixels,
    maxPixels: sizing.maxPixels,
    // OpenAI rejects anything beyond 1:3–3:1 regardless of pixel count.
    minRatio: 1 / 3,
    maxRatio: 3,
    targetPixels: 1_600_000,
  };
}

/** Seedream's `pixelSizing` block, expressed as `PixelBounds`. */
function boundsFromSeedream(
  px: NonNullable<ModelCapabilities['pixelSizing']>,
  mode?: string,
): PixelBounds {
  return {
    divisibleBy: px.divisibleBy,
    // Seedream constrains the pixel PRODUCT, not either edge; the widest
    // legal shape at the pixel ceiling bounds the search on its own.
    maxEdge: Math.ceil(Math.sqrt(px.maxPixels * px.maxRatio)),
    minPixels: px.minPixels,
    maxPixels: px.maxPixels,
    minRatio: px.minRatio,
    maxRatio: px.maxRatio,
    targetPixels: (mode ? px.targetPixelsByMode?.[mode] : undefined) ?? px.targetPixels,
  };
}

/**
 * The exact `WIDTHxHEIGHT` the compiler will send for an aspect-ratio
 * choice on a pixel-mode model, or null when the model isn't pixel-sized
 * or the ratio can't be expressed within its constraints. Lets UIs label
 * a ratio preset with the real output dimensions instead of guessing.
 */
export function pixelSizeForAspect(
  capabilities: ModelCapabilities,
  aspect: string,
): string | null {
  if (capabilities.sizing.mode !== 'pixels') return null;
  const [aw, ah] = aspect.split(':').map(Number);
  if (!aw || !ah) return null;
  return solvePixelSize(aw / ah, boundsFromPixelSizing(capabilities.sizing));
}

function resolvePixelSize(
  stage: GenerationStage,
  capabilities: ModelCapabilities,
  warnings: CompileWarning[],
): string {
  const sizing = capabilities.sizing;
  if (sizing.mode !== 'pixels') return '1024x1024';
  const fallback = sizing.presets[0] ?? '1024x1024';
  const cfg = stage.config;

  const raw = typeof cfg.imageSize === 'string' ? cfg.imageSize : undefined;
  if (raw) {
    const m = /^(\d+)x(\d+)$/i.exec(raw.trim());
    if (m) {
      const w = Number(m[1]);
      const h = Number(m[2]);
      const pixels = w * h;
      const ratio = w / h;
      const ok =
        w % sizing.divisibleBy === 0 &&
        h % sizing.divisibleBy === 0 &&
        Math.max(w, h) <= sizing.maxEdge &&
        pixels >= sizing.minPixels &&
        pixels <= sizing.maxPixels &&
        ratio <= 3 &&
        ratio >= 1 / 3;
      if (ok) return `${w}x${h}`;
      warnings.push({
        code: 'config_clamped',
        message: `Size "${raw}" violates the model's pixel constraints; using "${fallback}".`,
      });
      return fallback;
    }
    // Not WxH — fall through and try to read it as an aspect ratio.
  }

  const aspect = typeof cfg.aspectRatio === 'string' ? cfg.aspectRatio : raw;
  if (aspect && aspect !== 'Auto' && aspect !== 'adaptive') {
    const parts = aspect.split(':').map(Number);
    const [aw, ah] = parts;
    if (aw && ah) {
      // Solve the ratio into exact dimensions rather than snapping to the
      // nearest preset. With only three presets (1:1, 3:2, 2:3), a 16:9
      // request used to come back as 3:2 — visibly the wrong shape, with
      // nothing to tell the user it had been substituted.
      const solved = solvePixelSize(aw / ah, boundsFromPixelSizing(sizing));
      if (solved) return solved;
      warnings.push({
        code: 'config_clamped',
        message: `Aspect ratio "${aspect}" cannot be expressed within ${stage.model}'s pixel limits; using "${fallback}".`,
      });
      return fallback;
    }
  }

  return fallback;
}

function compileOpenAI(
  ctx: CompileContext,
  tokens: ParsedToken[],
  warnings: CompileWarning[],
): CompileResult {
  const { stage, capabilities } = ctx;
  const cfg = stage.config;

  const imageParts = buildImagePartsForGemini(ctx, warnings);

  const prompt = substituteTokens({
    prompt: stage.prompt,
    tokens,
    templateInputs: ctx.templateInputs,
    inputValues: ctx.inputValues,
    references: stage.references,
    previousOutputs: ctx.previousOutputs,
    imageParts,
    style: 'ordinal',
    warnings,
  });

  // Validate the quality tier against what the model actually offers
  // rather than trusting the stage config — an unknown value is a 400.
  const allowed = capabilities.quality?.values ?? ['low', 'medium', 'high'];
  const fallbackQuality = (capabilities.quality?.default ?? 'medium') as 'low' | 'medium' | 'high';
  // `mode` is the billed tier and takes precedence over a stage-authored
  // `quality` for the same reason as Gemini's resolution above.
  const requested =
    (typeof cfg.mode === 'string' ? cfg.mode : undefined) ??
    (typeof cfg.quality === 'string' ? cfg.quality : undefined);
  let quality = fallbackQuality;
  if (requested) {
    if (allowed.includes(requested)) {
      quality = requested as 'low' | 'medium' | 'high';
    } else {
      warnings.push({
        code: 'config_clamped',
        message: `Quality "${requested}" is not supported; using "${fallbackQuality}".`,
      });
    }
  }

  const request: GptImageCompiledRequest = {
    provider: 'openai',
    // Reference images switch the call from /images/generations to
    // /images/edits, which is multipart rather than JSON.
    variant: imageParts.length > 0 ? 'image-edit' : 'image-generate',
    model: apiModelFor(stage, capabilities),
    prompt,
    size: resolvePixelSize(stage, capabilities, warnings),
    quality,
    numberOfOutputs: extractNumberOfOutputs(stage, capabilities),
    imageParts,
  };

  return { request, warnings };
}

// ─── Seedream compiler (BytePlus ModelArk, image line) ──────────────

/**
 * Compile a Seedream image request.
 *
 * Two things make this unlike every other image compiler we have:
 *
 * 1. **There is no aspect-ratio parameter.** Seedream infers shape from
 *    the prompt text and reports what it actually made in `data[].size`
 *    (asking for `1K` returned 1152x864 in testing). So a chosen ratio has
 *    to be *written into the prompt* — that is the only lever available.
 *
 * 2. **There is no `n`.** Multi-image comes from
 *    `sequential_image_generation: 'auto'` plus a `max_images` cap, and the
 *    model decides how many the prompt implies. Inputs + outputs ≤ 15.
 */
function compileSeedream(
  ctx: CompileContext,
  tokens: ParsedToken[],
  warnings: CompileWarning[],
): CompileResult {
  const { stage, capabilities } = ctx;
  const cfg = stage.config;

  // Same ordering rule as Gemini (stage outputs → user inputs → admin
  // refs); the helper is provider-agnostic despite its name.
  const images = buildImagePartsForGemini(ctx, warnings);

  let prompt = substituteTokens({
    prompt: stage.prompt,
    tokens,
    templateInputs: ctx.templateInputs,
    inputValues: ctx.inputValues,
    references: stage.references,
    previousOutputs: ctx.previousOutputs,
    imageParts: images,
    style: 'ordinal',
    warnings,
  });

  // Resolution / shape.
  //
  // `size` is overloaded: it takes EITHER a resolution keyword (1K/2K/4K —
  // the model then picks a shape, guided only by prose in the prompt) OR
  // an exact `WIDTHxHEIGHT`. There is no `aspect_ratio` field, so the
  // pixel form is the only way to actually honour a ratio the user chose.
  // Describing the ratio in the prompt — what this did before — is a
  // suggestion the model frequently ignores, so a request for 16:9 could
  // come back square.
  //
  // Each model's pixel window differs sharply (4.5 and 5.0-lite floor at
  // ~3.69 MP, where a plausible-looking 1024x1024 is a hard error), which
  // is why the bounds are declared per-model in the registry. Price is
  // flat per image on every model we ship, so solving to ~2048² costs
  // exactly what the 1K keyword did.
  const resolutions = capabilities.sizing.mode === 'aspect' ? capabilities.sizing.resolutions : undefined;
  const requested = typeof cfg.imageSize === 'string' ? cfg.imageSize : undefined;
  let ratio = typeof cfg.aspectRatio === 'string' ? cfg.aspectRatio : undefined;

  // The billed tier, where this model prices by size (5.5).
  const tierTargets = capabilities.pixelSizing?.targetPixelsByMode;
  const cfgMode = typeof cfg.mode === 'string' ? cfg.mode : undefined;
  const tier = tierTargets ? (cfgMode && cfgMode in tierTargets ? cfgMode : capabilities.modes?.default) : undefined;
  // A tier with no keyword of its own (5.5's 4K) exists only as an exact
  // size, so "Auto" needs a shape: the first attached image's, else square.
  if (tier && !resolutions?.includes(tier) && (!ratio || ratio === 'adaptive')) {
    const first = images[0]?.bytes ? probeImageDimensions(images[0].bytes) : null;
    ratio = first ? `${first.width}:${first.height}` : '1:1';
  }

  // The keyword used when nothing else pins the size: the model's declared
  // default, else its first listed resolution. "First listed" alone is the
  // SMALLEST keyword (1K on 4.0 and 5.0 Pro), which is what "Auto" used to
  // serve — for the full per-image price.
  const declaredDefault =
    capabilities.sizing.mode === 'aspect' ? capabilities.sizing.defaultResolution : undefined;
  const defaultResolution =
    declaredDefault && resolutions?.includes(declaredDefault) ? declaredDefault : resolutions?.[0];

  let size = requested;
  if (size && resolutions && !resolutions.includes(size)) {
    warnings.push({
      code: 'config_clamped',
      message: `Model "${stage.model}" does not support resolution "${size}"; using "${defaultResolution}".`,
    });
    size = defaultResolution;
  }

  // A concrete ratio beats a keyword: the keyword leaves shape to chance,
  // and shape is what the user actually picked. 'adaptive' means "match
  // the input", which is the keyword path.
  let solvedFromRatio = false;
  if (ratio && ratio !== 'adaptive' && capabilities.pixelSizing) {
    const [aw, ah] = ratio.split(':').map(Number);
    if (aw && ah) {
      const solved = solvePixelSize(aw / ah, boundsFromSeedream(capabilities.pixelSizing, tier));
      if (solved) {
        size = solved;
        solvedFromRatio = true;
      } else {
        warnings.push({
          code: 'config_clamped',
          message: `Aspect ratio "${ratio}" cannot be expressed within ${stage.model}'s pixel limits; falling back to a resolution keyword.`,
        });
      }
    }
  }

  // No tier and no ratio — the create flow's "Auto".
  if (!size) size = defaultResolution;

  // Keyword path only: with no pixel dimensions to pin the shape, the
  // prompt is the sole remaining lever, so keep folding the ratio in.
  if (ratio && ratio !== 'adaptive' && !solvedFromRatio) {
    prompt = `${prompt}\n\nAspect ratio: ${ratio}.`;
  }

  // Deliberately ONE image per call.
  //
  // Seedream has no `n`. Its only batching lever is
  // `sequential_image_generation: 'auto'`, where the MODEL decides how
  // many images the prompt implies — asking for 2 returned 1 in testing
  // because the prompt described a single subject. We debit credits
  // up-front per requested image, so a user paying for N and receiving
  // fewer would be a billing defect. Multiple outputs are produced the
  // same way as every other provider: N independent jobs, each debited
  // and each returning exactly one image.
  const wanted = extractNumberOfOutputs(stage, capabilities);
  if (wanted > 1) {
    warnings.push({
      code: 'config_clamped',
      message: `Seedream cannot guarantee a fixed output count; generating 1 image (requested ${wanted}). Submit ${wanted} jobs instead.`,
    });
  }

  const request: SeedreamCompiledRequest = {
    provider: 'seedance',
    variant: 'image',
    model: apiModelFor(stage, capabilities),
    prompt,
    size,
    // Omitted entirely unless the model accepts the field — 4.x errors on
    // its mere presence, even set to that model's own default.
    ...(capabilities.supportsOutputFormat
      ? { outputFormat: cfg.outputFormat === 'png' ? ('png' as const) : ('jpeg' as const) }
      : {}),
    // API defaults this to true and burns a visible mark into the output.
    watermark: false,
    // Explicitly one image per call where the model knows the field. Pro
    // rejects the field's mere presence (even `disabled`), so it is left
    // out entirely there — sending it failed every Pro job.
    ...(capabilities.supportsSequentialGeneration
      ? { sequentialImageGeneration: 'disabled' as const }
      : {}),
    ...(images.length > 0 ? { images } : {}),
  };

  return { request, warnings };
}

// ─── Seedance compiler ──────────────────────────────────────────────

/**
 * Compile a Seedance 2.0 stage.
 *
 * BytePlus Seedance 2.0 exposes four mutually-exclusive generation
 * modes; the wire shape (`content[]` array roles) is the contract:
 *
 *   • text-only         — no media parts
 *   • first-frame I2V   — one `image_url` with role `first_frame`
 *   • first+last frame  — two `image_url`s, roles `first_frame` +
 *                         `last_frame`
 *   • multimodal ref    — N `image_url`s with role `reference_image`,
 *                         + reference_video + reference_audio
 *
 * BytePlus's own docs explicitly forbid mixing modes in one task. We
 * disambiguate via `stage.config.seedanceMode` (admin-picked), with
 * `inferLegacyMode()` as the fallback for templates written before the
 * mode picker landed. Each branch resolves its own slot bindings and
 * deliberately ignores data belonging to the other mode (with a warning).
 *
 * Text-only is reachable from either mode by leaving every slot empty —
 * we don't need (and don't expose) a third 'text' option.
 */

/**
 * Resolve a single `SeedanceSlotBinding` to the `ImagePart` shape the
 * adapter understands. Returns `undefined` (with a warning) when the
 * binding cannot be satisfied at compile time — e.g. the bound user
 * input wasn't supplied for this run, or the referenced stage hasn't
 * produced an output yet. The caller decides whether a missing slot
 * is fatal (typically: no, drop it and continue).
 */
/**
 * Resolve one frame/reference slot binding to a concrete image part.
 *
 * Written for Seedance, now shared with Kling — the logic is entirely
 * provider-neutral, so only the warning text needs to name the caller.
 */
function resolveFrameSlot(
  binding: import('@clickfy/types').FrameSlotBinding,
  ctx: CompileContext,
  index: number,
  assetKind: 'image' | 'video' | 'audio',
  warnings: CompileWarning[],
  provider = 'Seedance',
): ImagePart | undefined {
  if (binding.kind === 'user_input') {
    const field = ctx.templateInputs.find((f) => f.fieldKey === binding.fieldKey);
    const value = ctx.inputValues[binding.fieldKey];
    if (!value || value.kind === 'text') {
      warnings.push({
        code: 'unknown_variable',
        message: `${provider} slot bound to user input "${binding.fieldKey}" — no usable value provided.`,
        token: binding.fieldKey,
      });
      return undefined;
    }
    return {
      index,
      role: 'subject',
      roleTag: 'USER_INPUT',
      displayLabel: field?.label || binding.fieldKey,
      mimeType: value.mimeType,
      bytes: value.bytes,
      r2Key: value.r2Key,
      url: value.url,
    };
  }
  if (binding.kind === 'stage_output') {
    const so = ctx.previousOutputs.find((o) => o.stageIndex === binding.stageIndex);
    if (!so) {
      warnings.push({
        code: 'stage_output_missing',
        message: `${provider} slot bound to stage ${binding.stageIndex} output — that stage has not produced an output yet.`,
      });
      return undefined;
    }
    return {
      index,
      role: 'stage-output',
      roleTag: 'STAGE_OUTPUT',
      displayLabel: `Stage ${so.stageIndex} output`,
      mimeType: so.mimeType,
      bytes: so.bytes,
      r2Key: so.r2Key,
      url: so.url,
    };
  }
  // admin_asset — only path for audio refs in v1
  const mimeFallback =
    assetKind === 'video'
      ? 'video/mp4'
      : assetKind === 'audio'
        ? 'audio/mpeg'
        : 'image/png';
  return {
    index,
    role: 'reference',
    roleTag: 'ADMIN_ASSET',
    displayLabel: '',
    mimeType: mimeFallback,
    r2Key: binding.r2Key,
  };
}

/**
 * Pick the right mode for templates that pre-date the explicit
 * `seedanceMode` config key:
 *
 *   • admin references present, no usable user-image subjects → reference
 *   • admin references present AND user-image subjects present → reference
 *     (mixed mode is the historical latent-bug case; reference wins
 *     because that's what most pre-PR templates were trying to do)
 *   • otherwise → first_last_frame
 *
 * Returns the inferred mode plus an optional deprecation warning when
 * the legacy state was ambiguous, so the admin sees a hint to migrate.
 */
function inferLegacySeedanceMode(
  stage: GenerationStage,
  ctx: CompileContext,
): { mode: 'first_last_frame' | 'reference'; warning?: CompileWarning } {
  const hasAdminRefs = stage.references.length > 0;
  const hasSubjectInputs =
    ctx.templateInputs.some((f) => f.type === 'image' || f.type === 'video') ||
    ctx.previousOutputs.some((o) => o.kind === 'image' || o.kind === 'video');

  if (hasAdminRefs && hasSubjectInputs) {
    return {
      mode: 'reference',
      warning: {
        code: 'deprecated_syntax',
        message:
          'Seedance stage has both admin references and image/video inputs; defaulting to "reference" mode. Pick an explicit mode in the editor to silence this.',
      },
    };
  }
  if (hasAdminRefs) return { mode: 'reference' };
  return { mode: 'first_last_frame' };
}

function compileSeedance(
  ctx: CompileContext,
  tokens: ParsedToken[],
  warnings: CompileWarning[],
): CompileResult {
  const { stage, capabilities } = ctx;
  const cfg = stage.config as import('@clickfy/types').SeedanceStageConfig;

  // ── Final from a Draft ───────────────────────────────────────────
  // BytePlus regenerates the draft at the final tier from its task id
  // alone. The prompt, media, ratio, duration, audio and task type are
  // the draft's, and a request that restates ANY of them is rejected —
  // even with identical values — so none of the normal path below runs.
  const draftTaskId =
    typeof cfg.draftTaskId === 'string' && cfg.draftTaskId.length > 0 ? cfg.draftTaskId : undefined;
  if (draftTaskId && capabilities.draft) {
    return {
      request: {
        provider: 'seedance',
        model: apiModelFor(stage, capabilities),
        prompt: '',
        draftTaskId,
        resolution: capabilities.draft.finalTier as SeedanceCompiledRequest['resolution'],
        returnLastFrame:
          typeof stage.config.returnLastFrame === 'boolean' ? stage.config.returnLastFrame : undefined,
      },
      warnings,
    };
  }
  if (draftTaskId) {
    warnings.push({
      code: 'config_clamped',
      message: `${stage.model} has no Draft mode; the draft task id is ignored and the stage runs as a normal generation.`,
    });
  }

  // ── Pick generation mode ─────────────────────────────────────────
  let mode: 'first_last_frame' | 'reference';
  if (cfg.seedanceMode === 'first_last_frame' || cfg.seedanceMode === 'reference') {
    mode = cfg.seedanceMode;
  } else {
    const inferred = inferLegacySeedanceMode(stage, ctx);
    mode = inferred.mode;
    if (inferred.warning) warnings.push(inferred.warning);
  }

  // ── Resolve slots per mode ───────────────────────────────────────
  let startImage: ImagePart | undefined;
  let endImage: ImagePart | undefined;
  const refs: ImagePart[] = [];

  if (mode === 'first_last_frame') {
    // Mode-conflict guard: warn (but don't crash) if legacy admin refs
    // are present in a first/last stage — they'd violate BytePlus's
    // mode-exclusivity rule. We drop them on the wire and ask the
    // admin to migrate (either move to reference mode, or remove the
    // refs).
    if (stage.references.length > 0) {
      warnings.push({
        code: 'reference_dropped',
        message: `Seedance stage is in First & Last Frame mode; ${stage.references.length} admin reference(s) ignored to keep the request valid.`,
      });
    }

    const explicitSlots = cfg.frameSlots;
    if (explicitSlots) {
      let idx = 0;
      if (explicitSlots.firstFrame) {
        idx += 1;
        startImage = resolveFrameSlot(explicitSlots.firstFrame, ctx, idx, 'image', warnings);
      }
      if (explicitSlots.lastFrame) {
        if (!capabilities.acceptsStartEndImage) {
          warnings.push({
            code: 'config_clamped',
            message: `${stage.model} does not accept a last frame; lastFrame slot dropped.`,
          });
        } else {
          idx += 1;
          endImage = resolveFrameSlot(explicitSlots.lastFrame, ctx, idx, 'image', warnings);
        }
      }
    } else {
      // Legacy auto-bind: when the admin hasn't picked a mode yet
      // (no `seedanceMode` config), preserve the pre-PR behavior of
      // auto-populating firstFrame (and optional lastFrame) from the
      // first available subjects — stage outputs win over user inputs,
      // matching the orchestrator's input-resolver ordering.
      const subjects: ImagePart[] = [];
      let idx = 0;
      for (const so of ctx.previousOutputs) {
        if (so.kind !== 'image' && so.kind !== 'video') continue;
        if (subjects.length >= capabilities.maxSubjects) break;
        idx += 1;
        subjects.push({
          index: idx,
          role: 'stage-output',
          roleTag: 'STAGE_OUTPUT',
          displayLabel: `Stage ${so.stageIndex} output`,
          mimeType: so.mimeType,
          bytes: so.bytes,
          r2Key: so.r2Key,
          url: so.url,
        });
      }
      for (const field of ctx.templateInputs) {
        const v = ctx.inputValues[field.fieldKey];
        if (!v || (v.kind !== 'image' && v.kind !== 'video')) continue;
        if (subjects.length >= capabilities.maxSubjects) break;
        idx += 1;
        subjects.push({
          index: idx,
          role: 'subject',
          roleTag: 'USER_INPUT',
          displayLabel: field.label || field.fieldKey,
          mimeType: v.mimeType,
          bytes: v.bytes,
          r2Key: v.r2Key,
          url: v.url,
        });
      }
      startImage = subjects[0];
      endImage = capabilities.acceptsStartEndImage ? subjects[1] : undefined;
    }
  } else {
    // reference mode — also guard against legacy mixed shape
    if (cfg.frameSlots?.firstFrame || cfg.frameSlots?.lastFrame) {
      warnings.push({
        code: 'reference_dropped',
        message:
          'Seedance stage is in Reference mode; frame slots ignored to keep the request valid.',
      });
    }

    const slots = cfg.referenceSlots ?? [];

    // Per-asset-kind limits enforced by BytePlus — from the registry,
    // because they differ per model (2.5 takes 10 videos/10 audio, the
    // 2.0 family 3/3). The old hardcoded 3/3 silently under-served 2.5.
    const limits: Record<'image' | 'video' | 'audio', number> = {
      image: capabilities.maxReferences ?? 9,
      video: capabilities.referenceVideo?.max ?? 3,
      audio: capabilities.referenceAudio?.max ?? 3,
    };
    const counts: Record<'image' | 'video' | 'audio', number> = {
      image: 0,
      video: 0,
      audio: 0,
    };

    // Numbered PER KIND, the way BytePlus itself addresses assets
    // (`@Image 1`, `@Video 1`, `@Audio 1` — "the number is the sorting
    // order of the asset among assets of the same type"). One running
    // counter across kinds mis-numbered every mixed request: with one
    // video and two images, "the second image" pointed at the video.
    let idx = 0;
    for (const slot of slots) {
      if (counts[slot.assetKind] >= limits[slot.assetKind]) {
        warnings.push({
          code: 'config_clamped',
          message: `Seedance accepts at most ${limits[slot.assetKind]} ${slot.assetKind} reference(s); "${slot.id}" dropped.`,
        });
        continue;
      }
      idx += 1;
      const part = resolveFrameSlot(
        slot.source,
        ctx,
        counts[slot.assetKind] + 1,
        slot.assetKind,
        warnings,
      );
      if (!part) continue; // resolver already pushed a warning
      // Stamp the assetKind onto the mimeType when missing/wrong so the
      // adapter routes correctly. admin_asset bindings carry only an
      // r2Key — we infer mime from assetKind here.
      if (slot.source.kind === 'admin_asset') {
        part.mimeType =
          slot.assetKind === 'video'
            ? part.mimeType.startsWith('video/')
              ? part.mimeType
              : 'video/mp4'
            : slot.assetKind === 'audio'
              ? part.mimeType.startsWith('audio/')
                ? part.mimeType
                : 'audio/mpeg'
              : part.mimeType.startsWith('image/')
                ? part.mimeType
                : 'image/png';
      }
      refs.push(part);
      counts[slot.assetKind] += 1;
    }

    // Legacy admin references (stage.references[]) — when the admin
    // hasn't migrated to referenceSlots yet, treat each as an image
    // reference. Same per-kind limits apply.
    if (slots.length === 0) {
      let legacyIdx = idx;
      for (const ref of stage.references) {
        if (!ref.r2Key && !ref.base64) {
          warnings.push({
            code: 'reference_dropped',
            message: `Reference "${ref.key}" has no r2Key or base64; skipped.`,
          });
          continue;
        }
        const assetKind = (ref.assetKind ?? 'image') as 'image' | 'video' | 'audio';
        if (counts[assetKind] >= limits[assetKind]) {
          warnings.push({
            code: 'config_clamped',
            message: `Seedance accepts at most ${limits[assetKind]} ${assetKind} reference(s); "${ref.key}" dropped.`,
          });
          continue;
        }
        legacyIdx += 1;
        refs.push({
          index: legacyIdx,
          role: 'reference',
          roleTag: ref.role.toUpperCase(),
          displayLabel: ref.label ?? '',
          mimeType: ref.mimeType ?? (assetKind === 'video' ? 'video/mp4' : assetKind === 'audio' ? 'audio/mpeg' : 'image/png'),
          bytes: ref.base64 ? base64ToBytes(ref.base64) : undefined,
          r2Key: ref.r2Key,
        });
        counts[assetKind] += 1;
      }
    }
  }

  // Token substitution — prompts are addressed ordinally for Seedance
  // regardless of mode (role tags on the wire carry structural meaning).
  const imageParts: ImagePart[] = [
    ...(startImage ? [startImage] : []),
    ...(endImage ? [endImage] : []),
    ...refs,
  ];

  const prompt = substituteTokens({
    prompt: stage.prompt,
    tokens,
    templateInputs: ctx.templateInputs,
    inputValues: ctx.inputValues,
    references: stage.references,
    previousOutputs: ctx.previousOutputs,
    imageParts,
    style: 'ordinal',
    warnings,
  });

  // Aspect / resolution / duration extraction with capability clamps.
  const aspectSizing =
    capabilities.sizing.mode === 'aspect' ? capabilities.sizing : undefined;
  const cfgRatio =
    typeof stage.config.aspectRatio === 'string' ? stage.config.aspectRatio : undefined;
  let ratio: string | undefined;
  if (cfgRatio && aspectSizing && !aspectSizing.values.includes(cfgRatio)) {
    warnings.push({
      code: 'config_clamped',
      message: `Aspect ratio "${cfgRatio}" is not supported by ${stage.model}; falling back to model default. Allowed: ${aspectSizing.values.join(', ')}.`,
    });
  } else {
    ratio = cfgRatio;
  }

  // A first (or first+last) frame makes some models preserve that frame's
  // own aspect ratio, and `ratio` then only accepts `adaptive`. Seedance
  // 2.5 is documented this way; the 2.0 series still takes an explicit
  // ratio. Sending a concrete ratio anyway is a rejected request on a job
  // we have already charged for, so the frame wins and we say so.
  if (capabilities.framesRatioAdaptiveOnly && startImage) {
    if (ratio && ratio !== 'adaptive') {
      warnings.push({
        code: 'config_clamped',
        message: `${stage.model} preserves the first frame's aspect ratio, so "${ratio}" cannot be applied; sending "adaptive".`,
      });
    }
    ratio = 'adaptive';
  }

  // The billed tier wins over a stage-authored `resolution`: the user was
  // charged for that exact tier and must be served it. Mirrors how Gemini
  // resolves imageSize.
  const billedTier =
    capabilities.modes && typeof stage.config.mode === 'string'
      && capabilities.modes.values.includes(stage.config.mode)
      ? stage.config.mode
      : undefined;
  const cfgResolution =
    billedTier ??
    (typeof stage.config.resolution === 'string' ? stage.config.resolution : undefined);
  const allowedResolutions = aspectSizing?.resolutions ?? [];
  let resolution: SeedanceCompiledRequest['resolution'];
  if (
    cfgResolution &&
    allowedResolutions.length > 0 &&
    !allowedResolutions.includes(cfgResolution)
  ) {
    warnings.push({
      code: 'config_clamped',
      message: `Resolution "${cfgResolution}" is not supported by ${stage.model}; falling back to default. Allowed: ${allowedResolutions.join(', ')}.`,
    });
  } else if (cfgResolution) {
    resolution = cfgResolution as SeedanceCompiledRequest['resolution'];
  }

  // Draft mode serves ONE tier, and any other resolution alongside
  // `draft: true` is rejected at submit. The create route bills drafts at
  // that tier; pin it here too so no caller can pair a draft with a tier
  // the provider refuses.
  let draft: boolean | undefined;
  if (cfg.draft === true && capabilities.draft) {
    const draftTier = capabilities.draft.tier as SeedanceCompiledRequest['resolution'];
    if (resolution && resolution !== draftTier) {
      warnings.push({
        code: 'config_clamped',
        message: `${stage.model} drafts are ${draftTier} only; "${resolution}" cannot be applied.`,
      });
    }
    resolution = draftTier;
    draft = true;
  } else if (cfg.draft === true) {
    warnings.push({
      code: 'config_clamped',
      message: `${stage.model} has no Draft mode; generating a normal video.`,
    });
  }

  let duration: number | undefined;
  if (typeof stage.config.duration === 'number') {
    duration = stage.config.duration;
  } else {
    duration = capabilities.duration?.default;
  }

  // `generate_audio` defaults to TRUE on ModelArk, and audio output is
  // billed. Leaving it unset therefore buys audio on every generation
  // whether or not the product offers a sound toggle, so we always send
  // an explicit boolean and default it OFF. A model that cannot do audio
  // at all never gets the field.
  const generateAudio = capabilities.supportsSound
    ? typeof stage.config.generateAudio === 'boolean'
      ? stage.config.generateAudio
      : false
    : undefined;
  const returnLastFrame =
    typeof stage.config.returnLastFrame === 'boolean'
      ? stage.config.returnLastFrame
      : undefined;

  // `camera_fixed`, `seed` and `negative_prompt` are NOT accepted by the
  // Seedance 2.x line: BytePlus documents the first two for 1.5 pro / 1.0
  // pro / 1.0 pro fast only, and the video API has no negative-prompt
  // field at all. The request body is validated strictly, so a stage that
  // was authored with any of them would fail AFTER the debit. Each is now
  // gated on the model actually declaring it; for every model we ship
  // today that means the field is simply never sent.
  const cameraFixed =
    capabilities.supportsCameraFixed && typeof stage.config.cameraFixed === 'boolean'
      ? stage.config.cameraFixed
      : undefined;
  const seed =
    capabilities.supportsSeed && typeof stage.config.seed === 'number'
      ? stage.config.seed
      : undefined;
  const negativePrompt =
    capabilities.negativePrompt &&
    typeof stage.config.negativePrompt === 'string' &&
    stage.config.negativePrompt.length > 0
      ? stage.config.negativePrompt
      : undefined;

  // Declare the omni sub-task when we know it, so an incompatible
  // combination is rejected at submit rather than failing asynchronously
  // on a task that is already queued and already paid for. An explicit
  // config value ('edit' / 'extend' — the create flow's Edit mode) wins
  // over the inferred 'reference'.
  const cfgTask = (cfg as { omniReferenceTaskType?: unknown }).omniReferenceTaskType;
  const omniReferenceTaskType =
    capabilities.supportsOmniTaskType && refs.length > 0
      ? cfgTask === 'edit' || cfgTask === 'extend'
        ? cfgTask
        : ('reference' as const)
      : undefined;

  // The sub-tasks carry hard constraints BytePlus checks at submit:
  // `edit` and `extend` both require `ratio: adaptive` (the output keeps
  // the source clip's shape), and `edit` additionally requires
  // `duration: -1` (the output keeps the source clip's length). The
  // create route pins these before it gets here, but a template stage or
  // the admin playground can reach the compiler with a concrete ratio —
  // which is a 400 on a job that has already been debited. Enforce here,
  // once, for every caller; the frame-triggered adaptive clamp above
  // only fires when a start frame exists, which reference mode never has.
  if (omniReferenceTaskType === 'edit' || omniReferenceTaskType === 'extend') {
    if (ratio && ratio !== 'adaptive') {
      warnings.push({
        code: 'config_clamped',
        message: `${stage.model} "${omniReferenceTaskType}" tasks keep the source clip's aspect ratio; "${ratio}" cannot be applied, sending "adaptive".`,
      });
    }
    ratio = 'adaptive';
    if (omniReferenceTaskType === 'edit' && duration !== undefined && duration !== -1) {
      warnings.push({
        code: 'config_clamped',
        message: `${stage.model} "edit" tasks keep the source clip's length; duration ${duration}s cannot be applied, sending -1.`,
      });
      duration = -1;
    }
  }

  const request: SeedanceCompiledRequest = {
    provider: 'seedance',
    model: apiModelFor(stage, capabilities),
    prompt,
    ratio,
    duration,
    resolution,
    omniReferenceTaskType,
    draft,
    generateAudio,
    returnLastFrame,
    cameraFixed,
    seed,
    negativePrompt,
    startImage,
    endImage,
    referenceImages: refs.length > 0 ? refs : undefined,
  };
  return { request, warnings };
}

// Re-export for ergonomic single-import callers.
export type {
  CompiledRequest,
  CompileContext,
  CompileResult,
  CompileWarning,
  GeminiCompiledRequest,
  GptImageCompiledRequest,
  KlingCompiledRequest,
  RuntimeInputValue,
  SeedanceCompiledRequest,
  StageOutputRef,
} from './compile-types';
