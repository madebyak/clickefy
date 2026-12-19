"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  ArrowCounterClockwise,
  CircleNotch,
  DownloadSimple,
  Info,
  ShareNetwork,
  Sparkle,
  Warning,
  X,
} from "@phosphor-icons/react";
import { toast } from "sonner";
import { getSDK } from "@/lib/api";
import { cn } from "@/lib/utils";
import { downloadAsset, downloadAssets } from "@/lib/download-asset";
import {
  useStudio,
  type Asset,
  type PendingGeneration,
  type StudioProject,
  type ComposerMode,
} from "@/components/studio/studio-context";
import { Masonry } from "@/components/studio/masonry";
import {
  CanvasToolbar,
  DEFAULT_GRID_SIZE,
  GRID_SIZES,
  type CanvasFilter,
  type GridSize,
} from "@/components/studio/canvas-toolbar";
import { AssetInfoPanel } from "@/components/studio/asset-info-panel";
import { SelectionBar } from "@/components/studio/selection-bar";
import { PromptBar } from "@/components/generate/prompt-bar";
import { useTimeLabel } from "@/lib/time-label";
import { describeJobError } from "@/lib/job-error-copy";
import { Link } from "@/i18n/navigation";
import { Modal } from "@/components/ui/modal";
import { JobSubmissionError } from "@clickfy/sdk";
import { useSubmitErrorToast } from "@/lib/use-submit-error";

const GRID_SIZE_STORAGE_KEY = "clickefy:studio:gridSize";

/** `studio` message key per recognised job-failure cause. */
/**
 * Grid density, remembered across sessions.
 *
 * Read lazily in an effect rather than in `useState`'s initializer: the
 * studio renders on the server first, and touching localStorage during
 * the initial render would hydrate a different tree than the server sent.
 */
function useGridSize(): [GridSize, (next: GridSize) => void] {
  const [gridSize, setGridSize] = useState<GridSize>(DEFAULT_GRID_SIZE);

  useEffect(() => {
    const stored = Number(window.localStorage.getItem(GRID_SIZE_STORAGE_KEY));
    if (GRID_SIZES.includes(stored as GridSize)) setGridSize(stored as GridSize);
  }, []);

  const update = useCallback((next: GridSize) => {
    setGridSize(next);
    try {
      window.localStorage.setItem(GRID_SIZE_STORAGE_KEY, String(next));
    } catch {
      // Private mode / quota. The setting still applies for this session.
    }
  }, []);

  return [gridSize, update];
}

function EmptyState({ kind }: { kind: "image" | "video" | "audio" }) {
  const t = useTranslations("studio");
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-4 text-center">
      <div className="grid size-14 place-items-center rounded-2xl bg-surface-3">
        <Sparkle weight="fill" className="size-6 text-brand-green" />
      </div>
      <h1 className="mt-5 text-2xl font-semibold tracking-tight">{t("startNewProject")}</h1>
      <p className="mt-2 max-w-md text-muted-foreground">
        {t(kind === "video" ? "emptyPromptVideo" : kind === "audio" ? "emptyPromptAudio" : "emptyPromptImage")}
      </p>
    </div>
  );
}

/** In-flight / failed generation placeholders, docked above the masonry. */
function PendingStrip({
  pending,
  onDismiss,
  onEditRetry,
}: {
  pending: PendingGeneration[];
  onDismiss: (jobId: string) => void;
  /** Put the failed run's prompt, model, settings and attachments back in the composer. */
  onEditRetry: (jobId: string) => void;
}) {
  const t = useTranslations("studio");
  // The failed tile holds a title and one line; the rest (the full
  // sentence, whether credits came back, the provider's own words) opens
  // in a dialog so the grid never has to fit a paragraph.
  const [detailFor, setDetailFor] = useState<string | null>(null);
  const detail = detailFor ? pending.find((p) => p.jobId === detailFor) : undefined;
  if (pending.length === 0) return null;
  return (
    <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
      {pending.map((p) => (
        <div
          key={p.jobId}
          className={cn(
            "relative flex aspect-square flex-col items-center justify-center gap-2 overflow-hidden rounded-xl bg-surface-2 p-3 text-center",
            p.status !== "failed" && "animate-pulse",
          )}
        >
          {p.status === "failed" ? (
            (() => {
              const copy = describeJobError(t, {
                reason: p.errorReason,
                params: p.errorParams,
                message: p.error,
              });
              return (
                <>
                  <Warning weight="fill" className={cn("size-6", copy.fixable ? "text-amber-400" : "text-status-red")} />
                  <p className="text-xs font-semibold text-foreground">{copy.title}</p>
                  <p className="line-clamp-3 text-[11px] text-muted-foreground">{copy.body}</p>
                  {p.refunded && (
                    <p className="text-[11px] font-medium text-status-green">{t("jobError.refunded")}</p>
                  )}
                  <div className="mt-1 flex flex-wrap items-center justify-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onEditRetry(p.jobId)}
                      className="inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90"
                    >
                      <ArrowCounterClockwise className="size-3.5" />
                      {t("jobError.editRetry")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setDetailFor(p.jobId)}
                      className="inline-flex items-center gap-1 rounded-md bg-surface-3 px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-surface-1"
                    >
                      <Info className="size-3.5" />
                      {t("jobError.details")}
                    </button>
                  </div>
                  <button
                    type="button"
                    aria-label={t("dismiss")}
                    onClick={() => onDismiss(p.jobId)}
                    className="absolute end-2 top-2 grid size-6 place-items-center rounded-full bg-black/60 text-white transition-colors hover:bg-black"
                  >
                    <X className="size-3.5" weight="bold" />
                  </button>
                </>
              );
            })()
          ) : (
            <>
              <CircleNotch className="size-6 animate-spin text-primary" />
              <p className="text-xs font-medium text-foreground">
                {p.status === "queued" ? t("queued") : t("generating")}
              </p>
              {p.stageLabel && (
                <p className="line-clamp-1 text-[11px] text-muted-foreground">{p.stageLabel}</p>
              )}
              {p.status === "processing" && typeof p.stageProgress === "number" && (
                <div className="absolute inset-x-3 bottom-3 h-1 overflow-hidden rounded-full bg-black/40">
                  <div
                    className="h-full rounded-full bg-primary transition-[width]"
                    style={{ width: `${Math.round(p.stageProgress * 100)}%` }}
                  />
                </div>
              )}
            </>
          )}
        </div>
      ))}
      {detail && detail.status === "failed" && (
        <JobErrorDialog
          pending={detail}
          onClose={() => setDetailFor(null)}
          onDismiss={() => { onDismiss(detail.jobId); setDetailFor(null); }}
          onEditRetry={() => { onEditRetry(detail.jobId); setDetailFor(null); }}
        />
      )}
    </div>
  );
}

/** The whole story behind one failed run: what happened, what to do, whether credits came back. */
function JobErrorDialog({
  pending,
  onClose,
  onDismiss,
  onEditRetry,
}: {
  pending: PendingGeneration;
  onClose: () => void;
  onDismiss: () => void;
  onEditRetry: () => void;
}) {
  const t = useTranslations("studio");
  const copy = describeJobError(t, {
    reason: pending.errorReason,
    params: pending.errorParams,
    message: pending.error,
  });
  // The provider's own sentence is only worth showing when it says more
  // than the translated one — i.e. when the cause was not recognised.
  const technical = pending.errorReason ? undefined : copy.technical;
  return (
    <Modal label={copy.title} onClose={onClose} className="max-w-md">
      <div className="flex flex-col gap-4 p-5">
        <div className="flex items-start gap-3">
          <span className={cn("grid size-9 shrink-0 place-items-center rounded-full", copy.fixable ? "bg-amber-400/15 text-amber-400" : "bg-status-red/15 text-status-red")}>
            <Warning weight="fill" className="size-5" />
          </span>
          <div className="min-w-0">
            <h2 className="text-base font-semibold">{copy.title}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{copy.body}</p>
          </div>
        </div>
        {pending.refunded && (
          <p className="rounded-lg bg-status-green/10 px-3 py-2 text-sm font-medium text-status-green">
            {t("jobError.refunded")}
          </p>
        )}
        {copy.policy && (
          // A new tab, so the prompt and attachments behind this dialog stay put.
          <Link
            href="/content-policy"
            target="_blank"
            rel="noopener"
            className="self-start text-sm font-medium text-foreground underline underline-offset-4 hover:opacity-80"
          >
            {t("jobError.policyLink")}
          </Link>
        )}
        {technical && (
          <details className="rounded-lg bg-surface-2 px-3 py-2 text-xs text-muted-foreground">
            <summary className="cursor-pointer font-medium text-foreground">{t("jobError.technical")}</summary>
            <p className="mt-2 break-words font-mono">{technical}</p>
          </details>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onDismiss} className="rounded-lg px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground">
            {t("dismiss")}
          </button>
          <button type="button" onClick={onClose} className="rounded-lg bg-surface-3 px-3 py-2 text-sm font-medium text-foreground transition-colors hover:bg-surface-2">
            {t("close")}
          </button>
          <button type="button" onClick={onEditRetry} className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90">
            <ArrowCounterClockwise className="size-4" />
            {t("jobError.editRetry")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function ProjectView({
  project,
  assets,
  pending,
  onDismissPending,
  onEditRetry,
  onAttach,
  composerMode,
  onAssetInfo,
  onAssetReuse,
  onToggleFavorite,
  onAssetDelete,
  onTurnToVideo,
  onMakeFinal,
  finalizingAssetId,
  reusingAssetId,
  gridSize,
  selectedIds,
  onToggleSelect,
}: {
  project: StudioProject;
  assets: Asset[];
  pending: PendingGeneration[];
  onDismissPending: (jobId: string) => void;
  onEditRetry: (jobId: string) => void;
  onAttach: (a: Asset) => void;
  composerMode: ComposerMode;
  onAssetInfo: (a: Asset) => void;
  onAssetReuse: (a: Asset) => void;
  onToggleFavorite: (a: Asset) => void;
  onAssetDelete: (a: Asset) => void;
  onTurnToVideo: (a: Asset) => void;
  onMakeFinal: (a: Asset) => void;
  finalizingAssetId: string | null;
  reusingAssetId: string | null;
  gridSize: GridSize;
  selectedIds: string[];
  onToggleSelect: (id: string) => void;
}) {
  const t = useTranslations("studio");
  const timeLabel = useTimeLabel();
  // The centred title block is an EMPTY STATE, not a header: it explains
  // what the canvas is for while there is nothing on it. The project name
  // and asset count also live in the top bar, so once the first
  // generation lands this is pure duplication pushing the work down the
  // page — the moment there is something to look at, the explanation goes.
  const showIntro = assets.length === 0 && pending.length === 0;
  return (
    <div>
      {showIntro && (
        <div className="flex flex-col items-center py-8 text-center">
          <div className="grid size-12 place-items-center rounded-2xl bg-surface-3">
            <Sparkle weight="fill" className="size-5 text-brand-green" />
          </div>
          <h1 className="mt-4 text-2xl font-semibold tracking-tight">{project.name}</h1>
          <p className="mt-1 max-w-md text-sm text-muted-foreground">{t("projectHint")}</p>
          <p className="mt-3 text-xs text-muted-foreground">
            {t("assetsUpdated", { count: assets.length, time: timeLabel(project.updatedAt) })}
          </p>
        </div>
      )}
      <PendingStrip pending={pending} onDismiss={onDismissPending} onEditRetry={onEditRetry} />
      <Masonry
        assets={assets}
        onAssetClick={onAttach}
        composerMode={composerMode}
        onAssetInfo={onAssetInfo}
        onAssetReuse={onAssetReuse}
        onToggleFavorite={onToggleFavorite}
        onAssetDelete={onAssetDelete}
        onTurnToVideo={onTurnToVideo}
        onMakeFinal={onMakeFinal}
        finalizingAssetId={finalizingAssetId}
        reusingAssetId={reusingAssetId}
        gridSize={gridSize}
        selectedIds={selectedIds}
        onToggleSelect={onToggleSelect}
      />
    </div>
  );
}

export function Workspace({ kind }: { kind: "image" | "video" | "audio" }) {
  const t = useTranslations("studio");
  const {
    folders,
    activeProject,
    activeAssets,
    activeAssetsLoading,
    addAttachment,
    pending,
    dismissPending,
    selectedAssetIds,
    toggleAssetSelection,
    reuseSetup,
    reuseGeneration,
    setAssetsFavorite,
    deleteAssets,
    startImageToVideo,
    startGeneration,
    composerMode,
    requestVoiceSource,
  } = useStudio();

  const [filter, setFilter] = useState<CanvasFilter>("all");

  // A tile's attach action depends on the composer showing: on the Audio
  // surface an audio clip becomes the voice changer's source; everywhere
  // else the asset joins the prompt's attachments.
  const handleAttach = useCallback(
    (a: Asset) => {
      if (composerMode === "audio" && a.type === "audio") {
        requestVoiceSource(a.src, `clip-${a.id.slice(0, 8)}.mp3`);
        return;
      }
      addAttachment(a);
    },
    [composerMode, requestVoiceSource, addAttachment],
  );
  const [gridSize, setGridSize] = useGridSize();

  const toggleFavorite = useCallback(
    (a: Asset) => setAssetsFavorite([a.id], !a.favorited),
    [setAssetsFavorite],
  );

  // Single-tile delete from the ⋯ menu — the same optimistic path the
  // selection bar uses, so the two behave identically.
  const handleDelete = useCallback(
    (a: Asset) => deleteAssets(a.projectId, [a.id]),
    [deleteAssets],
  );

  // "Turn into video" — the composer sits at the bottom of this same
  // page, so no navigation: the baton flips it to video mode with the
  // image attached as the start frame.
  const handleTurnToVideo = useCallback(
    (a: Asset) => startImageToVideo(a.src),
    [startImageToVideo],
  );

  // Make the full-quality final from a Draft-mode tile. The final carries
  // no prompt or media of its own — the provider reuses the draft's — so
  // the request is just the draft's job and model; it files into this
  // project and shows as a pending tile like any other generation.
  const [finalizingAssetId, setFinalizingAssetId] = useState<string | null>(null);
  const showSubmitError = useSubmitErrorToast();
  const handleMakeFinal = useCallback(
    async (a: Asset) => {
      if (!a.draft || finalizingAssetId) return;
      setFinalizingAssetId(a.id);
      try {
        await startGeneration({
          kind: "video",
          count: 1,
          input: { modelKey: a.draft.modelKey, prompt: "", fromDraftJobId: a.draft.jobId },
        });
        toast.success(t("finalStarted"));
      } catch (err) {
        if (err instanceof JobSubmissionError && err.code === "draft_already_finalized") {
          toast.info(t("finalAlreadyRequested"));
        } else if (err instanceof JobSubmissionError && err.code === "draft_expired") {
          toast.error(t("draftExpired"));
        } else {
          showSubmitError(err, { fallback: t("finalFailed") });
        }
      } finally {
        setFinalizingAssetId(null);
      }
    },
    [finalizingAssetId, showSubmitError, startGeneration, t],
  );

  // Which asset the details slide-over is showing, if any.
  const [infoAssetId, setInfoAssetId] = useState<string | null>(null);
  const infoAsset = infoAssetId ? activeAssets.find((a) => a.id === infoAssetId) : undefined;

  // Re-use straight from a tile. The masonry only holds an `Asset`, but
  // restoring a setup needs the full provenance, so fetch it first — the
  // button shows a spinner for that hop rather than appearing inert.
  const [reusingAssetId, setReusingAssetId] = useState<string | null>(null);
  const handleReuse = useCallback(
    async (a: Asset) => {
      if (!activeProject || reusingAssetId) return;
      setReusingAssetId(a.id);
      try {
        const detail = await getSDK().projects.getAsset(activeProject.id, a.id);
        // Template-made assets carry no user prompt, so there is nothing
        // to restore — say so instead of silently doing nothing. A
        // voice-changer run has no prompt either, but its recording and
        // voice are a setup.
        if (!detail.generation?.prompt && !detail.generation?.audio) {
          toast.error(t("reuseNothingToRestore"));
          return;
        }
        reuseSetup(detail);
      } catch {
        toast.error(t("detailsUnavailable"));
      } finally {
        setReusingAssetId(null);
      }
    },
    [activeProject, reusingAssetId, reuseSetup, t],
  );

  // "Edit & retry" on a failed run: the server still has everything the
  // run was made from, so the composer gets it all back — prompt, model,
  // settings and attachments — and the failed tile goes away.
  const handleEditRetry = useCallback(
    async (jobId: string) => {
      const failed = pending.find((p) => p.jobId === jobId);
      try {
        const gen = await getSDK().generation.getJobSetup(jobId);
        reuseGeneration(gen.kind ?? failed?.kind ?? "image", gen);
        dismissPending(jobId);
      } catch {
        toast.error(t("jobError.setupUnavailable"));
      }
    },
    [pending, reuseGeneration, dismissPending, t],
  );

  const kindCounts = useMemo(
    () => ({
      image: activeAssets.filter((a) => a.type === "image").length,
      video: activeAssets.filter((a) => a.type === "video").length,
      audio: activeAssets.filter((a) => a.type === "audio").length,
      favorite: activeAssets.filter((a) => a.favorited).length,
    }),
    [activeAssets],
  );
  const visibleAssets = useMemo(() => {
    if (filter === "all") return activeAssets;
    // `favorite` is not an asset TYPE, so it cannot go through the same
    // comparison as image/video — it reads a different field entirely.
    if (filter === "favorite") return activeAssets.filter((a) => a.favorited);
    return activeAssets.filter((a) => a.type === filter);
  }, [activeAssets, filter]);

  // A filter that hides everything is a dead end the user can't diagnose
  // from an empty canvas — drop back to All when the thing they picked
  // stops existing (last video deleted, last favourite un-hearted,
  // project switched).
  useEffect(() => {
    if (filter !== "all" && kindCounts[filter] === 0) setFilter("all");
  }, [filter, kindCounts]);

  const projectPending = activeProject
    ? pending.filter((p) => p.projectId === activeProject.id)
    : [];
  const isEmpty =
    !activeProject ||
    (!activeAssetsLoading && activeAssets.length === 0 && projectPending.length === 0);

  const folderName = activeProject?.folderId
    ? folders.find((f) => f.id === activeProject.folderId)?.name
    : null;

  const downloadAll = () => downloadAssets(activeAssets);

  // The composer floats over the canvas rather than taking a slice of it:
  // on a 13" laptop an in-flow dock with attachments and a long prompt
  // left the grid a couple of hundred pixels tall. The canvas gets bottom
  // padding equal to the dock's live height instead, so the last row still
  // scrolls fully clear of it and nothing is ever hidden underneath.
  const dockRef = useRef<HTMLDivElement>(null);
  const [dockHeight, setDockHeight] = useState(0);
  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setDockHeight(Math.ceil(entry.contentRect.height));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
      {/* Wrap filters below the project actions on narrow screens. */}
      <div className="flex shrink-0 flex-wrap items-center gap-3 px-4 py-3 sm:px-6">
        <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">
          {folderName && (
            <>
              <span className="hidden truncate text-muted-foreground sm:inline">{folderName}</span>
              <span className="hidden text-muted-foreground sm:inline">/</span>
            </>
          )}
          <span className="truncate font-medium">
            {activeProject ? activeProject.name : t("newProject")}
          </span>
        </div>
        {activeProject && (
          <div className="order-last flex w-full shrink-0 items-center justify-center sm:order-none sm:w-auto">
            <CanvasToolbar
              filter={filter}
              onFilterChange={setFilter}
              gridSize={gridSize}
              onGridSizeChange={setGridSize}
              counts={kindCounts}
            />
          </div>
        )}

        <div className="flex flex-1 shrink-0 items-center justify-end gap-2">
          {!isEmpty && (
            <button
              type="button"
              onClick={downloadAll}
              aria-label={t("downloadAll")}
              className="inline-flex h-10 items-center gap-2 rounded-lg bg-surface-3 px-4 text-sm font-medium text-foreground transition-colors hover:bg-surface-2"
            >
              <DownloadSimple className="size-4" />
              <span className="hidden sm:inline">{t("downloadAll")}</span>
            </button>
          )}
          <button
            type="button"
            aria-label={t("share")}
            className="inline-flex h-10 items-center gap-2 rounded-lg bg-brand-purple px-4 text-sm font-medium text-white transition-opacity hover:opacity-90"
          >
            <ShareNetwork className="size-4" />
            <span className="hidden sm:inline">{t("share")}</span>
          </button>
        </div>
      </div>

      {/* scrollable content — padded past the floating composer */}
      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto px-4 pt-2 sm:px-6",
          // Empty state fills the area and centers vertically; content scrolls from top.
          isEmpty && "flex flex-col",
        )}
        style={{ paddingBottom: dockHeight + 24 }}
      >
        {isEmpty ? (
          <EmptyState kind={composerMode} />
        ) : activeProject && activeAssetsLoading && activeAssets.length === 0 ? (
          <div className="grid grid-cols-2 gap-3 pt-6 sm:grid-cols-3 lg:grid-cols-4">
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} className="aspect-square animate-pulse rounded-xl bg-surface-2" />
            ))}
          </div>
        ) : (
          activeProject && (
            <ProjectView
              project={activeProject}
              assets={visibleAssets}
              pending={projectPending}
              onDismissPending={dismissPending}
              onEditRetry={handleEditRetry}
              onAttach={handleAttach}
              composerMode={composerMode}
              onAssetInfo={(a) => setInfoAssetId(a.id)}
              onAssetReuse={handleReuse}
              onToggleFavorite={toggleFavorite}
              onAssetDelete={handleDelete}
              onTurnToVideo={handleTurnToVideo}
              onMakeFinal={handleMakeFinal}
              finalizingAssetId={finalizingAssetId}
              reusingAssetId={reusingAssetId}
              gridSize={gridSize}
              selectedIds={selectedAssetIds}
              onToggleSelect={toggleAssetSelection}
            />
          )
        )}
      </div>

      {/* Floating composer. The dock itself is transparent and lets clicks
          through to the canvas in the side gutters; only the card catches
          them. Its measured height becomes the canvas's bottom padding. */}
      <div
        ref={dockRef}
        className="pointer-events-none absolute inset-x-0 bottom-0 z-20 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-6"
      >
        <div className="pointer-events-auto mx-auto max-w-4xl">
          <SelectionBar />
          <PromptBar kind={kind} />
        </div>
      </div>
      {activeProject && infoAssetId && (
        <AssetInfoPanel
          projectId={activeProject.id}
          assetId={infoAssetId}
          onClose={() => setInfoAssetId(null)}
          onDownload={() => infoAsset && downloadAsset(infoAsset)}
          favorited={infoAsset?.favorited ?? false}
          onToggleFavorite={() => infoAsset && toggleFavorite(infoAsset)}
          onReuse={(detail) => {
            reuseSetup(detail);
            setInfoAssetId(null);
          }}
          onTurnToVideo={(detail) => {
            startImageToVideo(detail.url);
            setInfoAssetId(null);
          }}
        />
      )}
    </main>
  );
}
