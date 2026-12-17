import { useVideoConfig } from 'remotion';
import { colours, fonts, unit } from '../look';
import { useEntrance } from './SceneFrame';

// On-screen text laid over a visual: a lower third on a scrim of the background.
export function CaptionBand({ text, subtext }: { text?: string; subtext?: string }) {
  const { width, height } = useVideoConfig();
  const u = unit(width, height);
  const enter = useEntrance(0.2);
  if (!text && !subtext) return null;
  return (
    <div
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        padding: `${120 * u}px ${80 * u}px ${72 * u}px`,
        background: `linear-gradient(to top, ${colours.background} 20%, transparent)`,
        opacity: enter,
        transform: `translateY(${(1 - enter) * 24 * u}px)`,
      }}
    >
      {text ? (
        <div
          style={{
            fontFamily: fonts.display,
            fontWeight: 700,
            fontSize: 56 * u,
            lineHeight: 1.15,
            color: colours.text,
            borderLeft: `${8 * u}px solid ${colours.primary}`,
            paddingLeft: 28 * u,
          }}
        >
          {text}
        </div>
      ) : null}
      {subtext ? (
        <div
          style={{
            fontFamily: fonts.body,
            fontSize: 30 * u,
            color: colours.muted,
            marginTop: 14 * u,
            paddingLeft: 36 * u,
          }}
        >
          {subtext}
        </div>
      ) : null}
    </div>
  );
}
