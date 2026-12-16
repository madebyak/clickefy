"use client";

/**
 * Create-flow model roster — `GET /v1/models` (auth required). Drives
 * the entire model-adaptive prompt bar: picker entries, aspect ratios,
 * durations, quality tiers, attachment mode, prompt cap, and cost.
 */

import { useAuth } from "@clerk/nextjs";
import { useQuery } from "@tanstack/react-query";
import type { GenModel } from "@clickfy/sdk";
import { getSDK } from "@/lib/api";

export const MODELS_QUERY_KEY = ["models"] as const;

export function useModels(kind?: "image" | "video" | "audio") {
  const { isLoaded, isSignedIn } = useAuth();
  // Audio models are served only on request, so they get their own cache entry.
  const audio = kind === "audio";
  const query = useQuery({
    queryKey: audio ? [...MODELS_QUERY_KEY, "audio"] : MODELS_QUERY_KEY,
    queryFn: () => getSDK().models.listModels(audio ? { kind: "audio" } : { includeComingSoon: true }),
    enabled: isLoaded && !!isSignedIn,
    // The roster changes only when admin re-prices; cache generously.
    staleTime: 5 * 60_000,
    retry: 1,
  });

  const models: GenModel[] = query.data ?? [];
  const listed = kind ? models.filter((m) => m.kind === kind) : models;
  // Teasers live in `pickerModels` only, so no tool, default choice or
  // price lookup can ever land on a model that cannot run.
  const byKind = listed.filter((m) => !m.comingSoon);
  return {
    ...query,
    /**
     * What the composer may OFFER — tool-only models excluded.
     *
     * The Video Upscaler is real and priced, but it takes a clip and a
     * resolution rather than a prompt; listing it in the model dropdown
     * would be listing a dead end.
     */
    models: byKind.filter((m) => !m.toolOnly),
    /** `models` plus the "coming soon" teasers, in display order. Render only. */
    pickerModels: listed.filter((m) => !m.toolOnly),
    /**
     * Everything, including tool-only models. A tool modal reads its own
     * model's price from here rather than hard-coding it — the roster
     * exists so a price lives in exactly one place.
     */
    allModels: byKind,
  };
}
