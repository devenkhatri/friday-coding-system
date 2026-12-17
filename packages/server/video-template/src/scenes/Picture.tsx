import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';
import { isSvg, KitImage } from '../KitImage';
import { colours, unit } from '../look';
import { CaptionBand } from './CaptionBand';
import type { SceneProps } from './types';
import { useEntrance } from './SceneFrame';

// A still image: a photo or generated still fills the frame with a slow push
// in; an SVG (a logo, an icon, a diagram) is centred at a readable size, drawn
// in the theme's text colour where it uses currentColor.
export function Picture({ scene, frames }: SceneProps) {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const u = unit(width, height);
  const enter = useEntrance(0);
  const file = scene.file ?? '';

  if (isSvg(file)) {
    const size = 520 * u;
    return (
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
        <KitImage
          file={file}
          colour={colours.text}
          style={{
            width: size,
            height: size,
            marginBottom: scene.text ? 160 * u : 0,
            opacity: enter,
            transform: `scale(${0.9 + 0.1 * enter})`,
          }}
        />
        <CaptionBand text={scene.text} subtext={scene.subtext} />
      </AbsoluteFill>
    );
  }

  const zoom = interpolate(frame, [0, frames], [1, 1.06], { extrapolateRight: 'clamp' });
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ transform: `scale(${zoom})` }}>
        <KitImage file={file} colour={colours.text} fit="cover" style={{ width: '100%', height: '100%' }} />
      </AbsoluteFill>
      <CaptionBand text={scene.text} subtext={scene.subtext} />
    </AbsoluteFill>
  );
}
