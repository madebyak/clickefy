/**
 * Verify — 6-digit OTP entry, auto-submit, live resend cooldown.
 *
 * Reads the challenge handle (`requestId`, `email`, `expiresAt`,
 * `resendCooldownSec`) from URL params, then:
 *   - Auto-submits when 6 digits are entered.
 *   - Shows a per-second countdown until the resend button unlocks.
 *   - Re-issues a fresh challenge on resend and swaps in the new
 *     `requestId` without leaving the screen.
 *   - On success, routes to `/(auth)/paywall` (first-launch users see the
 *     paywall once; subsequent users skip it via the auth gate).
 *
 * Rate-limit protection:
 *   - Client-side: locks the input after MAX_FAILED_ATTEMPTS wrong codes
 *     and prompts the user to request a new code.
 *   - Server-side: handles Clerk's `too_many_requests` (429) response
 *     with a timed lockout using the Retry-After value.
 */

import { useSignIn, useSignUp } from '@clerk/expo/legacy';
import { isClerkAPIResponseError } from '@clerk/react/errors';
import * as Sentry from '@sentry/react-native';
import { Pressable, Stack, Text, useTheme } from '@clickfy/ui';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, KeyboardAvoidingView, Platform, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { OtpInput } from '@/components/auth/OtpInput';
import { Icon } from '@/components/ui/Icon';
import { tap } from '@/lib/haptics';
import { beginSecondFactor, paramToStep, type SignInStep } from '@/lib/sign-in-steps';

/** How long to wait before the user can resend a code, in seconds. */
const RESEND_COOLDOWN_SEC = 30;

/** Lock the OTP input after this many consecutive wrong codes. */
const MAX_FAILED_ATTEMPTS = 5;

type Flow = 'sign-in' | 'sign-up';

export default function VerifyScreen() {
  const { t } = useTranslation('auth');
  const { colors, accent } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const raw = useLocalSearchParams<Record<string, string>>();

  const { signIn, setActive: setSignInActive, isLoaded: signInLoaded } = useSignIn();
  const { signUp, setActive: setSignUpActive, isLoaded: signUpLoaded } = useSignUp();

  const email = typeof raw.email === 'string' ? raw.email : '';
  const flow: Flow = raw.flow === 'sign-up' ? 'sign-up' : 'sign-in';
  const isLoaded = flow === 'sign-up' ? signUpLoaded : signInLoaded;
  const hasChallenge = !!email;

  // Which code is being collected. Starts from the route (the password
  // screen may already have begun a second step) and can advance in
  // place when an emailed sign-in code turns out not to be the end.
  const [step, setStep] = useState<SignInStep>(() => paramToStep(raw.factor));

  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resendCountdown, setResendCountdown] = useState(RESEND_COOLDOWN_SEC);
  const [resending, setResending] = useState(false);
  const [locked, setLocked] = useState(false);

  const submitInFlight = useRef(false);
  const failedAttempts = useRef(0);

  // ── Resend cooldown ticker.
  useEffect(() => {
    if (resendCountdown <= 0) return;
    const t = setInterval(() => {
      setResendCountdown((n) => (n > 0 ? n - 1 : 0));
    }, 1000);
    return () => clearInterval(t);
  }, [resendCountdown]);

  // ── Submit handler — fires on auto-submit AND on manual button press.
  const submit = useCallback(
    async (value: string) => {
      if (!isLoaded || submitInFlight.current || locked) return;
      submitInFlight.current = true;
      setSubmitting(true);
      setError(null);
      try {
        if (flow === 'sign-up') {
          if (!signUp) throw new Error('Sign-up not ready');
          const result = await signUp.attemptEmailAddressVerification({ code: value });
          if (result.status === 'complete') {
            failedAttempts.current = 0;
            await setSignUpActive({ session: result.createdSessionId });
            tap('success');
            router.replace('/(auth)/paywall');
          } else {
            console.warn('[verify] sign-up not complete', {
              status: result.status,
              missingFields: result.missingFields,
              unverifiedFields: result.unverifiedFields,
            });
            Sentry.captureMessage('[verify] sign-up not complete', {
              level: 'warning',
              extra: {
                status: result.status,
                missingFields: result.missingFields,
                unverifiedFields: result.unverifiedFields,
              },
            });
            const missing = (result.missingFields ?? []).filter(
              (f) => f !== 'email_address',
            );
            const human =
              missing.length > 0
                ? t('verify.errors.accountNeedsFields', { fields: missing.join(', ') })
                : t('verify.errors.signUpIncomplete');
            setError(human);
            setSubmitting(false);
            submitInFlight.current = false;
          }
        } else {
          if (!signIn) throw new Error('Sign-in not ready');
          const result =
            step === 'first'
              ? await signIn.attemptFirstFactor({ strategy: 'email_code', code: value })
              : await signIn.attemptSecondFactor({
                  strategy: step === 'second_totp' ? 'totp' : 'email_code',
                  code: value,
                });
          // The emailed code was right, and the account also has
          // two-factor on: collect that code here rather than stopping.
          const nextStep =
            result.status === 'needs_second_factor' && step === 'first'
              ? await beginSecondFactor(signIn)
              : null;
          if (result.status === 'complete') {
            failedAttempts.current = 0;
            await setSignInActive({ session: result.createdSessionId });
            tap('success');
            router.replace('/(auth)/paywall');
          } else if (nextStep) {
            failedAttempts.current = 0;
            setStep(nextStep);
            setCode('');
            setResendCountdown(RESEND_COOLDOWN_SEC);
            setSubmitting(false);
            submitInFlight.current = false;
          } else if (result.status === 'needs_new_password') {
            router.replace({ pathname: '/(auth)/forgot-password', params: { email } });
          } else {
            console.warn('[verify] sign-in not complete', {
              status: result.status,
            });
            Sentry.captureMessage('[verify] sign-in not complete', {
              level: 'warning',
              extra: { status: result.status },
            });
            setError(t('verify.errors.signInIncomplete'));
            setSubmitting(false);
            submitInFlight.current = false;
          }
        }
      } catch (err) {
        if (isClerkAPIResponseError(err)) {
          const first = err.errors?.[0];
          const errCode = first?.code;
          const message = first?.longMessage ?? first?.message ?? t('verify.errors.codeFailed');
          console.warn('[verify] clerk api error', {
            code: errCode,
            message,
            meta: first?.meta,
          });
          // `verification_already_verified` and `too_many_requests` are
          // expected/handled below — only forward genuinely unexpected
          // codes to Sentry so we don't create noise from normal retries.
          if (
            errCode !== 'too_many_requests' &&
            errCode !== 'verification_already_verified' &&
            errCode !== 'verification_expired' &&
            errCode !== 'form_code_incorrect'
          ) {
            Sentry.captureException(err, {
              level: 'warning',
              extra: { flow, code: errCode, message },
            });
          }

          if (errCode === 'too_many_requests') {
            const retryMeta = first?.meta as Record<string, unknown> | undefined;
            const waitSec = typeof retryMeta?.retryAfter === 'number' ? retryMeta.retryAfter : 60;
            setLocked(true);
            setError(t('verify.errors.tooManyAttempts', { seconds: waitSec }));
            setTimeout(() => setLocked(false), waitSec * 1000);
            setCode('');
          } else if (errCode === 'verification_already_verified' && flow === 'sign-up' && signUp) {
            const missing = (signUp.missingFields ?? []).filter(
              (f) => f !== 'email_address',
            );
            if (signUp.status === 'complete' && signUp.createdSessionId) {
              await setSignUpActive({ session: signUp.createdSessionId });
              tap('success');
              router.replace('/(auth)/paywall');
              return;
            }
            setError(
              missing.length > 0
                ? t('verify.errors.alreadyVerifiedNeedsFields', { fields: missing.join(', ') })
                : t('verify.errors.alreadyVerifiedIncomplete'),
            );
          } else {
            failedAttempts.current += 1;
            if (failedAttempts.current >= MAX_FAILED_ATTEMPTS) {
              setLocked(true);
              setError(t('verify.errors.tooManyIncorrect'));
              setCode('');
            } else {
              const remaining = MAX_FAILED_ATTEMPTS - failedAttempts.current;
              setError(`${message} ${t('verify.errors.attemptsRemaining', { count: remaining })}`);
              if (errCode === 'verification_expired') {
                setCode('');
              }
            }
          }
        } else {
          console.warn('[verify] non-clerk error', err);
          Sentry.captureException(err, { extra: { flow, where: 'verify_submit' } });
          setError(t('common.somethingWentWrong'));
        }
        setSubmitting(false);
        submitInFlight.current = false;
      }
    },
    [email, flow, isLoaded, locked, router, setSignInActive, setSignUpActive, signIn, signUp, step, t],
  );

  const handleResend = async () => {
    if (!isLoaded || resendCountdown > 0 || resending) return;
    setResending(true);
    setError(null);
    setCode('');
    try {
      if (flow === 'sign-up') {
        if (!signUp) throw new Error('Sign-up not ready');
        await signUp.prepareEmailAddressVerification({ strategy: 'email_code' });
      } else {
        if (!signIn) throw new Error('Sign-in not ready');
        if (step === 'second_email') {
          const again = await beginSecondFactor(signIn);
          if (again !== 'second_email') throw new Error('email_code second factor unavailable');
        } else {
          const factor = signIn.supportedFirstFactors?.find(
            (f) => f.strategy === 'email_code',
          );
          if (!factor) throw new Error('email_code factor unavailable');
          await signIn.prepareFirstFactor({
            strategy: 'email_code',
            emailAddressId: (factor as { emailAddressId: string }).emailAddressId,
          });
        }
      }
      tap('light');
      failedAttempts.current = 0;
      setLocked(false);
      setResendCountdown(RESEND_COOLDOWN_SEC);
    } catch (err) {
      if (isClerkAPIResponseError(err)) {
        const first = err.errors?.[0];
        if (first?.code === 'too_many_requests') {
          const retryMeta = first?.meta as Record<string, unknown> | undefined;
          const waitSec = typeof retryMeta?.retryAfter === 'number' ? retryMeta.retryAfter : 60;
          setError(t('verify.errors.tooManyResend', { seconds: waitSec }));
          setResendCountdown(waitSec);
        } else {
          setError(first?.longMessage ?? first?.message ?? t('verify.errors.couldNotResend'));
        }
      } else {
        setError(t('verify.errors.couldNotResendRetry'));
      }
    } finally {
      setResending(false);
    }
  };

  const handleChangeEmail = () => {
    tap('light');
    router.back();
  };

  // ── No challenge — bail out (e.g. user landed here from a deep link).
  const fallback = useMemo(
    () =>
      !hasChallenge ? (
        <View style={{ flex: 1, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 }}>
          <Text variant="title" color="ink" style={{ fontSize: 22 }}>
            {t('verify.expired.title')}
          </Text>
          <Text variant="body" color="inkMuted" align="center">
            {t('verify.expired.body')}
          </Text>
          <Pressable
            onPress={() => router.replace('/(auth)/welcome')}
            haptic="light"
            pressedOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel={t('verify.expired.a11y')}
            style={{ marginTop: 12, paddingVertical: 12, paddingHorizontal: 22, borderRadius: 14, backgroundColor: accent.solid }}
          >
            <Text variant="caption" weight="700" style={{ color: colors.surface, fontSize: 14 }}>
              {t('verify.expired.action')}
            </Text>
          </Pressable>
        </View>
      ) : null,
    [accent.solid, hasChallenge, colors.bg, colors.surface, router, t],
  );

  if (!hasChallenge) return fallback;

  const resendDisabled = resendCountdown > 0 || resending;

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.bg }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* ─── Top bar ─── */}
      <View
        style={{
          paddingTop: insets.top + 8,
          paddingHorizontal: 8,
          flexDirection: 'row',
          alignItems: 'center',
        }}
      >
        <Pressable
          onPress={() => router.back()}
          haptic="light"
          pressedOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel={t('common.back')}
          style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
        >
          <Icon name="chevronLeft" size={22} color={colors.ink} weight="bold" />
        </Pressable>
      </View>

      {/* ─── Body ─── */}
      <View style={{ flex: 1, paddingHorizontal: 24, paddingTop: 16, gap: 32 }}>
        <Stack gap="sm">
          <Text variant="title" color="ink" style={{ fontSize: 30, lineHeight: 34, letterSpacing: -0.8 }}>
            {step === 'second_totp'
              ? t('verify.totp.title')
              : step === 'second_email'
                ? t('verify.second.title')
                : t('verify.title')}
          </Text>
          {step === 'second_totp' ? (
            <Text variant="body" color="inkMuted" style={{ lineHeight: 22 }}>
              {t('verify.totp.body')}
            </Text>
          ) : (
            <Text variant="body" color="inkMuted" style={{ lineHeight: 22 }}>
              {step === 'second_email' ? t('verify.second.sentPrefix') : t('verify.sentPrefix')}
              <Text variant="body" color="ink" weight="700">
                {email}
              </Text>
              {t('verify.sentSuffix')}
            </Text>
          )}
        </Stack>

        {/* OTP cells */}
        <View style={{ alignItems: 'center', gap: 10 }}>
          <OtpInput
            value={code}
            onChange={(v) => {
              setCode(v);
              if (error) setError(null);
            }}
            onComplete={(v) => void submit(v)}
            error={!!error}
            disabled={submitting || locked}
            autoFocus
          />

          {/* Reserved space so layout doesn't shift on submit/error. */}
          <View style={{ minHeight: 24, justifyContent: 'center', alignItems: 'center' }}>
            {submitting ? (
              <ActivityIndicator color={accent.solid} />
            ) : error ? (
              <Text variant="caption" color="danger" align="center">
                {error}
              </Text>
            ) : null}
          </View>
        </View>

        {/* Resend row */}
        <View style={{ alignItems: 'center', gap: 12 }}>
          {/* An authenticator code is not sent, so there is nothing to resend. */}
          <Pressable
            onPress={handleResend}
            haptic="light"
            pressedOpacity={0.7}
            disabled={resendDisabled || step === 'second_totp'}
            accessibilityRole="button"
            accessibilityLabel={t('verify.resendA11y')}
            accessibilityState={{ disabled: resendDisabled }}
            style={{
              paddingVertical: 10,
              paddingHorizontal: 16,
              opacity: step === 'second_totp' ? 0 : resendDisabled ? 0.5 : 1,
            }}
          >
            <Text variant="caption" color="ink" weight="700" style={{ fontSize: 14 }}>
              {resending
                ? t('verify.resendSending')
                : resendCountdown > 0
                  ? t('verify.resendCountdown', { seconds: resendCountdown })
                  : t('verify.resendCode')}
            </Text>
          </Pressable>

          <Pressable
            onPress={handleChangeEmail}
            haptic="light"
            pressedOpacity={0.7}
            accessibilityRole="link"
            accessibilityLabel={t('verify.changeEmailA11y')}
            style={{ paddingVertical: 6 }}
          >
            <Text variant="caption" color="inkMuted" style={{ fontSize: 13.5 }}>
              {t('verify.changeEmailPrefix')}
              <Text variant="caption" color="ink" weight="700" style={{ fontSize: 13.5 }}>
                {t('verify.changeEmailAction')}
              </Text>
            </Text>
          </Pressable>
        </View>

        <View style={{ flex: 1 }} />

        {__DEV__ ? (
          <View style={{ paddingBottom: insets.bottom + 20, alignItems: 'center' }}>
            <Text variant="caption" color="inkSubtle" style={{ fontSize: 12 }} align="center">
              {t('verify.devHint')}
            </Text>
          </View>
        ) : (
          <View style={{ paddingBottom: insets.bottom + 12 }} />
        )}
      </View>
    </KeyboardAvoidingView>
  );
}
