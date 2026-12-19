"use client";

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { useAuth } from "@clerk/nextjs";
import { useRouter } from "@/i18n/navigation";
import { toast } from "sonner";
import {
  Plus,
  Minus,
  Check,
  CaretDown,
  Diamond,
  Timer,
  PencilSimple,
  Sparkle,
  ImageSquare,
  VideoCamera,
  SpeakerHigh,
  SpeakerSlash,
  Warning,
  X,
  FilmStrip,
  ImagesSquare,
  PencilSimpleLine,
  FastForward,
  FilmSlate,
  Scribble,
  CircleNotch,
  CheckCircle,
  ArrowClockwise,
} from "@phosphor-icons/react";
import {
  danglingReferenceTokens,
  detectVideoTaskIntent,
  findReferenceTokens,
  mapReferenceTokens,
  referenceCounts,
  referenceNumbers,
  referenceToken,
  resolveCreditCost,
  type ReferenceKind,
  type VideoTaskIntent,
} from "@clickfy/types";
import {
  ReferencePromptInput,
  type PromptReference,
  type ReferencePromptInputHandle,
} from "@/components/generate/reference-prompt-input";
import type { GenModel } from "@clickfy/sdk";
import { useSubmitErrorToast } from "@/lib/use-submit-error";
import { cn } from "@/lib/utils";
import { useModels } from "@/lib/use-models";
import {
  ASSET_DRAG_TYPE,
  useStudioMaybe,
  type AttachableAsset,
  type PromptAttachment,
  type ComposerMode,
} from "@/components/studio/studio-context";
import { AudioComposer } from "@/components/generate/audio-composer";
import { Menu, MenuSeparator } from "@/components/ui/menu";
import { Badge } from "@/components/ui/badge";
import { MyAssetsModal } from "@/components/media/my-assets-modal";
import { DrawModal } from "@/components/generate/draw-modal";
import { modelLogo } from "@/lib/model-logos";

/* ------------------------------------------------------------------ atoms */

/** Mirrors the file input's `accept`; also enforced on drop. */
const ACCEPTED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const EMPTY_ATTACHMENTS: PromptAttachment[] = [];
/** The hero shows what the product does; the studio also offers Audio. */
/** Generate waits this long for a person check; after that the job verifies inline. */
const VERIFY_GATE_MS = 90_000;

const HERO_MODES = ["image", "video"] as const;
const STUDIO_MODES = ["image", "video", "audio"] as const;
/** Drag payload for reordering an attachment within the tray. */
const ATTACHMENT_REORDER_TYPE = "application/x-clickfy-attachment";
const REF_KINDS: readonly ReferenceKind[] = ["image", "video", "audio"];

/**
 * Per-kind upload ceilings, mirroring the server's (`uploads.ts`
 * `userUploadClass`). Checked BEFORE the upload starts so an oversized
 * file is a toast in 0ms, not a failed request after a progress bar.
 */
const MAX_UPLOAD_MB: Record<"image" | "video" | "audio", number> = {
  image: 50,
  video: 200,
  audio: 15,
};

/**
 * Homepage → studio prompt handoff.
 *
 * The hero renders this same composer without a StudioProvider, so
 * "Generate" there can only navigate. The prompt the visitor already
 * typed rides along in sessionStorage (one tab, survives the Clerk
 * sign-in round trip) and the studio composer picks it up on mount —
 * nobody should have to type their idea twice.
 */
const PENDING_PROMPT_KEY = "clickefy:pendingPrompt";
type PendingPrompt = { prompt: string; kind: "image" | "video" };
function stashPendingPrompt(p: PendingPrompt) {
  try {
    window.sessionStorage.setItem(PENDING_PROMPT_KEY, JSON.stringify(p));
  } catch {
    // Private mode / quota — the visitor simply lands on an empty box.
  }
}
function takePendingPrompt(): PendingPrompt | null {
  try {
    const raw = window.sessionStorage.getItem(PENDING_PROMPT_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(PENDING_PROMPT_KEY);
    const p = JSON.parse(raw) as Partial<PendingPrompt>;
    return typeof p.prompt === "string" && p.prompt.trim()
      ? { prompt: p.prompt, kind: p.kind === "video" ? "video" : "image" }
      : null;
  } catch {
    return null;
  }
}

function uploadKindOf(file: File): "image" | "video" | "audio" {
  if (file.type.startsWith("video/")) return "video";
  if (file.type.startsWith("audio/")) return "audio";
  return "image";
}
/**
 * Provider pixel rules, checked at attach time from the decoded image so
 * a too-small or too-narrow frame is refused instantly instead of after
 * the upload — and after the debit, which is where the provider would
 * have refused it. Returns an i18n key, or null when the image passes.
 */
/** An attach-time refusal, with the file's real measurement so the toast can quote it. */
type ImageProblem =
  | { key: "imageWidthTooLow" | "imageHeightTooLow"; value: number; min: number }
  | { key: "imageWidthTooHigh" | "imageHeightTooHigh"; value: number; max: number }
  | { key: "imageAspectOutOfRange" };

function checkImageConstraints(
  file: File,
  c: { minEdge: number; maxEdge?: number; minAspect: number; maxAspect: number },
): Promise<ImageProblem | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (!w || !h) return resolve(null); // undecodable here — let the server decide
      if (w < c.minEdge) return resolve({ key: "imageWidthTooLow", value: w, min: c.minEdge });
      if (h < c.minEdge) return resolve({ key: "imageHeightTooLow", value: h, min: c.minEdge });
      if (c.maxEdge !== undefined && w > c.maxEdge) return resolve({ key: "imageWidthTooHigh", value: w, max: c.maxEdge });
      if (c.maxEdge !== undefined && h > c.maxEdge) return resolve({ key: "imageHeightTooHigh", value: h, max: c.maxEdge });
      const ratio = w / h;
      if (ratio < c.minAspect || ratio > c.maxAspect) return resolve({ key: "imageAspectOutOfRange" });
      resolve(null);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

/**
 * Multi-shot storyboard (Kling 3.0 family): one prompt and a duration per
 * shot. The sum of the durations must equal the clip length, so the
 * composer keeps them balanced on every change rather than asking the
 * user to do the arithmetic.
 */
type Shot = { id: string; text: string; seconds: number };

/** Split `total` seconds across `count` shots as evenly as whole seconds allow. */
function balancedSeconds(count: number, total: number, min: number): number[] {
  const base = Math.max(min, Math.floor(total / count));
  const out = Array.from({ length: count }, () => base);
  let remainder = total - base * count;
  for (let i = 0; remainder > 0 && i < count; i++) {
    out[i]! += 1;
    remainder -= 1;
  }
  return out;
}

/** Seedance reference-clip formats (models with the matching budget). */
const ACCEPTED_VIDEO_TYPES = ["video/mp4", "video/quicktime"];
const ACCEPTED_AUDIO_TYPES = ["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/wave"];

const PROVIDER_STYLE: Record<string, string> = {
  gemini: "bg-accent-turquoise/20 text-accent-turquoise",
  kling: "bg-brand-purple/25 text-[#b98aff]",
  seedance: "bg-accent-pink/20 text-accent-pink",
  openai: "bg-white/10 text-white",
};

/**
 * Brand mark for a model. Falls back to the old tinted initial when we
 * have no logo for the provider (e.g. a model added server-side before
 * its asset ships) — the picker must never render an empty square.
 */
function ProviderBadge({
  provider,
  modelKey,
  className,
}: {
  provider: string;
  modelKey?: string;
  className?: string;
}) {
  const logo = modelLogo({ provider, modelKey });
  if (logo) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={logo}
        alt=""
        aria-hidden
        className={cn("size-4 shrink-0 object-contain text-foreground", className)}
      />
    );
  }
  return (
    <span
      className={cn(
        "grid size-4 shrink-0 place-items-center rounded text-[10px] font-bold uppercase",
        PROVIDER_STYLE[provider] ?? "bg-surface-2 text-muted-foreground",
        className,
      )}
    >
      {provider.charAt(0)}
    </span>
  );
}

function RatioGlyph({ ratio, className }: { ratio: string; className?: string }) {
  if (ratio === "Auto") {
    return <span className={cn("size-4 rounded-[3px] border-[1.5px] border-dashed border-current", className)} />;
  }
  const [w, h] = ratio.split(":").map(Number);
  if (!w || !h) return <span className={cn("size-4 rounded-[3px] border-[1.5px] border-current", className)} />;
  const scale = 16 / Math.max(w, h);
  return (
    <span
      className={cn("rounded-[3px] border-[1.5px] border-current", className)}
      style={{ width: w * scale, height: h * scale }}
    />
  );
}

function Pill({
  active,
  className,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex h-9 items-center gap-2 rounded-lg border bg-surface-3 px-3 text-sm text-foreground outline-none transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface-1",
        active ? "border-border" : "border-transparent",
        className,
      )}
      {...props}
    />
  );
}

/* --------------------------------------------------------------- dropdown */

/**
 * The composer's pickers open upward from the bar, aligned to their pill.
 * Built on the shared `Menu` rather than a copy of it, so a long list — the
 * full model roster, every Seedance duration — is capped to the room above
 * the bar and scrolls, instead of running off the top of a small screen.
 */
function Dropdown({
  trigger,
  panelClassName,
  children,
}: {
  trigger: (s: { open: boolean; toggle: () => void }) => ReactNode;
  panelClassName?: string;
  children: (h: { close: () => void }) => ReactNode;
}) {
  return (
    <Menu portal side="top" align="start" trigger={trigger} panelClassName={panelClassName}>
      {children}
    </Menu>
  );
}

/** A colored tag inside a menu row ("Draft", "New"), sized to sit on the text line. */
const menuLabelCls = "rounded-md px-1.5 py-0 text-[10px] font-semibold leading-4";

function MenuLabel({ children }: { children: ReactNode }) {
  return <p className="px-2 py-1.5 text-xs font-medium text-muted-foreground">{children}</p>;
}

function MenuItem({
  selected,
  disabled,
  onClick,
  children,
}: {
  selected?: boolean;
  /** Listed, but not available: greyed out and not clickable. */
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      // The panel opens scrolled to this row when the list is long.
      data-selected={selected ? "true" : undefined}
      className={cn(
        "flex w-full items-center gap-3 rounded-lg px-2 py-2 text-sm outline-none transition-colors hover:bg-white/5 focus-visible:bg-white/5",
        selected ? "text-foreground" : "text-muted-foreground",
        disabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
      )}
    >
      {children}
      {selected && <Check weight="bold" className="ms-auto size-4 text-foreground" />}
    </button>
  );
}

/* ------------------------------------------------------------ typewriter */

/**
 * Animated placeholder text: types a phrase, holds, deletes, moves to the next,
 * with a blinking caret. Runs only while `active` (field idle + empty); when it
 * flips off, the display clears so the caller can show a static placeholder.
 * Honors prefers-reduced-motion by showing the first phrase without animating.
 */
function useTypewriterPlaceholder(phrases: string[], active: boolean) {
  const [display, setDisplay] = useState("");

  useEffect(() => {
    if (!active) {
      setDisplay("");
      return;
    }
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setDisplay(phrases[0]);
      return;
    }

    let phraseIndex = 0;
    let charIndex = 0;
    let deleting = false;
    let caretOn = true;
    let typeTimer: ReturnType<typeof setTimeout>;

    const render = () => {
      const phrase = phrases[phraseIndex];
      setDisplay(phrase.slice(0, charIndex) + (caretOn ? "▏" : ""));
    };

    const tick = () => {
      const phrase = phrases[phraseIndex];
      if (!deleting) {
        charIndex += 1;
        if (charIndex >= phrase.length) {
          deleting = true;
          typeTimer = setTimeout(tick, 1600); // hold on the full phrase
        } else {
          typeTimer = setTimeout(tick, 55);
        }
      } else {
        charIndex -= 1;
        if (charIndex <= 0) {
          charIndex = 0;
          deleting = false;
          phraseIndex = (phraseIndex + 1) % phrases.length;
          typeTimer = setTimeout(tick, 350); // pause before the next phrase
        } else {
          typeTimer = setTimeout(tick, 28);
        }
      }
      render();
    };

    const caretTimer = setInterval(() => {
      caretOn = !caretOn;
      render();
    }, 530);

    render();
    typeTimer = setTimeout(tick, 350);

    return () => {
      clearTimeout(typeTimer);
      clearInterval(caretTimer);
    };
  }, [active, phrases]);

  return display;
}

/* ------------------------------------------------------------ attachment */

/**
 * A single labelled frame slot (start / end).
 *
 * Frames are positional on every provider that supports them, so the UI
 * has to say which is which — dropping two images into an unlabelled
 * strip and hoping the order is right is how you get a video that runs
 * backwards.
 */
function FrameSlot({
  label,
  hint,
  attachment,
  onPick,
  onRemove,
  removeLabel,
  disabled,
  compact,
}: {
  label: string;
  hint?: string;
  attachment?: PromptAttachment;
  onPick: () => void;
  onRemove: () => void;
  removeLabel: string;
  disabled?: boolean;
  /** Tighter box for narrow viewports. */
  compact?: boolean;
}) {
  // Short viewports (13" laptops) take the compact box too.
  const box = compact ? "size-16" : "size-20 [@media(max-height:720px)]:size-16";
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline gap-1.5">
        <span className="text-xs font-medium text-foreground">{label}</span>
        {hint && <span className="text-[10px] text-muted-foreground">{hint}</span>}
      </div>
      {attachment ? (
        <div
          className={cn(
            "group/att relative overflow-hidden rounded-xl border border-border bg-surface-3",
            box,
          )}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={attachment.previewUrl}
            alt=""
            className={cn(
              "size-full object-cover transition-opacity",
              attachment.status !== "ready" && "opacity-40",
            )}
          />
          {attachment.status === "uploading" && (
            <div className="absolute inset-x-1.5 bottom-1.5 h-1 overflow-hidden rounded-full bg-black/50">
              <div
                className="h-full rounded-full bg-primary transition-[width]"
                style={{ width: `${Math.round(attachment.progress * 100)}%` }}
              />
            </div>
          )}
          {attachment.status === "error" && (
            <div className="absolute inset-0 grid place-items-center bg-black/50">
              <Warning weight="fill" className="size-4 text-status-red" />
            </div>
          )}
          <button
            type="button"
            aria-label={removeLabel}
            onClick={onRemove}
            className="absolute end-1 top-1 grid size-5 place-items-center rounded-full bg-black/70 text-white touch-visible opacity-0 transition-opacity group-hover/att:opacity-100 focus-visible:opacity-100"
          >
            <X className="size-3" />
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={onPick}
          disabled={disabled}
          className={cn(
            "grid place-items-center rounded-xl border border-dashed border-border bg-surface-3/50 text-muted-foreground outline-none transition-colors hover:border-primary/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface-1 disabled:opacity-30 disabled:hover:border-border",
            box,
          )}
        >
          <Plus className={compact ? "size-4" : "size-5"} />
        </button>
      )}
    </div>
  );
}

/**
 * The attachment's number within its kind — the `N` in `@ImageN`. A
 * button: tapping inserts the token at the prompt's caret, and
 * Alt+Arrow moves the attachment within its group.
 */
function RefNumberBadge({
  n,
  label,
  onInsert,
  onMove,
}: {
  n: number;
  label: string;
  onInsert: () => void;
  onMove?: (delta: -1 | 1) => void;
}) {
  return (
    <button
      type="button"
      onClick={onInsert}
      aria-label={label}
      title={label}
      aria-keyshortcuts={onMove ? "Alt+ArrowLeft Alt+ArrowRight" : undefined}
      onKeyDown={(e) => {
        if (!onMove || !e.altKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
        e.preventDefault();
        // Arrow keys are physical; "earlier" is leftward only in LTR.
        const rtl = getComputedStyle(e.currentTarget).direction === "rtl";
        const towardsLeft = e.key === "ArrowLeft";
        onMove(towardsLeft !== rtl ? -1 : 1);
      }}
      className="grid h-4 min-w-4 shrink-0 place-items-center rounded bg-black/75 px-1 text-[10px] font-semibold tabular-nums text-white outline-none transition-colors hover:bg-primary hover:text-primary-foreground focus-visible:ring-2 focus-visible:ring-primary"
    >
      {n}
    </button>
  );
}

function AttachmentThumb({
  attachment,
  onRemove,
  removeLabel,
  compact,
  refBadge,
  verifyBadge,
}: {
  attachment: PromptAttachment;
  onRemove: () => void;
  removeLabel: string;
  compact?: boolean;
  /** Number badge, when attachments are references the prompt can name. */
  refBadge?: React.ReactNode;
  /** Seedance's person check, shown in the bottom corner. */
  verifyBadge?: React.ReactNode;
}) {
  // Audio has no frame to show — a labelled chip beats a broken <img>.
  if (attachment.kind === "audio") {
    return (
      <div
        className={cn(
          "group/att relative flex items-center gap-1.5 overflow-hidden rounded-lg bg-surface-3 px-2",
          compact ? "h-11 max-w-32" : "h-14 max-w-40 [@media(max-height:720px)]:h-11",
          attachment.status !== "ready" && "opacity-60",
        )}
      >
        {refBadge}
        <SpeakerHigh weight="fill" className="size-4 shrink-0 text-accent-turquoise" />
        <span className="min-w-0 flex-1 truncate text-[11px] text-foreground">
          {attachment.name ?? "audio"}
        </span>
        {attachment.durationSec != null && (
          <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
            {Math.round(attachment.durationSec)}s
          </span>
        )}
        {attachment.status === "error" && (
          <Warning weight="fill" className="size-3.5 shrink-0 text-status-red" />
        )}
        <button
          type="button"
          aria-label={removeLabel}
          onClick={onRemove}
          className="grid size-4 shrink-0 place-items-center rounded-full bg-black/60 text-white transition-colors hover:bg-black"
        >
          <X className="size-2.5" weight="bold" />
        </button>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "group/att relative overflow-hidden rounded-lg bg-surface-3",
        compact ? "size-11" : "size-14 [@media(max-height:720px)]:size-11",
      )}
    >
      {attachment.kind === "video" ? (
        <video
          src={attachment.previewUrl}
          muted
          playsInline
          preload="metadata"
          draggable={false}
          className={cn(
            "size-full object-cover transition-opacity",
            attachment.status !== "ready" && "opacity-40",
          )}
        />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={attachment.previewUrl}
          alt=""
          draggable={false}
          className={cn(
            "size-full object-cover transition-opacity",
            attachment.status !== "ready" && "opacity-40",
          )}
        />
      )}
      {refBadge && <div className="absolute start-0.5 top-0.5">{refBadge}</div>}
      {attachment.kind === "video" && attachment.durationSec != null && (
        <span className="pointer-events-none absolute bottom-0.5 start-0.5 rounded bg-black/70 px-1 text-[9px] tabular-nums text-white">
          {Math.round(attachment.durationSec)}s
        </span>
      )}
      {verifyBadge && <div className="absolute bottom-0.5 end-0.5">{verifyBadge}</div>}
      {attachment.status === "uploading" && (
        <div className="absolute inset-x-1 bottom-1 h-1 overflow-hidden rounded-full bg-black/50">
          <div
            className="h-full rounded-full bg-primary transition-[width]"
            style={{ width: `${Math.round(attachment.progress * 100)}%` }}
          />
        </div>
      )}
      {attachment.status === "error" && (
        <div className="absolute inset-0 grid place-items-center bg-black/50">
          <Warning weight="fill" className="size-4 text-status-red" />
        </div>
      )}
      <button
        type="button"
        aria-label={removeLabel}
        onClick={onRemove}
        className="absolute end-0.5 top-0.5 grid size-4 place-items-center rounded-full bg-black/75 text-white transition-colors hover:bg-black"
      >
        <X className="size-2.5" weight="bold" />
      </button>
    </div>
  );
}

/**
 * Seedance's person rule, in the thumbnail's corner: a spinner while the
 * attachment is being checked or registered, a tick once BytePlus accepted
 * it, and a retry button when it refused. Nothing for attachments without
 * a person — they go to the model as they are.
 */
function VerifyBadge({
  verification,
  onRetry,
  labels,
}: {
  verification: NonNullable<PromptAttachment["verification"]>;
  onRetry: () => void;
  labels: { verifying: string; verified: string; failed: string; retry: string };
}) {
  const { status, error } = verification;
  if (status === "checking" || status === "verifying") {
    return (
      <span
        title={labels.verifying}
        className="grid size-4 place-items-center rounded-full bg-black/70 text-white"
      >
        <CircleNotch className="size-3 animate-spin" weight="bold" />
      </span>
    );
  }
  if (status === "verified") {
    return (
      <span title={labels.verified} className="grid size-4 place-items-center rounded-full bg-black/70">
        <CheckCircle className="size-3.5 text-status-green" weight="fill" />
      </span>
    );
  }
  if (status === "failed") {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRetry();
        }}
        title={error ? `${labels.failed}: ${error}` : labels.failed}
        aria-label={labels.retry}
        className="grid size-4 place-items-center rounded-full bg-status-red text-white transition-colors hover:bg-status-red/80"
      >
        <ArrowClockwise className="size-2.5" weight="bold" />
      </button>
    );
  }
  return null;
}

/* --------------------------------------------------------------- component */

/**
 * `size` scales the composer without forking it — the marketing hero and
 * the studio render THE SAME component so the two can never drift apart
 * visually or behaviourally. `compact` steps every control down one notch
 * (pills 36→32px, generate 44→36px, thumbs 56→44px) for the hero card,
 * where the bar sits under a headline rather than being the primary
 * surface. Everything else — controls, model roster, behaviour — is
 * identical.
 */
export function PromptBar({
  kind = "image",
  size = "default",
  animatedPlaceholder = false,
}: {
  kind?: ComposerMode;
  size?: "default" | "compact";
  /**
   * Cycle example prompts as a typewriter while the field is idle.
   *
   * This is marketing copy: on the homepage it shows a visitor what the
   * product can do. Inside the studio the user already knows, and text
   * that types and deletes itself next to the box they are trying to
   * think in is a distraction — so the studio gets a plain, static hint.
   */
  animatedPlaceholder?: boolean;
} = {}) {
  const t = useTranslations("promptbar");
  const showSubmitError = useSubmitErrorToast();
  const compact = size === "compact";
  // Class overrides rather than conditional markup: `cn` runs tailwind-merge,
  // so these reliably beat the base utilities they conflict with.
  const pillCls = compact ? "h-8 gap-1.5 px-2.5 text-xs" : undefined;
  const router = useRouter();
  const locale = useLocale();
  const localeDir = locale === "ar" ? "rtl" : "ltr";
  const { isLoaded, isSignedIn } = useAuth();
  // Null on the marketing page (no StudioProvider) — the bar then acts
  // as a CTA into the studio instead of generating in place.
  const studio = useStudioMaybe();
  // Image | Video | Audio. Inside the studio the mode lives in the context
  // so the canvas knows which surface is showing (a tile's attach action
  // depends on it); the marketing hero keeps it local.
  const [localMode, setLocalMode] = useState<ComposerMode>(kind);
  const mode: ComposerMode = studio ? studio.composerMode : localMode;
  const setMode = studio ? studio.setComposerMode : setLocalMode;
  const isVideo = mode === "video";
  const isAudio = mode === "audio";

  // The routes are entry points that preset the mode. /create,
  // /create-video and /audio share this component at the same position
  // in the tree, so a client-side nav between them re-renders rather
  // than remounts — without this sync the composer would stay on
  // whichever mode it was opened with. `kind` only changes on a route
  // change, so it never fights the user's own toggle.
  useEffect(() => {
    setMode(kind);
  }, [kind, setMode]);

  // The Audio surface has its own roster; this bar's model state idles
  // on the image list while that surface is showing.
  const { models, pickerModels, isLoading: modelsLoading } = useModels(isAudio ? "image" : mode);
  // Stable identity for the no-studio (marketing hero) case, so effects
  // depending on `attachments` don't re-run on every render there.
  const attachments = studio?.attachments ?? EMPTY_ATTACHMENTS;

  // Selected model tracked by key so it survives roster refetches.
  const [modelKey, setModelKey] = useState<string | null>(null);
  const model: GenModel | null =
    models.find((m) => m.modelKey === modelKey) ?? models[0] ?? null;

  const [aspect, setAspect] = useState("Auto");
  const [duration, setDuration] = useState<number | null>(null);
  // Tier keys are provider vocabulary, not a fixed set: Kling speaks
  // std/pro/4k, Gemini speaks 512/1K/2K/4K, GPT Image speaks low/medium/high.
  // The roster is the authority on which keys are valid for a model.
  const [tier, setTier] = useState<string | null>(null);
  const [sound, setSound] = useState(false);
  // Draft mode (Seedance 2.5): a cheap preview at the model's draft tier;
  // the full-quality final is made from the finished draft's tile.
  const [draft, setDraft] = useState(false);
  const [count, setCount] = useState(1);
  const [drawOpen, setDrawOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  /**
   * Which kind of input the user is supplying.
   *
   * Some models accept only one kind; Seedance accepts frames OR
   * references but forbids mixing them in a single request, so this is
   * a choice rather than coexisting affordances. `edit` / `extend` are
   * Seedance 2.5's omni sub-tasks: a source video plus an instruction
   * prompt, riding the same reference plumbing.
   */
  // The edit/extend hint the user dismissed, so it doesn't keep reappearing
  // while they finish typing the same prompt.
  const [dismissedTaskIntent, setDismissedTaskIntent] = useState<VideoTaskIntent | null>(null);
  const [attachMode, setAttachMode] = useState<
    "frames" | "references" | "edit" | "extend"
  >("references");
  // Multi-shot storyboard. Empty = a single shot (the plain textarea);
  // two or more = one row per shot in the same slot. `prompt` stays the
  // single-shot source of truth so nothing else in the file changes.
  const [shots, setShots] = useState<Shot[]>([]);
  const shotSeq = useRef(1);

  const MAX_OUTPUTS = 4;
  // Video providers (Kling) REQUIRE an explicit aspect ratio for
  // text-to-video — "Auto" is an image-only affordance. Offering it on
  // video caused provider 400s with the credits already debited.
  const aspects = useMemo(
    () =>
      model?.kind === "video"
        ? (model?.aspectRatios ?? [])
        : ["Auto", ...(model?.aspectRatios ?? [])],
    [model],
  );

  // When the mode flips, fall back to that roster's first model. Draw is
  // image-only, so a modal left open would survive onto a surface whose
  // button no longer exists.
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    setModelKey(null);
    setDrawOpen(false);
  }, [isVideo]);

  // Snap dependent knobs to the selected model's capabilities.
  const activeModelKey = model?.modelKey;
  useEffect(() => {
    if (!model) return;
    setAspect((prev) => {
      if (model.kind === "video") {
        // No "Auto" on video — snap to a concrete, supported ratio.
        return model.aspectRatios.includes(prev)
          ? prev
          : (model.aspectRatios[0] ?? "16:9");
      }
      return prev !== "Auto" && !model.aspectRatios.includes(prev) ? "Auto" : prev;
    });
    setDuration((prev) =>
      model.durations.length === 0
        ? null
        : prev != null && model.durations.includes(prev)
          ? prev
          : model.durations[0],
    );
    setTier(model.tiers?.length ? (model.defaultTier ?? model.tiers[0].mode) : null);
    // Sound is ON by default wherever the model can produce it. A silent
    // clip from a model that speaks is the surprise, not the audio — and
    // the price on the button already reflects the audio rate. Tiers that
    // cannot carry audio (`soundGated`) keep the toggle inert until the
    // user picks one that can, at which point it lights up on its own.
    setSound(!!model.supportsSound);
    // A draft is one model's feature; a new model starts at full quality.
    setDraft(false);
    // Snap to the mode this model actually supports. Models offering both
    // ("seedance") open in References: it is the richer, more common
    // input — images, clips and audio that steer the result — while
    // start/end frames are the special case a user switches to on purpose.
    // Models with a genuine reference input — Seedance's omni references,
    // Kling 3 Omni / O1's `refer_image` — open in References. Frames-only
    // models have nothing to choose.
    setAttachMode(
      model.attachments === "frames" && !model.supportsReferenceMode ? "frames" : "references",
    );
    // A storyboard belongs to the model it was written for; a model
    // without multi-shot would fold it into one prompt.
    setShots((prev) => (model.multiShot ? prev : []));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the model identity, not the object
  }, [activeModelKey]);

  const [prompt, setPrompt] = useState("");

  // Inside the studio, pick up a prompt the visitor typed on the homepage
  // (see `stashPendingPrompt`). Runs once per mount; the route already
  // matches the mode the hero was in, so only the text needs restoring.
  const hasStudio = !!studio;
  useEffect(() => {
    if (!hasStudio) return;
    const pendingPrompt = takePendingPrompt();
    if (pendingPrompt) setPrompt(pendingPrompt.prompt);
  }, [hasStudio]);

  // ── Re-use: restore a past generation's setup ────────────────────
  //
  // Three commits, because each step invalidates the next:
  //
  //   1. MODE   — `useModels(mode)` filters the roster by image/video, so
  //               a video model is not even in the list until the mode
  //               flips. Flipping it also resets the selected model.
  //   2. MODEL  — selecting a model resets its dependent knobs (aspect,
  //               duration, tier, sound) from that model's defaults.
  //   3. KNOBS  — only now can the restored values survive.
  //
  // Collapsing these would let each reset wipe what the previous step
  // just wrote, which is how re-using a video used to land in the image
  // composer with an image model.
  //
  // ⚠️ These three effects MUST stay declared below the mode-flip and
  // model-change effects above. React runs effects in declaration order
  // within a commit, and that is precisely what lets a restore overwrite
  // the reset it races. Move this block up and re-use breaks silently.
  const pendingSetup = studio?.pendingSetup ?? null;
  const clearPendingSetup = studio?.clearPendingSetup;
  const [setupStage, setSetupStage] = useState<"idle" | "mode" | "model" | "knobs">("idle");

  useEffect(() => {
    if (!pendingSetup || setupStage !== "idle") return;
    if (pendingSetup.kind === "audio") {
      // The Audio surface reads the setup itself and clears the baton;
      // this bar only has to show it.
      setMode("audio");
      return;
    }
    setSetupStage("mode");
  }, [pendingSetup, setupStage, setMode]);

  useEffect(() => {
    if (!pendingSetup || setupStage !== "mode") return;
    setPrompt(pendingSetup.prompt);
    setMode(pendingSetup.kind);
    setSetupStage("model");
  }, [pendingSetup, setupStage, setMode]);

  useEffect(() => {
    if (!pendingSetup || setupStage !== "model") return;
    // Wait for the roster of the NEW mode to arrive; picking from a
    // stale list would fail the lookup exactly as before.
    if (modelsLoading) return;
    if (pendingSetup.modelKey && models.some((m) => m.modelKey === pendingSetup.modelKey)) {
      setModelKey(pendingSetup.modelKey);
    }
    setSetupStage("knobs");
  }, [pendingSetup, setupStage, models, modelsLoading]);

  useEffect(() => {
    if (!pendingSetup || setupStage !== "knobs") return;
    if (pendingSetup.aspectRatio) setAspect(pendingSetup.aspectRatio);
    if (pendingSetup.quality) setTier(pendingSetup.quality);
    if (pendingSetup.duration != null) setDuration(pendingSetup.duration);
    if (pendingSetup.sound != null) setSound(pendingSetup.sound);
    for (const url of pendingSetup.referenceUrls) {
      studio?.addAttachment({ id: `reuse-${url}`, type: "image", src: url });
    }
    setSetupStage("idle");
    clearPendingSetup?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per restore
  }, [pendingSetup, setupStage]);

  const [focused, setFocused] = useState(false);
  const [assetsOpen, setAssetsOpen] = useState(false);
  const basePlaceholder = t(isVideo ? "placeholderVideo" : "placeholderImage");
  const examples = useMemo(
    () => t.raw(isVideo ? "examplesVideo" : "examplesImage") as string[],
    [t, isVideo],
  );
  // Animate only while the field is idle and empty; static hint once
  // focused — and only at all where the caller asked for it.
  const animate = animatedPlaceholder && !focused && prompt.length === 0;
  const typedPlaceholder = useTypewriterPlaceholder(examples, animate);

  const selectedTier = model?.tiers?.find((x) => x.mode === tier) ?? null;
  // A draft is served — and billed — at the model's draft tier whatever
  // the quality picker says; the server pins it the same way.
  const draftOn = draft && !!model?.draft;
  const billedTier = draftOn ? model!.draft!.tier : tier;
  const draftTier = model?.draft ? model.tiers?.find((x) => x.mode === model.draft!.tier) : undefined;
  const draftTierLabel = draftTier?.label ?? model?.draft?.tier ?? "";
  const draftTierCost = draftTier?.costCredits;
  // Native audio that can't play at the selected tier (Kling 2.6 is
  // 1080p-only): the server drops the audio rather than upgrading the
  // billed resolution, so the toggle is gated instead of lying.
  // Kling Omni / O1 refuse native audio alongside a reference video: the
  // server turns it off (and bills none), so the toggle gates here too.
  const soundMutedByVideo =
    !!model?.soundExcludesVideo && attachments.some((a) => a.kind === "video");
  const soundGated =
    (!!model?.soundRequiresTier && billedTier !== model.soundRequiresTier) || soundMutedByVideo;
  const soundTierLabel =
    model?.tiers?.find((x) => x.mode === model.soundRequiresTier)?.label ??
    model?.soundRequiresTier ??
    "";
  const readyAttachments = attachments.filter((a) => a.status === "ready");
  const uploadsInFlight = attachments.some((a) => a.status === "uploading");
  // Seedance's person check: hold Generate until every attachment has an
  // answer, so a job never races its own verification — but not for ever.
  // The job verifies on the spot whatever the badge did not settle, so a
  // check that lost its run (a paused worker) stops blocking after a
  // bounded wait; the badge keeps spinning until the row closes.
  const verificationsInFlight = attachments.some(
    (a) =>
      a.verification &&
      (a.verification.status === "checking" || a.verification.status === "verifying") &&
      Date.now() - a.verification.since < VERIFY_GATE_MS,
  );
  const maxImages = model?.maxImages ?? 0;
  // Reference-clip budgets (Seedance). Zero when the model takes none.
  const maxVideoRefs = model?.referenceVideo?.max ?? 0;
  const maxAudioRefs = model?.referenceAudio?.max ?? 0;
  const needsStartFrame = !!model?.requiresStartFrame && readyAttachments.length === 0;

  // A model offering "seedance" accepts either kind, so the user picks;
  // the others are fixed and the dropdown is hidden.
  const modeIsChoosable =
    model?.attachments === "seedance" || model?.supportsReferenceMode === true;
  // "Reference images" is a lie on a model that also takes clips and
  // audio (Seedance) — the mode is "References" there, and the hint
  // names every kind it takes.
  const refsTakeClips = (model?.referenceVideo?.max ?? 0) > 0 || (model?.referenceAudio?.max ?? 0) > 0;
  const modeReferencesLabel = refsTakeClips ? "modeReferencesAll" : "modeReferences";
  const modeReferencesHint = refsTakeClips
    ? maxAudioRefs > 0
      ? "modeReferencesAllHint"
      : "modeReferencesVideoHint"
    : "modeReferencesHint";
  // Kling Omni / O1: the image budget drops (7 → 4) once a clip is attached.
  const imagesWithVideoCap = model?.maxReferencesWithVideo;
  const effMaxImages =
    imagesWithVideoCap !== undefined && attachments.some((a) => a.kind === "video")
      ? Math.min(maxImages, imagesWithVideoCap)
      : maxImages;
  // Image formats: the provider's own list when it is narrower than ours
  // (Kling: jpeg/png), otherwise everything the upload route takes.
  const acceptedImageTypes = model?.acceptedImageMimes ?? ACCEPTED_IMAGE_TYPES;
  const isTask = modeIsChoosable && (attachMode === "edit" || attachMode === "extend");
  const isFrames = model ? (modeIsChoosable ? attachMode === "frames" : model.attachments !== "references") : false;
  // Edit works on exactly one source clip; extend chains up to the
  // model's video budget.
  const effMaxVideos = attachMode === "edit" ? Math.min(1, maxVideoRefs) : maxVideoRefs;

  // Task modes need their source clip before anything can run.
  const needsTaskVideo =
    isTask && !readyAttachments.some((a) => a.kind === "video");
  const storyboardActive = shots.length > 1;
  const effectivePrompt = storyboardActive
    ? shots.map((sh) => sh.text.trim()).filter(Boolean).join(" ")
    : prompt;
  const promptLength = effectivePrompt.length;
  const promptCap = model?.maxPromptChars ?? 0;
  const shotsComplete = !storyboardActive || shots.every((sh) => sh.text.trim().length > 0);

  // Seedance still reads the prompt when we declare a References task, and
  // a prompt that edits or continues the attached clip then fails AFTER the
  // job is queued (refunded, but the user never learns why). When the words
  // say edit / continue and a clip is attached, point at the mode that can
  // do it — a hint, never a block.
  const taskIntent = useMemo(() => detectVideoTaskIntent(effectivePrompt), [effectivePrompt]);
  const taskIntentHint: VideoTaskIntent | null =
    !!model?.supportsVideoTasks &&
    modeIsChoosable &&
    attachMode === "references" &&
    readyAttachments.some((a) => a.kind === "video") &&
    taskIntent !== null &&
    taskIntent !== dismissedTaskIntent
      ? taskIntent
      : null;
  // Unlike the mode menu (which clears the tray), keep the clip the task
  // is about: drop only what the task mode cannot take — audio always,
  // and any clip beyond the first for Edit, which works on exactly one.
  const switchToVideoTask = (task: VideoTaskIntent) => {
    let keptVideo = false;
    for (const a of attachments) {
      if (a.kind === "audio") {
        studio?.removeAttachment(a.id);
      } else if (a.kind === "video" && task === "edit") {
        if (keptVideo) studio?.removeAttachment(a.id);
        else keptVideo = true;
      }
    }
    setAttachMode(task);
  };

  // ── Prompt references (@Image1, @Video2, @Audio1) ──────────────────
  // Only where attachments ARE references; frames are positional slots.
  const refNumbers = useMemo(() => referenceNumbers(attachments.map((a) => a.kind)), [attachments]);
  const promptRefs = useMemo<PromptReference[]>(
    () =>
      isFrames
        ? []
        : attachments.map((a, i) => ({
            id: a.id,
            kind: a.kind,
            token: referenceToken(a.kind, refNumbers[i]!),
            previewUrl: a.previewUrl,
            name: a.name,
          })),
    [attachments, refNumbers, isFrames],
  );
  const refCounts = useMemo(
    () =>
      isFrames ? { image: 0, video: 0, audio: 0 } : referenceCounts(attachments.map((a) => a.kind)),
    [attachments, isFrames],
  );
  const refKindLabels = useMemo(
    () => ({ image: t("refKindImage"), video: t("refKindVideo"), audio: t("refKindAudio") }),
    [t],
  );
  const danglingRefs = useMemo(
    () => danglingReferenceTokens(effectivePrompt, refCounts),
    [effectivePrompt, refCounts],
  );
  const failedUpload = attachments.some((a) => a.status === "error");
  // Only the studio submits; the marketing hero just hands the text over.
  const refBlocksGenerate = !!studio && (danglingRefs.length > 0 || failedUpload);

  // The input a number badge inserts into: whichever prompt field had
  // focus last (the main prompt, or a storyboard shot).
  const promptInputRef = useRef<ReferencePromptInputHandle>(null);
  const activeRefInput = useRef<ReferencePromptInputHandle | null>(null);
  const insertRef = (token: string) =>
    (activeRefInput.current ?? promptInputRef.current)?.insertToken(token);

  // Keep every mention pointing at the same FILE when the tray changes.
  // Each token's old (kind, number) resolves to an attachment id from the
  // previous order, then to that id's number in the new order; a token
  // whose file was removed is deleted (and said so). Appending leaves
  // existing numbers untouched, so plain adds never rewrite anything.
  const latestText = useRef({ prompt, shots });
  useEffect(() => {
    latestText.current = { prompt, shots };
  });
  const prevRefIds = useRef<Record<ReferenceKind, string[]>>({ image: [], video: [], audio: [] });
  useEffect(() => {
    const next: Record<ReferenceKind, string[]> = { image: [], video: [], audio: [] };
    for (const a of attachments) next[a.kind].push(a.id);
    const prev = prevRefIds.current;
    prevRefIds.current = next;
    const shifted = REF_KINDS.some((k) => prev[k].some((id, i) => next[k][i] !== id));
    if (!shifted) return;

    const removed = new Set<string>();
    const rewrite = (text: string) =>
      mapReferenceTokens(text, (tok) => {
        const id = prev[tok.kind][tok.n - 1];
        if (!id) return undefined;
        const at = next[tok.kind].indexOf(id);
        if (at < 0) {
          removed.add(tok.text);
          return null;
        }
        return at + 1 === tok.n ? undefined : referenceToken(tok.kind, at + 1);
      });
    const { prompt: p, shots: s } = latestText.current;
    const nextPrompt = rewrite(p);
    if (nextPrompt !== p) setPrompt(nextPrompt);
    const nextShots = s.map((sh) => ({ ...sh, text: rewrite(sh.text) }));
    if (nextShots.some((sh, i) => sh.text !== s[i]!.text)) setShots(nextShots);
    if (removed.size > 0) {
      toast.info(t("refRemovedFromPrompt", { tokens: [...removed].join(", ") }));
    }
  }, [attachments, t]);

  /** Move within its kind's group by one step (keyboard reorder). */
  const moveRef = (att: PromptAttachment, delta: -1 | 1) => {
    const group = attachments.filter((a) => a.kind === att.kind);
    const neighbour = group[group.indexOf(att) + delta];
    if (!neighbour) return;
    studio?.moveAttachment(att.id, attachments.indexOf(neighbour));
  };
  const canGenerate =
    !!model &&
    effectivePrompt.trim().length > 0 &&
    shotsComplete &&
    !submitting &&
    !uploadsInFlight &&
    !verificationsInFlight &&
    !needsStartFrame &&
    !needsTaskVideo &&
    !refBlocksGenerate;

  // Video references are billed by their length (Seedance). The
  // client-probed durations preview the charge; the server derives the
  // authoritative figure from the uploaded bytes.
  const videoSecondsAttached = attachments.reduce(
    (sum, a) => (a.kind === "video" ? sum + (a.durationSec ?? 0) : sum),
    0,
  );
  // Same resolver the server bills with, so the number on the button is
  // the number charged. The map carries the `${tier}_audio` keys so a
  // sound-on Kling job prices at the audio rate; edit tasks bill the
  // source clip's length as the output term, exactly like the server.
  const costPerJob = model
    ? resolveCreditCost({
        baseCredits: model.costCredits,
        tierPricing: model.tiers
          ? Object.fromEntries(
              model.tiers.flatMap((t) => [
                [t.mode, t.costCredits] as [string, number],
                ...(t.soundCostCredits != null
                  ? [[`${t.mode}_audio`, t.soundCostCredits] as [string, number]]
                  : []),
                // The rate with a reference clip attached. Left out until
                // 2026-12-16, so the button quoted the no-clip rate while
                // the server charged this one.
                ...(t.videoInCostCredits != null
                  ? [[`${t.mode}_videoin`, t.videoInCostCredits] as [string, number]]
                  : []),
              ]),
            )
          : null,
        mode: billedTier,
        sound: sound && !soundGated,
        duration:
          attachMode === "edit" && isTask
            ? Math.max(1, Math.ceil(videoSecondsAttached))
            : duration,
        defaultDuration: model.defaultDuration,
        inputVideoSeconds: videoSecondsAttached,
        inputVideoFactor: model.inputVideoFactor,
        inputVideoFloorRatio: model.inputVideoFloorRatio,
      })
    : 0;

  /**
   * Single validated entry point for attachments — used by both the file
   * picker and drag-and-drop. Drops can carry anything (PDFs, folders,
   * dragged page images), so the MIME filter lives here rather than
   * relying on the input's `accept`, which only constrains the picker.
   */
  const addFiles = (incoming: File[]) => {
    if (!model || !studio || incoming.length === 0) return;
    // Frames are images by definition; references also take video/audio
    // clips on models with the matching budget (Seedance). Task modes
    // (edit/extend) take video + optional images, no audio.
    //
    // A video dropped while Seedance sits in its default Frames mode is
    // not a mistake — flip to References and take it, exactly like the
    // canvas-drag path. Refuse only when frames are already attached.
    let framesNow = isFrames;
    let ceilingNow = attachCeiling;
    // Audio gets the same courtesy as video: a clip dropped while the
    // composer sits in Frames mode is a request for References, not a
    // mistake to refuse with image-only copy.
    const wantsClip = incoming.some(
      (f) =>
        (maxVideoRefs > 0 && ACCEPTED_VIDEO_TYPES.includes(f.type)) ||
        (maxAudioRefs > 0 && ACCEPTED_AUDIO_TYPES.includes(f.type)),
    );
    if (framesNow && modeIsChoosable && wantsClip) {
      if (attachments.length > 0) {
        toast.error(t("framesRefsMixVideo"));
      } else {
        setAttachMode("references");
        toast.info(t("switchedForVideo", { model: model.name }));
        framesNow = false;
        ceilingNow = maxImages + maxVideoRefs + maxAudioRefs;
      }
    }
    const videoOk = !framesNow && effMaxVideos > 0;
    const audioOk = !framesNow && !isTask && maxAudioRefs > 0;
    const typeOk = incoming.filter(
      (f) =>
        acceptedImageTypes.includes(f.type) ||
        (videoOk && ACCEPTED_VIDEO_TYPES.includes(f.type)) ||
        (audioOk && ACCEPTED_AUDIO_TYPES.includes(f.type)),
    );
    if (typeOk.length < incoming.length) {
      toast.error(t("unsupportedFileType", { kinds: acceptedKindsLabel }));
    }
    // Size pre-check per kind — the server enforces the same ceilings,
    // but a refusal before the upload starts beats one after it.
    const usable = typeOk.filter((f) => {
      const kind = uploadKindOf(f);
      // The model's own documented ceiling first (Seedance 30 MB images,
      // Kling 50 MB); the global upload ceiling when it documents none.
      const modelCap = model?.maxInputBytes?.[kind];
      const cap = modelCap ?? MAX_UPLOAD_MB[kind] * 1024 * 1024;
      if (f.size > cap) {
        const max = Math.floor(cap / (1024 * 1024));
        toast.error(
          modelCap && model ? t(`fileTooLargeForModel_${kind}`, { model: model.name, max }) : t(`fileTooLarge_${kind}`, { max }),
        );
        return false;
      }
      return true;
    });
    if (usable.length === 0) return;

    // Total room first, then the per-kind clip caps — a Seedance 2.5
    // request can carry 30 images but only 10 video / 10 audio clips.
    let room = Math.max(0, ceilingNow - attachments.length);
    let videoRoom = Math.max(
      0,
      effMaxVideos - attachments.filter((a) => a.kind === "video").length,
    );
    let audioRoom = Math.max(
      0,
      maxAudioRefs - attachments.filter((a) => a.kind === "audio").length,
    );
    // Kling Omni / O1: a clip shrinks the image budget (7 → 4). Tracked
    // live so a drop of "video + five images" settles the same way the
    // server would: the clip lands, the fifth image is refused.
    let imagesNow = attachments.filter((a) => a.kind === "image").length;
    let videoNow = attachments.some((a) => a.kind === "video");
    const imageCapNow = () =>
      imagesWithVideoCap !== undefined && videoNow ? Math.min(maxImages, imagesWithVideoCap) : maxImages;
    let dropped = false;
    const constraints = model.imageConstraints;
    // Sequential so the room counters stay exact; the per-image decode
    // for the pixel check is the only await and it is milliseconds.
    void (async () => {
      for (const f of usable) {
        if (room <= 0) {
          dropped = true;
          break;
        }
        if (ACCEPTED_VIDEO_TYPES.includes(f.type)) {
          if (videoRoom <= 0) {
            toast.error(t("maxVideoRefs", { max: effMaxVideos }));
            continue;
          }
          if (imagesWithVideoCap !== undefined && imagesNow > imagesWithVideoCap) {
            toast.error(t("maxImagesWithVideo", { max: imagesWithVideoCap }));
            continue;
          }
          videoRoom -= 1;
          videoNow = true;
        } else if (ACCEPTED_AUDIO_TYPES.includes(f.type)) {
          if (audioRoom <= 0) {
            toast.error(t("maxAudioRefs", { max: maxAudioRefs }));
            continue;
          }
          audioRoom -= 1;
        } else {
          if (imagesNow >= imageCapNow()) {
            toast.error(
              videoNow && imagesWithVideoCap !== undefined
                ? t("maxImagesWithVideo", { max: imageCapNow() })
                : t("maxAttachments", { max: maxImages }),
            );
            continue;
          }
          if (constraints) {
            const problem = await checkImageConstraints(f, constraints);
            if (problem) {
              toast.error(t(problem.key, { ...problem, name: f.name }));
              continue;
            }
          }
          imagesNow += 1;
        }
        room -= 1;
        studio.attachFile(f);
      }
      if (dropped) {
        toast.error(
          t(acceptsMixedFiles ? "maxAttachmentsFiles" : "maxAttachments", { max: ceilingNow }),
        );
      }
    })();
  };

  const onPickFiles = (files: FileList | null) => {
    if (files) addFiles(Array.from(files));
  };

  /* ------------------------------------------------------- drag & drop */

  // Enter/leave fire for every child element the pointer crosses, so a
  // plain boolean flickers. Track depth and only clear at zero.
  const dragDepth = useRef(0);
  // Frames take at most two images regardless of the model's total
  // budget; references sum the image budget with the model's video and
  // audio clip budgets (Seedance); task modes drop audio and cap videos
  // per the sub-task.
  const attachCeiling = isFrames
    ? model?.supportsEndFrame
      ? 2
      : 1
    : effMaxImages + effMaxVideos + (isTask ? 0 : maxAudioRefs);
  // A start frame pins the output shape on these providers — the ratio
  // picker would be a control that does nothing, so it locks instead.
  const aspectLocked =
    !!model?.aspectLockedByStartFrame && isFrames && !!attachments[0];

  // Kling O1: a bare start frame (no end frame) collapses the legal
  // durations — filter the picker and snap the selection.
  const bareFrameCollapse =
    !!model?.bareStartFrameDurations && isFrames && !!attachments[0] && !attachments[1];
  // Gemini Omni 1.2: a first AND a last frame shorten the range to 10s.
  const framePairCollapse =
    !!model?.framePairDurations && isFrames && !!attachments[0] && !!attachments[1];
  const availableDurations = bareFrameCollapse
    ? (model!.durations.filter((d) => model!.bareStartFrameDurations!.includes(d)) ?? [])
    : framePairCollapse
      ? model!.durations.filter((d) => model!.framePairDurations!.includes(d))
      : (model?.durations ?? []);
  useEffect(() => {
    if ((!bareFrameCollapse && !framePairCollapse) || duration == null) return;
    if (!availableDurations.includes(duration)) {
      // A pair only cuts the long end, so land on the longest it allows.
      setDuration((framePairCollapse ? availableDurations.at(-1) : availableDurations[0]) ?? null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- snap once per collapse-state change
  }, [bareFrameCollapse, framePairCollapse, duration]);

  // ── Multi-shot helpers ────────────────────────────────────────────
  const multiShotCaps = model?.multiShot;
  // Each shot is at least `minShotSeconds`, so the clip length caps the
  // count: a 5s clip cannot hold six 1s shots plus anything meaningful.
  const maxShotsNow = multiShotCaps
    ? Math.max(
        1,
        Math.min(
          multiShotCaps.maxShots,
          duration != null ? Math.floor(duration / multiShotCaps.minShotSeconds) : multiShotCaps.maxShots,
        ),
      )
    : 1;
  const setShotCount = (n: number) => {
    if (!multiShotCaps) return;
    if (n <= 1) {
      // Leaving storyboard mode: fold the shot texts back into the prompt
      // so nothing typed is lost.
      if (shots.length > 1) {
        setPrompt(shots.map((sh) => sh.text.trim()).filter(Boolean).join(" "));
      }
      setShots([]);
      return;
    }
    const total = duration ?? n * multiShotCaps.minShotSeconds;
    const seconds = balancedSeconds(n, total, multiShotCaps.minShotSeconds);
    setShots((prev) => {
      // Entering from a single prompt: the text seeds shot 1.
      const base = prev.length > 1 ? prev : [{ id: `shot-${shotSeq.current++}`, text: prompt, seconds: 0 }];
      const next = Array.from({ length: n }, (_, i) =>
        base[i] ?? { id: `shot-${shotSeq.current++}`, text: "", seconds: 0 },
      );
      return next.map((sh, i) => ({ ...sh, seconds: seconds[i]! }));
    });
  };
  const updateShotText = (id: string, text: string) =>
    setShots((prev) => prev.map((sh) => (sh.id === id ? { ...sh, text } : sh)));
  // Nudging one shot's length takes the difference from the last OTHER
  // shot, so the total always equals the clip length.
  const setShotSeconds = (id: string, next: number) => {
    if (!multiShotCaps) return;
    setShots((prev) => {
      const min = multiShotCaps.minShotSeconds;
      const idx = prev.findIndex((sh) => sh.id === id);
      if (idx < 0) return prev;
      const donorIdx = idx === prev.length - 1 ? idx - 1 : prev.length - 1;
      if (donorIdx < 0) return prev;
      const delta = next - prev[idx]!.seconds;
      const donor = prev[donorIdx]!.seconds - delta;
      if (next < min || donor < min) return prev;
      return prev.map((sh, i) =>
        i === idx ? { ...sh, seconds: next } : i === donorIdx ? { ...sh, seconds: donor } : sh,
      );
    });
  };
  // The clip length changed under a storyboard: rebalance so the shots
  // still fill it exactly (and drop shots the new length cannot hold).
  useEffect(() => {
    if (shots.length <= 1 || !multiShotCaps || duration == null) return;
    const count = Math.min(shots.length, maxShotsNow);
    const total = shots.reduce((acc, sh) => acc + sh.seconds, 0);
    if (count === shots.length && total === duration) return;
    const seconds = balancedSeconds(count, duration, multiShotCaps.minShotSeconds);
    setShots((prev) => prev.slice(0, count).map((sh, i) => ({ ...sh, seconds: seconds[i]! })));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rebalance on length/duration changes only
  }, [duration, maxShotsNow]);

  // Register the selected model's attachment rules with the studio, so
  // every attach entry point the composer does not own (tile buttons,
  // canvas drag-and-drop) validates against the SAME policy and refuses
  // with the same copy. See `AttachmentPolicy` in studio-context.
  const setAttachmentPolicy = studio?.setAttachmentPolicy;
  const modelName = model?.name ?? null;
  const hasModel = !!model;
  useEffect(() => {
    if (!setAttachmentPolicy) return;
    setAttachmentPolicy({
      modelName,
      acceptsImages: hasModel && attachCeiling > 0,
      // Clips ride the references and task modes — frames are images.
      acceptsVideos: !isFrames && effMaxVideos > 0,
      acceptsAudio: !isFrames && !isTask && maxAudioRefs > 0,
      ceiling: attachCeiling,
      maxVideos: isFrames ? 0 : effMaxVideos,
      maxAudio: isFrames || isTask ? 0 : maxAudioRefs,
      // Seedance VIDEO only. Seedream shares the provider tag but takes
      // people as plain URLs; checking there spends a BytePlus slot and
      // holds Generate for an answer no image job uses.
      verifyPeople: model?.provider === "seedance" && model.kind === "video",
      // Seedance parked in its default Frames mode still ACCEPTS videos
      // — just not in this mode. Flip to References and let the attach
      // proceed instead of refusing on a technicality; refuse only when
      // frames are already attached (the modes cannot mix upstream).
      switchModeForVideo:
        modeIsChoosable && isFrames && maxVideoRefs > 0
          ? () => {
              if (attachments.length > 0) {
                toast.error(t("framesRefsMixVideo"));
                return false;
              }
              setAttachMode("references");
              toast.info(t("switchedForVideo", { model: modelName ?? "" }));
              return true;
            }
          : undefined,
    });
    return () => setAttachmentPolicy(null);
  }, [setAttachmentPolicy, modelName, hasModel, attachCeiling, isFrames, isTask, effMaxVideos, maxVideoRefs, maxAudioRefs, modeIsChoosable, attachments, t, model?.provider, model?.kind]);
  const canAttach = !!model && !!studio && attachments.length < attachCeiling;
  // What the current model + mode will take, for the button label, the
  // drop hint and the refusal copy — "Upload image" on a model that also
  // takes clips and audio teaches people the feature does not exist.
  const acceptsVideoFiles = !isFrames && effMaxVideos > 0;
  const acceptsAudioFiles = !isFrames && !isTask && maxAudioRefs > 0;
  const acceptsMixedFiles = acceptsVideoFiles || acceptsAudioFiles;
  const acceptedKindsLabel = [
    t("acceptedImagesList", {
      formats: acceptedImageTypes
        .map((m) => m.replace("image/", "").replace("jpeg", "JPEG").toUpperCase())
        .join(t("listSeparator")),
    }),
    ...(acceptsVideoFiles ? [t("acceptedVideos")] : []),
    ...(acceptsAudioFiles ? [t("acceptedAudio")] : []),
  ].join(t("listSeparator"));
  // Only react to actual file drags — ignore text/link drags.
  const isFileDrag = (e: React.DragEvent) => e.dataTransfer?.types?.includes("Files");
  // Canvas tiles dragged from the masonry carry their asset as a typed
  // payload (see ASSET_DRAG_TYPE). Always accepted as a DROP TARGET —
  // even over the ceiling or with a video on an image model — because
  // `addAttachment` owns the refusal and explains it; a drop the browser
  // rejects silently teaches the user the feature doesn't exist.
  const isAssetDrag = (e: React.DragEvent) =>
    e.dataTransfer?.types?.includes(ASSET_DRAG_TYPE);
  const isDroppable = (e: React.DragEvent) =>
    (canAttach && isFileDrag(e)) || (!!studio && isAssetDrag(e));

  const dragHandlers = {
    onDragEnter: (e: React.DragEvent) => {
      if (!isDroppable(e)) return;
      e.preventDefault();
      dragDepth.current += 1;
      setDragActive(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!isDroppable(e)) return;
      e.preventDefault(); // required, or the browser opens the file instead
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!isFileDrag(e) && !isAssetDrag(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragActive(false);
    },
    onDrop: (e: React.DragEvent) => {
      if (!isDroppable(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragActive(false);
      if (isAssetDrag(e)) {
        try {
          const asset = JSON.parse(
            e.dataTransfer.getData(ASSET_DRAG_TYPE),
          ) as AttachableAsset;
          if (asset?.id && asset.src) studio?.addAttachment(asset);
        } catch {
          // Malformed payload — nothing sensible to attach.
        }
        return;
      }
      addFiles(Array.from(e.dataTransfer.files));
    },
  };

  /**
   * Paste an image straight into the attachments — "Copy image" from any
   * site, a screenshot, a frame from another app. Routed through `addFiles`
   * so a pasted file meets exactly the same type, size, pixel and ceiling
   * rules as a picked or dropped one, with the same explanations.
   *
   * Bound to the composer root, so it works from the prompt and from every
   * storyboard shot row alike. Deliberately not a document-wide listener:
   * a paste into an unrelated field elsewhere on the page stays that
   * field's, and two mounted composers never both take the same image.
   */
  const onPaste = (e: React.ClipboardEvent) => {
    const data = e.clipboardData;
    if (!data) return;
    let files = Array.from(data.files);
    // Some browsers surface clipboard images only as items, not files.
    if (files.length === 0) {
      files = Array.from(data.items)
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((f): f is File => f !== null);
    }
    if (files.length === 0) return; // plain text — the textarea's business
    // A copy that also carries text (a doc with an inline picture) keeps
    // its text; an image-only paste has nothing for the textarea to insert.
    if (!data.getData("text/plain")) e.preventDefault();
    const stamp = Date.now();
    addFiles(
      files.map((f, i) => {
        // Clipboard images arrive with a generic name ("image.png"), which
        // would fill My Assets with identical entries. Real file names —
        // a file copied from Finder or Explorer — are kept.
        if (!/^image\.(png|jpe?g|webp|gif)$/i.test(f.name)) return f;
        const ext = f.type === "image/jpeg" ? "jpg" : (f.type.split("/")[1] ?? "png");
        const suffix = files.length > 1 ? `-${i + 1}` : "";
        return new File([f], `pasted-${stamp}${suffix}.${ext}`, { type: f.type });
      }),
    );
  };

  const onGenerate = async () => {
    if (!isLoaded) return;
    const studioPath = isVideo ? "/create-video" : "/create";
    if (!isSignedIn) {
      // Keep the typed prompt for after sign-in, and send Clerk back to
      // the studio surface for THIS mode (its fallback is the image
      // composer, which would drop a video prompt into the wrong box).
      // `redirect_url` needs the locale prefix — Clerk redirects by raw
      // path, it knows nothing about next-intl.
      if (prompt.trim()) stashPendingPrompt({ prompt, kind: isVideo ? "video" : "image" });
      const prefix = locale === "en" ? "" : `/${locale}`;
      router.push(`/sign-in?redirect_url=${encodeURIComponent(`${prefix}${studioPath}`)}`);
      return;
    }
    if (!studio) {
      // Marketing hero: hand off to the studio surface for this mode,
      // prompt included.
      if (prompt.trim()) stashPendingPrompt({ prompt, kind: isVideo ? "video" : "image" });
      router.push(studioPath);
      return;
    }
    if (!model || !canGenerate) return;

    const media = readyAttachments.map((a) => ({ kind: a.kind, ...a.media! }));
    const frames = isFrames;
    // Frames mode only ever holds images (policy + accept list enforce
    // it); the filter is what proves that to the type system.
    const frameMedia = readyAttachments
      .filter((a) => a.kind === "image")
      .map((a) => ({ kind: "image" as const, ...a.media! }));
    setSubmitting(true);
    try {
      await studio.startGeneration({
        kind: model.kind,
        count,
        input: {
          modelKey: model.modelKey,
          prompt: effectivePrompt.trim().slice(0, model.maxPromptChars),
          shots: storyboardActive
            ? shots.map((sh) => ({ seconds: sh.seconds, text: sh.text.trim() }))
            : undefined,
          // Task requests pin the ratio to the source clip (adaptive on
          // the wire); edit output length follows the clip too.
          aspectRatio: isTask || aspect === "Auto" ? undefined : aspect,
          duration:
            model.kind === "video" && attachMode !== "edit"
              ? (duration ?? undefined)
              : undefined,
          // A draft's tier is the server's to pin, not the picker's.
          quality: draftOn ? undefined : (tier ?? undefined),
          draft: draftOn || undefined,
          sound: model.supportsSound ? sound && !soundGated : undefined,
          task: isTask ? (attachMode as "edit" | "extend") : undefined,
          references: frames ? undefined : media,
          startFrame: frames ? frameMedia[0] : undefined,
          endFrame: frames && model.supportsEndFrame ? frameMedia[1] : undefined,
        },
      });
      toast.success(t("generationStarted", { count }));
    } catch (err) {
      showSubmitError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      {...(isAudio ? {} : dragHandlers)}
      onPaste={isAudio ? undefined : onPaste}
      className={cn(
        "relative rounded-2xl bg-surface-1 shadow-2xl shadow-black/40 transition-colors",
        compact ? "p-2.5" : "p-3",
        dragActive && "ring-2 ring-primary",
      )}
    >
      {/* Drop affordance. pointer-events-none so it can't swallow the drop
          event from the container underneath. */}
      {dragActive && (
        <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-2xl border-2 border-dashed border-primary bg-background/80 backdrop-blur-[1px]">
          <p className="flex items-center gap-2 text-sm font-medium text-primary">
            <ImageSquare weight="fill" className="size-4" />
            {t(acceptsMixedFiles ? "dropFilesToAttach" : "dropToAttach")}
          </p>
        </div>
      )}

      {/* image / video mode toggle, with the prompt's character count
          facing it across the row */}
      <div className={cn("flex items-center justify-between gap-3", compact ? "mb-2" : "mb-3")}>
        <div className="inline-flex items-center gap-1 rounded-xl bg-surface-3 p-1">
          {(studio ? STUDIO_MODES : HERO_MODES).map((m) => {
            const active = mode === m;
            const Icon = m === "video" ? VideoCamera : m === "audio" ? SpeakerHigh : ImageSquare;
            return (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                aria-pressed={active}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface-3",
                  compact ? "h-7 px-2.5 text-xs" : "h-8 px-3 text-sm",
                  active
                    ? m === "video"
                      ? "bg-brand-purple text-white"
                      : m === "audio"
                        ? "bg-accent-turquoise text-black"
                        : "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon weight={active ? "fill" : "regular"} className="size-4" />
                {t(m)}
              </button>
            );
          })}
        </div>
        {/* A model that reads no prompt (cap 0) has nothing to count. */}
        {!isAudio && promptCap > 0 && (
          <span
            aria-label={t("promptCount", { count: promptLength, max: promptCap })}
            className={cn(
              "shrink-0 text-[10px] tabular-nums",
              promptLength >= promptCap ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {promptLength.toLocaleString("en-US")}/{promptCap.toLocaleString("en-US")}
          </span>
        )}
      </div>

      {/* The Audio surface stays mounted while hidden, so a half-written
          script survives a look at the Video tab and back. */}
      {studio && (
        <div className={cn(!isAudio && "hidden")}>
          <AudioComposer embedded active={isAudio} />
        </div>
      )}
      {!isAudio && (
        <>
      {/* ── image inputs ────────────────────────────────────────────
          Frames mode renders two labelled slots because frame order is
          semantic; references mode renders a flat grid because order
          there is not. Only one is ever shown: every provider that
          supports both forbids mixing them in one request. */}
      {isFrames ? (
        <div className="mb-3 flex flex-wrap items-start gap-3">
          <FrameSlot
            compact={compact}
            label={t("startFrame")}
            attachment={attachments[0]}
            onPick={() => fileInput.current?.click()}
            onRemove={() => attachments[0] && studio?.removeAttachment(attachments[0].id)}
            removeLabel={t("removeAttachment")}
            disabled={!canAttach}
          />
          {model?.supportsEndFrame && (
            <FrameSlot
              compact={compact}
              label={t("endFrame")}
              hint={t("optional")}
              attachment={attachments[1]}
              onPick={() => fileInput.current?.click()}
              onRemove={() => attachments[1] && studio?.removeAttachment(attachments[1].id)}
              removeLabel={t("removeAttachment")}
              // An end frame without a start frame is not supported by any
              // provider we target, so the second slot stays shut until the
              // first is filled.
              disabled={!canAttach || !attachments[0]}
            />
          )}
        </div>
      ) : (
        attachments.length > 0 && (
          <div className="mb-3 flex flex-col gap-2">
            {/* One group per kind — numbering is per kind (@Image1, @Video1),
                so a mixed row would make "which one is Image 2" guesswork.
                Items reorder within their group; mentions follow. */}
            {REF_KINDS.map((kind) => {
              const group = attachments
                .map((a, index) => ({ a, index }))
                .filter(({ a }) => a.kind === kind);
              if (group.length === 0) return null;
              const label = t(
                kind === "image" ? "refGroupImage" : kind === "video" ? "refGroupVideo" : "refGroupAudio",
              );
              const max = kind === "image" ? maxImages : kind === "video" ? effMaxVideos : maxAudioRefs;
              return (
                <div key={kind} role="group" aria-label={label} className="flex flex-wrap items-center gap-2">
                  {refsTakeClips && (
                    <span className="w-full text-[11px] font-medium text-muted-foreground">
                      {label}{" "}
                      {max > 0 && (
                        <span className="tabular-nums">
                          {t("refGroupCount", { count: group.length, max })}
                        </span>
                      )}
                    </span>
                  )}
                  {group.map(({ a, index }) => {
                    const token = referenceToken(a.kind, refNumbers[index]!);
                    return (
                      <div
                        key={a.id}
                        draggable={group.length > 1}
                        onDragStart={(e) => {
                          e.dataTransfer.setData(ATTACHMENT_REORDER_TYPE, a.id);
                          e.dataTransfer.effectAllowed = "move";
                        }}
                        onDragOver={(e) => {
                          if (!e.dataTransfer.types.includes(ATTACHMENT_REORDER_TYPE)) return;
                          e.preventDefault();
                          e.stopPropagation();
                          e.dataTransfer.dropEffect = "move";
                        }}
                        onDrop={(e) => {
                          const draggedId = e.dataTransfer.getData(ATTACHMENT_REORDER_TYPE);
                          if (!draggedId) return;
                          e.preventDefault();
                          e.stopPropagation();
                          const dragged = attachments.find((x) => x.id === draggedId);
                          if (!dragged || dragged.kind !== kind || draggedId === a.id) return;
                          studio?.moveAttachment(draggedId, index);
                        }}
                        className={cn(group.length > 1 && "cursor-grab active:cursor-grabbing")}
                      >
                        <AttachmentThumb
                          compact={compact}
                          attachment={a}
                          onRemove={() => studio?.removeAttachment(a.id)}
                          removeLabel={t("removeAttachment")}
                          verifyBadge={
                            a.verification ? (
                              <VerifyBadge
                                verification={a.verification}
                                onRetry={() => studio?.retryVerification(a.id)}
                                labels={{
                                  verifying: t("verifyingPeople"),
                                  verified: t("verifiedPeople"),
                                  failed: t("verifyFailed"),
                                  retry: t("verifyAgain"),
                                }}
                              />
                            ) : null
                          }
                          refBadge={
                            <RefNumberBadge
                              n={refNumbers[index]!}
                              label={t("insertRef", { token })}
                              onInsert={() => insertRef(token)}
                              onMove={group.length > 1 ? (delta) => moveRef(a, delta) : undefined}
                            />
                          }
                        />
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {findReferenceTokens(effectivePrompt).length === 0 && (
              <p className="text-[11px] text-muted-foreground">{t("refTrayHint")}</p>
            )}
          </div>
        )
      )}

      {/* start-frame hint (image-to-video models) */}
      {model?.requiresStartFrame && readyAttachments.length === 0 && (
        <p className="mb-2 text-xs text-muted-foreground">{t("startFrameNeeded")}</p>
      )}
      {/* task-mode hint: the source clip is the whole point */}
      {needsTaskVideo && (
        <p className="mb-2 text-xs text-muted-foreground">
          {t(attachMode === "edit" ? "editNeedsVideo" : "extendNeedsVideo")}
        </p>
      )}
      {/* Generate is held back until these are resolved — say why. */}
      {studio && failedUpload && (
        <p className="mb-2 text-xs text-status-red">{t("refUploadFailed")}</p>
      )}
      {studio && danglingRefs[0] && (
        <p className="mb-2 text-xs text-status-red">
          {t("refMissing", { token: danglingRefs[0].text })}
        </p>
      )}
      {/* References prompt that reads like an edit / extend of the clip */}
      {taskIntentHint && (
        <div
          role="status"
          className="mb-2 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-lg bg-surface-2 px-3 py-2 text-xs"
        >
          {taskIntentHint === "edit" ? (
            <PencilSimpleLine className="size-4 shrink-0 text-primary" />
          ) : (
            <FastForward className="size-4 shrink-0 text-primary" />
          )}
          <span className="min-w-0 flex-1 text-muted-foreground">
            {t(taskIntentHint === "edit" ? "taskIntentEdit" : "taskIntentExtend")}
          </span>
          <button
            type="button"
            onClick={() => switchToVideoTask(taskIntentHint)}
            className="shrink-0 rounded-md bg-primary/15 px-2 py-1 font-medium text-primary transition-colors hover:bg-primary/25"
          >
            {t(taskIntentHint === "edit" ? "switchToEdit" : "switchToExtend")}
          </button>
          <button
            type="button"
            aria-label={t("dismissHint")}
            onClick={() => setDismissedTaskIntent(taskIntentHint)}
            className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      <div className={cn("flex flex-col sm:flex-row", compact ? "gap-2" : "gap-3")}>
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          {/* prompt row */}
          <div className="flex items-start gap-2">
            <input
              ref={fileInput}
              type="file"
              accept={[
                ...acceptedImageTypes,
                ...(!isFrames && maxVideoRefs > 0 ? ACCEPTED_VIDEO_TYPES : []),
                ...(!isFrames && maxAudioRefs > 0 ? ACCEPTED_AUDIO_TYPES : []),
              ].join(",")}
              multiple={!isFrames}
              className="hidden"
              onChange={(e) => {
                onPickFiles(e.target.files);
                e.target.value = "";
              }}
            />
            {/* Two ways to add a reference, so + is a menu rather than a
                single action. Uploading and re-using something already
                uploaded are equally common, and burying the second behind
                its own control makes the library something people forget
                they have. */}
            <div className="shrink-0" hidden={isFrames}>
              <Menu
                portal
                side="top"
                align="start"
                panelClassName="w-56"
                trigger={({ open, toggle }) => (
                  <button
                    type="button"
                    aria-label={t("addReference")}
                    aria-expanded={open}
                    disabled={!model || attachments.length >= attachCeiling}
                    onClick={toggle}
                    className={cn(
                      "grid shrink-0 place-items-center rounded-lg bg-surface-3 text-foreground outline-none transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface-1 disabled:opacity-30",
                      compact ? "size-8" : "size-9",
                    )}
                  >
                    <Plus className={compact ? "size-4" : "size-5"} />
                  </button>
                )}
              >
                {({ close }) => (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        close();
                        fileInput.current?.click();
                      }}
                      className="block w-full px-3 py-2 text-start text-sm transition-colors hover:bg-surface-2"
                    >
                      {t(
                        acceptsAudioFiles
                          ? "uploadFiles"
                          : acceptsVideoFiles
                            ? "uploadImageOrVideo"
                            : "uploadImage",
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        close();
                        setAssetsOpen(true);
                      }}
                      className="block w-full px-3 py-2 text-start text-sm transition-colors hover:bg-surface-2"
                    >
                      {t("importFromAssets")}
                    </button>
                  </>
                )}
              </Menu>
            </div>

            {/* The library, in pick mode. Mounted here so it sits in the
                same subtree as the composer it feeds; <dialog> renders in
                the browser's top layer regardless of where it lives. */}
            <MyAssetsModal
              open={assetsOpen}
              onClose={() => setAssetsOpen(false)}
              mode="pick"
              pickDisabledReason={
                attachCeiling === 0 ? t("modelTakesNoReferences") : null
              }
              onPick={(picked) => {
                // Images always; videos too on models with a clip budget
                // (Seedance) — even from Frames mode, where the policy's
                // switchModeForVideo flips the composer over on attach.
                // `addAttachment` re-validates per-kind, so this filter
                // is UX, not enforcement.
                const videoOk = maxVideoRefs > 0;
                const usable = picked.filter(
                  (a) => a.kind === "image" || (videoOk && a.kind === "video"),
                );
                if (usable.length < picked.length) {
                  toast.error(t("videoNotAReference"));
                }
                if (usable.length === 0) return;

                // Attach up to the model's ceiling and say what was left
                // behind. Silently dropping the tail of a multi-select is
                // the kind of thing people only notice after generating.
                const room = Math.max(0, attachCeiling - attachments.length);
                if (room === 0) {
                  toast.error(
                    t(acceptsMixedFiles ? "maxAttachmentsFiles" : "maxAttachments", {
                      max: attachCeiling,
                    }),
                  );
                  return;
                }
                usable.slice(0, room).forEach((a) =>
                  studio?.addAttachment({ id: a.id, type: a.kind, src: a.url }),
                );
                if (usable.length > room) {
                  toast.info(t("attachedSome", { added: room, max: attachCeiling }));
                }
                setAssetsOpen(false);
              }}
            />
            {storyboardActive && multiShotCaps ? (
              /* Storyboard: one row per shot, in the textarea's slot. Same
                 container and rhythm — it reads as the composer growing,
                 not as a new surface. Rows stack at every width. */
              <div className={cn("flex min-w-0 flex-1 flex-col gap-1.5", compact ? "mt-1" : "mt-1.5")}>
                {shots.map((sh, i) => (
                  <div key={sh.id} className="flex items-start gap-2">
                    <span className="mt-1 grid size-5 shrink-0 place-items-center rounded bg-surface-2 text-[11px] tabular-nums text-muted-foreground">
                      {i + 1}
                    </span>
                    <ReferencePromptInput
                      value={sh.text}
                      onValueChange={(v) => updateShotText(sh.id, v)}
                      onSubmit={() => void onGenerate()}
                      references={promptRefs}
                      counts={refCounts}
                      kindLabels={refKindLabels}
                      menuLabel={t("refMenuLabel")}
                      onActivate={(h) => {
                        activeRefInput.current = h;
                      }}
                      onFocus={() => setFocused(true)}
                      onBlur={() => setFocused(false)}
                      maxLength={multiShotCaps.maxCharsPerShot}
                      placeholder={t("shotPlaceholder", { n: i + 1 })}
                      dir={sh.text.length > 0 ? "auto" : localeDir}
                      rows={1}
                      wrapperClassName="flex-1"
                      textClassName="text-base sm:text-sm"
                      className="block max-h-[min(6rem,16dvh)] w-full resize-none [field-sizing:content] placeholder:text-muted-foreground"
                    />
                    {/* Seconds stepper — takes the difference from the last
                        other shot, so the total always fills the clip. */}
                    <div className="inline-flex h-7 shrink-0 items-center rounded-md bg-surface-3 px-0.5 text-xs tabular-nums">
                      <button
                        type="button"
                        aria-label={t("shotShorter")}
                        onClick={() => setShotSeconds(sh.id, sh.seconds - 1)}
                        disabled={sh.seconds <= multiShotCaps.minShotSeconds}
                        className="grid size-6 place-items-center rounded text-foreground transition-colors hover:bg-white/5 disabled:opacity-30"
                      >
                        <Minus className="size-3" />
                      </button>
                      <span className="min-w-7 text-center text-muted-foreground">{sh.seconds}s</span>
                      <button
                        type="button"
                        aria-label={t("shotLonger")}
                        onClick={() => setShotSeconds(sh.id, sh.seconds + 1)}
                        className="grid size-6 place-items-center rounded text-foreground transition-colors hover:bg-white/5 disabled:opacity-30"
                      >
                        <Plus className="size-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
            <ReferencePromptInput
              ref={promptInputRef}
              value={prompt}
              onValueChange={setPrompt}
              // Enter generates, Shift+Enter breaks the line — the chat
              // convention every prompt box has taught people. IME users
              // press Enter to commit a composition, so that one is left
              // alone (handled inside, along with the @ menu's own keys).
              onSubmit={() => void onGenerate()}
              references={promptRefs}
              counts={refCounts}
              kindLabels={refKindLabels}
              menuLabel={t("refMenuLabel")}
              onActivate={(h) => {
                activeRefInput.current = h;
              }}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              maxLength={model?.maxPromptChars}
              placeholder={animate ? typedPlaceholder : basePlaceholder}
              // Once the user types, direction follows the content (English → LTR,
              // Arabic → RTL) regardless of locale. While empty, the placeholder is
              // in the site language, so follow the locale direction.
              dir={prompt.length > 0 ? "auto" : localeDir}
              rows={1}
              wrapperClassName={compact ? "mt-1" : "mt-1.5"}
              textClassName="text-base sm:text-sm"
              // Three lines while idle, so a long prompt stops hiding the
              // canvas the moment the user clicks away; growing while
              // typing, capped against the viewport rather than a fixed
              // 160px — on a 13" laptop that is the difference between a
              // composer and a wall.
              className={cn(
                "block w-full resize-none [field-sizing:content] placeholder:text-muted-foreground",
                focused
                  ? compact
                    ? "max-h-[min(7rem,24dvh)]"
                    : "max-h-[min(10rem,24dvh)]"
                  : "max-h-[4.5rem]",
              )}
            />
            )}
          </div>

          {/* controls row */}
          <div className="flex flex-wrap items-center gap-2">
            {/* input mode — only for models that accept both kinds and
                forbid mixing them (Seedance). Fixed-mode models get no
                control, because there is nothing to decide. */}
            {modeIsChoosable && (
              <Dropdown
                panelClassName="min-w-72"
                trigger={({ toggle }) => {
                  const TriggerIcon =
                    attachMode === "frames"
                      ? FilmStrip
                      : attachMode === "edit"
                        ? PencilSimpleLine
                        : attachMode === "extend"
                          ? FastForward
                          : ImagesSquare;
                  return (
                    <Pill onClick={toggle} active className={pillCls}>
                      <TriggerIcon className="size-4" />
                      {t(
                        attachMode === "frames"
                          ? "modeFrames"
                          : attachMode === "edit"
                            ? "modeEdit"
                            : attachMode === "extend"
                              ? "modeExtend"
                              : modeReferencesLabel,
                      )}
                      <CaretDown className="size-3.5 text-muted-foreground" />
                    </Pill>
                  );
                }}
              >
                {({ close }) => (
                  <>
                    <MenuLabel>{t("attachMode")}</MenuLabel>
                    {(
                      [
                        ["frames", "modeFrames", "modeFramesHint", FilmStrip],
                        ["references", modeReferencesLabel, modeReferencesHint, ImagesSquare],
                        // Edit/Extend are Seedance 2.5 sub-tasks — only
                        // models declaring the capability show them.
                        ...(model?.supportsVideoTasks
                          ? ([
                              ["edit", "modeEdit", "modeEditHint", PencilSimpleLine],
                              ["extend", "modeExtend", "modeExtendHint", FastForward],
                            ] as const)
                          : []),
                      ] as const
                    ).map(([mode, label, hint, Icon]) => (
                      <MenuItem
                        key={mode}
                        selected={attachMode === mode}
                        onClick={() => {
                          // The modes are mutually exclusive upstream, so
                          // anything already attached belongs to the old
                          // one and cannot carry over.
                          if (attachMode !== mode) {
                            for (const a of attachments) studio?.removeAttachment(a.id);
                          }
                          setAttachMode(mode);
                          close();
                        }}
                      >
                        <Icon className="size-4 shrink-0" />
                        <span className="flex flex-col items-start text-start">
                          <span>{t(label)}</span>
                          <span className="text-xs text-muted-foreground">{t(hint)}</span>
                        </span>
                      </MenuItem>
                    ))}
                  </>
                )}
              </Dropdown>
            )}

            {/* model */}
            <Dropdown
              panelClassName="min-w-64"
              trigger={({ toggle }) => (
                <Pill onClick={toggle} disabled={modelsLoading && !model} className={pillCls}>
                  {model ? (
                    <>
                      <ProviderBadge provider={model.provider} modelKey={model.modelKey} />
                      {model.name}
                    </>
                  ) : modelsLoading || isSignedIn ? (
                    <span className="h-3.5 w-24 animate-pulse rounded bg-surface-2" />
                  ) : (
                    // Signed out, the roster query is disabled (it needs a
                    // token), so `modelsLoading` is false and no model will
                    // ever arrive. Pulsing forever reads as a broken widget
                    // on the marketing page — say what's actually true.
                    <span className="text-muted-foreground">{t("signInToGenerate")}</span>
                  )}
                  <CaretDown className="size-3.5 text-muted-foreground" />
                </Pill>
              )}
            >
              {({ close }) => (
                <>
                  <MenuLabel>{t("model")}</MenuLabel>
                  {pickerModels.map((m, i) => (
                    <Fragment key={m.modelKey}>
                      {/* The roster is grouped by company; a hairline
                          between groups is all the structure it needs —
                          the logos already say who is who. */}
                      {i > 0 && pickerModels[i - 1]!.provider !== m.provider && (
                        <div role="separator" className="mx-2 my-1 h-px bg-border" />
                      )}
                      <MenuItem
                        selected={m.modelKey === model?.modelKey}
                        disabled={m.comingSoon}
                        onClick={() => {
                          setModelKey(m.modelKey);
                          close();
                        }}
                      >
                        <ProviderBadge provider={m.provider} modelKey={m.modelKey} />
                        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-start">
                          <span className="truncate">{m.name}</span>
                          {m.isNew && (
                            <Badge variant="green" className={menuLabelCls}>
                              {t("newBadge")}
                            </Badge>
                          )}
                        </span>
                        {m.comingSoon ? (
                          <Badge variant="outline" className={cn(menuLabelCls, "ms-2 shrink-0")}>
                            {t("comingSoonBadge")}
                          </Badge>
                        ) : (
                          <span className="ms-2 text-xs tabular-nums text-muted-foreground">
                            {m.costCredits}
                          </span>
                        )}
                      </MenuItem>
                    </Fragment>
                  ))}
                  {models.length === 0 && (
                    <p className="px-2 py-2 text-sm text-muted-foreground">
                      {isSignedIn ? "…" : t("signInToGenerate")}
                    </p>
                  )}
                </>
              )}
            </Dropdown>

            {/* aspect. Task modes inherit the source clip's ratio, so
                the control disappears entirely. With a start frame
                attached, providers that derive the frame size from it
                (Kling; Seedance 2.5) ignore an explicit ratio — show
                that instead of a dead dropdown. */}
            {isTask ? null : aspectLocked ? (
              <Pill disabled className={cn(pillCls, "opacity-60")}>
                <RatioGlyph ratio="Auto" className="text-muted-foreground" />
                {t("aspectFromFrame")}
              </Pill>
            ) : (
            <Dropdown
              panelClassName="min-w-44"
              trigger={({ toggle }) => (
                <Pill onClick={toggle} className={pillCls}>
                  <RatioGlyph ratio={aspect} className="text-muted-foreground" />
                  {aspect === "Auto" ? t("auto") : aspect}
                </Pill>
              )}
            >
              {({ close }) => (
                <>
                  <MenuLabel>{t("aspectRatio")}</MenuLabel>
                  {aspects.map((a) => (
                    <MenuItem
                      key={a}
                      selected={a === aspect}
                      onClick={() => {
                        setAspect(a);
                        close();
                      }}
                    >
                      <span className="grid w-4 place-items-center">
                        <RatioGlyph ratio={a} />
                      </span>
                      {a === "Auto" ? t("auto") : a}
                    </MenuItem>
                  ))}
                </>
              )}
            </Dropdown>
            )}

            {/* quality tier (models that price per tier). Draft mode lives
                here too, as its own row: a draft IS a quality choice — one
                fixed tier — so a single-select list says "this OR 1080p"
                without a second control that has to hide this one. */}
            {model?.tiers && model.tiers.length > 0 && (
              <Dropdown
                panelClassName={model.draft ? "w-72" : "min-w-52"}
                trigger={({ toggle }) => (
                  <Pill onClick={toggle} className={pillCls}>
                    {draftOn ? (
                      <Scribble weight="bold" className="size-3.5 text-brand-purple" />
                    ) : (
                      <Diamond weight="fill" className="size-3.5 text-accent-turquoise" />
                    )}
                    {draftOn
                      ? t("draftOn", { tier: draftTierLabel })
                      : (selectedTier?.label ?? tier)}
                  </Pill>
                )}
              >
                {({ close }) => (
                  <>
                    <MenuLabel>{t("quality")}</MenuLabel>
                    {model.draft && (
                      <>
                        <MenuItem
                          selected={draftOn}
                          onClick={() => {
                            setDraft(true);
                            close();
                          }}
                        >
                          <span className="flex min-w-0 flex-col items-start gap-0.5 text-start">
                            <span className="flex items-center gap-1.5">
                              {draftTierLabel}
                              <Badge variant="purple" className={menuLabelCls}>
                                {t("draft")}
                              </Badge>
                            </span>
                            <span className="text-[11px] leading-snug text-muted-foreground">
                              {t("draftHint", { finalTier: model.draft.finalTier })}
                            </span>
                          </span>
                          <span className="ms-auto self-start text-xs tabular-nums text-muted-foreground">
                            {draftTierCost}
                          </span>
                        </MenuItem>
                        <MenuSeparator />
                      </>
                    )}
                    {model.tiers!.map((q) => (
                      <MenuItem
                        key={q.mode}
                        selected={!draftOn && q.mode === tier}
                        onClick={() => {
                          setTier(q.mode);
                          setDraft(false);
                          close();
                        }}
                      >
                        {q.label}
                        <span className="ms-auto text-xs tabular-nums text-muted-foreground">
                          {q.costCredits}
                        </span>
                      </MenuItem>
                    ))}
                  </>
                )}
              </Dropdown>
            )}

            {/* duration (video). Edit output follows the source clip, so
                the picker disappears there. With a bare start frame,
                Kling O1 collapses the legal list (5s/10s) — filter
                rather than offer values the server would have to
                refuse. */}
            {isVideo && attachMode !== "edit" && (model?.durations.length ?? 0) > 0 && (
              <Dropdown
                panelClassName="min-w-40"
                trigger={({ toggle }) => (
                  <Pill onClick={toggle} className={pillCls}>
                    <Timer weight="bold" className="size-3.5 text-accent-turquoise" />
                    {duration != null ? `${duration}s` : "—"}
                  </Pill>
                )}
              >
                {({ close }) => (
                  <>
                    <MenuLabel>{t("duration")}</MenuLabel>
                    {availableDurations.map((d) => (
                      <MenuItem
                        key={d}
                        selected={d === duration}
                        onClick={() => {
                          setDuration(d);
                          close();
                        }}
                      >
                        {d}s
                      </MenuItem>
                    ))}
                  </>
                )}
              </Dropdown>
            )}

            {/* multi-shot (Kling 3.0 family). Duration-coupled, so it sits
                next to the duration picker. Not billed separately — a
                six-shot clip costs what a one-shot clip of the same
                length costs, which the menu says out loud. */}
            {isVideo && multiShotCaps && !isTask && (
              <Dropdown
                panelClassName="min-w-52"
                trigger={({ toggle }) => (
                  <Pill onClick={toggle} active={storyboardActive} className={pillCls}>
                    <FilmSlate
                      weight={storyboardActive ? "fill" : "regular"}
                      className={cn("size-4", storyboardActive ? "text-accent-turquoise" : "text-muted-foreground")}
                    />
                    {storyboardActive ? t("shotsN", { n: shots.length }) : t("singleShot")}
                    <CaretDown className="size-3.5 text-muted-foreground" />
                  </Pill>
                )}
              >
                {({ close }) => (
                  <>
                    <MenuLabel>{t("shots")}</MenuLabel>
                    {Array.from({ length: maxShotsNow }, (_, i) => i + 1).map((n) => (
                      <MenuItem
                        key={n}
                        selected={n === Math.max(1, shots.length)}
                        onClick={() => {
                          setShotCount(n);
                          close();
                        }}
                      >
                        {n === 1 ? t("singleShot") : t("shotsN", { n })}
                      </MenuItem>
                    ))}
                    <p className="px-2 pb-1 pt-1.5 text-[11px] text-muted-foreground">
                      {t("shotsSameCost")}
                    </p>
                  </>
                )}
              </Dropdown>
            )}

            {/* native audio (Kling). Gated tiers keep the pill visible but
                inert — tapping it explains the requirement instead of
                toggling a switch the server would silently ignore. */}
            {model?.supportsSound && (
              <Pill
                active={sound && !soundGated}
                onClick={() => {
                  if (soundGated) {
                    toast.info(
                      soundMutedByVideo
                        ? t("soundOffWithVideo")
                        : t("soundNeedsTier", { tier: soundTierLabel }),
                    );
                    return;
                  }
                  setSound((s) => !s);
                }}
                className={cn(pillCls, soundGated && "opacity-50")}
              >
                {sound && !soundGated ? (
                  <SpeakerHigh weight="fill" className="size-4 text-accent-turquoise" />
                ) : (
                  <SpeakerSlash className="size-4" />
                )}
                {t("sound")}
              </Pill>
            )}

            {/* output count */}
            <div className={cn("inline-flex items-center rounded-lg bg-surface-3 px-1", compact ? "h-8" : "h-9")}>
              <button
                type="button"
                aria-label={t("fewer")}
                onClick={() => setCount((c) => Math.max(1, c - 1))}
                disabled={count <= 1}
                className={cn("grid place-items-center rounded-md text-foreground outline-none transition-colors hover:bg-white/5 disabled:opacity-30", compact ? "size-6" : "size-7")}
              >
                <Minus className={compact ? "size-3.5" : "size-4"} />
              </button>
              <span className={cn("text-center tabular-nums text-muted-foreground", compact ? "min-w-9 text-xs" : "min-w-11 text-sm")}>
                {count}/{MAX_OUTPUTS}
              </span>
              <button
                type="button"
                aria-label={t("more")}
                onClick={() => setCount((c) => Math.min(MAX_OUTPUTS, c + 1))}
                disabled={count >= MAX_OUTPUTS}
                className={cn("grid place-items-center rounded-md text-foreground outline-none transition-colors hover:bg-white/5 disabled:opacity-30", compact ? "size-6" : "size-7")}
              >
                <Plus className="size-4" />
              </button>
            </div>

            {/* draw — image-only; there's no draw surface for video */}
            {!isVideo && (
              <Pill active={drawOpen} onClick={() => setDrawOpen(true)} className={pillCls}>
                <PencilSimple className="size-4" />
                {t("draw")}
              </Pill>
            )}
          </div>
        </div>

        {/* generate */}
        <button
          type="button"
          onClick={onGenerate}
          // Outside the studio (marketing hero) the button is a plain CTA;
          // inside, it gates on prompt/attachment/upload readiness.
          disabled={!isLoaded || (!!studio && !!isSignedIn && !canGenerate)}
          className={cn(
            // A fixed height on desktop rather than self-stretching to the
            // full prompt-bar height, which made it read as an oversized
            // block. It sits one step above the control pills (44/36px at
            // default, 36/32px compact) and aligns to the bottom of the
            // column so it lines up with that row.
            "flex w-full shrink-0 items-center justify-center gap-2 rounded-xl font-semibold outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface-1 disabled:opacity-40 sm:w-auto sm:self-end",
            compact ? "h-9 px-4 text-sm" : "h-11 px-6",
            isVideo ? "bg-brand-purple text-white" : "bg-primary text-primary-foreground",
          )}
        >
          {submitting ? t("generating") : t("generate")}
          {isVideo ? (
            <VideoCamera weight="fill" className="size-4" />
          ) : (
            <Sparkle weight="fill" className="size-4" />
          )}
          {costPerJob > 0 && <span className="tabular-nums">{costPerJob * count}</span>}
        </button>
      </div>

      {/* Draw. The annotated PNG goes back through `addFiles` rather than
          straight to `attachFile`, so it obeys the same per-model
          attachment ceiling as a dragged-in file. */}
      {!isVideo && (
        <DrawModal
          open={drawOpen}
          onClose={() => setDrawOpen(false)}
          sources={readyAttachments.map((a) => ({ id: a.id, url: a.previewUrl }))}
          onSave={(file) => addFiles([file])}
        />
      )}
        </>
      )}
    </div>
  );
}
