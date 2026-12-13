/**
 * AiConsentCard — Profile's view of the AI data-sharing agreement, and
 * the way to take it back.
 *
 * Asking for consent is only half of it: both stores expect a user to be
 * able to see what they agreed to and withdraw it from inside the app,
 * without writing to support. Withdrawing clears the record on the
 * account and on this device; the next generation shows the disclosure
 * again and nothing is sent until the user agrees.
 */

import { useUser } from '@clerk/expo';
import { Card, HStack, Pressable, Stack, Text, useTheme } from '@clickfy/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert } from 'react-native';

import { useToast } from '@/components/shared/Toast';
import { Icon } from '@/components/ui/Icon';
import { getAiConsentDate, withdrawAiConsent } from '@/lib/ai-consent';
import { ME_QUERY_KEY, useSession } from '@/lib/use-session';

export function AiConsentCard() {
  const { colors } = useTheme();
  const { t, i18n } = useTranslation('profile');
  const router = useRouter();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user } = useUser();
  const { preferences, meQuery } = useSession();
  const userId = user?.id ?? '';
  // Unknown until `/me` has loaded — and unknown must not read as withdrawn.
  const accountRecord = meQuery.data ? preferences.aiConsent : undefined;

  const [givenAt, setGivenAt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Re-read whenever Profile comes into view: consent is given on other
  // screens (the first Generate), not here.
  useFocusEffect(
    useCallback(() => {
      let live = true;
      void getAiConsentDate(userId, accountRecord).then((date) => {
        if (live) setGivenAt(date);
      });
      return () => {
        live = false;
      };
    }, [userId, accountRecord]),
  );

  const withdraw = async () => {
    if (busy) return;
    setBusy(true);
    const done = await withdrawAiConsent(userId);
    if (done) {
      setGivenAt(null);
      toast.success(t('aiConsent.withdrawn'));
      void queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
    }
    setBusy(false);
  };

  const confirmWithdraw = () =>
    Alert.alert(t('aiConsent.confirmTitle'), t('aiConsent.confirmMessage'), [
      { text: t('aiConsent.cancel'), style: 'cancel' },
      { text: t('aiConsent.confirmAction'), style: 'destructive', onPress: () => void withdraw() },
    ]);

  return (
    <Card>
      <Stack gap="md">
        <Text variant="overline" color="inkMuted" transform="uppercase">
          {t('aiConsent.title')}
        </Text>
        <Text variant="caption" color="inkMuted" style={{ lineHeight: 18 }}>
          {givenAt
            ? t('aiConsent.given', {
                date: new Date(givenAt).toLocaleDateString(i18n.language, {
                  day: 'numeric',
                  month: 'long',
                  year: 'numeric',
                }),
              })
            : t('aiConsent.notGiven')}
        </Text>
        <HStack align="center" justify="space-between">
          <Pressable
            onPress={() => router.push('/legal/ai-disclosure')}
            haptic="light"
            pressedOpacity={0.7}
            hitSlop={8}
          >
            <HStack align="center" gap="xs">
              <Icon name="info" size={16} color={colors.ink} weight="fill" />
              <Text variant="caption" color="ink" weight="600">
                {t('aiConsent.learnMore')}
              </Text>
            </HStack>
          </Pressable>
          {givenAt ? (
            <Pressable
              onPress={confirmWithdraw}
              haptic="light"
              pressedOpacity={0.7}
              disabled={busy}
              hitSlop={8}
              accessibilityRole="button"
            >
              <Text variant="caption" color="danger" weight="700">
                {t('aiConsent.withdraw')}
              </Text>
            </Pressable>
          ) : null}
        </HStack>
      </Stack>
    </Card>
  );
}
