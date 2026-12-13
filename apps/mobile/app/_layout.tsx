import { ClerkProvider, useAuth } from '@clerk/expo';
import { tokenCache } from '@clerk/expo/token-cache';
import * as Sentry from '@sentry/react-native';
import * as Notifications from 'expo-notifications';
import { Geist_400Regular, Geist_500Medium, Geist_600SemiBold, Geist_700Bold } from '@expo-google-fonts/geist';
import { GeistMono_500Medium, GeistMono_600SemiBold, GeistMono_700Bold } from '@expo-google-fonts/geist-mono';
import { InstrumentSerif_400Regular, InstrumentSerif_400Regular_Italic } from '@expo-google-fonts/instrument-serif';
import {
  IBMPlexSansArabic_400Regular,
  IBMPlexSansArabic_500Medium,
  IBMPlexSansArabic_600SemiBold,
  IBMPlexSansArabic_700Bold,
} from '@expo-google-fonts/ibm-plex-sans-arabic';
// Since SDK 56 expo-router bundles its own react-navigation and refuses a
// direct `@react-navigation/*` import at bundle time — the provider and the
// Theme type both come from the router now.
import type { Theme as NavTheme } from 'expo-router/react-navigation';
import { QueryClient, useQueryClient } from '@tanstack/react-query';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { ThemeProvider, useTheme } from '@clickfy/ui';
import { useFonts } from 'expo-font';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { router, Stack, ThemeProvider as NavThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Appearance, AppState, View } from 'react-native';
import { ErrorBoundary } from 'react-error-boundary';
import 'react-native-reanimated';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ErrorFallback } from '@/components/ErrorFallback';
import { LocaleSwitchOverlay } from '@/components/settings/LocaleSwitchOverlay';
import { ToastProvider } from '@/components/shared/Toast';
import { Splash } from '@/components/Splash';
import { clearTrackedJobs, hydrateTrackedJobs, setJobSettledListener } from '@/lib/job-tracker';
import { PERSIST_MAX_AGE_MS, persistOptions } from '@/lib/query-persist';
import { usePushRegistration } from '@/lib/use-push-registration';
import {
  configureRevenueCat,
  identifyRevenueCat,
  onCustomerInfoChange,
  resetRevenueCat,
} from '@/lib/revenuecat';
import { attachTokenGetter } from '@/lib/sdk';
import { ME_QUERY_KEY, useSession } from '@/lib/use-session';
import { initI18n } from '@/lib/i18n';

const CLERK_PUBLISHABLE_KEY = process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY!;
if (!CLERK_PUBLISHABLE_KEY) {
  throw new Error(
    'Missing EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY. Add it to apps/mobile/.env',
  );
}

/**
 * Initialise Sentry before any other side-effect so it can catch
 * startup errors (font loading, ClerkProvider boot, etc.). DSNs are
 * not secrets — they're rate-limited public identifiers — so embedding
 * the value via an `EXPO_PUBLIC_*` env var is the recommended pattern.
 *
 * In Expo Go this captures JS-level exceptions only; native crash
 * handlers require a development build / EAS Build. That's fine for
 * the current phase (TestFlight on Expo Go) — JS errors are the bulk
 * of what we ship today.
 */
const SENTRY_DSN = process.env.EXPO_PUBLIC_SENTRY_DSN;
if (SENTRY_DSN) {
  Sentry.init({
    dsn: SENTRY_DSN,
    // Lower sample rate in production to keep costs predictable. Adjust
    // upward if we ever need higher-fidelity perf traces.
    tracesSampleRate: __DEV__ ? 1.0 : 0.2,
    // Captures the first error before the JS bundle finishes loading.
    enableNativeCrashHandling: true,
    // Helpful in TestFlight where we want to differentiate dev/staging.
    environment: __DEV__ ? 'development' : 'production',
  });
}

void SplashScreen.preventAutoHideAsync().catch(() => {});

/**
 * Silence a known iOS splash-screen quirk under the new architecture.
 *
 * When a modal screen mounts (e.g. `/template/[id]`, `/use/[id]`) iOS
 * creates a fresh `UIViewController`. Various code paths inside
 * `expo-router` and `expo-splash-screen` then call `SplashScreen.hide()`
 * as a defensive cleanup, but the modal VC has no splash registered —
 * `ExpoSplashScreen` throws:
 *
 *   "No native splash screen registered for given view controller.
 *    Call 'SplashScreen.show' for given view controller first."
 *
 * The throws inside `expo-router/build/views/Try.js` and
 * `renderRootComponent.js` aren't `.catch()`-guarded, so they bubble
 * up as an "Uncaught (in promise)" LogBox entry the user can't dismiss.
 *
 * We patch the native `hide()` to swallow that specific error. The
 * real splash is hidden once on cold-start (after fonts load) — every
 * subsequent call is a no-op anyway, so eating the throw is safe.
 *
 * If `expo-splash-screen` eventually adds proper VC tracking, drop
 * this block.
 */
type SplashNativeModule = { hide?: (...args: unknown[]) => void };
const splashNative = requireOptionalNativeModule<SplashNativeModule>('ExpoSplashScreen');
if (splashNative && typeof splashNative.hide === 'function') {
  const originalHide = splashNative.hide.bind(splashNative);
  splashNative.hide = (...args: unknown[]) => {
    try {
      return originalHide(...args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('No native splash screen registered')) {
        return undefined;
      }
      throw err;
    }
  };
}

export const unstable_settings = {
  anchor: '(tabs)',
};

function RootLayout() {
  const [fontsLoaded, fontError] = useFonts({
    Geist_400Regular,
    Geist_500Medium,
    Geist_600SemiBold,
    Geist_700Bold,
    GeistMono_500Medium,
    GeistMono_600SemiBold,
    GeistMono_700Bold,
    InstrumentSerif_400Regular,
    InstrumentSerif_400Regular_Italic,
    IBMPlexSansArabic_400Regular,
    IBMPlexSansArabic_500Medium,
    IBMPlexSansArabic_600SemiBold,
    IBMPlexSansArabic_700Bold,
  });

  // Initialize i18next before the first paint so screens that read
  // translations never flash the wrong language. Resolves device/stored
  // locale internally; defaults to English. Mirrors the font gate below.
  // The resolved locale also drives the theme's font set + RTL flag.
  const [i18nReady, setI18nReady] = useState(false);
  const [locale, setLocale] = useState<'en' | 'ar'>('en');
  useEffect(() => {
    let cancelled = false;
    void initI18n()
      .then((resolved) => {
        if (!cancelled) setLocale(resolved);
      })
      .catch((err) => {
        // i18next falls back to its in-memory English resources even if
        // init rejects, so we still let the app through rather than hang
        // on the splash. Surface the error for diagnostics.
        console.error('[i18n] init failed', err);
      })
      .finally(() => {
        if (!cancelled) setI18nReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const queryClient = useMemo(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 60_000,
            // At least the persisted cache's maxAge: an entry collected
            // from memory sooner than that would be written back to disk
            // as absent — see lib/query-persist.ts.
            gcTime: PERSIST_MAX_AGE_MS,
            retry: 1,
            // React Native has no real "window focus" event, and screen
            // re-focus refresh is handled deliberately (and throttled) by
            // `useRefreshOnFocus`. Leaving this on caused redundant
            // refetch storms on app foreground / tab switches — battery
            // drain and unnecessary API load. `staleTime` already gates
            // freshness, so explicit refetch-on-focus is opt-in per screen.
            refetchOnWindowFocus: false,
          },
        },
      }),
    [],
  );

  // Notification deep-link handler. When the user taps a push, we
  // read the `data` payload the backend sent and route accordingly.
  // The Expo router is mounted by the time this layout runs, so
  // calling `router.push` here is safe.
  useEffect(() => {
    const sub = Notifications.addNotificationResponseReceivedListener((response) => {
      const data = response.notification.request.content.data as
        | { type?: string; jobId?: string }
        | undefined;
      if (!data) return;
      if (data.type === 'job_completed' && typeof data.jobId === 'string') {
        router.push(`/result/${data.jobId}`);
      } else if (data.type === 'job_failed' && typeof data.jobId === 'string') {
        router.push(`/result/${data.jobId}`);
      }
    });
    return () => sub.remove();
  }, []);

  // Foreground/background transitions on the Sentry trail. The blank
  // Projects tab was reported right after switching back from another
  // app, and a screen that fails to redraw leaves no error of its own.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      Sentry.addBreadcrumb({ category: 'app.lifecycle', message: `appstate ${state}`, level: 'info' });
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if ((fontsLoaded || fontError) && i18nReady) {
      void SplashScreen.hideAsync().catch(() => {});
    }
  }, [fontsLoaded, fontError, i18nReady]);

  if ((!fontsLoaded && !fontError) || !i18nReady) {
    // Native splash stays visible thanks to preventAutoHideAsync above.
    return null;
  }

  return (
    <ClerkProvider publishableKey={CLERK_PUBLISHABLE_KEY} tokenCache={tokenCache}>
      <SdkBridge />
      <PushRegistration />
      <GestureHandlerRootView style={{ flex: 1, direction: locale === 'ar' ? 'rtl' : 'ltr' }}>
        <SafeAreaProvider>
          <PersistQueryClientProvider client={queryClient} persistOptions={persistOptions}>
            <RevenueCatBridge />
            <JobTrackerBridge />
            <ThemeProvider defaultMode="system" defaultAccentKey="green" locale={locale}>
              <ThemedShell>
              <ToastProvider>
              <ErrorBoundary
                FallbackComponent={ErrorFallback}
                onError={(err, info) => {
                  console.error('[ErrorBoundary]', err);
                  // Forward to Sentry with the React component stack
                  // attached as context — that's what makes the issue
                  // navigable in the dashboard.
                  Sentry.captureException(err, {
                    contexts: { react: { componentStack: info.componentStack } },
                  });
                }}
              >
            <Stack screenOptions={{ headerShown: false }}>
              <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
              <Stack.Screen name="(auth)" options={{ headerShown: false, animation: 'fade' }} />
              {/* OAuth deep-link landing. Android standalone builds deliver the
                  `clickfy://sso-callback?...` redirect here instead of letting
                  `openAuthSessionAsync` capture it — this screen finalizes the
                  session so users never hit "Unmatched Route". */}
              <Stack.Screen name="sso-callback" options={{ headerShown: false, animation: 'fade' }} />
              <Stack.Screen
                name="template/[id]"
                options={{ presentation: 'modal', animation: 'slide_from_bottom' }}
              />
              <Stack.Screen
                name="use/[id]"
                options={{ presentation: 'modal', animation: 'slide_from_bottom' }}
              />
              <Stack.Screen
                name="generating"
                options={{
                  presentation: 'fullScreenModal',
                  animation: 'fade',
                  gestureEnabled: false,
                }}
              />
              <Stack.Screen
                name="result/[jobId]"
                options={{ presentation: 'fullScreenModal', animation: 'fade' }}
              />
              <Stack.Screen
                name="paywall"
                options={{ presentation: 'modal', animation: 'slide_from_bottom' }}
              />
              <Stack.Screen
                name="buy-credits"
                options={{ presentation: 'modal', animation: 'slide_from_bottom' }}
              />
              <Stack.Screen
                name="edit-profile"
                options={{ presentation: 'modal', animation: 'slide_from_bottom' }}
              />
              <Stack.Screen
                name="drawer"
                options={{
                  presentation: 'transparentModal',
                  animation: 'fade',
                  contentStyle: { backgroundColor: 'transparent' },
                }}
              />
              <Stack.Screen
                name="legal/[doc]"
                options={{ presentation: 'card', animation: 'slide_from_right' }}
              />
              {/* The redesigned Create surface: full-screen over the tabs,
                  launched by the Create tab (see (tabs)/_layout) and
                  dismissed with its ✕. */}
              <Stack.Screen
                name="composer"
                options={{ presentation: 'fullScreenModal', animation: 'slide_from_bottom' }}
              />
              <Stack.Screen
                name="report"
                options={{
                  presentation: 'modal',
                  animation: 'slide_from_bottom',
                }}
              />
              {/* Full-screen search — slides in from the right like a
                  push so the home → search transition reads as a
                  natural depth change. The search input auto-focuses
                  on mount; back gesture pops to home. */}
              <Stack.Screen
                name="search"
                options={{ presentation: 'card', animation: 'slide_from_right' }}
              />
              {/* Section landing — full paginated list for one home rail.
                  Same slide-in card pattern as /search so navigation
                  feels consistent across discovery surfaces. */}
              <Stack.Screen
                name="section/[key]"
                options={{ presentation: 'card', animation: 'slide_from_right' }}
              />
              {/* Filter sheet over the search screen — native iOS
                  pageSheet (`presentation: 'modal'`) for HIG-correct
                  drag-to-dismiss behavior. Same pattern as /report. */}
              <Stack.Screen
                name="search-filters"
                options={{
                  presentation: 'modal',
                  animation: 'slide_from_bottom',
                }}
              />
            </Stack>
              </ErrorBoundary>
              </ToastProvider>
              </ThemedShell>
            </ThemeProvider>
          </PersistQueryClientProvider>
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </ClerkProvider>
  );
}

/**
 * Wrap the root component with Sentry so it can auto-instrument the
 * React tree (touchables, navigation transitions, slow renders). This
 * is the post-v5 replacement for the older `Sentry.wrap(App)` helper
 * and is the only call you need at the entry point — everything else
 * is handled by the JS init + native config plugin in `app.json`.
 */
export default Sentry.wrap(RootLayout);

/**
 * Hands Clerk's `getToken()` to the module-scoped SDK so authenticated
 * `fetch` calls can attach a fresh JWT. Has no UI — returns null and runs
 * an effect on mount.
 */
function SdkBridge() {
  const { getToken } = useAuth();
  useEffect(() => {
    // Clerk caches the token internally and refreshes it on demand; we
    // just hand them our adapter so the SDK reads it lazily.
    attachTokenGetter(async () => (await getToken()) ?? null);
  }, [getToken]);
  return null;
}

/**
 * Ties the app-wide job tracker (`lib/job-tracker.ts`) to React Query
 * and to the session: a run that settles refetches the project it
 * filed into, the project lists and the balance; sign-in reconciles
 * the record with the server's active runs; sign-out forgets them.
 * UI-less. Mounted inside `QueryClientProvider`.
 */
function JobTrackerBridge() {
  const { isAuthed } = useSession();
  const queryClient = useQueryClient();

  useEffect(() => {
    setJobSettledListener((job) => {
      void queryClient.invalidateQueries({ queryKey: ['project-assets', job.projectId] });
      void queryClient.invalidateQueries({ queryKey: ['studio-projects'] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      // Ready: the balance already moved at submit; failed: the server
      // may have refunded an infra failure. Quiet refresh either way.
      void queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
    });
    return () => setJobSettledListener(null);
  }, [queryClient]);

  useEffect(() => {
    if (isAuthed) void hydrateTrackedJobs().catch(() => undefined);
    else clearTrackedJobs();
  }, [isAuthed]);

  return null;
}

/**
 * Mounts the single app-wide push notification subscription. UI-less,
 * no-op when signed out. See `lib/use-push-registration.ts` for why
 * this lives at the root rather than inside `useSession`.
 */
function PushRegistration() {
  usePushRegistration();
  return null;
}

/**
 * Configures RevenueCat once, ties its App User ID to our DB `users.id`
 * after auth (and resets to anonymous on sign-out), and refreshes the
 * server-authoritative `/me` whenever entitlements change (purchase /
 * renewal / restore). UI-less. Mounted inside `QueryClientProvider` because
 * it reads `useSession`. No-op until the public SDK keys are set — see
 * `lib/revenuecat.ts`.
 */
function RevenueCatBridge() {
  const { isAuthed, meQuery } = useSession();
  const queryClient = useQueryClient();
  const dbUserId = meQuery.data?.id;

  useEffect(() => {
    configureRevenueCat();
  }, []);

  useEffect(() => {
    if (isAuthed && dbUserId) {
      // `dbUserId` is our Neon `users.id` — the value the RevenueCat webhook
      // matches on when granting credits. Never pass the Clerk id here.
      void identifyRevenueCat(dbUserId);
    } else if (!isAuthed) {
      void resetRevenueCat();
    }
  }, [isAuthed, dbUserId]);

  useEffect(() => {
    return onCustomerInfoChange(() => {
      void queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
    });
  }, [queryClient]);

  return null;
}

/**
 * Bridges our `@clickfy/ui` theme into React Navigation's theme + StatusBar.
 * Lives inside `ThemeProvider` so it can read `useTheme()`.
 */
function ThemedShell({ children }: { children: ReactNode }) {
  const t = useTheme();
  const [splashDone, setSplashDone] = useState(false);

  const navTheme = useMemo<NavTheme>(
    () => ({
      dark: t.scheme === 'dark',
      colors: {
        background: t.colors.bg,
        card: t.colors.surface,
        text: t.colors.ink,
        border: t.colors.border,
        primary: t.accent.solid,
        notification: t.accent.solid,
      },
      fonts: {
        regular: { fontFamily: t.fontFamily.sans, fontWeight: '400' },
        medium: { fontFamily: t.fontFamily.sansMedium, fontWeight: '500' },
        bold: { fontFamily: t.fontFamily.sansBold, fontWeight: '700' },
        heavy: { fontFamily: t.fontFamily.sansBold, fontWeight: '800' },
      },
    }),
    [t],
  );

  // The theme picked in Profile is ours alone unless the system is told:
  // without this the keyboard, alerts and share sheets keep following the
  // PHONE's setting — a white keyboard under a dark app (seen on build 11).
  // 'System' hands the choice back to the phone.
  useEffect(() => {
    Appearance.setColorScheme(t.mode === 'system' ? 'unspecified' : t.mode);
  }, [t.mode]);

  return (
    <View style={{ flex: 1, backgroundColor: t.colors.bg, direction: t.isRTL ? 'rtl' : 'ltr' }}>
      <NavThemeProvider value={navTheme}>{children}</NavThemeProvider>
      {!splashDone ? <Splash onComplete={() => setSplashDone(true)} /> : null}
      {/* Branded cover shown during a language/RTL restart. */}
      <LocaleSwitchOverlay />
      <StatusBar style={t.scheme === 'dark' ? 'light' : 'dark'} />
    </View>
  );
}
