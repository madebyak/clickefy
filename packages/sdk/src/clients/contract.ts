/**
 * Client contract — the interface every SDK implementation (mock + http)
 * must satisfy. Screens depend on this, never on a concrete client.
 */

import type {
  MeResponse,
  MobileHomeBanner,
  UpdateProfileInput,
} from '@clickfy/types';

import type {
  VoiceSearchParams,
  AdQuote,
  AudioVoice,
  AppNotification,
  AuthProvider,
  AuthSession,
  CatalogCategory,
  CatalogTemplate,
  CatalogTemplateListOptions,
  CreateGenerationInput,
  GenerationProgress,
  GenModel,
  JobSubmission,
  JobSubmissionResponse,
  NotificationList,
  OtpChallenge,
  Paginated,
  UserProject,
  TrustedAssetState,
  VoiceQuota,
  VoiceDesignResult,
} from '../types';

export interface CatalogClient {
  listCategories(): Promise<CatalogCategory[]>;
  /**
   * Paginated list of published templates. Accepts the full filter
   * surface of `GET /v1/catalog/templates` — used both by:
   *   • home rails (categoryId only), and
   *   • the search screen (search + kind + featured + withCount).
   */
  listTemplates(opts?: CatalogTemplateListOptions): Promise<Paginated<CatalogTemplate>>;
  getTemplate(id: string): Promise<CatalogTemplate>;
  /** Featured rails for home: returns map keyed by section id */
  getHomeSections(opts?: { categoryId?: string }): Promise<Array<{
    key: string;
    title: string;
    subtitle: string;
    layout: 'bento' | 'carousel';
    templates: CatalogTemplate[];
  }>>;
  /**
   * Save / unsave a template. Returns the new persisted state so
   * the caller can reconcile against optimistic UI without a refetch.
   * Auth required.
   */
  setFavorite(templateId: string, favorited: boolean): Promise<{ isFavorited: boolean }>;
  /**
   * Active home-screen banners — schedule + activation already
   * applied server-side, ordered for direct render. The mobile
   * `<HomeBanner />` component narrows on the discriminated `kind`
   * to pick the right renderer (image / image_slider / video).
   */
  listBanners(): Promise<MobileHomeBanner[]>;
}

export interface AuthClient {
  /** Get current session (null if signed out) */
  getSession(): Promise<AuthSession | null>;
  /**
   * Sign in with provider. For `apple` / `google` this opens an OAuth flow
   * in the real impl and resolves to a session immediately in the mock.
   * For `email` we recommend using `requestOtp` + `verifyOtp` instead —
   * this overload remains for back-compat with early UI prototypes and is
   * effectively a one-shot sign-in skipping the OTP round-trip.
   */
  signIn(provider: AuthProvider, opts?: { email?: string }): Promise<AuthSession>;
  /** Sign out */
  signOut(): Promise<void>;

  // ── OTP-backed email flow ──
  /**
   * Issue a one-time code to `email`. Returns a challenge whose
   * `requestId` is required by `verifyOtp` / `resendOtp`.
   *
   * Throws `AuthError('INVALID_EMAIL')` if the address fails basic
   * syntactic validation, or `AuthError('RATE_LIMITED')` if the caller
   * is requesting codes too quickly for the same email.
   */
  requestOtp(args: { email: string }): Promise<OtpChallenge>;
  /**
   * Register a new account and issue a verification code. The supplied
   * `name` is stored against the pending challenge and only persisted to
   * the session when `verifyOtp` succeeds.
   */
  signUp(args: { name: string; email: string }): Promise<OtpChallenge>;
  /**
   * Re-issue a code for an outstanding challenge. The old code is
   * invalidated. Subject to the challenge's `resendCooldownSec`.
   */
  resendOtp(args: { requestId: string }): Promise<OtpChallenge>;
  /**
   * Exchange a `requestId` + `code` for an active session.
   *
   * Throws `AuthError('CODE_INVALID' | 'CODE_EXPIRED' | 'REQUEST_NOT_FOUND')`.
   */
  verifyOtp(args: { requestId: string; code: string }): Promise<AuthSession>;
}

export interface GenerationClient {
  /**
   * Submit a job to the real backend. Validates inputs, debits
   * credits, queues a Trigger.dev run, and returns the new job id
   * plus the user's remaining credit balance.
   *
   * Throws `JobSubmissionError` on validation / payment / auth
   * failure; the caller is expected to render specific copy per
   * `error.code`.
   *
   * Idempotency: pass `submission.idempotencyKey` (a UUID) and
   * duplicate submits return the same job-id without a second debit.
   */
  submit(submission: JobSubmission): Promise<JobSubmissionResponse>;

  /**
   * Submit a prompt-first "create from scratch" generation (no template).
   * The user picks the model, writes the prompt, and optionally attaches
   * images. Debits the model's flat cost and queues a run. Same
   * idempotency + error semantics as `submit`; hits `POST /v1/jobs/create`.
   */
  createGenerate(input: CreateGenerationInput): Promise<JobSubmissionResponse>;

  /** Subscribe to job progress. Returns an unsubscribe function. */
  subscribe(jobId: string, onUpdate: (progress: GenerationProgress) => void): () => void;

  /**
   * One-shot fetch of a single job's current state — same data the
   * subscription emits, without starting a polling loop.
   *
   * Primary use: the result screen when it's opened cold (e.g. tapped
   * from a push notification after the app was killed). In that case
   * the in-memory output cache is empty, so the screen fetches the
   * finished job's outputs directly. Also lets the screen react to a
   * still-`processing` or `failed` job rather than rendering an empty
   * result.
   *
   * Auth required. Throws `RateLimitedError` on 429; throws a generic
   * `Error` for other non-2xx responses (including a 404 for an
   * unknown / not-owned job id).
   */
  getJob(jobId: string): Promise<GenerationProgress>;

  /**
   * One-shot status of several jobs in a single request (`GET
   * /v1/jobs/status?ids=`), the same data `getJob` returns per job. Ids
   * the caller does not own — or that were deleted — are absent from
   * the result rather than an error, so a tracker can drop them.
   * At most 20 ids per call.
   */
  getJobs(jobIds: string[]): Promise<GenerationProgress[]>;

  /**
   * File a run into a project of its own so it can open in Create.
   * Idempotent: a run that already has a project returns that project.
   * Hits `POST /v1/jobs/:id/project`.
   */
  fileIntoProject(jobId: string): Promise<{ projectId: string; created: boolean }>;

  /**
   * The run's setup as the composer needs it to restore it — the same
   * block an asset's detail carries, for runs that have no asset
   * (a failed one). Hits `GET /v1/jobs/:id/setup`.
   */
  getJobSetup(jobId: string): Promise<AssetGeneration>;
}

/**
 * Result of a successful user-asset upload. The `key` is what the
 * mobile app stores in form state and later submits with a job —
 * the worker validates ownership via the `user-uploads/<userId>/`
 * prefix. `url` is provided as a convenience for previewing the
 * asset post-upload (e.g. once a network round-trip back is cheaper
 * than re-rendering the local file URI).
 */
export interface UploadedAssetRef {
  key: string;
  url: string;
  contentType: string;
  sizeBytes: number;
}

/**
 * Source a caller passes when uploading a user asset. Two forms:
 *
 *   • React Native — `{ uri, name, type }`: RN's `FormData` accepts
 *     the triple and streams the file off-disk; not assignable to the
 *     DOM `File` type, so we can't just type this as `File`.
 *   • Web — `{ file, name, type }`: a real DOM `File`/`Blob` from an
 *     `<input type="file">`. Takes precedence over `uri` when both
 *     are set. `sizeBytes` should be `file.size` so the upload takes
 *     the presigned-PUT path.
 *
 * The HTTP implementation branches on `file` presence.
 */
export interface UploadSource {
  /** Local file URI from `ImagePicker` / camera, e.g. `file:///…` (React Native callers). */
  uri?: string;
  /** DOM `File`/`Blob` (web callers). Wins over `uri` when both are provided. */
  file?: Blob;
  /** Original filename suggested for the upload. */
  name: string;
  /** Mime type. Lowercase, e.g. `image/jpeg`. */
  type: string;
  /**
   * File size in bytes. When provided the SDK uses the presigned-PUT
   * upload path (faster, doesn't stream through the Worker). When
   * omitted it falls back to the multipart `POST /v1/uploads/user`
   * route, which works for any caller but is slower on cellular and
   * burns Worker CPU on the upload body.
   *
   * The mobile picker can populate this from `ImagePicker.assets[i]
   * .fileSize` directly, or by calling
   * `FileSystem.getInfoAsync(uri).size` after a compression step.
   */
  sizeBytes?: number;
}

/**
 * Optional knobs for an upload. `onProgress` is the primary reason
 * this exists — passing a callback switches the HTTP client to an
 * XHR-backed implementation that emits real-time progress events
 * (`fetch` in React Native has no upload progress hook). Omitting
 * the callback keeps the simpler `fetch` code path.
 */
export interface UploadOptions {
  /**
   * Called repeatedly during the upload with `[0..1]` progress.
   * 0 fires immediately after the request opens, 1 once the body
   * has been fully transmitted (note: this is "uploaded", not
   * "accepted by server" — the server's response can still 4xx).
   */
  onProgress?: (fraction: number) => void;
}

export interface UploadsClient {
  /**
   * Stream a user-picked file to R2 via the Worker. The mobile app
   * shows a local preview from `source.uri` while the upload runs;
   * the returned `key` is what flows into the job-submission request.
   *
   * Throws on auth failure, size cap, or unsupported MIME type — the
   * caller is expected to surface a user-friendly toast.
   */
  uploadUserAsset(source: UploadSource, opts?: UploadOptions): Promise<UploadedAssetRef>;
}

/**
 * Current-user / account data. Distinct from the standalone
 * `AuthClient` above: that one models a hypothetical non-Clerk auth
 * provider and is not surfaced on the live client. This namespace is
 * the user's *application* data (profile, plan, credits, preferences)
 * — things only an authenticated, provisioned Clerk user can read.
 *
 * Backed by `/v1/users/me` (+ `/me/avatar`). Centralised here so
 * every caller attaches the Clerk token, parses rate limits, and maps
 * errors the same way — instead of hand-rolling `fetch` per screen.
 */
export interface UserClient {
  /** Canonical "who am I + plan + preferences". `GET /v1/users/me`. */
  getMe(): Promise<MeResponse>;
  /** Update name / locale / preferences. `PATCH /v1/users/me`. */
  updateProfile(input: UpdateProfileInput): Promise<MeResponse>;
  /**
   * Upload (or replace) the profile photo. Multipart `POST
   * /v1/users/me/avatar`. Returns the refreshed `MeResponse` with the
   * new `avatarUrl` already applied.
   */
  uploadAvatar(file: UploadSource): Promise<MeResponse>;
  /**
   * Permanently delete the current account (App Store 5.1.1(v) /
   * Google Play). `DELETE /v1/users/me`. Resolves on success; the
   * caller is responsible for the Clerk `signOut()` + cache clear.
   */
  deleteAccount(): Promise<void>;
}

// ─── My Assets (media library) ──────────────────────────────────────

/** A folder in the media library. Depth 0-2; three levels, no deeper. */
export interface MediaFolder {
  id: string;
  parentId: string | null;
  name: string;
  depth: number;
  createdAt: string;
}

/** An uploaded file in the media library. */
export interface MediaAsset {
  id: string;
  folderId: string | null;
  name: string;
  kind: 'image' | 'video' | 'audio';
  /** Ready to render, or to hand back as a prompt reference. */
  url: string;
  /** The R2 object key — what an attachment actually needs. */
  r2Key: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  createdAt: string;
}

export interface MediaUsage {
  usedBytes: number;
  quotaBytes: number;
}

export interface MediaLibraryResponse {
  folders: MediaFolder[];
  assets: MediaAsset[];
  usage: MediaUsage;
}

/**
 * "My Assets" — the user's own uploaded media.
 *
 * DISTINCT from `LibraryClient` above, which is the mobile Library tab of
 * past GENERATIONS. This is the source material they brought with them.
 */
export interface MediaClient {
  /** The whole tree, every file, and current usage, in one call. */
  list(): Promise<MediaLibraryResponse>;
  usage(): Promise<MediaUsage>;
  createFolder(input: { name: string; parentId?: string | null }): Promise<MediaFolder>;
  renameFolder(folderId: string, name: string): Promise<{ id: string; name: string }>;
  /** Sub-folders cascade; files inside reappear at the library root. */
  deleteFolder(folderId: string): Promise<{ id: string }>;
  /** File an already-uploaded object into the library. */
  register(input: {
    r2Key: string;
    name: string;
    kind: 'image' | 'video' | 'audio';
    mimeType: string;
    sizeBytes: number;
    folderId?: string | null;
    width?: number | null;
    height?: number | null;
    durationSeconds?: number | null;
  }): Promise<MediaAsset>;
  updateAsset(
    assetId: string,
    input: { name?: string; folderId?: string | null },
  ): Promise<{ id: string; name: string; folderId: string | null }>;
  /** Deletes the rows AND the R2 objects behind them. */
  deleteAssets(assetIds: string[]): Promise<{ deleted: number; objectsKept: number }>;
  /**
   * Put library files onto a project's canvas.
   *
   * Shares the R2 object rather than copying it, so this costs no extra
   * storage. Pass `assetIds`, or `folderId` to place everything inside a
   * folder and its sub-folders.
   */
  place(input: {
    projectId: string;
    assetIds?: string[];
    folderId?: string;
  }): Promise<{ placed: number; skipped: number }>;
}

export interface LibraryClient {
  /**
   * Paginated list of the user's past generations (newest first).
   *
   * Backed by `GET /v1/jobs`. Items embed enough template info that
   * the caller can render them without a second round-trip.
   */
  listProjects(opts?: {
    limit?: number;
    cursor?: string | null;
    /** 'active' narrows to runs still queued or processing. */
    status?: 'active';
  }): Promise<{
    items: UserProject[];
    nextCursor: string | null;
  }>;

  /**
   * The user's recently-used templates, deduped by template id.
   * Powers the "Recent" view of the Library tab.
   */
  listRecentTemplates(opts?: { limit?: number }): Promise<UserProject[]>;

  /**
   * The user's saved (favorited) templates, newest-save first.
   * Backed by `GET /v1/library/saved`. Each row is a full mobile
   * template DTO with `isFavorited: true` baked in.
   */
  listSavedTemplates(opts?: { limit?: number }): Promise<CatalogTemplate[]>;

  /**
   * Remove a project (job) from the user's history. Idempotent.
   * Backed by `DELETE /v1/jobs/:id`.
   */
  deleteProject(jobId: string): Promise<void>;
}

// ─── Store / billing catalog ────────────────────────────────────────
//
// `GET /v1/store` returns the DB catalog the mobile paywall renders:
// which products exist and how many credits each grants. Prices are
// intentionally NOT here — App Store / Play are the source of truth and
// RevenueCat surfaces localised prices on the client via `priceString`.
// Match each row to a RevenueCat package by `storeProductId`.

export interface StoreSubscription {
  id: string;
  /** Store product id — matches the RevenueCat package's product id. */
  storeProductId: string;
  displayName: string;
  entitlement: 'basic' | 'creator' | 'pro' | 'ultimate' | 'pro_max';
  /** 'week' | 'month' | 'year'. */
  intervalUnit: string;
  intervalCount: number;
  creditsPerPeriod: number;
  displayOrder: number;
  isFeatured: boolean;
}

export interface StoreCreditPack {
  id: string;
  storeProductId: string;
  displayName: string;
  credits: number;
  bonusCredits: number;
  displayOrder: number;
  isFeatured: boolean;
}

export interface StoreCatalog {
  subscriptions: StoreSubscription[];
  /** Empty for free / signed-out users (`topupsLocked: true`). */
  packs: StoreCreditPack[];
  /** True when top-up packs are hidden because the user isn't subscribed. */
  topupsLocked: boolean;
  currentEntitlement: 'free' | 'pro' | 'pro_max' | 'admin' | null;
}

export interface StoreClient {
  /**
   * DB catalog for the paywall + top-up screen. Auth is optional — signed
   * out returns subscriptions only; a subscribed user additionally gets
   * the top-up packs. We send the token when we have one so `packs` and
   * `currentEntitlement` reflect the caller.
   */
  getCatalog(): Promise<StoreCatalog>;
}

/**
 * `GET /v1/credits/me` — the signed-in user's credit account broken
 * down by bucket. `MeResponse.creditsBalance` carries the same total;
 * this endpoint adds the per-bucket split the credit menu displays.
 */
export interface CreditsSummary {
  buckets: {
    promo: number;
    subscription: number;
    topup: number;
  };
  total: number;
  entitlement: 'free' | 'basic' | 'creator' | 'pro' | 'ultimate' | 'pro_max' | 'admin';
  /** False for free users — top-up balance is locked until they resubscribe. */
  topupSpendable: boolean;
  subscriptionExpiresAt: string | null;
}

export interface CreditsClient {
  /** Bucket breakdown for the credit menu. `GET /v1/credits/me`. Auth required. */
  getSummary(): Promise<CreditsSummary>;
}

// ─── Projects (web studio) ───────────────────────────────────────────

export interface StudioFolder {
  id: string;
  name: string;
  /** Null at the top level. Three levels deep at most — see migration 0036. */
  parentId: string | null;
  /** 0 = top level, 1 = sub-folder, 2 = sub-sub-folder. */
  depth: number;
  createdAt: string;
}

export interface StudioProjectCover {
  kind: 'image' | 'video' | 'audio';
  url: string;
  /** Video poster frame; null while the row still awaits its renditions. */
  posterUrl: string | null;
  /** Muted grid-autoplay clip (video only); absent on older API builds. */
  previewUrl?: string | null;
  /** ThumbHash placeholder (base64); absent on older API builds. */
  thumbhash?: string | null;
}

export interface StudioProject {
  id: string;
  name: string;
  folderId: string | null;
  /** How the project was born — the origin of its first run. Absent on older API builds. */
  origin?: 'create' | 'template' | 'tool';
  /** The template that first run used, for template-born projects. */
  originTemplateId?: string | null;
  /** Runs filed into the project (any status). */
  jobCount?: number;
  /** Runs still queued or processing — "something is generating in here". */
  activeJobCount?: number;
  /** The newest run, or null when nothing has been filed yet. */
  latestJobId?: string | null;
  /**
   * How to open it: 'result' = a template-born project that still holds
   * only template runs (show the newest run's result screen);
   * 'composer' = everything else. Absent on older API builds.
   */
  opensAs?: 'result' | 'composer';
  assetCount: number;
  cover: StudioProjectCover | null;
  createdAt: string;
  updatedAt: string;
}

export interface StudioAsset {
  id: string;
  projectId: string;
  jobId: string | null;
  kind: 'image' | 'video' | 'audio';
  /** The original file — what the viewer plays and the download saves. */
  url: string;
  /** Video poster frame; null while the row still awaits its renditions. */
  posterUrl: string | null;
  /**
   * Muted, low-bitrate clip for grid autoplay (video only). Grids should
   * prefer it over `url` and fall back to `url` when null.
   */
  previewUrl?: string | null;
  /** ThumbHash placeholder (base64) for the image or the video poster. */
  thumbhash?: string | null;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  createdAt: string;
  /** Whether the caller has hearted this asset. */
  isFavorited: boolean;
  /**
   * Placed from "My Assets" rather than generated.
   *
   * Distinct from `jobId === null`, which ALSO means "no generation" but
   * for the opposite reason: the job was deleted. One is a file that never
   * had a prompt; the other is a lost one. Only the first should hide
   * Re-use rather than say details are unavailable.
   */
  fromLibrary?: boolean;
  /**
   * A draft preview (Seedance Draft mode). Until `expiresAt` the final
   * can be made from it — `createGenerate({ modelKey, prompt: '',
   * fromDraftJobId: jobId })` —
   * at `finalTier` for `finalCostCredits`. Absent on every other asset.
   */
  draft?: {
    modelKey: string;
    expiresAt: string;
    finalTier: string;
    finalCostCredits: number;
    /** The final already queued or made from this draft, if any. */
    finalJobId: string | null;
  };
}

/**
 * A favorited asset. Favorites span every project, so each one carries
 * the name of the project it lives in — the grid has no other context
 * to place it with.
 */
export interface FavoriteAsset extends StudioAsset {
  projectName: string;
}

export interface ProjectsListResponse {
  folders: StudioFolder[];
  projects: StudioProject[];
  nextCursor: string | null;
}

/** How an asset was generated. Null when the originating job is gone. */
export interface AssetGeneration {
  source: 'template' | 'user';
  /** User-typed prompt. Null for template jobs — the template's own
   *  prompt is not exposed. */
  prompt: string | null;
  templateTitle: string | null;
  modelKey: string | null;
  modelName: string | null;
  aspectRatio: string | null;
  quality: string | null;
  duration: number | null;
  sound: boolean | null;
  /** Every attachment in the order the model saw it, each with its media kind. */
  references: Array<{ role: 'start_frame' | 'end_frame' | 'reference'; kind: 'image' | 'video' | 'audio'; url: string }>;
  /** What the job produced — which composer mode a restore belongs to. */
  kind: 'image' | 'video' | 'audio';
  /** Audio jobs only: the voice and settings needed to rebuild the run. */
  audio: AudioGenerationSetup | null;
}

/** The Audio composer's state for one past run, as the server stored it. */
export interface AudioGenerationSetup {
  task: 'tts' | 'sfx' | 'sts';
  voiceId: string | null;
  voiceName: string | null;
  publicOwnerId: string | null;
  engine: string | null;
  expressive: boolean | null;
  stability: number | null;
  similarity: number | null;
  speed: number | null;
  languageCode: string | null;
  durationSeconds: number | null;
  promptInfluence: number | null;
}

/** Everything the studio info panel shows about one asset. */
export interface AssetDetail extends StudioAsset {
  /** File extension derived from the stored key; no MIME is persisted. */
  format: string | null;
  generation: AssetGeneration | null;
}

export interface ProjectAssetsResponse {
  items: StudioAsset[];
  nextCursor: string | null;
}

export interface FavoriteAssetsResponse {
  items: FavoriteAsset[];
  nextCursor: string | null;
}

/**
 * `/v1/projects` + `/v1/folders` + `/v1/assets` — the web studio's
 * persistent projects layer. All methods require auth and are scoped
 * to the caller server-side.
 */
export interface ProjectsClient {
  list(opts?: {
    limit?: number;
    cursor?: string;
    /** Case-insensitive name search. */
    q?: string;
    origin?: 'create' | 'template' | 'tool';
  }): Promise<ProjectsListResponse>;
  create(input?: { name?: string; folderId?: string | null }): Promise<StudioProject>;
  update(
    projectId: string,
    input: {
      name?: string;
      folderId?: string | null;
      /**
       * Pin a project asset as the cover. `null` clears the pin and
       * returns the project to showing its newest asset. The asset must
       * belong to this project; the server 404s otherwise.
       */
      coverAssetId?: string | null;
    },
  ): Promise<Pick<StudioProject, 'id' | 'name' | 'folderId' | 'updatedAt'>>;
  delete(projectId: string): Promise<void>;
  listAssets(
    projectId: string,
    opts?: { limit?: number; cursor?: string },
  ): Promise<ProjectAssetsResponse>;
  /** One asset plus how it was generated — powers the info panel. */
  getAsset(projectId: string, assetId: string): Promise<AssetDetail>;
  /** Copy assets (caller-owned) into a project. Duplicates dedupe silently. */
  copyAssets(projectId: string, assetIds: string[]): Promise<{ copied: number }>;
  /** Move assets to another project (rows are re-created; ids change). */
  moveAssets(assetIds: string[], projectId: string): Promise<{ moved: number }>;
  deleteAssets(assetIds: string[]): Promise<void>;
  /**
   * The caller's favorited assets across every project, newest FAVORITE
   * first — hearting an old asset puts it at the top of the shelf.
   */
  listFavorites(opts?: { limit?: number; cursor?: string }): Promise<FavoriteAssetsResponse>;
  /**
   * Favorite or unfavorite in bulk. Idempotent in both directions, and
   * ids the caller doesn't own are silently ignored rather than
   * rejected. The studio's heart button sends a one-element array.
   */
  setAssetsFavorite(assetIds: string[], favorited: boolean): Promise<void>;
  createFolder(name: string, parentId?: string | null): Promise<StudioFolder>;
  renameFolder(folderId: string, name: string): Promise<Pick<StudioFolder, 'id' | 'name'>>;
  /** Projects inside fall back to "unfiled" — never deleted. */
  deleteFolder(folderId: string): Promise<void>;
}

export interface ModelsClient {
  /**
   * Create-eligible models for the "create from scratch" screen, in
   * display order. Each carries everything the model-adaptive UI needs
   * (cost, prompt cap, aspect ratios, durations, attachment shape).
   * Hits `GET /v1/models`. Auth required.
   */
  listModels(params?: {
    kind?: 'image' | 'video' | 'audio' | 'all';
    /** Also return announced models, marked `comingSoon`. */
    includeComingSoon?: boolean;
  }): Promise<GenModel[]>;
}

export interface ToolsClient {
  /** Price and limits of the One-Click AI Ad. Hits `GET /v1/tools/ad`. Auth required. */
  adQuote(): Promise<AdQuote>;
}

export interface TrustedAssetsClient {
  /**
   * Start verifying an upload for Seedance's person rule (a vision model
   * looks for a person; one found is registered with BytePlus). Returns
   * the current state at once; poll `status` for the outcome.
   * Hits `POST /v1/trusted-assets`. Auth required.
   */
  check(input: { r2Key: string; kind: 'image' | 'video'; mimeType?: string }): Promise<TrustedAssetState>;
  /** States of several uploads by R2 key. Hits `GET /v1/trusted-assets?keys=`. */
  status(r2Keys: string[]): Promise<TrustedAssetState[]>;
  /** Run a failed verification again. Hits `POST /v1/trusted-assets/:id/retry`. */
  retry(id: string): Promise<TrustedAssetState>;
}

export interface AudioClient {
  /** Voices for speech and the voice changer. Hits `GET /v1/audio/voices`. Auth required. */
  listVoices(): Promise<AudioVoice[]>;
  /** Live search of the public voice library. Hits `GET /v1/audio/voices/search`. */
  searchVoices(params: VoiceSearchParams): Promise<AudioVoice[]>;
  /** How many voices this user may still make. Hits `GET /v1/audio/voices/quota`. */
  voiceQuota(): Promise<VoiceQuota>;
  /**
   * Clone a voice from recordings (1 to 2 minutes of clean speech works
   * best). `consent` is the user's confirmation that they hold the rights
   * to the voice. Hits `POST /v1/audio/voices/clone` (multipart).
   */
  cloneVoice(input: { name: string; description?: string; files: File[]; consent: true }): Promise<{ voice: AudioVoice; creditsRemaining: number }>;
  /** Three previews of a voice described in words. Hits `POST /v1/audio/voices/design`. */
  designVoice(input: { description: string; text?: string }): Promise<VoiceDesignResult>;
  /** Keep one preview as a voice. Hits `POST /v1/audio/voices/design/save`. */
  saveDesignedVoice(input: { generatedVoiceId: string; name: string; description: string }): Promise<{ voice: AudioVoice; creditsRemaining: number }>;
  /** Delete one of the user's own voices (`AudioVoice.ownedId`). Hits `DELETE /v1/audio/voices/:id`. */
  deleteVoice(ownedId: string): Promise<void>;
}

export interface NotificationsClient {
  /** The user's inbox (newest first, ≤30) + unread count. Auth required. */
  list(): Promise<NotificationList>;
  /** Mark every unread notification as read. */
  markAllRead(): Promise<void>;
  /** Mark a single notification read (e.g. on tap). */
  markRead(id: string): Promise<void>;
  /** Clear the entire inbox. */
  clearAll(): Promise<void>;
}

/**
 * The composed SDK client used by the mobile app.
 *
 * `auth` is intentionally not part of this contract — authentication
 * is owned by Clerk (its React hooks read tokens, manage sign-in
 * state, OAuth flows, etc.). The SDK only attaches tokens to outgoing
 * fetches; everything else about identity lives outside it.
 *
 * The standalone `AuthClient` interface above is kept for now in
 * case a non-Clerk integration ever needs it, but it's not surfaced
 * on the live client.
 */
// ─── Plans (the catalogue web and mobile share) ─────────────────────
//
// `GET /v1/billing/plans` — the four plans, the credits each grants, and
// the product id each storefront sells it under. One catalogue for the
// website and the app, so a plan cannot mean two different things.
// Prices are NOT taken from here on mobile: the store is the truth for
// what a customer pays in their own currency (`priceString`).

export type BillingPlatform = 'stripe' | 'app_store' | 'play_store';

export interface BillingPlan {
  id: string;
  tier: 'basic' | 'creator' | 'pro' | 'ultimate';
  interval: 'month' | 'year';
  creditsPerPeriod: number;
  displayName: string;
  displayOrder: number;
  /** Product id per storefront. Absent = that storefront cannot sell it. */
  products: Partial<Record<BillingPlatform, string>>;
}

export interface BillingCurrentSubscription {
  tier: string;
  /**
   * WHERE the subscription lives. Neither store can see the other's, so
   * this is what stops someone paying twice: a client on a different
   * platform shows the plan as current and sells nothing.
   * Null for a complimentary plan.
   */
  platform: BillingPlatform | null;
  productId: string | null;
  interval: 'month' | 'year' | null;
  expiresAt: string | null;
}

export interface BillingPlans {
  plans: BillingPlan[];
  /** The signed-in user's live subscription, or null. */
  current: BillingCurrentSubscription | null;
}

export interface BillingClient {
  getPlans(): Promise<BillingPlans>;
}

export interface SDKClient {
  catalog: CatalogClient;
  credits: CreditsClient;
  generation: GenerationClient;
  projects: ProjectsClient;
  library: LibraryClient;
  /** "My Assets" — uploaded source media. See MediaClient. */
  media: MediaClient;
  models: ModelsClient;
  audio: AudioClient;
  billing: BillingClient;
  tools: ToolsClient;
  trustedAssets: TrustedAssetsClient;
  notifications: NotificationsClient;
  store: StoreClient;
  uploads: UploadsClient;
  user: UserClient;
}
