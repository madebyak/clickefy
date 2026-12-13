/**
 * Paywall — the four Clickefy plans, sold through the App Store / Play.
 *
 * Data sources:
 *   - `GET /v1/billing/plans` → the plan catalogue the WEBSITE also reads:
 *     name, tier, credits per month, and the product id each storefront
 *     sells it under. One catalogue, so a plan cannot mean one thing on
 *     the web and another in the app.
 *   - RevenueCat `offerings.current` → what this device can actually buy
 *     and the store's own localised price (`priceString`). The store is
 *     the truth for what a customer pays; we never print a price of ours.
 *   A plan is offered only when BOTH know about it.
 *   - `/me` → where the user's subscription lives, if they have one.
 *
 * One subscription per account. Neither store can see the other, so:
 *   - subscribed on the web, on the other store, or by a complimentary
 *     plan → the plan is shown as theirs and NOTHING is for sale;
 *   - subscribed on this store → the current plan is marked and the
 *     others are a plan CHANGE, plus a way to manage the subscription.
 *
 * Purchase flow: `purchasePackage()` → the RevenueCat webhook grants the
 * plan and credits server-side → we re-read `/me` until it shows. A
 * downgrade lands at the next renewal, so nothing is waited for.
 *
 * Compliance (App Store 3.1.1 / 3.1.2, Play subscriptions policy): each
 * plan shows its name, what it includes, its length and its price; the
 * renewal terms are spelled out; Terms and Privacy are one tap away;
 * Restore Purchases and Manage Subscription are always reachable.
 *
 * Graceful states: if RevenueCat isn't configured or nothing is
 * purchasable, the screen says so — it never blocks the user from closing.
 */

import { Button, HStack, Pressable, Stack, Text, useTheme } from '@clickfy/ui';
import type { BillingPlan } from '@clickfy/sdk';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Alert, Linking, Platform, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon, type IconName } from '@/components/ui/Icon';
import {
  getCurrentOffering,
  hasActiveEntitlement,
  isRevenueCatReady,
  manageSubscriptionsUrl,
  purchasePackage,
  restorePurchases,
  type PurchasesPackage,
} from '@/lib/revenuecat';
import { getSDK } from '@/lib/sdk';
import { useSession } from '@/lib/use-session';

/** The storefront this device buys from. */
const THIS_STORE = Platform.OS === 'ios' ? 'app_store' : 'play_store';
const ANDROID_PACKAGE = 'ai.clickefy.app';

const PERKS: { icon: IconName; key: string }[] = [
  { icon: 'credit', key: 'credits' },
  { icon: 'imageStack', key: 'everywhere' },
  { icon: 'wand', key: 'change' },
];

interface Offer {
  plan: BillingPlan;
  pkg: PurchasesPackage;
}

/**
 * Whether a store product is the one a catalogue row names. Google
 * reports a subscription as `<subscription>:<base plan>`, and the
 * catalogue may hold either form, so compare the subscription part.
 */
function sameProduct(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a === b || a.split(':')[0] === b.split(':')[0];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default function PaywallScreen() {
  const { colors, accent } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { t, i18n } = useTranslation('paywall');
  const { isAuthed, meQuery } = useSession();
  const me = meQuery.data;

  // What this device can buy, with the store's own prices.
  const offeringQuery = useQuery({
    queryKey: ['revenuecat', 'offering'],
    queryFn: getCurrentOffering,
    enabled: isRevenueCatReady(),
    staleTime: 5 * 60_000,
  });
  // The plan catalogue shared with the website.
  const plansQuery = useQuery({
    queryKey: ['billing', 'plans', isAuthed],
    queryFn: () => getSDK().billing.getPlans(),
    staleTime: 5 * 60_000,
  });

  const [chosenId, setChosenId] = useState<string | null>(null);
  const [purchasing, setPurchasing] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const monthlyPlans = useMemo(
    () =>
      (plansQuery.data?.plans ?? [])
        .filter((p) => p.interval === 'month')
        .sort((a, b) => a.displayOrder - b.displayOrder),
    [plansQuery.data?.plans],
  );

  // A plan is on offer only when the catalogue AND the store both have it.
  const offers = useMemo<Offer[]>(() => {
    const packages = offeringQuery.data?.availablePackages ?? [];
    const out: Offer[] = [];
    for (const plan of monthlyPlans) {
      const pkg = packages.find((p) => sameProduct(p.product.identifier, plan.products[THIS_STORE]));
      if (pkg) out.push({ plan, pkg });
    }
    return out;
  }, [monthlyPlans, offeringQuery.data?.availablePackages]);

  // ── Where the user's subscription lives ───────────────────────────
  const entitlement = me?.entitlement ?? 'free';
  const isSubscribed = entitlement !== 'free';
  const platform = me?.subscriptionPlatform ?? null;
  const onThisStore = isSubscribed && platform === THIS_STORE;
  /** Subscribed, but not through this store: nothing may be sold here. */
  const elsewhere = isSubscribed && !onThisStore;

  const currentOffer = onThisStore
    ? offers.find((o) => sameProduct(o.pkg.product.identifier, me?.subscriptionProductId))
    : undefined;
  const currentPlanName =
    monthlyPlans.find((p) => p.tier === entitlement)?.displayName ??
    entitlement.charAt(0).toUpperCase() + entitlement.slice(1).replace('_', ' ');

  // Pre-selected: the plan they are on; otherwise the second rung, else
  // the first. DERIVED rather than written by an effect — `null` means
  // "the user has not picked yet", so a refetch cannot undo a real choice.
  const defaultId = currentOffer?.plan.id ?? offers[1]?.plan.id ?? offers[0]?.plan.id ?? null;
  const selectedId = chosenId ?? defaultId;
  const selected = offers.find((o) => o.plan.id === selectedId);
  const selectedIsCurrent = !!selected && selected.plan.id === currentOffer?.plan.id;

  const formatDate = (iso: string) =>
    new Date(iso).toLocaleDateString(i18n.language, {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });

  /**
   * Re-read `/me` until the webhook's grant shows. The store has already
   * taken the money by the time this runs; what is being waited for is
   * our own server hearing about it, normally a second or two.
   */
  const waitForPlan = async (productId: string): Promise<boolean> => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const res = await meQuery.refetch();
      if (sameProduct(res.data?.subscriptionProductId, productId)) return true;
      await sleep(1500);
    }
    return false;
  };

  const handleSubscribe = async () => {
    if (!selected || purchasing || selectedIsCurrent) return;
    setPurchasing(true);
    // A move to a smaller plan takes effect at the next renewal on both
    // stores; a move to a larger one, and a first purchase, at once.
    const isDowngrade =
      !!currentOffer && selected.plan.creditsPerPeriod < currentOffer.plan.creditsPerPeriod;

    // Pass the DB user id (never the Clerk-id fallback) so the purchase
    // self-heals RC identity — an anonymous-id purchase would be lost.
    const res = await purchasePackage(selected.pkg, {
      dbUserId: me?.id,
      replacingProductId: currentOffer?.pkg.product.identifier ?? null,
    });
    if (res.status === 'cancelled') {
      setPurchasing(false);
      return;
    }
    if (res.status === 'error') {
      setPurchasing(false);
      Alert.alert(t('errorTitle'), t('purchaseFailed'));
      return;
    }

    if (isDowngrade) {
      setPurchasing(false);
      Alert.alert(t('downgradeTitle'), t('downgradeBody', { plan: selected.plan.displayName }));
      return;
    }

    const landed = await waitForPlan(selected.pkg.product.identifier);
    setPurchasing(false);
    if (!landed) Alert.alert(t('activatingTitle'), t('activatingBody'));
    router.replace('/(tabs)');
  };

  const handleRestore = async () => {
    if (restoring) return;
    setRestoring(true);
    const res = await restorePurchases();
    await meQuery.refetch();
    setRestoring(false);
    if (res.status === 'error') {
      Alert.alert(t('errorTitle'), t('purchaseFailed'));
      return;
    }
    // Only claim a restore when the store actually had something.
    if (hasActiveEntitlement(res.customerInfo)) {
      Alert.alert(t('restoredTitle'), t('restoredBody'));
    } else {
      Alert.alert(t('restore'), t('nothingToRestore'));
    }
  };

  const handleManage = () => {
    void Linking.openURL(manageSubscriptionsUrl(ANDROID_PACKAGE)).catch(() => {});
  };

  const handleClose = () => router.replace('/(tabs)');

  // Until `/me` answers we do not know whether this person already pays
  // somewhere else — so nothing is offered. Right after sign-in that is a
  // real window, and a web subscriber must not be able to buy in it.
  const meLoading = isAuthed && !me;
  const loading =
    !elsewhere &&
    (meLoading || plansQuery.isLoading || (offeringQuery.isLoading && isRevenueCatReady()));
  const unavailable = !elsewhere && !loading && offers.length === 0;

  const elsewhereBody = !elsewhere
    ? ''
    : platform === 'stripe'
      ? t('elsewhere.web')
      : platform === 'app_store'
        ? t('elsewhere.appStore')
        : platform === 'play_store'
          ? t('elsewhere.playStore')
          : t('elsewhere.included');

  const cancelsAt = me?.subscriptionCancelsAt ?? null;
  const renewsAt = me?.subscriptionRenewsAt ?? null;
  const statusLine = !isSubscribed
    ? null
    : cancelsAt
      ? t('endsOn', { date: formatDate(cancelsAt) })
      : renewsAt && platform
        ? t('renewsOn', { date: formatDate(renewsAt) })
        : null;

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      {/* Close button */}
      <View style={{ position: 'absolute', top: insets.top + 8, end: 16, zIndex: 20 }}>
        <Pressable
          onPress={handleClose}
          haptic="light"
          accessibilityLabel={t('close')}
          style={{
            width: 36,
            height: 36,
            borderRadius: 18,
            backgroundColor: colors.surface,
            borderWidth: 1,
            borderColor: colors.border,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Icon name="close" size={14} color={colors.ink} weight="bold" />
        </Pressable>
      </View>

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingTop: insets.top + 60,
          paddingHorizontal: 24,
          paddingBottom: insets.bottom + 200,
          gap: 28,
        }}
      >
        {/* Headline */}
        <Stack gap="sm">
          <HStack align="center" gap="xs">
            <Icon name="sparkle" size={18} color={accent.solid} weight="fill" />
            <Text
              color={accent.solid}
              weight="700"
              transform="uppercase"
              style={{ fontSize: 11.5, letterSpacing: 1.4 }}
            >
              {t('eyebrow')}
            </Text>
          </HStack>
          <Text variant="display" color="ink" italic style={{ fontSize: 40, lineHeight: 44 }}>
            {t('headlineLine1')}
          </Text>
          <Text variant="display" color="ink" italic style={{ fontSize: 40, lineHeight: 44 }}>
            {t('headlineLine2')}
          </Text>
        </Stack>

        {elsewhere ? (
          /* Subscribed somewhere this store cannot see: show it, sell nothing. */
          <View
            style={{
              padding: 18,
              borderRadius: 18,
              // The theme's surface, not the accent tint: the tint is pale
              // in BOTH themes, and the dark theme's white text vanished
              // on it (seen on build 11).
              backgroundColor: colors.surface,
              borderWidth: 1,
              borderColor: accent.solid,
              gap: 8,
            }}
          >
            <HStack align="center" gap="sm">
              <Icon name="planVerified" size={20} color={accent.solid} weight="fill" />
              <Text variant="bodySemi" color="ink" style={{ flex: 1 }}>
                {t('elsewhere.title', { plan: currentPlanName })}
              </Text>
            </HStack>
            <Text variant="body" color="ink">
              {elsewhereBody}
            </Text>
            {statusLine ? (
              <Text variant="caption" color="inkMuted">
                {statusLine}
              </Text>
            ) : null}
          </View>
        ) : (
          <>
            {/* What a plan is */}
            <Stack gap="md">
              {PERKS.map((perk) => (
                <HStack key={perk.key} align="center" gap="md">
                  <View
                    style={{
                      width: 40,
                      height: 40,
                      borderRadius: 12,
                      backgroundColor: accent.soft,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Icon name={perk.icon} size={18} color={accent.deep} weight="fill" />
                  </View>
                  <Stack gap="xs" style={{ flex: 1 }}>
                    <Text variant="bodySemi" color="ink">
                      {t(`perks.${perk.key}.title`)}
                    </Text>
                    <Text variant="caption" color="inkMuted">
                      {t(`perks.${perk.key}.subtitle`)}
                    </Text>
                  </Stack>
                </HStack>
              ))}
            </Stack>

            {/* Plans */}
            <Stack gap="sm">
              <Text variant="overline" color="inkMuted" transform="uppercase">
                {t('chooseYourPlan')}
              </Text>

              {loading ? (
                <View style={{ paddingVertical: 32, alignItems: 'center' }}>
                  <ActivityIndicator color={accent.solid} />
                </View>
              ) : unavailable ? (
                <View
                  style={{
                    padding: 16,
                    borderRadius: 16,
                    backgroundColor: colors.surface,
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <Text variant="body" color="inkMuted" align="center">
                    {t('unavailable')}
                  </Text>
                </View>
              ) : (
                offers.map((offer) => (
                  <PlanCard
                    key={offer.plan.id}
                    offer={offer}
                    isCurrent={offer.plan.id === currentOffer?.plan.id}
                    selected={selectedId === offer.plan.id}
                    onSelect={() => setChosenId(offer.plan.id)}
                  />
                ))
              )}

              {statusLine && !unavailable && !loading ? (
                <Text variant="caption" color="inkMuted">
                  {statusLine}
                </Text>
              ) : null}
            </Stack>

            {/* Renewal terms (App Store 3.1.2 / Play subscriptions policy) */}
            {!unavailable && !loading ? (
              <Text variant="caption" color="inkSubtle" style={{ lineHeight: 17 }}>
                {t(Platform.OS === 'ios' ? 'disclosure.ios' : 'disclosure.android')}
              </Text>
            ) : null}
          </>
        )}
      </ScrollView>

      {/* Sticky CTA + links */}
      <View
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 0,
          paddingHorizontal: 16,
          paddingTop: 14,
          paddingBottom: insets.bottom + 12,
          backgroundColor: colors.bg,
          borderTopWidth: 1,
          borderTopColor: colors.border,
          gap: 10,
        }}
      >
        {elsewhere ? (
          <Button variant="accent" size="lg" full haptic="light" onPress={handleClose}>
            {t('cta.done')}
          </Button>
        ) : (
          <>
            <Button
              variant="accent"
              size="lg"
              full
              haptic="medium"
              loading={purchasing}
              disabled={unavailable || loading || !selected || selectedIsCurrent || purchasing}
              onPress={handleSubscribe}
            >
              {selectedIsCurrent
                ? t('cta.isCurrent')
                : currentOffer && selected
                  ? // Say which way the change goes — the same words the
                    // website's plan cards use.
                    t(
                      selected.plan.creditsPerPeriod < currentOffer.plan.creditsPerPeriod
                        ? 'cta.downgrade'
                        : 'cta.upgrade',
                      { plan: selected.plan.displayName },
                    )
                  : t('cta.subscribe')}
            </Button>

            {/* The exact thing being bought, next to the button that buys it. */}
            {selected && !selectedIsCurrent ? (
              <Text variant="caption" color="inkMuted" align="center" style={{ lineHeight: 16 }}>
                {t('cta.summary', {
                  plan: selected.plan.displayName,
                  price: selected.pkg.product.priceString,
                })}
              </Text>
            ) : null}
          </>
        )}

        {/* Restore · Manage · legal */}
        <HStack align="center" justify="center" gap="md" style={{ flexWrap: 'wrap' }}>
          {!elsewhere ? (
            <>
              <Pressable onPress={handleRestore} haptic="light" disabled={restoring}>
                <Text variant="caption" color="inkMuted" weight="600">
                  {restoring ? t('restoring') : t('restore')}
                </Text>
              </Pressable>
              <Dot />
            </>
          ) : null}
          {onThisStore ? (
            <>
              <Pressable onPress={handleManage} haptic="light">
                <Text variant="caption" color="inkMuted" weight="600">
                  {t('manage')}
                </Text>
              </Pressable>
              <Dot />
            </>
          ) : null}
          <Pressable onPress={() => router.push('/legal/terms')} haptic="light">
            <Text variant="caption" color="inkMuted" weight="600">
              {t('terms')}
            </Text>
          </Pressable>
          <Dot />
          <Pressable onPress={() => router.push('/legal/privacy')} haptic="light">
            <Text variant="caption" color="inkMuted" weight="600">
              {t('privacy')}
            </Text>
          </Pressable>
        </HStack>
      </View>
    </View>
  );
}

function Dot() {
  return (
    <Text variant="caption" color="inkSubtle">
      ·
    </Text>
  );
}

function PlanCard({
  offer,
  isCurrent,
  selected,
  onSelect,
}: {
  offer: Offer;
  isCurrent: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  const { colors, accent } = useTheme();
  const { t } = useTranslation('paywall');
  const { plan, pkg } = offer;

  return (
    <Pressable
      onPress={onSelect}
      haptic="selection"
      pressedOpacity={0.92}
      accessibilityRole="radio"
      accessibilityState={{ selected }}
    >
      <View
        style={{
          padding: 16,
          borderRadius: 18,
          // A wash of the accent over the theme's own surface — NOT the
          // pale `accent.soft`, which stays pale in dark mode and left the
          // theme's light-grey caption unreadable on it (seen on build 11).
          backgroundColor: selected ? `${accent.solid}1F` : colors.surface,
          borderWidth: selected ? 2 : 1,
          borderColor: selected ? accent.solid : colors.border,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
        }}
      >
        {/* Radio */}
        <View
          style={{
            width: 22,
            height: 22,
            borderRadius: 11,
            borderWidth: 2,
            borderColor: selected ? accent.solid : colors.borderStrong,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {selected ? (
            <View
              style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: accent.solid }}
            />
          ) : null}
        </View>

        <Stack gap="xs" style={{ flex: 1 }}>
          <HStack align="center" gap="sm">
            <Text variant="bodySemi" color="ink">
              {plan.displayName}
            </Text>
            {isCurrent ? (
              <View
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 2,
                  borderRadius: 8,
                  backgroundColor: accent.solid,
                }}
              >
                <Text
                  color={accent.ink}
                  weight="700"
                  transform="uppercase"
                  style={{ fontSize: 10, letterSpacing: 0.6 }}
                >
                  {t('plans.current')}
                </Text>
              </View>
            ) : null}
          </HStack>
          <Text variant="caption" color="inkMuted">
            {t('plans.creditsMonthly', {
              count: plan.creditsPerPeriod,
              formatted: plan.creditsPerPeriod.toLocaleString(),
            })}
          </Text>
        </Stack>

        <HStack align="baseline" gap="xs">
          <Text
            variant="mono"
            color="ink"
            weight="700"
            style={{ fontSize: 18 }}
          >
            {pkg.product.priceString}
          </Text>
          <Text variant="caption" color="inkMuted">
            {t('plans.perMonth')}
          </Text>
        </HStack>
      </View>
    </Pressable>
  );
}
