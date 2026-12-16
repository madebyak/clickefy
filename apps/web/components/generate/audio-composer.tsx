"use client";

/**
 * The Audio section's composer: three tabs on the three ElevenLabs
 * models the API serves for `kind=audio`.
 *
 *   Speech         text → voice           3 credits per started 1,000 chars
 *   Sound effects  description → clip     1 credit
 *   Voice changer  recording → new voice  2 credits per started minute
 *
 * The price shown is the same arithmetic the server charges
 * (`resolveCreditCost` with the model's unit prices), so what the button
 * says is what the ledger will say. Results land on the canvas like any
 * other generation: `startGeneration` files the job into the active
 * project and the masonry shows an audio tile when it completes.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@clerk/nextjs";
import { CaretDown, Check, Pause, Play, SlidersHorizontal, Sparkle, SpeakerHigh, Trash, UploadSimple, Waveform, Microphone, MusicNotes, X } from "@phosphor-icons/react";
import { toast } from "sonner";

import type { AudioVoice, GenModel, JobInputValue } from "@clickfy/sdk";
import { JobSubmissionError } from "@clickfy/sdk";
import { useSubmitErrorToast } from "@/lib/use-submit-error";

import { Modal } from "@/components/ui/modal";
import { CreateVoiceModal } from "@/components/generate/create-voice-modal";
import { Menu, MenuItem } from "@/components/ui/menu";
import { ASSET_DRAG_TYPE, useStudio } from "@/components/studio/studio-context";
import { useModels } from "@/lib/use-models";
import { getSDK } from "@/lib/api";
import { cn } from "@/lib/utils";

type Tab = "tts" | "sfx" | "sts";
const TABS: Array<{ key: Tab; icon: typeof Microphone }> = [
  { key: "tts", icon: Microphone },
  { key: "sfx", icon: MusicNotes },
  { key: "sts", icon: Waveform },
];

/** Mirrors `resolveCreditCost`'s unit branch, so the quote matches the charge. */
function quote(model: GenModel | undefined, chars: number, seconds: number): number {
  const p = model?.audio?.pricing;
  if (!p) return model?.costCredits ?? 0;
  if (p.per1kChars) return Math.max(1, Math.ceil(chars / 1000)) * p.per1kChars;
  if (p.perMinute) return Math.max(1, Math.ceil(seconds / 60)) * p.perMinute;
  return p.flat ?? model?.costCredits ?? 0;
}

/** A stable colour pair per voice name, so the same voice always wears the same circle. */
function avatarStyle(name: string): { background: string } {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  const hue = h % 360;
  return { background: `linear-gradient(135deg, hsl(${hue} 70% 55%), hsl(${(hue + 40) % 360} 70% 40%))` };
}

function VoiceAvatar({ name, className }: { name: string; className?: string }) {
  return (
    <span className={cn("grid shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white", className)} style={avatarStyle(name)} aria-hidden>
      {name.trim().charAt(0).toUpperCase()}
    </span>
  );
}

function useVoices() {
  const { isLoaded, isSignedIn } = useAuth();
  return useQuery({
    queryKey: ["audio", "voices"],
    queryFn: () => getSDK().audio.listVoices(),
    enabled: isLoaded && !!isSignedIn,
    staleTime: 30 * 60_000,
  });
}

/** The library's facets, as the filter chips offer them. */
const GENDERS = ["male", "female"] as const;
const AGES = ["young", "middle_aged", "old"] as const;
const USE_CASES = ["narrative_story", "conversational", "advertisement", "social_media", "informative_educational", "entertainment_tv", "characters_animation"] as const;

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { const id = setTimeout(() => setV(value), ms); return () => clearTimeout(id); }, [value, ms]);
  return v;
}

/**
 * The voice list, in a modal. Opens on the curated set (the account's
 * voices, then the most popular English and Arabic library voices); the
 * moment a search term or a facet is set it asks the library itself.
 */
function VoiceModal({ voices, value, onChange, onClose, loading, error }: { voices: AudioVoice[]; value: AudioVoice | null; onChange: (v: AudioVoice) => void; onClose: () => void; loading: boolean; error: boolean }) {
  const t = useTranslations("audio");
  const [query, setQuery] = useState("");
  const [lang, setLang] = useState<"all" | "en" | "ar">("all");
  const [gender, setGender] = useState<(typeof GENDERS)[number] | null>(null);
  const [age, setAge] = useState<(typeof AGES)[number] | null>(null);
  const [useCase, setUseCase] = useState<(typeof USE_CASES)[number] | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  // Two-step delete on the row itself: first tap asks, second confirms.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const deleteOwn = async (v: AudioVoice) => {
    if (!v.ownedId || deletingId) return;
    setDeletingId(v.ownedId);
    try {
      await getSDK().audio.deleteVoice(v.ownedId);
      await queryClient.invalidateQueries({ queryKey: ["audio", "voices"] });
      toast.success(t("voiceDeleted"));
      if (value?.voiceId === v.voiceId) {
        const next = voices.find((x) => x.voiceId !== v.voiceId);
        if (next) onChange(next);
      }
    } catch {
      toast.error(t("voiceDeleteFailed"));
    } finally {
      setDeletingId(null);
      setConfirmDeleteId(null);
    }
  };

  const q = useDebounced(query.trim(), 350);
  const searching = q.length >= 2 || gender != null || age != null || useCase != null;
  const search = useQuery({
    queryKey: ["audio", "voices", "search", q, lang, gender, age, useCase],
    queryFn: () => getSDK().audio.searchVoices({ q: q || undefined, language: lang === "all" ? undefined : lang, gender: gender ?? undefined, age: age ?? undefined, useCase: useCase ?? undefined }),
    enabled: searching,
    staleTime: 10 * 60_000,
  });

  const shown = useMemo(() => {
    if (searching) {
      const lib = search.data ?? [];
      // The account's own voices stay on top when they match the words typed.
      const own = voices.filter((v) => v.source === "own" && (!q || v.name.toLowerCase().includes(q.toLowerCase())));
      const ids = new Set(own.map((v) => v.voiceId));
      return [...own, ...lib.filter((v) => !ids.has(v.voiceId))];
    }
    // Own voices carry no language tag; they stay listed under EN and AR alike.
    return voices.filter((v) => v.source === "own" || lang === "all" || (v.language ?? "").toLowerCase() === lang);
  }, [searching, search.data, voices, q, lang]);

  const preview = (v: AudioVoice) => {
    if (!v.previewUrl) return;
    const el = audioRef.current ?? (audioRef.current = new Audio());
    if (playingId === v.voiceId) { el.pause(); setPlayingId(null); return; }
    el.src = v.previewUrl;
    el.onended = () => setPlayingId(null);
    void el.play().then(() => setPlayingId(v.voiceId)).catch(() => setPlayingId(null));
  };
  useEffect(() => () => { audioRef.current?.pause(); }, []);

  const chip = (active: boolean, label: string, onClick: () => void) => (
    <button key={label} type="button" onClick={onClick} className={cn("shrink-0 rounded-full px-2.5 py-1 text-xs transition-colors", active ? "bg-primary text-black" : "bg-surface-3 text-muted-foreground hover:text-foreground")}>
      {label}
    </button>
  );

  return (
    <Modal onClose={onClose} label={t("pickVoice")} className="max-w-lg">
      <div className="flex items-center gap-2 border-b border-white/[0.06] p-3">
        <h2 className="me-auto text-sm font-semibold">{t("pickVoice")}</h2>
        <div className="flex gap-0.5 rounded-md bg-surface-3 p-0.5 text-xs">
          {(["all", "en", "ar"] as const).map((l) => (
            <button key={l} type="button" onClick={() => setLang(l)} className={cn("rounded px-2 py-1", lang === l ? "bg-background text-foreground" : "text-muted-foreground")}>
              {t(`lang_${l}`)}
            </button>
          ))}
        </div>
        <button type="button" onClick={onClose} aria-label={t("close")} className="grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-surface-3 hover:text-foreground">
          <X className="size-4" />
        </button>
      </div>
      {/* A voice of your own: cloned from a recording or designed from a description. */}
      <div className="mx-3 mt-3 flex items-center gap-3 rounded-xl bg-gradient-to-r from-primary/20 to-surface-3 p-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-primary text-black"><Sparkle weight="fill" className="size-4" /></span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold">{t("cloneTitle")}</div>
          <div className="truncate text-xs text-muted-foreground">{t("cloneSub")}</div>
        </div>
        <button type="button" onClick={() => setCreateOpen(true)} className="shrink-0 rounded-lg bg-surface-1 px-3 py-1.5 text-xs font-medium text-foreground hover:bg-white/10">
          {t("cloneCta")}
        </button>
      </div>
      <div className="space-y-2 p-3">
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("searchLibrary")}
          className="h-9 w-full rounded-md bg-surface-3 px-3 text-sm outline-none placeholder:text-muted-foreground"
        />
        <div className="flex gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none]">
          {GENDERS.map((g) => chip(gender === g, t(`gender_${g}`), () => setGender(gender === g ? null : g)))}
          <span className="w-px shrink-0 bg-white/10" />
          {AGES.map((a) => chip(age === a, t(`age_${a}`), () => setAge(age === a ? null : a)))}
        </div>
        <div className="flex gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none]">
          {USE_CASES.map((u) => chip(useCase === u, t(`use_${u}`), () => setUseCase(useCase === u ? null : u)))}
        </div>
      </div>
      <div className="max-h-[42dvh] overflow-y-auto px-2 pb-3">
        {loading || (searching && search.isPending) ? (
          <p className="p-3 text-xs text-muted-foreground">{searching ? t("searchingLibrary") : t("loadingVoices")}</p>
        ) : error || (searching && search.isError) ? (
          <p className="p-3 text-xs text-destructive">{t("voicesFailed")}</p>
        ) : shown.length === 0 ? (
          <p className="p-3 text-xs text-muted-foreground">{t("noVoices")}</p>
        ) : (
          shown.map((v, i) => {
            const selected = value?.voiceId === v.voiceId;
            const meta = [v.language?.toUpperCase(), v.gender, v.accent, v.age?.replace("_", " ")].filter(Boolean).join(" · ");
            // The user's own voices lead the list under their own heading.
            const heading = v.source === "own" && i === 0 ? t("yourVoices") : v.source !== "own" && i > 0 && shown[i - 1]!.source === "own" ? t("allVoices") : null;
            return (
              <div key={v.voiceId}>
              {heading && <p className="px-2 pb-1 pt-2 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{heading}</p>}
              <div className={cn("flex items-center gap-3 rounded-lg px-2 py-1.5", selected ? "bg-primary/15" : "hover:bg-surface-3")}>
                <button type="button" onClick={() => { onChange(v); onClose(); }} className="flex min-w-0 flex-1 items-center gap-3 py-0.5 text-start">
                  <VoiceAvatar name={v.name} className="size-9" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{v.name.split(" - ")[0]}{v.source === "own" && <span className="ms-1 text-[10px] text-primary">{t("yourVoice")}</span>}</span>
                    <span className="block truncate text-xs text-muted-foreground">{meta || v.useCase || v.description || v.name.split(" - ")[1] || ""}</span>
                  </span>
                  {selected && <Check weight="bold" className="size-4 shrink-0 text-primary" />}
                </button>
                {v.source === "own" && (
                  confirmDeleteId === v.ownedId ? (
                    <button type="button" disabled={deletingId === v.ownedId} onClick={() => void deleteOwn(v)} className="shrink-0 rounded-md bg-status-red px-2 py-1 text-[11px] font-medium text-white disabled:opacity-50">
                      {t("voiceDelete")}
                    </button>
                  ) : (
                    <button type="button" aria-label={t("voiceDelete")} title={t("voiceDeleteConfirm")} onClick={() => setConfirmDeleteId(v.ownedId ?? null)} className="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-white/10 hover:text-status-red">
                      <Trash className="size-3.5" />
                    </button>
                  )
                )}
                <button
                  type="button"
                  aria-label={playingId === v.voiceId ? t("stopPreview") : t("playPreview")}
                  disabled={!v.previewUrl}
                  onClick={() => preview(v)}
                  className="grid size-8 shrink-0 place-items-center rounded-full bg-white/10 text-foreground hover:bg-white/20 disabled:opacity-30"
                >
                  {playingId === v.voiceId ? <Pause weight="fill" className="size-3.5" /> : <Play weight="fill" className="size-3.5 translate-x-px" />}
                </button>
              </div>
              </div>
            );
          })
        )}
        {searching && !search.isPending && shown.length > 0 && <p className="px-3 pt-2 text-[10px] text-muted-foreground">{t("libraryNote")}</p>}
      </div>
      {createOpen && (
        <CreateVoiceModal
          onClose={() => setCreateOpen(false)}
          onCreated={(v) => {
            setCreateOpen(false);
            onChange(v);
            onClose();
          }}
        />
      )}
    </Modal>
  );
}

/** The compact trigger: the chosen voice's name, a preview button, and a caret that opens the modal. */
function VoiceButton({ voice, onOpen }: { voice: AudioVoice | null; onOpen: () => void }) {
  const t = useTranslations("audio");
  // The playing element lives in state so the cleanup below can stop it; a
  // voice change remounts the button (keyed by the caller) and drops it.
  const [player, setPlayer] = useState<HTMLAudioElement | null>(null);
  const playing = player != null;
  useEffect(() => () => { player?.pause(); }, [player]);
  const toggle = () => {
    if (player) { player.pause(); setPlayer(null); return; }
    if (!voice?.previewUrl) return;
    const el = new Audio(voice.previewUrl);
    el.onended = () => setPlayer(null);
    void el.play().then(() => setPlayer(el)).catch(() => setPlayer(null));
  };
  return (
    <div className="flex h-9 items-center rounded-lg bg-surface-3 text-sm">
      <button type="button" onClick={onOpen} className="flex h-9 items-center gap-2 rounded-s-lg ps-1.5 pe-2.5 hover:bg-white/10">
        {voice ? <VoiceAvatar name={voice.name} className="size-6 text-[10px]" /> : <Microphone className="size-4 text-muted-foreground" />}
        <span className={cn("max-w-[11rem] truncate", !voice && "text-muted-foreground")}>{voice ? voice.name.split(" - ")[0] : t("pickVoice")}</span>
        <CaretDown className="size-3 text-muted-foreground" />
      </button>
      {voice?.previewUrl && (
        <button type="button" onClick={toggle} aria-label={playing ? t("stopPreview") : t("playPreview")} className="grid size-9 place-items-center rounded-e-lg border-s border-white/10 hover:bg-white/10">
          {playing ? <Pause weight="fill" className="size-3.5" /> : <Play weight="fill" className="size-3.5 translate-x-px" />}
        </button>
      )}
    </div>
  );
}

function Slider({ label, value, min, max, step, onChange, hint }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; hint?: string }) {
  return (
    <label className="block text-xs">
      <span className="flex justify-between text-muted-foreground"><span>{label}</span><span className="tabular-nums">{value}</span></span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="mt-1 w-full accent-[var(--color-primary)]" />
      {hint && <span className="text-[10px] text-muted-foreground">{hint}</span>}
    </label>
  );
}

/**
 * `embedded`: rendered inside the prompt bar's card (no card of its own).
 * `active`: this surface is the one showing — only then does it take a
 * restored setup or a clip handed over from the canvas.
 */
export function AudioComposer({ embedded = false, active = true }: { embedded?: boolean; active?: boolean } = {}) {
  const t = useTranslations("audio");
  const showSubmitError = useSubmitErrorToast();
  const { startGeneration, pendingSetup, clearPendingSetup, voiceSourceRequest, clearVoiceSourceRequest } = useStudio();
  const { models, isLoading: modelsLoading } = useModels("audio");
  const voicesQuery = useVoices();
  const voices = useMemo(() => voicesQuery.data ?? [], [voicesQuery.data]);

  const [tab, setTab] = useState<Tab>("tts");
  const model = models.find((m) => m.audio?.task === tab);
  const speechModel = models.find((m) => m.audio?.task === "tts");
  const engines = speechModel?.audio?.engines ?? [];
  const [engineId, setEngineId] = useState<string | null>(null);
  const engine = engines.find((e) => e.id === engineId) ?? engines.find((e) => e.id === speechModel?.audio?.defaultEngine) ?? engines[0];

  // Speech
  const [text, setText] = useState("");
  const [voice, setVoice] = useState<AudioVoice | null>(null);
  // A voice is preselected the moment the list arrives: the account's own first, else the first listed.
  useEffect(() => {
    if (voice || voices.length === 0) return;
    setVoice(voices.find((v) => v.source === "own") ?? voices.find((v) => v.source === "account") ?? voices[0]!);
  }, [voices, voice]);
  const [stability, setStability] = useState(0.5);
  const [similarity, setSimilarity] = useState(0.75);
  const [speed, setSpeed] = useState(1);
  // Kept for engines without a dropdown (older API builds); the engine picker supersedes it.
  const expressive = false;
  // Effects
  const [sfxText, setSfxText] = useState("");
  const [duration, setDuration] = useState<number | null>(null);
  const [influence, setInfluence] = useState(0.3);
  // Voice changer
  const [source, setSource] = useState<{ file: File; seconds: number | null; ref?: Extract<JobInputValue, { kind: "audio" }> } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);

  const [busy, setBusy] = useState(false);

  const maxChars = (tab === "tts" ? engine?.maxChars : undefined) ?? model?.audio?.maxChars ?? 5000;
  const credits = quote(model, tab === "tts" ? text.length : sfxText.length, source?.seconds ?? 0);

  // A dropped file: read its length in the browser so the price is known before upload.
  const pickFile = (file: File) => {
    const url = URL.createObjectURL(file);
    const el = new Audio(url);
    el.onloadedmetadata = () => {
      setSource({ file, seconds: Number.isFinite(el.duration) ? el.duration : null });
      URL.revokeObjectURL(url);
    };
    el.onerror = () => { setSource({ file, seconds: null }); URL.revokeObjectURL(url); };
  };

  // A clip from the canvas (a tile's "Use in voice changer", a dragged
  // tile, or Re-use of a past run): fetch it and treat it as a dropped file.
  const loadSourceFromUrl = async (url: string, name: string) => {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      pickFile(new File([blob], name, { type: blob.type || "audio/mpeg" }));
    } catch {
      toast.error(t("sourceLoadFailed"));
    }
  };

  // Re-use of a past audio run: the server returns the task, voice and
  // settings; the prompt is the script or the effect description. The
  // voice may not be in the loaded list (a library voice found by search),
  // so it is rebuilt from what the run stored.
  useEffect(() => {
    if (!active || !pendingSetup || pendingSetup.kind !== "audio") return;
    const a = pendingSetup.audio;
    const task: Tab = a?.task ?? "tts";
    setTab(task);
    if (task === "tts") setText(pendingSetup.prompt);
    if (task === "sfx") setSfxText(pendingSetup.prompt);
    if (a) {
      if (a.voiceId) {
        setVoice(
          voices.find((v) => v.voiceId === a.voiceId) ?? {
            voiceId: a.voiceId,
            name: a.voiceName ?? a.voiceId,
            previewUrl: null,
            source: "library",
            ...(a.publicOwnerId ? { publicOwnerId: a.publicOwnerId } : {}),
            language: a.languageCode,
            gender: null,
            accent: null,
            age: null,
            useCase: null,
            description: null,
          },
        );
      }
      if (a.engine) setEngineId(a.engine);
      if (a.stability != null) setStability(a.stability);
      if (a.similarity != null) setSimilarity(a.similarity);
      if (a.speed != null) setSpeed(a.speed);
      if (a.durationSeconds != null) setDuration(a.durationSeconds);
      if (a.promptInfluence != null) setInfluence(a.promptInfluence);
    }
    if (task === "sts" && pendingSetup.audioSourceUrl) {
      void loadSourceFromUrl(pendingSetup.audioSourceUrl, t("sourceFromCanvas"));
    }
    clearPendingSetup();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per restore
  }, [active, pendingSetup]);

  // A canvas clip handed to the voice changer.
  useEffect(() => {
    if (!active || !voiceSourceRequest) return;
    setTab("sts");
    void loadSourceFromUrl(voiceSourceRequest.url, voiceSourceRequest.name);
    clearVoiceSourceRequest();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per hand-over
  }, [active, voiceSourceRequest]);

  const canSubmit =
    !!model && !busy && !uploading &&
    (tab === "tts" ? text.trim().length > 0 && text.length <= maxChars && !!voice
      : tab === "sfx" ? sfxText.trim().length > 0
        : !!source && !!voice);

  const submit = async () => {
    if (!model || !canSubmit) return;
    setBusy(true);
    try {
      let references: Array<Extract<JobInputValue, { kind: "audio" }>> = [];
      if (tab === "sts" && source) {
        setUploading(true);
        try {
          const sdk = getSDK();
          let audioRef = source.ref;
          if (!audioRef) {
            const up = await sdk.uploads.uploadUserAsset({ file: source.file, name: source.file.name, type: source.file.type, sizeBytes: source.file.size });
            // Register in My Assets so the server knows the probed length and the clip can be reused.
            await sdk.media
              .register({ r2Key: up.key, name: source.file.name, kind: "audio", mimeType: up.contentType, sizeBytes: up.sizeBytes, durationSeconds: source.seconds ?? null })
              .catch(() => undefined);
            audioRef = { kind: "audio" as const, r2Key: up.key, mimeType: up.contentType, sizeBytes: up.sizeBytes };
            setSource({ ...source, ref: audioRef });
          }
          references = [audioRef];
        } finally {
          setUploading(false);
        }
      }
      await startGeneration({
        kind: "audio",
        count: 1,
        input: {
          modelKey: model.modelKey,
          prompt: tab === "tts" ? text : tab === "sfx" ? sfxText : "",
          references,
          audio: {
            ...(voice && tab !== "sfx" ? { voiceId: voice.voiceId, voiceName: voice.name, ...(voice.publicOwnerId ? { publicOwnerId: voice.publicOwnerId } : {}) } : {}),
            ...(tab === "tts" ? { stability, similarity, speed, ...(engine ? { engine: engine.id } : { expressive }), ...(voice?.language && /^[a-z]{2}$/i.test(voice.language) ? { languageCode: voice.language.toLowerCase() } : {}) } : {}),
            ...(tab === "sfx" ? { ...(duration ? { durationSeconds: duration } : {}), promptInfluence: influence } : {}),
            ...(tab === "sts" ? { stability, similarity } : {}),
          },
          ...(tab === "sts" && source?.seconds ? { inputAudioSeconds: Math.ceil(source.seconds) } : {}),
        },
      });
      toast.success(t("queued"));
    } catch (err) {
      // The voice changer uploads first; an upload failure carries its own sentence.
      const uploadMessage = err instanceof Error && !(err instanceof JobSubmissionError) ? err.message : "";
      showSubmitError(err, { fallback: uploadMessage || t("failed") });
    } finally {
      setBusy(false);
    }
  };

  const [voiceOpen, setVoiceOpen] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  return (
    <div className={cn(!embedded && "rounded-2xl border border-white/[0.08] bg-surface-1/95 p-3 shadow-2xl backdrop-blur")}>
      <div className="mb-2 flex gap-1 rounded-lg bg-surface-2 p-1">
        {TABS.map(({ key, icon: Icon }) => (
          <button key={key} type="button" onClick={() => setTab(key)} className={cn("flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors", tab === key ? "bg-surface-3 text-foreground" : "text-muted-foreground hover:text-foreground")}>
            <Icon className="size-4" weight={tab === key ? "fill" : "regular"} />
            {t(`tab_${key}`)}
          </button>
        ))}
      </div>

      {modelsLoading ? (
        <p className="p-4 text-sm text-muted-foreground">{t("loading")}</p>
      ) : !model ? (
        <p className="p-4 text-sm text-muted-foreground">{t("unavailable")}</p>
      ) : (
        <div className="space-y-2">
          {tab === "tts" && (
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={t("ttsPlaceholder")}
              rows={3}
              dir="auto"
              className="w-full resize-none rounded-xl bg-surface-2 p-3 text-sm outline-none placeholder:text-muted-foreground"
            />
          )}
          {tab === "sfx" && (
            <textarea
              value={sfxText}
              onChange={(e) => setSfxText(e.target.value.slice(0, model.maxPromptChars))}
              placeholder={t("sfxPlaceholder")}
              rows={2}
              dir="auto"
              className="w-full resize-none rounded-xl bg-surface-2 p-3 text-sm outline-none placeholder:text-muted-foreground"
            />
          )}
          {tab === "sts" && (
            <label
              onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                // A tile dragged from the canvas carries no file, only its address.
                const dragged = e.dataTransfer.getData(ASSET_DRAG_TYPE);
                if (dragged) {
                  try {
                    const asset = JSON.parse(dragged) as { id: string; type: string; src: string };
                    if (asset.type === "audio") {
                      void loadSourceFromUrl(asset.src, t("sourceFromCanvas"));
                      return;
                    }
                  } catch {
                    /* not ours; fall through to the file check */
                  }
                }
                const f = Array.from(e.dataTransfer.files).find((x) => x.type.startsWith("audio/"));
                if (f) pickFile(f);
                else toast.error(t("dropAudioOnly"));
              }}
              className={cn("flex cursor-pointer items-center justify-center gap-3 rounded-xl border border-dashed border-white/15 bg-surface-2 px-4 py-3 text-sm transition-colors", source && "border-primary/50", dragging && "border-primary bg-primary/10")}
            >
              <input type="file" accept="audio/mpeg,audio/wav,audio/x-wav,audio/mp4,audio/webm" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) pickFile(f); e.target.value = ""; }} />
              {source ? (
                <>
                  <SpeakerHigh className="size-5 shrink-0 text-primary" weight="fill" />
                  <span className="min-w-0 truncate font-medium">{source.file.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{source.seconds ? `${Math.round(source.seconds)} s` : t("unknownLength")} · {(source.file.size / 1024 / 1024).toFixed(1)} MB</span>
                </>
              ) : (
                <>
                  <UploadSimple className="size-5 shrink-0 text-muted-foreground" />
                  <span>{t("dropRecording")}</span>
                  <span className="text-xs text-muted-foreground">{t("recordingLimits")}</span>
                </>
              )}
            </label>
          )}

          {showSettings && (
            <div className="grid grid-cols-2 gap-3 rounded-xl bg-surface-2 p-3 sm:grid-cols-3">
              {tab === "tts" && (
                <>
                  <Slider label={t("stability")} value={stability} min={0} max={1} step={0.05} onChange={setStability} />
                  <Slider label={t("similarity")} value={similarity} min={0} max={1} step={0.05} onChange={setSimilarity} />
                  <Slider label={t("speed")} value={speed} min={0.7} max={1.2} step={0.05} onChange={setSpeed} />
                </>
              )}
              {tab === "sfx" && (
                <>
                  <label className="block text-xs">
                    <span className="flex justify-between text-muted-foreground"><span>{t("length")}</span><span className="tabular-nums">{duration ? `${duration}s` : t("auto")}</span></span>
                    <input type="range" min={0} max={model.audio?.duration?.max ?? 30} step={0.5} value={duration ?? 0} onChange={(e) => setDuration(Number(e.target.value) || null)} className="mt-1 w-full accent-[var(--color-primary)]" />
                    <span className="text-[10px] text-muted-foreground">{t("lengthHint")}</span>
                  </label>
                  <Slider label={t("influence")} value={influence} min={0} max={1} step={0.05} onChange={setInfluence} hint={t("influenceHint")} />
                </>
              )}
              {tab === "sts" && (
                <>
                  <Slider label={t("stability")} value={stability} min={0} max={1} step={0.05} onChange={setStability} />
                  <Slider label={t("similarity")} value={similarity} min={0} max={1} step={0.05} onChange={setSimilarity} />
                </>
              )}
            </div>
          )}

          {/* Bottom bar: voice, settings, expressive, counter, generate. */}
          <div className="flex flex-wrap items-center gap-2">
            {tab !== "sfx" && <VoiceButton key={voice?.voiceId ?? "none"} voice={voice} onOpen={() => setVoiceOpen(true)} />}
            <button
              type="button"
              onClick={() => setShowSettings((v) => !v)}
              aria-pressed={showSettings}
              className={cn("flex h-9 items-center gap-1.5 rounded-lg bg-surface-3 px-2.5 text-sm hover:bg-white/10", showSettings && "text-primary")}
            >
              <SlidersHorizontal className="size-4" />
              {t("advanced")}
            </button>
            {tab === "tts" && engines.length > 0 && engine && (
              <Menu
                align="start"
                side="top"
                trigger={({ toggle }) => (
                  <button type="button" onClick={toggle} className="flex h-9 items-center gap-1.5 rounded-lg bg-surface-3 px-2.5 text-sm hover:bg-white/10">
                    <span className="text-muted-foreground">{t("engine")}</span>
                    <span className="max-w-[9rem] truncate">{engine.label}</span>
                    <CaretDown className="size-3 text-muted-foreground" />
                  </button>
                )}
              >
                {({ close }) => (
                  <>
                    {engines.map((e) => (
                      <MenuItem key={e.id} selected={e.id === engine.id} onClick={() => { setEngineId(e.id); close(); }}>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span>{speechModel?.provider === "elevenlabs" ? `ElevenLabs · ${e.label}` : e.label}</span>
                          <span className="text-xs text-muted-foreground">{e.hint}</span>
                        </span>
                        {e.id === engine.id && <Check weight="bold" className="size-4 shrink-0 text-primary" />}
                      </MenuItem>
                    ))}
                  </>
                )}
              </Menu>
            )}
            <span className={cn("ms-auto text-xs tabular-nums text-muted-foreground", tab === "tts" && text.length > maxChars && "text-destructive")}>
              {tab === "tts" ? `${text.length.toLocaleString()} / ${maxChars.toLocaleString()}` : tab === "sfx" ? `${sfxText.length} / ${model.maxPromptChars}` : ""}
            </span>
            <button
              type="button"
              disabled={!canSubmit}
              onClick={submit}
              // Turquoise is the Audio surface's colour, as purple is Video's — the
              // mode toggle, the tiles and this button say the same thing.
              className="flex h-9 items-center justify-center gap-2 rounded-lg bg-accent-turquoise px-4 text-sm font-semibold text-black transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              <SpeakerHigh weight="fill" className="size-4" />
              {busy ? t("working") : t("generate", { credits })}
            </button>
          </div>
        </div>
      )}

      {voiceOpen && (
        <VoiceModal voices={voices} value={voice} onChange={setVoice} onClose={() => setVoiceOpen(false)} loading={voicesQuery.isLoading} error={voicesQuery.isError} />
      )}
    </div>
  );
}
