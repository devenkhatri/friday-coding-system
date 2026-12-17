import { AbsoluteFill, OffthreadVideo, staticFile, useVideoConfig } from 'remotion';
import { colours, unit } from '../look';
import { useMediaAspect } from '../mediaAspect';
import { CaptionBand } from './CaptionBand';
import type { SceneProps } from './types';
import { useEntrance } from './SceneFrame';

// A video file: a product recording sits framed on the brand background at its
// own shape, like a window on a desk; a generated or uploaded clip fills the
// frame. Either way the on-screen text is a lower third, and the clip is muted
// unless the scene sets a volume.
export function Clip({ scene }: SceneProps) {
  if (scene.source === 'recording') return <FramedRecording scene={scene} />;
  return <FullBleedClip scene={scene} />;
}

function useClipVideo(scene: SceneProps['scene']) {
  const { fps } = useVideoConfig();
  const volume = scene.volume ?? 0;
  return (fit: 'contain' | 'cover') => (
    <OffthreadVideo
      src={staticFile(scene.file ?? '')}
      trimBefore={scene.trim ? Math.round(scene.trim * fps) : undefined}
      muted={volume === 0}
      volume={volume}
      style={{ width: '100%', height: '100%', objectFit: fit }}
    />
  );
}

function FullBleedClip({ scene }: Pick<SceneProps, 'scene'>) {
  const enter = useEntrance(0);
  const video = useClipVideo(scene);
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ transform: `scale(${1.04 - 0.04 * enter})` }}>{video('cover')}</AbsoluteFill>
      <CaptionBand text={scene.text} subtext={scene.subtext} />
    </AbsoluteFill>
  );
}

function FramedRecording({ scene }: Pick<SceneProps, 'scene'>) {
  const { width, height } = useVideoConfig();
  const u = unit(width, height);
  const enter = useEntrance(0);
  const video = useClipVideo(scene);
  const aspect = useMediaAspect(scene.file ?? '');
  const captioned = !!(scene.text || scene.subtext);
  const pad = { top: 64 * u, side: 96 * u, bottom: captioned ? 240 * u : 64 * u };
  const room = { w: width - 2 * pad.side, h: height - pad.top - pad.bottom };
  // The largest box of the recording's shape that fits the room; without a
  // known shape the box is the room and the video is letterboxed inside it.
  const box = !aspect
    ? room
    : room.w / room.h > aspect
      ? { w: room.h * aspect, h: room.h }
      : { w: room.w, h: room.w / aspect };
  return (
    <AbsoluteFill
      style={{
        background: `radial-gradient(ellipse at 50% 30%, ${colours.primary}2e, transparent 70%)`,
        alignItems: 'center',
        paddingTop: pad.top,
      }}
    >
      <div
        style={{
          width: box.w,
          height: box.h,
          marginTop: (room.h - box.h) / 2,
          boxSizing: 'border-box',
          borderRadius: 24 * u,
          overflow: 'hidden',
          border: `${2 * u}px solid ${colours.muted}`,
          boxShadow: `0 ${30 * u}px ${80 * u}px rgba(0, 0, 0, 0.45)`,
          backgroundColor: '#000',
          opacity: enter,
          transform: `translateY(${(1 - enter) * 30 * u}px)`,
        }}
      >
        {video('contain')}
      </div>
      <CaptionBand text={scene.text} subtext={scene.subtext} />
    </AbsoluteFill>
  );
}
