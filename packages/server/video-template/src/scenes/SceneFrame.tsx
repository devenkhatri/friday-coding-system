import type { ReactNode } from 'react';
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import { colours, pace } from '../look';

// Every scene sits in one of these: the theme's background, and a dip in and
// out at the theme's pace so cuts between scenes never jump.
// `frames` is the scene's own length, passed in so the fade never depends on
// how a Sequence reports its duration.
export function SceneFrame({ frames, children }: { frames: number; children: ReactNode }) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const fade = Math.max(1, Math.min(Math.round(pace * fps), Math.floor(frames / 3)));
  const opacity = interpolate(frame, [0, fade, frames - fade, frames], [0, 1, 1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <AbsoluteFill style={{ backgroundColor: colours.background }}>
      <AbsoluteFill style={{ opacity }}>{children}</AbsoluteFill>
    </AbsoluteFill>
  );
}

/** 0 to 1 over the theme's pace, starting `delay` seconds into the scene. */
export function useEntrance(delay = 0): number {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return spring({
    frame: frame - Math.round(delay * fps),
    fps,
    durationInFrames: Math.max(1, Math.round(pace * 2 * fps)),
    config: { damping: 200 },
  });
}
