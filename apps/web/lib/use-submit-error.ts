"use client";

/**
 * The one place a refused Generate click becomes a message.
 *
 * Every surface that starts a job (prompt bar, audio, the tool modals,
 * templates, a draft's final) used to carry its own copy of this mapping,
 * and each copy only knew `insufficient_credits`. Any other refusal read
 * "Couldn't start the generation — try again", including `topup_locked`:
 * a lapsed subscriber holding credit-pack credits, for whom trying again
 * can never work. New refusal codes belong here, not in a component.
 */

import { useCallback } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { JobSubmissionError, RateLimitedError } from "@clickfy/sdk";
import { getPathname } from "@/i18n/navigation";
import { describeJobError, SUBMIT_CODE_REASON } from "@/lib/job-error-copy";
import { useCredits } from "@/lib/use-credits";

/** Long enough to read two sentences and reach the button. */
const ACTIONABLE_MS = 12_000;

/** Codes whose `message` is written for a log, not for the person reading it. */
const OPAQUE_CODES = new Set<string>(["internal_error", "network_error"]);

export function useSubmitErrorToast() {
  const t = useTranslations("submitError");
  const tStudio = useTranslations("studio");
  const locale = useLocale();
  const { data: credits } = useCredits();

  return useCallback(
    (err: unknown, options?: { fallback?: string }) => {
      const fallback = options?.fallback ?? t("generic");

      // A new tab, so the prompt and attachments the user just prepared
      // are still there when they come back with a plan or more credits.
      const openPricing = (hash = "") => () => {
        window.open(`${getPathname({ href: "/pricing", locale })}${hash}`, "_blank", "noopener");
      };
      const seePlans = { label: t("seePlans"), onClick: openPricing() };
      const buyCredits = { label: t("buyCredits"), onClick: openPricing("#topup") };

      if (err instanceof RateLimitedError) {
        toast.error(t("rateLimitedTitle"), { description: t("rateLimitedBody") });
        return;
      }
      if (!(err instanceof JobSubmissionError)) {
        toast.error(fallback);
        return;
      }

      const onFreePlan = credits?.entitlement === "free";
      const packCredits = credits?.buckets.topup ?? 0;
      const creditsLocked =
        err.code === "topup_locked" ||
        (err.code === "insufficient_credits" && credits?.topupSpendable === false && packCredits > 0);

      if (creditsLocked) {
        toast.error(packCredits > 0 ? t("lockedTitle", { count: packCredits }) : t("lockedTitleNoCount"), {
          description: t("lockedBody"),
          action: seePlans,
          duration: ACTIONABLE_MS,
        });
        return;
      }

      if (err.code === "insufficient_credits") {
        const required = err.details?.required;
        const available = err.details?.available;
        const sized = typeof required === "number" && typeof available === "number";
        toast.error(t("insufficientTitle"), {
          description: sized
            ? t("insufficientBodySized", { required, available: Math.max(0, available) })
            : t(onFreePlan ? "insufficientBodyFree" : "insufficientBody"),
          // Credit packs need a paid plan, so a free user is only ever sent to plans.
          action: onFreePlan ? seePlans : buyCredits,
          duration: ACTIONABLE_MS,
        });
        return;
      }

      // The submit calls report a 429 as a JobSubmissionError, not a RateLimitedError.
      if (err.code === "rate_limited" || err.httpStatus === 429) {
        toast.error(t("rateLimitedTitle"), { description: t("rateLimitedBody") });
        return;
      }
      if (err.code === "unauthenticated" || err.httpStatus === 401) {
        toast.error(t("signedOutTitle"), { description: t("signedOutBody") });
        return;
      }
      // No status means no answer: the request never reached the API.
      if (err.code === "network_error" && err.httpStatus === undefined) {
        toast.error(t("offlineTitle"), { description: t("offlineBody") });
        return;
      }

      // Refusals that measure something (an image's pixels, the prompt's
      // length) share the failed-job vocabulary, so they read in the
      // viewer's language with the real numbers.
      const reason = SUBMIT_CODE_REASON[err.code];
      if (reason) {
        const copy = describeJobError(tStudio, {
          reason,
          params: err.details as Record<string, string | number | undefined>,
        });
        toast.error(copy.body);
        return;
      }
      toast.error(err.message && !OPAQUE_CODES.has(err.code) ? err.message : fallback);
    },
    [credits, locale, t, tStudio],
  );
}
