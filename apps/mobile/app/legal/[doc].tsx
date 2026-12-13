/**
 * Legal pack viewer — one route, five documents.
 *
 * Slug → content lookup lives in `lib/legal-content.ts`. The screen
 * itself is intentionally minimal: typography rules from the design
 * system, no images, no fancy interactions. The goal is "the user
 * (and the App Store reviewer) can read the entire document quickly".
 *
 * Header back button is provided by the Stack navigator in
 * `app/_layout.tsx`; we just supply the title via `Stack.Screen`
 * options inline.
 */

import { Stack, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Box,
  Card,
  Stack as VStack,
  Text,
  useTheme,
} from '@clickfy/ui';

import { ScreenHeader } from '@/components/shared/ScreenHeader';
import {
  LEGAL_DOCS,
  type LegalDocSlug,
} from '@/lib/legal-content';

export default function LegalDocScreen() {
  const { doc } = useLocalSearchParams<{ doc: string }>();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const { t, i18n } = useTranslation('legal');
  // The documents themselves are English on purpose — that is the
  // reviewed text. In Arabic the page says so, and the English lays out
  // left-to-right instead of inheriting the app's right-to-left flow.
  const englishOnly = i18n.language !== 'en';
  const ltr = englishOnly ? ({ writingDirection: 'ltr', textAlign: 'left' } as const) : undefined;

  const slug = doc as LegalDocSlug;
  const content = LEGAL_DOCS[slug];

  if (!content) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, paddingTop: insets.top + 24 }}>
        <Stack.Screen options={{ title: t('notFoundTitle') }} />
        <Box px="lg">
          <Text variant="body" color="inkMuted">
            {t('notFoundBody')}
          </Text>
        </Box>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg, paddingTop: insets.top }}>
      <Stack.Screen options={{ title: content.title, headerShown: false }} />
      <ScreenHeader />
      <ScrollView
        contentContainerStyle={{
          paddingBottom: 80,
        }}
        showsVerticalScrollIndicator={false}
      >
        <Box px="lg" pb="md">
          <VStack gap="sm">
            <Text variant="overline" color="inkMuted" transform="uppercase">
              {t('eyebrow')}
            </Text>
            <Text variant="title" color="ink" style={ltr}>
              {content.title}
            </Text>
            <Text variant="caption" color="inkMuted" style={ltr}>
              {content.summary}
            </Text>
            <Text variant="caption" color="inkSubtle">
              {t('effective', { date: content.effectiveDate })}
            </Text>
          </VStack>
        </Box>

        {englishOnly ? (
          <Box px="lg" pb="md">
            <Card>
              <Text variant="caption" color="inkMuted" style={{ lineHeight: 20 }}>
                {t('englishOnly')}
              </Text>
            </Card>
          </Box>
        ) : null}

        <Box px="lg">
          <Card>
            <VStack gap="lg">
              {content.sections.map((section) => (
                <VStack key={section.heading} gap="sm">
                  <Text variant="bodySemi" color="ink" weight="700" style={ltr}>
                    {section.heading}
                  </Text>
                  {section.paragraphs.map((p, i) => (
                    <Text
                      key={i}
                      variant="body"
                      color="inkMuted"
                      style={{ lineHeight: 22, ...ltr }}
                    >
                      {p}
                    </Text>
                  ))}
                </VStack>
              ))}
            </VStack>
          </Card>
        </Box>
      </ScrollView>
    </View>
  );
}
