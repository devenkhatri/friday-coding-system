import { AbsoluteFill, useVideoConfig } from 'remotion';
import { KitImage } from '../KitImage';
import { colours, fonts, unit } from '../look';
import type { SceneProps } from './types';
import { useEntrance } from './SceneFrame';

// The closing card: the logo settles in the centre, the line (a tagline or the
// call to action) and a smaller second line (a web address) follow it.
export function LogoOutro({ scene }: SceneProps) {
  const { width, height } = useVideoConfig();
  const u = unit(width, height);
  const logo = useEntrance(0);
  const line = useEntrance(0.3);
  const sub = useEntrance(0.5);
  return (
    <AbsoluteFill
      style={{
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        background: `radial-gradient(circle at 50% 42%, ${colours.primary}40, transparent 55%)`,
      }}
    >
      {scene.file ? (
        <KitImage
          file={scene.file}
          colour={colours.text}
          style={{
            width: 260 * u,
            height: 260 * u,
            opacity: logo,
            transform: `scale(${0.7 + 0.3 * logo})`,
          }}
        />
      ) : null}
      {scene.text ? (
        <div
          style={{
            fontFamily: fonts.display,
            fontWeight: 700,
            fontSize: 80 * u,
            letterSpacing: '-0.01em',
            color: colours.text,
            marginTop: scene.file ? 56 * u : 0,
            padding: `0 ${80 * u}px`,
            opacity: line,
            transform: `translateY(${(1 - line) * 24 * u}px)`,
          }}
        >
          {scene.text}
        </div>
      ) : null}
      {scene.subtext ? (
        <div
          style={{
            fontFamily: fonts.body,
            fontSize: 36 * u,
            color: colours.accent,
            marginTop: 24 * u,
            opacity: sub,
          }}
        >
          {scene.subtext}
        </div>
      ) : null}
    </AbsoluteFill>
  );
}
