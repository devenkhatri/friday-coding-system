import { AbsoluteFill, useVideoConfig } from 'remotion';
import { colours, fonts, unit } from '../look';
import type { SceneProps } from './types';
import { useEntrance } from './SceneFrame';

// A statement card: one line of on-screen text, set large and left-aligned
// against a bar of the primary colour.
export function Caption({ scene }: SceneProps) {
  const { width, height } = useVideoConfig();
  const u = unit(width, height);
  const bar = useEntrance(0);
  const text = useEntrance(0.12);
  return (
    <AbsoluteFill style={{ justifyContent: 'center', padding: `0 ${140 * u}px` }}>
      <div style={{ display: 'flex', alignItems: 'stretch', gap: 48 * u }}>
        <div
          style={{
            width: 12 * u,
            borderRadius: 6 * u,
            background: `linear-gradient(180deg, ${colours.primary}, ${colours.accent})`,
            transform: `scaleY(${bar})`,
            transformOrigin: 'top',
          }}
        />
        <div style={{ opacity: text, transform: `translateX(${(1 - text) * 32 * u}px)` }}>
          <div
            style={{
              fontFamily: fonts.display,
              fontWeight: 600,
              fontSize: 84 * u,
              lineHeight: 1.12,
              letterSpacing: '-0.01em',
              color: colours.text,
              maxWidth: 1400 * u,
            }}
          >
            {scene.text}
          </div>
          {scene.subtext ? (
            <div style={{ fontFamily: fonts.body, fontSize: 36 * u, color: colours.muted, marginTop: 28 * u }}>
              {scene.subtext}
            </div>
          ) : null}
        </div>
      </div>
    </AbsoluteFill>
  );
}
