/**
 * AudioPlayer — plays one audio result (a voice-over, a sound effect).
 *
 * The app cannot MAKE audio yet, but an account is the same on the web,
 * where it can — so audio results arrive here in projects and on the
 * result screen. They used to be handed to the image renderer, which
 * drew a blank tile, and to "Save to Photos", which failed.
 *
 * Playback rides on the player the app already ships (`expo-video`
 * plays audio-only files through the same AVPlayer / ExoPlayer), so
 * this adds no native module. The transport is ours rather than the
 * platform's video controls, which draw a black video frame around a
 * file that has no picture.
 */

import { Text } from '@clickfy/ui';
import { useEvent } from 'expo';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useState } from 'react';
import { Pressable, StyleSheet, View, type LayoutChangeEvent } from 'react-native';

import { Icon } from '@/components/ui/Icon';

/** The audio wayfinding colour — amber, beside green (image) and purple (video). */
export const AUDIO_TINT = { solid: '#f5a524', fg: '#1A1000' } as const;

function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function AudioPlayer({
  url,
  durationSeconds,
  playLabel,
  pauseLabel,
  autoPlay = false,
  onDark = true,
}: {
  url: string;
  /** Known length, shown before the file has loaded. */
  durationSeconds?: number;
  playLabel: string;
  pauseLabel: string;
  autoPlay?: boolean;
  /** Foreground for a dark stage (default) or a light card. */
  onDark?: boolean;
}) {
  const player = useVideoPlayer(url, (p) => {
    p.loop = false;
    p.timeUpdateEventInterval = 0.25;
    if (autoPlay) p.play();
  });
  const { isPlaying } = useEvent(player, 'playingChange', { isPlaying: player.playing });
  const time = useEvent(player, 'timeUpdate', {
    currentTime: 0,
    currentLiveTimestamp: null,
    currentOffsetFromLive: null,
    bufferedPosition: 0,
  });

  const [trackWidth, setTrackWidth] = useState(0);
  const total = player.duration > 0 ? player.duration : (durationSeconds ?? 0);
  const current = Math.min(time?.currentTime ?? 0, total || Infinity);
  const progress = total > 0 ? Math.min(1, current / total) : 0;
  const ink = onDark ? '#FFFFFF' : '#0A0A10';
  const muted = onDark ? 'rgba(255,255,255,0.6)' : 'rgba(10,10,16,0.55)';
  const rail = onDark ? 'rgba(255,255,255,0.18)' : 'rgba(10,10,16,0.12)';

  const toggle = () => {
    if (isPlaying) {
      player.pause();
      return;
    }
    // At the end, Play starts over rather than doing nothing.
    if (total > 0 && current >= total - 0.25) player.currentTime = 0;
    player.play();
  };

  const seek = (x: number) => {
    if (trackWidth <= 0 || total <= 0) return;
    player.currentTime = Math.max(0, Math.min(1, x / trackWidth)) * total;
  };

  return (
    <View style={styles.wrap}>
      {/* The player needs no picture, but keeping a view attached costs
          nothing and avoids depending on view-less playback. */}
      <VideoView player={player} style={styles.hidden} nativeControls={false} pointerEvents="none" />

      <View style={[styles.disc, { backgroundColor: AUDIO_TINT.solid }]}>
        <Icon name="audio" size={34} color={AUDIO_TINT.fg} weight="fill" />
      </View>

      <View style={styles.transport}>
        <Pressable
          onPress={toggle}
          accessibilityRole="button"
          accessibilityLabel={isPlaying ? pauseLabel : playLabel}
          hitSlop={10}
          style={[styles.playButton, { backgroundColor: ink }]}
        >
          <Icon
            name={isPlaying ? 'pause' : 'play'}
            size={20}
            color={onDark ? '#0A0A10' : '#FFFFFF'}
            weight="fill"
          />
        </Pressable>

        <View style={{ flex: 1, gap: 6 }}>
          <Pressable
            onPress={(e) => seek(e.nativeEvent.locationX)}
            onLayout={(e: LayoutChangeEvent) => setTrackWidth(e.nativeEvent.layout.width)}
            hitSlop={{ top: 12, bottom: 12 }}
            // The bar fills from the left in both languages: it is a
            // timeline, not text.
            style={[styles.track, { backgroundColor: rail, direction: 'ltr' }]}
          >
            <View
              style={{
                width: `${progress * 100}%`,
                height: '100%',
                borderRadius: 3,
                backgroundColor: AUDIO_TINT.solid,
              }}
            />
          </Pressable>
          <View style={styles.times}>
            <Text variant="caption" style={{ color: muted, fontVariant: ['tabular-nums'] }}>
              {clock(current)}
            </Text>
            <Text variant="caption" style={{ color: muted, fontVariant: ['tabular-nums'] }}>
              {total > 0 ? clock(total) : '–:––'}
            </Text>
          </View>
        </View>
      </View>
    </View>
  );
}

/**
 * The still face of an audio result — grid tiles, thumbs, covers. No
 * player: a grid of tiles must not allocate a decoder each.
 */
export function AudioTile({
  durationSeconds,
  iconSize = 26,
}: {
  durationSeconds?: number;
  iconSize?: number;
}) {
  return (
    <View style={styles.tile}>
      <View
        style={{
          width: iconSize * 2,
          height: iconSize * 2,
          borderRadius: iconSize,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: AUDIO_TINT.solid,
        }}
      >
        <Icon name="audio" size={iconSize} color={AUDIO_TINT.fg} weight="fill" />
      </View>
      {durationSeconds && durationSeconds > 0 ? (
        <Text variant="caption" weight="600" style={{ color: 'rgba(255,255,255,0.75)', fontVariant: ['tabular-nums'] }}>
          {clock(durationSeconds)}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flex: 1,
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 28,
    paddingHorizontal: 24,
  },
  hidden: { position: 'absolute', width: 1, height: 1, opacity: 0 },
  disc: {
    width: 96,
    height: 96,
    borderRadius: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  transport: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    width: '100%',
    maxWidth: 420,
    // Controls keep one order in both languages, like every media player.
    direction: 'ltr',
  },
  playButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  track: { height: 6, borderRadius: 3, overflow: 'hidden' },
  times: { flexDirection: 'row', justifyContent: 'space-between' },
  tile: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: '#15121F',
  },
});
