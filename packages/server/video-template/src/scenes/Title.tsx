import { AbsoluteFill, useVideoConfig } from 'remotion';
import { KitImage } from '../KitImage';
import { colours, fonts, unit } from '../look';
import type { SceneProps } from './types';
import { useEntrance } from './SceneFrame';

// A headline on the brand background, with the kit's logo above it when the
// scene names one.
export function Title({ scene }: SceneProps) {
  const { width, height } = useVideoConfig();
  const u = unit(width, height);
  const logo = useEntrance(0);
  const head = useEntrance(0.15);
  const sub = useEntrance(0.35);
  return (
    <AbsoluteFill
      style={{
        alignItems: 'center',
        justifyContent: 'center',
        padding: 96 * u,
        textAlign: 'center',
        background: `radial-gradient(ellipse at 50% 38%, ${colours.primary}33, transparent 62%)`,
      }}
    >
      {scene.file ? (
        <KitImage
          file={scene.file}
          colour={colours.text}
          style={{
            width: 150 * u,
            height: 150 * u,
            marginBottom: 48 * u,
            opacity: logo,
            transform: `scale(${0.85 + 0.15 * logo})`,
          }}
        />
      ) : null}
      {scene.text ? (
        <div
          style={{
            fontFamily: fonts.display,
            fontWeight: 700,
            fontSize: 104 * u,
            lineHeight: 1.05,
            letterSpacing: '-0.02em',
            color: colours.text,
            maxWidth: 1500 * u,
            opacity: head,
            transform: `translateY(${(1 - head) * 40 * u}px)`,
          }}
        >
          {scene.text}
        </div>
      ) : null}
      <div
        style={{
          width: 120 * u * head,
          height: 8 * u,
          borderRadius: 4 * u,
          background: `linear-gradient(90deg, ${colours.primary}, ${colours.accent})`,
          margin: `${40 * u}px 0`,
        }}
      />
      {scene.subtext ? (
        <div
          style={{
            fontFamily: fonts.body,
            fontSize: 38 * u,
            lineHeight: 1.35,
            color: colours.muted,
            maxWidth: 1200 * u,
            opacity: sub,
          }}
        >
          {scene.subtext}
        </div>
      ) : null}
    </AbsoluteFill>
  );
}
