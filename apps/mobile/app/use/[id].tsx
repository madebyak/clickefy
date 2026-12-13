import {
  Button,
  Chip,
  HStack,
  Skeleton,
  Stack,
  Text,
  useTheme,
} from '@clickfy/ui';
import { useUser } from '@clerk/expo';
import { JobSubmissionError, type JobInputValue } from '@clickfy/sdk';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Image } from 'expo-image';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AiConsentSheet } from '@/components/AiConsentSheet';
import { ScreenHeader } from '@/components/shared/ScreenHeader';
import { Icon } from '@/components/ui/Icon';
import { InputField, type UploadedMedia } from '@/components/use-template/InputField';
import { hasAiConsent, setAiConsent } from '@/lib/ai-consent';
import { ME_QUERY_KEY, useSession } from '@/lib/use-session';
import { thumbnailUrl } from '@/lib/image-url';
import { TEMPLATE_QUERY } from '@/lib/query-config';
import { getSDK } from '@/lib/sdk';

const ASPECT_OPTIONS = ['1:1', '4:5', '16:9', '9:16'];

/**
 * Fresh idempotency key per submit. The worker's contract just wants
 * "the same key returns the same job"; collisions across submissions
 * would only mean a retry surfaces a different jobId (not a credit
 * leak), and `Math.random()` over 32 hex chars makes collisions
 * astronomically rare for a single device's submission history.
 *
 * Avoids pulling `uuid` + `react-native-get-random-values` into the
 * mobile bundle just for a non-cryptographic uniqueness token.
 */
function idempotencyKey(): string {
  const hex = (n: number) =>
    Math.floor(Math.random() * 16 ** n)
      .toString(16)
      .padStart(n, '0');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${hex(4)}-${hex(12)}`;
}

export default function UseTemplateScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  // One idempotency key per submission attempt-sequence (see submit below).
  const submitKeyRef = useRef(idempotencyKey());
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors, accent } = useTheme();
  const { t: tr } = useTranslation('template');
  const sdk = getSDK();
  const qc = useQueryClient();
  // Stable Clerk id — used to key the one-time AI-data-sharing consent.
  const { user: clerkUser } = useUser();
  const consentUserId = clerkUser?.id ?? '';
  // The account's record of AI consent — given on another device counts here.
  const { preferences, meQuery } = useSession();

  const templateQuery = useQuery({
    queryKey: ['template', id],
    queryFn: () => sdk.catalog.getTemplate(id!),
    enabled: !!id,
    ...TEMPLATE_QUERY,
  });
  const t = templateQuery.data;

  // Form state — keyed by input.fieldKey. Image/video values are
  // local URIs (used for preview); the upload-completed metadata
  // (r2Key + mime + size) lives in a parallel map so the form can
  // submit a canonical `JobInputValue` to the worker.
  const [values, setValues] = useState<Record<string, string>>({});
  const [mediaMeta, setMediaMeta] = useState<Record<string, UploadedMedia | null>>({});
  const [aspect, setAspect] = useState('4:5');
  const [submitting, setSubmitting] = useState(false);
  const [showConsent, setShowConsent] = useState(false);

  const setField = (key: string, val: string) =>
    setValues((prev) => ({ ...prev, [key]: val }));

  // `InputField` only invokes this callback imperatively (on press
  // handlers and after an upload resolves), so a fresh function
  // identity per render is fine — there's no effect dep watching it.
  const setMediaForKey = (fieldKey: string) => (media: UploadedMedia | null) => {
    setMediaMeta((prev) => ({ ...prev, [fieldKey]: media }));
  };

  const totalCredits = t?.credits ?? 0;

  /**
   * True when every required input is "ready":
   *   - text/textarea: non-empty value
   *   - image/video:   non-empty value AND upload completed (metadata set)
   *
   * Gating the Generate button while uploads are in flight matches
   * what the worker enforces — submitting an r2Key that hasn't landed
   * in R2 yet would 422 with `r2_key_not_found`.
   */
  const canGenerate = useMemo(() => {
    if (!t || !t.userInputs) return false;
    return t.userInputs.filter((i) => i.required).every((i) => {
      const v = (values[i.fieldKey] ?? '').trim();
      if (v.length === 0) return false;
      if (i.type === 'image' || i.type === 'video') {
        return Boolean(mediaMeta[i.fieldKey]);
      }
      return true;
    });
  }, [t, values, mediaMeta]);

  const runGeneration = async () => {
    if (!t || !canGenerate) return;
    setSubmitting(true);
    try {
      // Build the typed `inputs` payload the worker expects. Text
      // inputs flow through verbatim; image/video inputs reach for
      // the metadata captured at upload time. Optional fields with
      // no value are simply omitted from the map.
      const inputs: Record<string, JobInputValue> = {};
      for (const def of t.userInputs ?? []) {
        const raw = values[def.fieldKey] ?? '';
        if (def.type === 'image' || def.type === 'video') {
          const meta = mediaMeta[def.fieldKey];
          if (meta) {
            inputs[def.fieldKey] = {
              kind: def.type === 'video' ? 'video' : 'image',
              r2Key: meta.r2Key,
              mimeType: meta.mimeType,
              sizeBytes: meta.sizeBytes,
            };
          }
        } else if (raw.trim().length > 0) {
          inputs[def.fieldKey] = { kind: 'text', value: raw };
        }
      }

      // Every run gets a project of its own, like the studio: the server
      // names it after the template and labels it template-born when
      // this job lands as its first. A rejected submit (credits, 422)
      // must not leave an empty project behind, so it is removed again.
      const project = await sdk.projects.create({});
      let result;
      try {
        result = await sdk.generation.submit({
          templateId: t.id,
          inputs,
          options: t.userCanChooseAspectRatio ? { aspectRatio: aspect } : undefined,
          // Stable per-attempt key: a retry after a timeout/double-tap
          // re-sends the SAME key so the server dedupes instead of
          // charging twice. Rotated only after a confirmed success.
          idempotencyKey: submitKeyRef.current,
          projectId: project.id,
        });
      } catch (err) {
        void sdk.projects.delete(project.id).catch(() => undefined);
        throw err;
      }
      submitKeyRef.current = idempotencyKey();
      void qc.invalidateQueries({ queryKey: ['studio-projects'] });

      router.replace({
        pathname: '/generating',
        params: { jobId: result.jobId, templateId: t.id },
      });
    } catch (err) {
      // Render specific copy per structured error code; fall back to
      // the raw message for anything we don't recognize so the user
      // at least sees something actionable rather than silence.
      const isJobErr = err instanceof JobSubmissionError;
      const title =
        isJobErr && err.code === 'insufficient_credits'
          ? tr('errors.insufficientCreditsTitle')
          : isJobErr && err.code === 'r2_key_not_found'
            ? tr('errors.uploadNotFoundTitle')
            : tr('errors.genericTitle');
      const message =
        err instanceof Error ? err.message : tr('errors.genericMessage');
      Alert.alert(title, message);
    } finally {
      setSubmitting(false);
    }
  };

  // Gate the first generation on explicit AI-data-sharing consent
  // (App Store 5.1.2(i) / Google Play). Once accepted we never ask again
  // for this user (see lib/ai-consent). Cancel = nothing is sent.
  const onGeneratePress = async () => {
    if (!t || !canGenerate) return;
    // Unknown until `/me` has loaded — and unknown must not read as withdrawn.
    if (await hasAiConsent(consentUserId, meQuery.data ? preferences.aiConsent : undefined)) {
      void runGeneration();
    } else {
      setShowConsent(true);
    }
  };

  const onConsentAgree = async () => {
    setShowConsent(false);
    const me = await setAiConsent(consentUserId);
    if (me) qc.setQueryData(ME_QUERY_KEY, me);
    void runGeneration();
  };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.bg, paddingTop: insets.top }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScreenHeader
        variant="close"
        eyebrow={tr('use.eyebrow')}
        title={tr('use.title')}
      />

      <ScrollView
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        // No reserved bottom space — the sticky CTA is now a flex
        // sibling below this ScrollView (not absolutely positioned),
        // so the keyboard can lift it cleanly via KeyboardAvoidingView.
        // Without this change the absolute CTA was hidden behind the
        // keyboard on iOS because absolute children skip the parent's
        // padding box.
        contentContainerStyle={{ padding: 20, paddingBottom: 24 }}
        style={{ flex: 1 }}
      >
        {!t ? (
          <FormSkeleton />
        ) : (
          <Stack gap="xl">
            {/* Template thumb header */}
            <HStack gap="md" align="center">
              <View
                style={{
                  width: 64,
                  height: 80,
                  borderRadius: 14,
                  overflow: 'hidden',
                  backgroundColor: colors.surfaceMuted,
                }}
              >
                <Image
                  source={thumbnailUrl(t.coverImage, { width: 64 })}
                  contentFit="cover"
                  style={{ width: '100%', height: '100%' }}
                />
              </View>
              <Stack gap="xs" style={{ flex: 1 }}>
                <Text variant="subhead" color="ink" weight="700" numberOfLines={1}>
                  {t.title}
                </Text>
                <View
                  style={{
                    alignSelf: 'flex-start',
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                    borderRadius: 12,
                    backgroundColor: accent.soft,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    marginTop: 4,
                  }}
                >
                  <Icon name="credit" size={11} color={accent.solid} weight="fill" />
                  <Text color={accent.deep} weight="700" style={{ fontSize: 12 }}>
                    {tr('credits', { count: t.credits })}
                  </Text>
                </View>
              </Stack>
            </HStack>

            {/* Dynamic inputs — one per template.userInputs entry */}
            {(t.userInputs ?? []).map((input) => (
              <InputField
                key={input.id}
                input={input}
                value={values[input.fieldKey] ?? ''}
                onChange={(val) => setField(input.fieldKey, val)}
                onUploadComplete={setMediaForKey(input.fieldKey)}
              />
            ))}

            {/* Aspect ratio (when template allows) */}
            {t.userCanChooseAspectRatio ? (
              <Stack gap="sm">
                <Text variant="overline" color="ink" transform="uppercase" weight="700">
                  {tr('use.aspectRatio')}
                </Text>
                <HStack gap="sm" wrap="wrap">
                  {ASPECT_OPTIONS.map((a) => (
                    <Chip key={a} label={a} active={aspect === a} onPress={() => setAspect(a)} />
                  ))}
                </HStack>
              </Stack>
            ) : null}
          </Stack>
        )}
      </ScrollView>

      {/* Sticky generate.
          Rendered as a *flex sibling* of the ScrollView (not absolutely
          positioned) so it participates in the parent
          KeyboardAvoidingView's layout. On iOS the soft keyboard now
          pushes the button up cleanly; on Android the
          `softwareKeyboardLayoutMode: "pan"` setting in app.json does
          the same. Matches the Human Interface Guidelines for "sticky
          confirmation toolbars" and Material's bottom action bars. */}
      {t ? (
        <View
          style={{
            paddingHorizontal: 16,
            paddingTop: 14,
            paddingBottom: insets.bottom + 16,
            backgroundColor: colors.bg,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <Button
            variant="accent"
            size="lg"
            full
            disabled={!canGenerate}
            loading={submitting}
            haptic="medium"
            onPress={onGeneratePress}
            leading={
              <Icon name="wand" size={18} color={accent.ink} weight="fill" />
            }
          >
            {canGenerate ? tr('use.generate', { count: totalCredits }) : tr('use.addRequiredInputs')}
          </Button>
        </View>
      ) : null}

      <AiConsentSheet
        visible={showConsent}
        onAgree={onConsentAgree}
        onCancel={() => setShowConsent(false)}
      />
    </KeyboardAvoidingView>
  );
}

function FormSkeleton() {
  return (
    <Stack gap="lg">
      <Skeleton height={80} radius={14} />
      <Skeleton height={20} width={100} />
      <Skeleton height={200} radius={22} />
      <Skeleton height={20} width={100} />
      <Skeleton height={56} radius={16} />
      <Skeleton height={20} width={140} />
      <Skeleton height={56} radius={16} />
    </Stack>
  );
}
