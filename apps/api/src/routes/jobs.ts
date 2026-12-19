/**
 * /v1/jobs — user-initiated generation submission.
 *
 *   POST /v1/jobs                — create a queued job (auth required)
 *
 * Lifecycle (B2 scope only — B3 wires Trigger.dev, B4 adds polling):
 *
 *     ┌─────────────────────┐
 *     │ POST /v1/jobs       │  pre-validate → atomic debit+insert → 201
 *     │   status: 'queued'  │
 *     └──────────┬──────────┘
 *                │  (B3) dispatcher picks it up
 *                ▼
 *     ┌─────────────────────┐
 *     │ status: 'processing'│
 *     └──────────┬──────────┘
 *                │  Gemini / Kling adapters
 *                ▼
 *     ┌─────────────────────┐
 *     │ 'completed'/'failed'│  (B4) mobile polls GET /v1/jobs/:id
 *     └─────────────────────┘
 *
 * Idempotency: clients SHOULD send `Idempotency-Key: <uuid>`. When
 * present, we look up `(userId, idempotencyKey)` first — if a row
 * matches, we return its job-id without a second debit. This makes
 * retries from flaky networks safe.
 *
 * The atomic credit-debit-plus-insert lives in `lib/job-create.ts`
 * because the `neon-http` driver can't do interactive transactions
 * (see that file's header for the gory details).
 */

import { Hono } from 'hono';

import type { JobError } from '@clickfy/types';
import { zValidator } from '@hono/zod-validator';
import { and, desc, eq, inArray, lt, or } from 'drizzle-orm';

import {
  libraryAssets, jobs, projectAssets, projects, providerModels, templates, userVoices, type Db,
} from '@clickfy/db';
import { resolveCreditCost, upscalePriceKey } from '@clickfy/types';
import {
  AD_ASPECT_RATIO,
  AD_DURATION_SECONDS,
  AD_MAX_IMAGES,
  AD_SCRIPT_CREDITS,
  aspectRatiosFor,
  CREATE_END_FRAME_KEY,
  CREATE_PROMPT_KEY,
  CREATE_START_FRAME_KEY,
  createReferenceKey,
  draftFinalCost,
  findCapabilities,
  maxInputBytesFor,
  TOOL_MODELS,
} from '@clickfy/providers';

import type { AppEnv } from '../types';
import { withAuth, withCurrentUser } from '../middleware/with-auth';
import { byClerkUserId, withRateLimit } from '../middleware/with-rate-limit';
import { DEFAULT_PROJECT_NAME, titleFromPrompt } from '../lib/project-title';
import { createJobSchema, createUserJobSchema, type JobInputValueParsed } from '../lib/job-schemas';
import { validateCreateSubmission, validateJobSubmission } from '../lib/job-validation';
import { createJobAtomically, createUserJobAtomically, isCreditRace } from '../lib/job-create';
import { getCreateModelDef, isCreateEligible, isToolOnlyModel } from '../lib/create-models';
import { modelAllowedForClient } from '../lib/client-surface';
import { ensureDynamicModels } from '../lib/dynamic-models';
import { writeAdPrompt, type AdImage } from '../lib/ad-writer';
import { getPromptOverride } from '../lib/prompt-templates';
import { adoptProjectOrigin } from '../lib/project-origin';
import { loadDraftForFinal, type DraftSource } from '../lib/draft-final';
import { dispatchJob } from '../lib/dispatch-job';
import { resolveOwnMediaUrl } from '../lib/template-dto';
import { renditionUrls, type RenditionUrls } from '../lib/renditions';
import { generationSetupFor } from '../lib/job-setup';

export const jobsRoute = new Hono<AppEnv>();

/**
 * How many credits this user can ACTUALLY spend right now.
 *
 * Top-up credits are only spendable with an active subscription, so the
 * affordability pre-check has to use this rather than the raw balance.
 * Using `creditsBalance` meant a lapsed subscriber holding only top-ups
 * passed the pre-check, failed the atomic debit, and was told "Credits
 * changed during submission. Try again." — on a balance that looked
 * perfectly healthy, forever.
 */
function spendableCredits(user: { entitlement: string; creditsBalance: number; topupCredits: number }): number {
  return user.entitlement === 'free' ? user.creditsBalance - user.topupCredits : user.creditsBalance;
}

/**
 * Turn an `insufficient_credits` rejection into an accurate one. A free
 * user whose balance is mostly locked top-ups needs to be told to
 * resubscribe, not to buy more credits.
 */
function creditErrorFor(
  user: { entitlement: string; topupCredits: number },
  fallback: { code: string; message: string },
): { code: string; message: string } {
  if (user.entitlement === 'free' && user.topupCredits > 0) {
    return {
      code: 'topup_locked',
      message: `You have ${user.topupCredits} credits from a credit pack, but they need an active subscription to spend. Resubscribe to unlock them.`,
    };
  }
  return fallback;
}

// ─── POST /v1/jobs ──────────────────────────────────────────────────

jobsRoute.post(
  '/',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_JOB, byClerkUserId),
  withCurrentUser(),
  zValidator('json', createJobSchema),
  async (c) => {
    const user = c.var.user;
    if (!user) {
      // `withCurrentUser` upstream guarantees this, but TypeScript
      // doesn't know that; the explicit guard also produces a clearer
      // error if the middleware order is ever changed by mistake.
      return c.json(
        { error: { code: 'unauthenticated', message: 'Sign in required.' } },
        401,
      );
    }

    const body = c.req.valid('json');
    const idempotencyKey = c.req.header('Idempotency-Key') ?? null;

    // ── Idempotency short-circuit ──────────────────────────────────
    if (idempotencyKey) {
      const existing = await c.var.db.query.jobs.findFirst({
        where: and(
          eq(jobs.userId, user.id),
          eq(jobs.idempotencyKey, idempotencyKey),
        ),
        columns: { id: true, status: true },
      });
      if (existing) {
        return c.json({
          data: {
            jobId: existing.id,
            status: existing.status,
            creditsRemaining: user.creditsBalance,
            idempotent: true,
          },
        });
      }
    }

    // ── Load template ──────────────────────────────────────────────
    const template = await c.var.db.query.templates.findFirst({
      where: eq(templates.id, body.templateId),
    });
    if (!template) {
      return c.json(
        { error: { code: 'template_not_found', message: 'Template not found.' } },
        404,
      );
    }

    // A zero/negative cost means the template's pipeline references
    // unpriced models (seed default is 0 until an admin prices them).
    // Refuse rather than run a free generation with no ledger trail —
    // the create path has the same guard (`model_unpriced`).
    if (template.costCredits <= 0) {
      return c.json(
        {
          error: {
            code: 'template_unpriced',
            message: 'This template is temporarily unavailable.',
          },
        },
        422,
      );
    }

    // ── Resolve allowed aspect ratios from the first stage's model ─
    // Mobile lets the user pick an aspect ratio; that choice is bounded
    // by what the *first* stage's model supports (the model that will
    // see the choice — downstream stages inherit whatever frame the
    // first stage produced).
    const firstStage = template.generation?.stages?.[0];
    const allowedAspectRatios: string[] = (() => {
      if (!firstStage) return [];
      const caps = findCapabilities(firstStage.model);
      if (!caps) return [];
      if (caps.sizing.mode === 'aspect') return [...caps.sizing.values];
      return [];
    })();

    // ── R2 bucket binding (mandatory in production) ────────────────
    const uploads = c.env.UPLOADS;
    if (!uploads) {
      return c.json(
        { error: { code: 'r2_not_configured', message: 'Uploads bucket binding missing.' } },
        503,
      );
    }

    // ── Validate inputs against the template ───────────────────────
    const validationError = await validateJobSubmission(body, {
      userId: user.id,
      uploadsBucket: uploads,
      template: {
        id: template.id,
        status: template.status,
        userInputs: template.userInputs,
        userCanChooseAspectRatio: template.userCanChooseAspectRatio,
        defaultAspectRatio: template.defaultAspectRatio,
        costCredits: template.costCredits,
      },
      currentCreditsBalance: spendableCredits(user),
      allowedAspectRatios,
    });

    if (validationError) {
      // 402 reserved for payment-related rejections so the mobile app
      // can show a "Get more credits" CTA distinct from generic 4xx.
      const status = validationError.code === 'insufficient_credits' ? 402 : 422;
      const payload =
        validationError.code === 'insufficient_credits'
          ? creditErrorFor(user, validationError)
          : validationError;
      return c.json({ error: payload }, status);
    }

    // ── Project ownership (web studio) ─────────────────────────────
    // Verified BEFORE the debit so a bad id can never cost credits.
    // Same compound (id, user_id) scoping as the create-flow path.
    if (body.projectId) {
      const ownedProject = await c.var.db.query.projects.findFirst({
        where: and(eq(projects.id, body.projectId), eq(projects.userId, user.id)),
        columns: { id: true },
      });
      if (!ownedProject) {
        return c.json(
          { error: { code: 'project_not_found', message: 'Project not found.' } },
          404,
        );
      }
    }

    // ── Atomic debit + insert ──────────────────────────────────────
    // Wrap in try/catch so a future schema regression or Postgres
    // error surfaces as a structured `internal_error` to the client
    // instead of leaking the raw exception message into the mobile
    // Alert. The full error is still logged server-side via Hono's
    // onError handler.
    let result;
    try {
      result = await createJobAtomically(c.var.db, {
        userId: user.id,
        templateId: template.id,
        cost: template.costCredits,
        inputs: body.inputs,
        options: body.options ?? {},
        idempotencyKey,
        projectId: body.projectId ?? null,
      });
    } catch (err) {
      // Unique-violation on (user_id, idempotency_key): a concurrent
      // retry with the same key already created this job. The whole CTE
      // is one atomic statement, so the losing side's debit rolled back
      // with the failed INSERT — no double charge. Return the winner.
      if (idempotencyKey && isUniqueViolation(err)) {
        const existing = await c.var.db.query.jobs.findFirst({
          where: and(eq(jobs.userId, user.id), eq(jobs.idempotencyKey, idempotencyKey)),
          columns: { id: true, status: true },
        });
        if (existing) {
          return c.json({
            data: {
              jobId: existing.id,
              status: existing.status,
              creditsRemaining: user.creditsBalance,
              idempotent: true,
            },
          });
        }
      }
      // A concurrent spend left one lot short after our snapshot was
      // taken, so the lot CHECK rolled the whole statement back. Nothing
      // was applied; this is the same answer as the zero-rows case.
      if (isCreditRace(err)) {
        return c.json(
          {
            error: {
              code: 'insufficient_credits',
              message: 'Credits changed during submission. Try again.',
            },
          },
          402,
        );
      }
      console.error('createJobAtomically failed:', err);
      return c.json(
        {
          error: {
            code: 'internal_error',
            message:
              'We could not start your generation. Please try again in a moment.',
          },
        },
        500,
      );
    }

    if (!result) {
      // CTE returned 0 rows. We pre-checked balance + template, so
      // this almost certainly means a concurrent submit ate the
      // credits between our SELECT and the UPDATE. Surface it as
      // `insufficient_credits` rather than a misleading 500.
      return c.json(
        {
          error: {
            code: 'insufficient_credits',
            message: 'Credits changed during submission. Try again.',
          },
        },
        402,
      );
    }

    // A project whose first job this is becomes a template-born project
    // and takes the template's title while still on the default name.
    // After the commit, cosmetic by contract (see adoptProjectOrigin).
    if (body.projectId) {
      await adoptProjectOrigin(c.var.db, {
        projectId: body.projectId,
        userId: user.id,
        jobId: result.jobId,
        origin: 'template',
        templateId: template.id,
        templateTitle: template.title,
      });
    }

    // ── Hand the job off to Trigger.dev ─────────────────────────
    // We've already debited credits, so on dispatch failure we
    // CANNOT just 500 the client — that would charge them for a
    // job that never runs. Instead we leave the row at `queued`
    // and return success; a follow-up recovery cron sweeps queued
    // rows older than ~30s and re-fires the dispatch (B3 follow-up).
    // The mobile app's polling screen will reflect the `queued`
    // state harmlessly until either the dispatch retry lands or
    // the user is refunded.
    if (c.env.TRIGGER_SECRET_KEY) {
      const dispatch = await dispatchJob({
        jobId: result.jobId,
        triggerSecretKey: c.env.TRIGGER_SECRET_KEY,
      });
      if (dispatch.ok) {
        // Persist the run id so /v1/jobs/:id can show Trigger.dev
        // run logs / cancel a live run later.
        await c.var.db
          .update(jobs)
          .set({ triggerRunId: dispatch.runId })
          .where(eq(jobs.id, result.jobId));
      } else {
        console.error('dispatchJob failed:', dispatch.status, dispatch.message);
        // Intentionally NOT failing the request — see comment above.
      }
    } else {
      // Local dev without Trigger.dev creds — log loudly so the
      // missing config is obvious, but still return success so
      // the rest of the path (B1, B2) remains testable in isolation.
      console.warn(
        '[jobs] TRIGGER_SECRET_KEY missing — job queued but not dispatched. Set it in .dev.vars to run end-to-end.',
      );
    }

    // 201 Created — clients (mobile + SDK) treat any 2xx as success.
    return c.json(
      {
        data: {
          jobId: result.jobId,
          status: 'queued' as const,
          creditsRemaining: result.creditsRemaining,
        },
      },
      201,
    );
  },
);

// ─── POST /v1/jobs/create ───────────────────────────────────────────
//
// Prompt-first "create from scratch" generation. Fully isolated from the
// template path above: its own schema, validation, and atomic debit. A
// create job has no template — it carries the user's model + prompt +
// attachments and is billed at the model's flat `cost_credits`.
jobsRoute.post(
  '/create',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_JOB, byClerkUserId),
  withCurrentUser(),
  zValidator('json', createUserJobSchema),
  async (c) => {
    const user = c.var.user;
    if (!user) {
      return c.json(
        { error: { code: 'unauthenticated', message: 'Sign in required.' } },
        401,
      );
    }

    const body = c.req.valid('json');
    const idempotencyKey = c.req.header('Idempotency-Key') ?? null;

    // ── Idempotency short-circuit ──────────────────────────────────
    if (idempotencyKey) {
      const existing = await c.var.db.query.jobs.findFirst({
        where: and(eq(jobs.userId, user.id), eq(jobs.idempotencyKey, idempotencyKey)),
        columns: { id: true, status: true },
      });
      if (existing) {
        return c.json({
          data: {
            jobId: existing.id,
            status: existing.status,
            creditsRemaining: user.creditsBalance,
            idempotent: true,
          },
        });
      }
    }

    // ── Resolve model + create-eligibility ─────────────────────────
    // Tool jobs (Camera Angle / Storyboard) never carry a model: the
    // choice is the server's, invisible to the user, and swappable
    // without a client change. Plain submissions must name one.
    const modelKey = body.tool ? TOOL_MODELS[body.tool.kind].modelKey : body.modelKey;
    // Database-driven models must be registered before the lookups below.
    await ensureDynamicModels(c.var.db);
    if (!modelKey) {
      return c.json(
        { error: { code: 'unknown_model', message: 'That model is not available.' } },
        404,
      );
    }
    // The stored label (jobs.origin): a studio tool request, an upscale,
    // or a tool-only model is a tool run; everything else is a create.
    const jobOrigin: 'create' | 'tool' =
      body.tool || body.upscale || isToolOnlyModel(modelKey) ? 'tool' : 'create';
    const caps = findCapabilities(modelKey);
    const def = getCreateModelDef(modelKey);
    // A web-only model is not on offer to a phone app, whatever it sends.
    if (!modelAllowedForClient(c, modelKey, Boolean(c.var.user?.adminRole))) {
      return c.json(
        { error: { code: 'unknown_model', message: 'That model is not available.' } },
        404,
      );
    }
    if (!caps || !def || !isCreateEligible(modelKey)) {
      return c.json(
        { error: { code: 'unknown_model', message: 'That model is not available.' } },
        404,
      );
    }

    // ── Draft mode ─────────────────────────────────────────────────
    // `draft` asks for a preview at the draft tier; `fromDraftJobId`
    // makes the final from one. A final carries nothing of its own — the
    // provider reuses the draft's prompt, media and settings — so it is
    // priced from the draft's recorded options, not from this body.
    if ((body.draft || body.fromDraftJobId) && !caps.draft) {
      return c.json(
        { error: { code: 'draft_not_supported', message: 'This model has no draft mode.' } },
        422,
      );
    }
    if (body.draft && body.fromDraftJobId) {
      return c.json(
        {
          error: {
            code: 'invalid_draft_request',
            message: 'A request is either a draft or a final, not both.',
          },
        },
        422,
      );
    }
    let draftSource: DraftSource | undefined;
    if (body.fromDraftJobId && caps.draft) {
      const loaded = await loadDraftForFinal(c.var.db, {
        userId: user.id,
        draftJobId: body.fromDraftJobId,
        modelKey,
        validDays: caps.draft.validDays,
      });
      if ('error' in loaded) {
        return c.json({ error: loaded.error }, loaded.status);
      }
      draftSource = loaded.ok;
    }

    // ── Price (per-tier when the model has quality modes) ──────────
    const priceRows = await c.var.db
      .select({
        costCredits: providerModels.costCredits,
        tierPricing: providerModels.tierPricing,
        status: providerModels.status,
      })
      .from(providerModels)
      .where(
        and(
          eq(providerModels.provider, caps.provider),
          eq(providerModels.modelKey, modelKey),
        ),
      )
      .limit(1);
    const priceRow = priceRows[0];

    // Resolve the quality tier: an explicit request is validated against
    // the model's mode list; absent → the model's default (which is what
    // pre-tier clients get, at exactly the pre-tier price). A `quality`
    // sent for a fixed-quality model is a 422, not a silent ignore —
    // otherwise a user could believe they bought 4K they didn't get.
    let mode: string | undefined;
    if (body.tool) {
      // The tool's tier is a product decision (max fidelity), not a
      // user knob — a client-sent quality on a tool job is ignored.
      mode = TOOL_MODELS[body.tool.kind].quality;
    } else if (caps.draft && (body.draft || draftSource)) {
      // Each half of draft mode is served at exactly one tier (anything
      // else is rejected upstream), so the tier is not the client's pick.
      mode = draftSource ? caps.draft.finalTier : caps.draft.tier;
    } else if (caps.modes) {
      if (body.quality && !caps.modes.values.includes(body.quality)) {
        return c.json(
          {
            error: {
              code: 'quality_not_supported',
              message: `Quality "${body.quality}" is not available for this model.`,
            },
          },
          422,
        );
      }
      mode = body.quality ?? caps.modes.default;
    } else if (body.quality) {
      return c.json(
        {
          error: {
            code: 'quality_not_supported',
            message: 'This model has a fixed quality.',
          },
        },
        422,
      );
    }

    // Tier + duration, via the shared resolver in `@clickfy/types`. The
    // composer on web and mobile calls the SAME function with the same
    // inputs, so the figure on the Generate button is the figure that
    // gets charged — they disagreed whenever duration moved off the
    // model's default.
    const refDuration = caps.kind === 'video' ? caps.duration?.default : undefined;
    /**
     * The `tier_pricing` key to charge at.
     *
     * For every model it is just the quality tier. The Video Upscaler is
     * the one model whose price moves on THREE axes — resolution, frame
     * rate and enhancement tier (`pro` costs ten times `standard`) — so
     * the three collapse into one key (`4k_60_pro`) that the ordinary
     * tier lookup then prices. Without this a Pro 4K 60fps job would be
     * billed at the 1080p rate and lose 80x its own price.
     */
    const priceKey =
      caps.upscaleOptions && mode
        ? upscalePriceKey(mode, body.upscale?.fps, body.upscale?.tier ?? caps.upscaleOptions.defaults.tier)
        : mode;
    const baseCost =
      (priceKey ? priceRow?.tierPricing?.[priceKey] : undefined) ?? priceRow?.costCredits ?? 0;
    if (!priceRow || baseCost <= 0) {
      return c.json(
        { error: { code: 'model_unpriced', message: 'That model is not available right now.' } },
        422,
      );
    }

    // ── R2 bucket binding ──────────────────────────────────────────
    const uploads = c.env.UPLOADS;
    if (!uploads) {
      return c.json(
        { error: { code: 'r2_not_configured', message: 'Uploads bucket binding missing.' } },
        503,
      );
    }

    // ── One-Click AI Ad: write the prompt before anything is charged ──
    // The product images are read from the uploads bucket and handed to
    // a vision model with the hidden brief; the reply becomes the job's
    // prompt and the ad's fixed shape (orientation, length, audio, tier)
    // is pinned here so the user never sets any of it.
    let adWriter: string | undefined;
    if (body.tool?.kind === 'ad') {
      const imageRefs = body.references.filter((r) => r.kind === 'image');
      if (imageRefs.length === 0 || imageRefs.length !== body.references.length || body.startFrame || body.endFrame) {
        return c.json({ error: { code: 'ad_images_required', message: 'Add one to five product images.' } }, 422);
      }
      if (imageRefs.length > AD_MAX_IMAGES) {
        return c.json({ error: { code: 'ad_too_many_images', message: `Up to ${AD_MAX_IMAGES} product images.` } }, 422);
      }
      if (!c.env.GEMINI_API_KEY) {
        return c.json({ error: { code: 'ad_not_configured', message: 'The ad writer is not available right now.' } }, 503);
      }
      const expectedPrefix = `user-uploads/${user.id}/`;
      const images: AdImage[] = [];
      for (const ref of imageRefs) {
        if (!ref.r2Key.startsWith(expectedPrefix)) {
          return c.json({ error: { code: 'forbidden_r2_key', message: 'That upload does not belong to you.' } }, 403);
        }
        const obj = await uploads.get(ref.r2Key);
        if (!obj) {
          return c.json({ error: { code: 'r2_key_not_found', message: 'An uploaded image could not be found.' } }, 422);
        }
        images.push({ bytes: await obj.arrayBuffer(), mimeType: ref.mimeType || obj.httpMetadata?.contentType || 'image/jpeg' });
      }
      try {
        const template = await getPromptOverride(c.var.db, 'ad_brief');
        const written = await writeAdPrompt({ apiKey: c.env.GEMINI_API_KEY, images, notes: body.tool.notes, template });
        body.prompt = written.prompt;
        adWriter = written.writer;
      } catch (err) {
        console.error('[ad] writer failed:', err instanceof Error ? err.message : err);
        return c.json(
          { error: { code: 'ad_writer_failed', message: 'Could not write the ad from these images. Try again or add a note describing the product.' } },
          502,
        );
      }
      body.aspectRatio = AD_ASPECT_RATIO[body.tool.orientation];
      body.duration = AD_DURATION_SECONDS;
      body.sound = true;
      body.task = undefined;
      body.draft = undefined;
    }

    // ── Semantic validation (model-adaptive) ───────────────────────
    // Same accessor the roster uses — otherwise the picker can offer a
    // ratio that validation then rejects. Runs BEFORE pricing because
    // the cost depends on `inputVideoSeconds`, which validation probes
    // from the actual clips in R2.
    const allowedAspectRatios = aspectRatiosFor(caps);
    const allowedDurations =
      caps.kind === 'video' && caps.duration ? [...caps.duration.values] : [];
    // A final has nothing of its own to validate — no prompt, no media.
    // The draft's were validated, probed and charged for when it was made.
    const validation = draftSource
      ? { ok: { inputVideoSeconds: draftSource.options.inputVideoSeconds ?? 0 } }
      : await validateCreateSubmission(body, {
          userId: user.id,
          uploadsBucket: uploads,
          model: {
            modelKey,
            kind: caps.kind,
            maxImagesTotal: caps.maxImagesTotal,
            maxPromptChars: caps.maxPromptChars,
            allowedAspectRatios,
            allowedDurations,
            bareStartFrameDurations: caps.bareStartFrameDurations,
            framePairDurations: caps.framePairDurations,
            requiresStartFrame: def.requiresStartFrame,
            acceptsStartEndImage: caps.acceptsStartEndImage ?? false,
            referenceVideo: caps.referenceVideo,
            referenceAudio: caps.referenceAudio,
            audioRefRequiresVisual: caps.audioRefRequiresVisual,
            supportsVideoTasks:
              caps.supportsOmniTaskType === true && caps.referenceVideo !== undefined,
            framesAndReferencesExclusive: caps.provider === 'seedance' && caps.kind === 'video',
            maxReferences: caps.maxReferences,
            maxReferencesWithVideo: caps.maxReferencesWithVideo,
            acceptedImageMimes: caps.acceptedImageMimes,
            imageConstraints: caps.imageConstraints,
            maxInputBytes: maxInputBytesFor(caps),
            multiShot: caps.multiShot,
          },
        });
    if ('error' in validation) {
      return c.json({ error: validation.error }, 422);
    }
    const { inputVideoSeconds } = validation.ok;

    // ── Audio models: what the charge is computed from ────────────
    // Speech bills per character of the text; the voice changer per
    // minute of the recording. The recording's length comes from My
    // Assets when the upload was registered there (probed at upload),
    // else from the body, capped at five minutes.
    const audioTask = caps.kind === 'audio' ? caps.audio?.task : undefined;
    const textChars = audioTask === 'tts' || audioTask === 'sfx' ? body.prompt.length : undefined;
    if (body.audio?.engine && !caps.audio?.engines?.some((e) => e.id === body.audio?.engine)) {
      return c.json({ error: { code: 'unknown_engine', message: 'That speech engine is not available.' } }, 422);
    }
    const engine = caps.audio?.engines?.find((e) => e.id === body.audio?.engine);
    const speechMax = engine?.maxChars ?? caps.audio?.maxChars;
    if (audioTask === 'tts' && speechMax && body.prompt.length > speechMax) {
      return c.json(
        { error: { code: 'text_too_long', message: `This engine takes up to ${speechMax} characters.`, details: { max: speechMax, actual: body.prompt.length } } },
        422,
      );
    }
    if ((audioTask === 'tts' || audioTask === 'sfx') && body.prompt.trim().length === 0) {
      return c.json({ error: { code: 'prompt_empty', message: audioTask === 'tts' ? 'Type the text to speak.' : 'Describe the sound.' } }, 422);
    }
    if (caps.audio?.voices && !body.audio?.voiceId) {
      return c.json({ error: { code: 'voice_required', message: 'Pick a voice.' } }, 422);
    }
    // A cloned or designed voice is private to its maker.
    if (body.audio?.voiceId) {
      const owned = await c.var.db.query.userVoices.findFirst({
        where: eq(userVoices.elevenlabsVoiceId, body.audio.voiceId),
        columns: { userId: true, status: true },
      });
      if (owned && (owned.userId !== user.id || owned.status === 'deleted')) {
        return c.json({ error: { code: 'voice_forbidden', message: 'That voice is not available to you.' } }, 403);
      }
    }
    let inputAudioSeconds: number | undefined;
    if (caps.audio?.inputAudio) {
      const source = body.references.find((r) => r.kind === 'audio');
      if (!source) {
        return c.json({ error: { code: 'audio_required', message: 'Add the recording to convert.' } }, 422);
      }
      const filed = await c.var.db.query.libraryAssets.findFirst({
        where: eq(libraryAssets.r2Key, source.r2Key),
        columns: { durationSeconds: true },
      });
      const probed = filed?.durationSeconds != null ? Number(filed.durationSeconds) : undefined;
      inputAudioSeconds = probed && probed > 0 ? probed : body.inputAudioSeconds;
      if (!inputAudioSeconds || inputAudioSeconds <= 0) {
        return c.json({ error: { code: 'audio_duration_unknown', message: 'Could not read the recording length.' } }, 422);
      }
      const maxSeconds = caps.referenceAudio?.maxClipSeconds ?? 300;
      if (inputAudioSeconds > maxSeconds) {
        return c.json(
          { error: { code: 'audio_too_long', message: `Recordings up to ${Math.round(maxSeconds / 60)} minutes.`, details: { max: maxSeconds, actual: inputAudioSeconds } } },
          422,
        );
      }
    }

    // ── Price (tier + duration + audio + input video) ──────────────
    // Charge audio only when it will actually be SERVED: on a tier below
    // `nativeAudioRequiresTier` the compiler drops the audio rather than
    // upgrading the resolution, so the charge must drop with it. This
    // mirrors the composer's own gating — same inputs, same figure.
    const soundServed =
      body.sound === true &&
      caps.supportsSound === true &&
      !(caps.nativeAudioRequiresTier && mode !== caps.nativeAudioRequiresTier) &&
      // Kling Omni / O1 refuse native audio alongside a reference video;
      // the compiler turns it off, so it is not served and not billed.
      !(caps.referenceVideoMutesAudio && inputVideoSeconds > 0);
    // Edit tasks pin the output length to the source clip (duration -1
    // on the wire), so the billed output term IS the probed input
    // length, rounded up in the house's favour.
    // A transform bills the SOURCE clip's length: Seedance's `edit` task
    // pins output to the source (duration -1 on the wire), and the
    // upscaler has no output length of its own at all. Either way the
    // billed term is the probed input, rounded up in the house's favour
    // — the alternative, which is what shipped, was charging the model's
    // five-second reference price for a sixty-second upload.
    const billedDuration =
      body.task === 'edit' || caps.billsSourceDuration
        ? Math.max(1, Math.ceil(inputVideoSeconds))
        : typeof body.duration === 'number'
          ? body.duration
          : refDuration;
    // A final bills the DRAFT's settings at the final tier — the same
    // helper prices the tile's "Make final" figure.
    const videoCost = draftSource
      ? draftFinalCost({
          caps,
          price: { costCredits: priceRow.costCredits, tierPricing: priceRow.tierPricing ?? null },
          options: draftSource.options,
        })
      : resolveCreditCost({
          baseCredits: priceRow.costCredits,
          tierPricing: priceRow.tierPricing ?? null,
          mode: priceKey,
          sound: soundServed,
          duration: billedDuration,
          defaultDuration: refDuration,
          inputVideoSeconds,
          inputVideoFactor: caps.inputVideoDurationFactor,
          inputVideoFloorRatio: caps.inputVideoFloorRatio,
          textChars,
          inputAudioSeconds,
        });
    if (videoCost <= 0) {
      return c.json(
        { error: { code: 'model_unpriced', message: 'That model is not available right now.' } },
        422,
      );
    }
    // The ad's writing step is charged with the video, one line on the ledger.
    const cost = body.tool?.kind === 'ad' ? videoCost + AD_SCRIPT_CREDITS : videoCost;

    // ── Credit balance (pre-check; the CTE re-checks authoritatively) ─
    if (spendableCredits(user) < cost) {
      const err = {
        code: 'insufficient_credits',
        message: 'Not enough credits.',
        details: { required: cost, available: spendableCredits(user) },
      };
      return c.json({ error: creditErrorFor(user, err) }, 402);
    }

    // ── Project ownership (web studio) ─────────────────────────────
    // Verified BEFORE the debit so a bad id can never cost credits. A
    // foreign/unknown project 404s (no existence leak — same compound
    // (id, user_id) scoping as everywhere else).
    let autoTitle: string | null = null;
    if (body.projectId) {
      const ownedProject = await c.var.db.query.projects.findFirst({
        where: and(eq(projects.id, body.projectId), eq(projects.userId, user.id)),
        columns: { id: true, name: true },
      });
      if (!ownedProject) {
        return c.json(
          { error: { code: 'project_not_found', message: 'Project not found.' } },
          404,
        );
      }
      // Name the project after the prompt that fills it, but only while
      // it still carries the server-assigned default — a title the user
      // (or an earlier prompt) chose is never overwritten. Only the
      // prompt-first flow has a prompt to name it from; template jobs
      // keep the default.
      if (ownedProject.name === DEFAULT_PROJECT_NAME) {
        if (body.prompt.trim()) {
          autoTitle = titleFromPrompt(body.prompt);
        } else if (caps.kind === 'audio' && caps.audio?.task === 'sts') {
          // The voice changer has no prompt; the voice is the one thing
          // that describes the run.
          autoTitle = body.audio?.voiceName ? `Voice changer · ${body.audio.voiceName}` : 'Voice changer';
        }
      }
    }

    // ── Assemble jobs.inputs with canonical create field keys ──────
    // A final records the draft's prompt, for its details and Re-use. The
    // draft's media are NOT copied: the provider already has them, and
    // the worker would otherwise pull every clip back out of R2 for a
    // request that never sends them.
    const draftPrompt = draftSource?.promptInput;
    const inputs: Record<string, JobInputValueParsed> = {
      [CREATE_PROMPT_KEY]: {
        kind: 'text',
        value: draftSource ? (draftPrompt?.kind === 'text' ? draftPrompt.value : '') : body.prompt,
      },
    };
    if (!draftSource) {
      if (body.startFrame) inputs[CREATE_START_FRAME_KEY] = body.startFrame;
      if (body.endFrame) inputs[CREATE_END_FRAME_KEY] = body.endFrame;
      body.references.forEach((ref, i) => {
        inputs[createReferenceKey(i)] = ref;
      });
    }

    // Storyboard sheets get their shape from the grid, not the client:
    // square grids stay square, wide grids go landscape.
    const storyboardAspect =
      body.tool?.kind === 'storyboard'
        ? body.tool.cols > body.tool.rows
          ? body.tool.cols - body.tool.rows >= 1 && body.tool.cols === 4
            ? '4:3'
            : '3:2'
          : '1:1'
        : undefined;
    const options = {
      // Task requests force `adaptive` on the wire — a client-sent ratio
      // would only mislead whoever reads the job row later.
      aspectRatio: body.task ? undefined : (storyboardAspect ?? body.aspectRatio),
      duration: body.duration,
      sound: body.sound,
      // Resolved quality tier — persisted so the worker compiles the
      // stage at exactly the tier the user was charged for.
      mode,
      // Omni sub-task (edit/extend) — the worker passes it into the
      // synthesized stage.
      task: body.task,
      // Kling multi-shot storyboard — the compiler emits Kling's grammar.
      shots: body.shots,
      // Studio tool request — the worker composes the engineered prompt
      // from these parameters, keeping it out of `jobs.inputs`.
      tool: body.tool?.kind === 'ad' ? { ...body.tool, writer: adWriter } : body.tool,
      // Video Upscaler settings. Persisted because two of them (frame
      // rate, enhancement tier) are part of what was CHARGED, so the job
      // row has to record the combination the user paid for.
      upscale: body.upscale,
      /**
       * The probed clip length the charge was computed FROM, on models
       * that bill the source (`billsSourceDuration`).
       *
       * Every other term of a variable charge is already on the row —
       * the tier, the settings, the total — and this one was thrown
       * away, which left no way to check a bill afterwards except to
       * re-derive it from the total and hope the rounding matched.
       * It is also what the provider invoices us per second, so it is
       * the number any margin report has to start from.
       */
      sourceSeconds: caps.billsSourceDuration ? billedDuration : undefined,
      // Audio: the settings the worker compiles from, and the units charged.
      ...(caps.kind === 'audio' ? { audio: body.audio, textChars, inputAudioSeconds } : {}),
      // Draft mode. A draft records its probed input-video length so the
      // final can be priced without probing again; a final records the
      // draft it came from and the provider id it is generated from, and
      // carries the draft's settings in place of its own empty body's.
      ...(body.draft && caps.draft ? { draft: true, inputVideoSeconds } : {}),
      ...(draftSource
        ? {
            aspectRatio: draftSource.options.aspectRatio,
            duration: draftSource.options.duration,
            sound: draftSource.options.sound,
            task: draftSource.options.task,
            inputVideoSeconds: draftSource.options.inputVideoSeconds,
            fromDraftJobId: draftSource.jobId,
            draftTaskId: draftSource.providerTaskId,
          }
        : {}),
    };

    // ── Atomic debit + insert (isolated create CTE) ────────────────
    let result;
    try {
      result = await createUserJobAtomically(c.var.db, {
        userId: user.id,
        cost,
        modelKey,
        inputs,
        options,
        idempotencyKey,
        projectId: body.projectId ?? null,
        origin: jobOrigin,
      });
    } catch (err) {
      // Same idempotency-conflict handling as the template path: the
      // losing concurrent retry's debit rolled back with its INSERT.
      if (idempotencyKey && isUniqueViolation(err)) {
        const existing = await c.var.db.query.jobs.findFirst({
          where: and(eq(jobs.userId, user.id), eq(jobs.idempotencyKey, idempotencyKey)),
          columns: { id: true, status: true },
        });
        if (existing) {
          return c.json({
            data: {
              jobId: existing.id,
              status: existing.status,
              creditsRemaining: user.creditsBalance,
              idempotent: true,
            },
          });
        }
      }
      // A concurrent spend left one lot short after our snapshot was
      // taken, so the lot CHECK rolled the whole statement back. Nothing
      // was applied; this is the same answer as the zero-rows case.
      if (isCreditRace(err)) {
        return c.json(
          {
            error: {
              code: 'insufficient_credits',
              message: 'Credits changed during submission. Try again.',
            },
          },
          402,
        );
      }
      console.error('createUserJobAtomically failed:', err);
      return c.json(
        {
          error: {
            code: 'internal_error',
            message: 'We could not start your generation. Please try again in a moment.',
          },
        },
        500,
      );
    }

    if (!result) {
      return c.json(
        {
          error: {
            code: 'insufficient_credits',
            message: 'Credits changed during submission. Try again.',
          },
        },
        402,
      );
    }

    // Title the project from its first prompt. Deliberately after the
    // job is committed — a submission rejected for credits or
    // idempotency must not leave a renamed project behind. Still guarded
    // on the default name so a concurrent manual rename wins.
    if (autoTitle && body.projectId) {
      try {
        await c.var.db
          .update(projects)
          .set({ name: autoTitle, updatedAt: new Date() })
          .where(
            and(
              eq(projects.id, body.projectId),
              eq(projects.userId, user.id),
              eq(projects.name, DEFAULT_PROJECT_NAME),
            ),
          );
      } catch (err) {
        // Cosmetic: never fail a paid generation over a title.
        console.error('project auto-title failed:', err);
      }
    }

    // A tool run that starts a project makes it tool-born. Create runs
    // leave the project's default 'create' alone.
    if (body.projectId && jobOrigin === 'tool') {
      await adoptProjectOrigin(c.var.db, {
        projectId: body.projectId,
        userId: user.id,
        jobId: result.jobId,
        origin: 'tool',
      });
    }

    // ── Dispatch to Trigger.dev (same path as the template flow) ───
    if (c.env.TRIGGER_SECRET_KEY) {
      const dispatch = await dispatchJob({
        jobId: result.jobId,
        triggerSecretKey: c.env.TRIGGER_SECRET_KEY,
      });
      if (dispatch.ok) {
        await c.var.db
          .update(jobs)
          .set({ triggerRunId: dispatch.runId })
          .where(eq(jobs.id, result.jobId));
      } else {
        console.error('dispatchJob (create) failed:', dispatch.status, dispatch.message);
      }
    } else {
      console.warn(
        '[jobs] TRIGGER_SECRET_KEY missing — create job queued but not dispatched.',
      );
    }

    return c.json(
      {
        data: {
          jobId: result.jobId,
          status: 'queued' as const,
          creditsRemaining: result.creditsRemaining,
        },
      },
      201,
    );
  },
);

// ─── GET /v1/jobs ───────────────────────────────────────────────────
//
// Paginated list of the current user's generations, newest first.
// Powers the mobile Projects + Library tabs.
//
// We embed a small slice of the producing template (name, cover
// image, kind) onto each row so the mobile screen renders without
// a second round-trip per item — and so the list still shows
// something sensible even if the template was later archived or
// deleted.
//
// Cursor: opaque "<createdAt-ISO>|<id>" pair. The id-tiebreaker
// avoids skipped rows when several jobs share a millisecond.
// Limit: clamped 1..50 (default 20).
//
// Auth: required. The query joins to `users.clerkUserId` so a
// caller can never read another user's history even by guessing.
jobsRoute.get(
  '/',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_READ, byClerkUserId),
  withCurrentUser(),
  async (c) => {
    const userRow = c.var.user!;

    const limitRaw = Number(c.req.query('limit') ?? '20');
    const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, Math.floor(limitRaw))) : 20;
    const cursor = c.req.query('cursor');

    // Resolve cursor into a `(createdAt, id)` tuple. The format is
    // `<isoTs>|<uuid>`. Anything malformed is treated as "no cursor"
    // rather than 400ing — clients then naturally restart from the top.
    let cursorTs: Date | null = null;
    let cursorId: string | null = null;
    if (cursor) {
      const idx = cursor.indexOf('|');
      if (idx > 0) {
        const ts = new Date(cursor.slice(0, idx));
        const id = cursor.slice(idx + 1);
        if (!Number.isNaN(ts.getTime()) && id) {
          cursorTs = ts;
          cursorId = id;
        }
      }
    }

    // Drizzle's joined query keeps the snapshot lean (only the
    // columns we serialise). We sort by createdAt DESC + id DESC so
    // pagination is total-ordered and stable across same-millisecond
    // inserts.
    // `?status=active` narrows to runs still in flight — what a client
    // needs to rebuild its "generating…" tiles after a reload or a cold
    // start, without paging through finished history.
    const activeOnly = c.req.query('status') === 'active';

    const rows = await c.var.db.query.jobs.findMany({
      where: and(
        eq(jobs.userId, userRow.id),
        activeOnly ? inArray(jobs.status, ['queued', 'processing']) : undefined,
        // Either strictly older, or same timestamp but lower id.
        // Drizzle doesn't have a clean "row-tuple comparison" so we
        // build the OR inline.
        cursorTs && cursorId
          ? or(
              lt(jobs.createdAt, cursorTs),
              and(eq(jobs.createdAt, cursorTs), lt(jobs.id, cursorId)),
            )
          : undefined,
      ),
      orderBy: [desc(jobs.createdAt), desc(jobs.id)],
      limit: limit + 1, // request one extra so we know if there's a next page
      columns: {
        id: true,
        templateId: true,
        status: true,
        result: true,
        createdAt: true,
        // Create-flow provenance + fields for the "Custom" badge / title.
        source: true,
        origin: true,
        modelKey: true,
        inputs: true,
        // Web-studio project the job files into (null for mobile jobs).
        // The studio needs it to rebuild in-flight tiles after a reload.
        projectId: true,
      },
      with: {
        template: {
          columns: {
            id: true,
            title: true,
            kind: true,
            coverMedia: true,
          },
        },
      },
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    const origin = new URL(c.req.url).origin;
    const filed = await filedRenditions(
      c.var.db,
      origin,
      page.map((j) => j.id),
    );
    const items = page.map((j) => {
      const finalImages = j.result?.images ?? [];
      const finalVideos = j.result?.videos ?? [];
      const finalAudios = j.result?.audios ?? [];
      // Each output is tagged with its media kind so mobile renders
      // images with <Image> and videos with the player without
      // having to sniff URLs or guess from extensions.
      // Aspect ratio is sourced from the stored MediaRef per output —
      // never hardcoded client-side. Image dimensions come straight off
      // the asset; video dims aren't tracked in StreamRef yet, so those
      // remain undefined and mobile falls back to its 9:16 default.
      const outputs: JobOutputWire[] = [
        ...finalImages.map((i, idx) => ({
          url: `${origin}/v1/outputs/${i.r2Key}`,
          kind: 'image' as const,
          width: i.width || undefined,
          height: i.height || undefined,
          aspectRatio: i.width && i.height ? i.width / i.height : undefined,
          ...mergeRenditions(renditionUrls(origin, i), filed.get(`${j.id}:${idx}`)),
        })),
        ...finalVideos.map((v, idx) => ({
          url: `${origin}/v1/outputs/${v.streamId}`,
          kind: 'video' as const,
          // Dims/ratio persisted by the worker (probed or requested-ratio
          // fallback) so mobile lays videos out at their true shape.
          width: v.width || undefined,
          height: v.height || undefined,
          aspectRatio:
            v.aspectRatio ?? (v.width && v.height ? v.width / v.height : undefined),
          ...mergeRenditions(
            renditionUrls(origin, { ...v, r2Key: v.streamId }),
            filed.get(`${j.id}:${finalImages.length + idx}`),
          ),
        })),
        ...finalAudios.map((a) => ({
          url: `${origin}/v1/outputs/${a.r2Key}`,
          kind: 'audio' as const,
          durationSec: a.durationSec || undefined,
          posterUrl: null,
          previewUrl: null,
          thumbhash: null,
        })),
      ];

      // Map DB status to the SDK's slightly different enum
      // (`ready` instead of `completed` — historical from the mock).
      const sdkStatus: 'queued' | 'processing' | 'ready' | 'failed' =
        j.status === 'completed' ? 'ready' : (j.status as 'queued' | 'processing' | 'failed');

      // A `source='user'` job has no template — its display fields come
      // from the chosen model + the user's prompt instead. Template jobs
      // keep the existing template-embed behavior unchanged.
      const isUserJob = j.source === 'user';
      let templateName: string;
      let templateKind: 'image' | 'video' | 'audio' | 'set';
      let title: string;
      let coverUrl: string;

      if (isUserJob) {
        const modelCaps = j.modelKey ? findCapabilities(j.modelKey) : undefined;
        const promptVal = j.inputs?.[CREATE_PROMPT_KEY];
        const promptText = promptVal?.kind === 'text' ? promptVal.value.trim() : '';
        templateName =
          (j.modelKey ? getCreateModelDef(j.modelKey)?.name : undefined) ??
          modelCaps?.displayName ??
          'Custom';
        templateKind = modelCaps?.kind === 'video' ? 'video' : modelCaps?.kind === 'audio' ? 'audio' : 'image';
        // The prompt is the natural title for a user creation; the client
        // renders `outputs[0]` as the thumbnail (no template cover).
        title = promptText.length > 0 ? promptText : 'Custom generation';
        coverUrl = '';
      } else {
        // Template can be null in theory if it was hard-deleted; we
        // never delete in practice (status='archived' instead) but
        // guarding here keeps the response sane no matter what.
        const tpl = j.template;
        const coverRef = tpl?.coverMedia;
        coverUrl = coverRef ? resolveOwnMediaUrl(coverRef, origin) : '';
        // SDK's `kind` enum uses 'set' but DB uses 'image_set' — translate.
        // `video_image` down-maps to 'video' (old installed builds don't
        // know the new kind; the project row's primary asset is the video).
        templateKind =
          tpl?.kind === 'image_set'
            ? 'set'
            : tpl?.kind === 'video_image'
              ? 'video'
              : ((tpl?.kind ?? 'image') as 'image' | 'video');
        templateName = tpl?.title ?? 'Unknown template';
        title = tpl?.title ?? 'Untitled';
      }

      return {
        id: j.id,
        templateId: j.templateId,
        templateName,
        templateCoverImage: coverUrl,
        templateKind,
        title,
        // Provenance — drives the mobile "Custom" badge.
        source: isUserJob ? ('user' as const) : ('template' as const),
        origin: j.origin,
        projectId: j.projectId,
        createdAt: j.createdAt.toISOString(),
        whenLabel: '', // formatted by the SDK on the client
        status: sdkStatus,
        count: outputs.length,
        outputs,
      };
    });

    const nextCursor = hasMore
      ? `${page[page.length - 1]!.createdAt.toISOString()}|${page[page.length - 1]!.id}`
      : null;

    // Short edge cache. The list mutates every time a job completes
    // (~30s typical), so a tiny TTL keeps the cold-start cost low
    // without showing stale data for long. Mobile's React-Query
    // staleTime is the real cache control.
    c.header('Cache-Control', 'private, max-age=5');

    return c.json({
      data: {
        items,
        nextCursor,
      },
    });
  },
);

// ─── GET /v1/jobs/status?ids=a,b,c ──────────────────────────────────
//
// The batched form of `GET /v1/jobs/:id`, same payload per job, for a
// client tracking several runs at once. N in-flight runs polled one by
// one cost N requests per tick against the same read budget as the
// project and asset lists; one request per tick keeps that budget for
// the screens. Ids the caller does not own are simply absent from the
// answer (never a 404 for the batch), which is also how a deleted run
// tells the client to stop asking. Registered above `/:id` so the
// literal segment wins the match.
const STATUS_BATCH_MAX = 20;

jobsRoute.get(
  '/status',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_READ, byClerkUserId),
  withCurrentUser(),
  async (c) => {
    const userRow = c.var.user!;
    const ids = Array.from(
      new Set(
        (c.req.query('ids') ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => isUuid(s)),
      ),
    ).slice(0, STATUS_BATCH_MAX);

    if (ids.length === 0) {
      c.header('Cache-Control', 'no-store');
      return c.json({ data: [] });
    }

    const rows = await c.var.db.query.jobs.findMany({
      where: and(eq(jobs.userId, userRow.id), inArray(jobs.id, ids)),
      columns: JOB_STATUS_COLUMNS,
    });

    const origin = new URL(c.req.url).origin;
    const data = await serializeJobStatuses(c.var.db, origin, rows);
    c.header('Cache-Control', 'no-store');
    return c.json({ data });
  },
);

// ─── GET /v1/jobs/:id ───────────────────────────────────────────────
//
// Polled by the mobile app's `generating` screen ~once per second
// while a job is in flight. We return a lean snapshot of the row
// (no template snapshot, no inputs blob) so the response is small
// and HTTP/2 keeps the connection hot.
//
// Auth: the caller must be the job's owner. We don't need a role
// check — Clerk sessions can never read another user's job.
//
// Cache-Control: no-store. Polling endpoints must never sit in any
// shared cache; the whole point is freshness. Edge caching would
// also hide status transitions for `s-maxage` seconds, defeating
// the purpose.
//
// Output URL minting: when the job is complete, we materialize
// `result.images[].r2Key` into full URLs the mobile <Image> tag can
// fetch (via GET /v1/outputs/:key). The SDK could do this client-side,
// but doing it here keeps mobile dumb and lets the Worker swap
// delivery strategies (custom domain, signed URLs) later without a
// mobile release.
jobsRoute.get(
  '/:id',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_READ, byClerkUserId),
  withCurrentUser(),
  async (c) => {
    const jobId = c.req.param('id');

    // Quick UUID sanity check — Hono's path-matcher accepts anything,
    // so we filter out clearly-malformed ids before hitting the DB.
    // The lookup itself is keyed by (id, userId) so an attacker can't
    // probe whether a UUID exists for a different user.
    if (!isUuid(jobId)) {
      return c.json(
        { error: { code: 'invalid_job_id', message: 'Job id is malformed.' } },
        400,
      );
    }

    const userRow = c.var.user!;

    const job = await c.var.db.query.jobs.findFirst({
      where: and(eq(jobs.id, jobId), eq(jobs.userId, userRow.id)),
      columns: JOB_STATUS_COLUMNS,
    });

    if (!job) {
      return c.json(
        { error: { code: 'job_not_found', message: 'Job not found.' } },
        404,
      );
    }

    const origin = new URL(c.req.url).origin;
    const [data] = await serializeJobStatuses(c.var.db, origin, [job]);
    c.header('Cache-Control', 'no-store');
    return c.json({ data });
  },
);

/** The columns `GET /v1/jobs/:id` and `/status` read — one list, so they cannot drift. */
const JOB_STATUS_COLUMNS = {
  id: true,
  templateId: true,
  projectId: true,
  origin: true,
  status: true,
  progress: true,
  result: true,
  error: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
} as const;

type JobStatusRow = Pick<typeof jobs.$inferSelect, keyof typeof JOB_STATUS_COLUMNS>;

/**
 * The status payload for one or more jobs. Output URLs are materialised
 * only for completed runs — images first, then videos, each tagged with
 * its media kind and, where known, real dimensions and renditions.
 */
/** The error as a client may see it: `detail` (the provider's raw text) is for admins only. */
function publicJobError(error: JobError | null | undefined): Omit<JobError, 'detail'> | undefined {
  if (!error) return undefined;
  const { detail: _detail, ...rest } = error;
  return rest;
}

async function serializeJobStatuses(db: Db, origin: string, rows: JobStatusRow[]) {
  const completed = rows.filter((j) => j.status === 'completed' && j.result);
  const filed = await filedRenditions(
    db,
    origin,
    completed.map((j) => j.id),
  );

  return rows.map((job) => {
    const outputs: JobOutputWire[] = [];
    if (job.status === 'completed' && job.result) {
      const images = job.result.images ?? [];
      images.forEach((img, idx) => {
        outputs.push({
          url: `${origin}/v1/outputs/${img.r2Key}`,
          kind: 'image',
          width: img.width || undefined,
          height: img.height || undefined,
          aspectRatio: img.width && img.height ? img.width / img.height : undefined,
          ...mergeRenditions(renditionUrls(origin, img), filed.get(`${job.id}:${idx}`)),
        });
      });
      (job.result.videos ?? []).forEach((vid, idx) => {
        outputs.push({
          url: `${origin}/v1/outputs/${vid.streamId}`,
          kind: 'video',
          width: vid.width || undefined,
          height: vid.height || undefined,
          aspectRatio:
            vid.aspectRatio ?? (vid.width && vid.height ? vid.width / vid.height : undefined),
          ...mergeRenditions(
            renditionUrls(origin, { ...vid, r2Key: vid.streamId }),
            filed.get(`${job.id}:${images.length + idx}`),
          ),
        });
      });
      (job.result.audios ?? []).forEach((aud) => {
        outputs.push({
          url: `${origin}/v1/outputs/${aud.r2Key}`,
          kind: 'audio',
          durationSec: aud.durationSec || undefined,
          posterUrl: null,
          previewUrl: null,
          thumbhash: null,
        });
      });
    }

    return {
      jobId: job.id,
      // Surfaced so a result screen opened cold (push deep-link, no
      // template id in the route) can still offer Regenerate / Tweak.
      templateId: job.templateId,
      // Where the outputs are filed (null for runs made before mobile
      // filed template runs) and how the run was born.
      projectId: job.projectId,
      origin: job.origin,
      status: job.status,
      progress: job.progress ?? null,
      outputs: outputs.length > 0 ? outputs : undefined,
      error: publicJobError(job.error),
      createdAt: job.createdAt.toISOString(),
      startedAt: job.startedAt?.toISOString() ?? null,
      completedAt: job.completedAt?.toISOString() ?? null,
    };
  });
}

// ─── DELETE /v1/jobs/:id ────────────────────────────────────────────
//
// Soft-delete a user's own job from the Projects list. We delete the
// row outright (rather than flipping a `deleted_at`) because:
//   • The credit ledger preserves the financial record via FK — even
//     after deleting `jobs.id`, the ledger rows survive (the FK uses
//     ON DELETE SET NULL on credit_ledger.job_id; if we ever need to
//     restore a per-job audit, that points to "this generation was
//     deleted by the user on <date>").
//   • Output artifacts in R2 stay live until the retention cron
//     cleans them (purge_at-driven). The mobile UI calls this
//     endpoint as a "hide from my history" action, not a destructive
//     wipe — the URL-bearer can still view them.
//
// Idempotency: a delete that finds no row is still a 204. The mobile
// UX optimistically removes the row from the list before this
// network call resolves; the no-op delete makes a retry safe.
//
// Refund policy: we do NOT refund credits on delete. The job was
// authorised and (presumably) ran — the user chose to remove it
// from their list, not request a chargeback.
jobsRoute.delete(
  '/:id',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_WRITE, byClerkUserId),
  withCurrentUser(),
  async (c) => {
    const jobId = c.req.param('id');
    if (!isUuid(jobId)) {
      return c.json(
        { error: { code: 'invalid_job_id', message: 'Job id is malformed.' } },
        400,
      );
    }

    const userRow = c.var.user!;

    // Compound WHERE clause is the security boundary: an attacker
    // who guesses a job-id from another user gets a no-op delete
    // because the userId filter never matches.
    await c.var.db
      .delete(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userRow.id)));

    return c.body(null, 204);
  },
);

// ─── GET /v1/jobs/:id/setup ─────────────────────────────────────────
//
// What the composer needs to put a run back on the screen — prompt,
// model, tier, ratio, duration, sound and the attachments. The apps'
// "Edit & retry" on a failed run reads this; a finished run's setup
// rides the asset-detail response instead. Same shape either way.
jobsRoute.get(
  '/:id/setup',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_READ, byClerkUserId),
  withCurrentUser(),
  async (c) => {
    const jobId = c.req.param('id');
    if (!isUuid(jobId)) {
      return c.json({ error: { code: 'invalid_job_id', message: 'Job id is malformed.' } }, 400);
    }
    const userRow = c.var.user!;
    const [job] = await c.var.db
      .select({
        source: jobs.source,
        modelKey: jobs.modelKey,
        inputs: jobs.inputs,
        options: jobs.options,
        templateId: jobs.templateId,
      })
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.userId, userRow.id)))
      .limit(1);
    if (!job) {
      return c.json({ error: { code: 'job_not_found', message: 'Job not found.' } }, 404);
    }
    const origin = new URL(c.req.url).origin;
    c.header('Cache-Control', 'no-store');
    return c.json({ data: await generationSetupFor(c.var.db, origin, job) });
  },
);

// ─── POST /v1/jobs/:id/project ──────────────────────────────────────
//
// File a run that has no project into one of its own. Runs made on
// mobile before template runs were filed (and the studio's "unfiled"
// rows) have nowhere to open in Create; this gives them a project
// born from the job — template-titled for a template run — and, when
// the job is already complete, its outputs as project assets exactly
// as the worker would have filed them. Idempotent: a job that already
// has a project returns it untouched.
jobsRoute.post(
  '/:id/project',
  withAuth({ required: true }),
  withRateLimit((env) => env.RL_USER_WRITE, byClerkUserId),
  withCurrentUser(),
  async (c) => {
    const jobId = c.req.param('id');
    if (!isUuid(jobId)) {
      return c.json({ error: { code: 'invalid_job_id', message: 'Job id is malformed.' } }, 400);
    }
    const user = c.var.user!;

    const job = await c.var.db.query.jobs.findFirst({
      where: and(eq(jobs.id, jobId), eq(jobs.userId, user.id)),
      columns: {
        id: true,
        projectId: true,
        origin: true,
        templateId: true,
        status: true,
        result: true,
        inputs: true,
      },
      with: { template: { columns: { title: true } } },
    });
    if (!job) {
      return c.json({ error: { code: 'job_not_found', message: 'Job not found.' } }, 404);
    }
    if (job.projectId) {
      return c.json({ data: { projectId: job.projectId, created: false } });
    }

    const promptInput = job.inputs?.[CREATE_PROMPT_KEY];
    const promptTitle =
      promptInput?.kind === 'text' ? titleFromPrompt(promptInput.value ?? '') : null;
    const name =
      job.origin === 'template'
        ? (job.template?.title ?? DEFAULT_PROJECT_NAME)
        : (promptTitle ?? DEFAULT_PROJECT_NAME);

    const [project] = await c.var.db
      .insert(projects)
      .values({
        userId: user.id,
        name,
        folderId: null,
        origin: job.origin,
        originTemplateId: job.origin === 'template' ? job.templateId : null,
      })
      .returning();

    await c.var.db
      .update(jobs)
      .set({ projectId: project!.id })
      .where(and(eq(jobs.id, job.id), eq(jobs.userId, user.id)));

    // A finished run brings its outputs along, in the worker's own
    // shape (images first, then videos; renditions as stored). A run
    // still in flight is filed by the worker itself on completion.
    if (job.status === 'completed' && job.result) {
      const rows = assetRowsFromResult(job.result, {
        projectId: project!.id,
        userId: user.id,
        jobId: job.id,
      });
      if (rows.length > 0) {
        await c.var.db.insert(projectAssets).values(rows).onConflictDoNothing();
      }
    }

    return c.json({ data: { projectId: project!.id, created: true } }, 201);
  },
);

/**
 * `project_assets` rows for a completed job's outputs — the same mapping
 * `generate-job.ts` applies at completion, for runs filed after the fact.
 * A poster key equal to the video's own key (rows from before migration
 * 0038) is stored as null rather than copied.
 */
function assetRowsFromResult(
  result: NonNullable<typeof jobs.$inferSelect.result>,
  ids: { projectId: string; userId: string; jobId: string },
) {
  const images = result.images ?? [];
  const videos = result.videos ?? [];
  const audios = result.audios ?? [];
  return [
    ...images.map((img, i) => ({
      ...ids,
      outputIndex: i,
      kind: 'image' as const,
      r2Key: img.r2Key,
      width: img.width || null,
      height: img.height || null,
      thumbhash: img.thumbhash ?? null,
    })),
    ...videos.map((vid, i) => ({
      ...ids,
      outputIndex: images.length + i,
      kind: 'video' as const,
      r2Key: vid.streamId,
      width: vid.width ?? null,
      height: vid.height ?? null,
      durationSec: vid.durationSec || null,
      posterR2Key: vid.posterR2Key && vid.posterR2Key !== vid.streamId ? vid.posterR2Key : null,
      previewR2Key: vid.previewR2Key ?? null,
      thumbhash: vid.thumbhash ?? null,
    })),
    ...audios.map((aud, i) => ({
      ...ids,
      outputIndex: images.length + videos.length + i,
      kind: 'audio' as const,
      r2Key: aud.r2Key,
      durationSec: aud.durationSec || null,
    })),
  ];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** One output as the jobs endpoints serialise it (mirrored by the SDK's `JobOutput`). */
type JobOutputWire = {
  url: string;
  kind: 'image' | 'video' | 'audio';
  width?: number;
  height?: number;
  aspectRatio?: number;
  /** Clip length for video and audio outputs. */
  durationSec?: number;
} & RenditionUrls;

/**
 * Renditions the worker filed into `project_assets`, keyed
 * `<jobId>:<outputIndex>` — the same index the outputs array uses
 * (images first, then videos). Results written since migration 0038
 * carry their renditions inline; older jobs only have them once the
 * backfill fixed their rows, so this is the fallback read.
 */
async function filedRenditions(
  db: Db,
  origin: string,
  jobIds: string[],
): Promise<Map<string, RenditionUrls>> {
  const map = new Map<string, RenditionUrls>();
  if (jobIds.length === 0) return map;
  const rows = await db
    .select({
      jobId: projectAssets.jobId,
      outputIndex: projectAssets.outputIndex,
      r2Key: projectAssets.r2Key,
      posterR2Key: projectAssets.posterR2Key,
      previewR2Key: projectAssets.previewR2Key,
      thumbhash: projectAssets.thumbhash,
    })
    .from(projectAssets)
    .where(inArray(projectAssets.jobId, jobIds));
  for (const row of rows) {
    if (row.jobId) map.set(`${row.jobId}:${row.outputIndex}`, renditionUrls(origin, row));
  }
  return map;
}

/** Inline (from `jobs.result`) wins; a filed row fills whatever it lacks. */
function mergeRenditions(inline: RenditionUrls, filed: RenditionUrls | undefined): RenditionUrls {
  return {
    posterUrl: inline.posterUrl ?? filed?.posterUrl ?? null,
    previewUrl: inline.previewUrl ?? filed?.previewUrl ?? null,
    thumbhash: inline.thumbhash ?? filed?.thumbhash ?? null,
  };
}

function isUuid(s: string): boolean {
  return UUID_RE.test(s);
}

/**
 * Postgres unique-violation (SQLSTATE 23505). Neon's driver surfaces
 * `.code`; the message check is a belt-and-suspenders fallback for
 * wrapped errors.
 */
function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e?.code === '23505' || /duplicate key value/i.test(e?.message ?? '');
}
