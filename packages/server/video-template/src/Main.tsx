import { AbsoluteFill, Html5Audio, interpolate, Sequence, Series, staticFile, useVideoConfig } from 'remotion';
import { loadThemeFonts } from './fonts';
import { colours } from './look';
import { SCENES } from './scenes';
import { SceneFrame } from './scenes/SceneFrame';
import {
  DEFAULT_FPS,
  DEFAULT_MUSIC_VOLUME,
  MUSIC_FADE_IN_SECONDS,
  MUSIC_FADE_OUT_SECONDS,
  sceneFrames,
  type Cut,
  type Format,
} from './storyboard';
import { theme } from './theme';

loadThemeFonts(theme);

export interface MainProps extends Record<string, unknown> {
  format: Format;
  cut: Cut;
}

// The music bed runs under the whole cut, looped when it is shorter and cut
// off when it is longer, fading in over half a second and out over the last
// one and a half.
function MusicBed({ file, volume }: { file: string; volume: number }) {
  const { fps, durationInFrames } = useVideoConfig();
  const fadeIn = Math.round(MUSIC_FADE_IN_SECONDS * fps);
  const fadeOut = Math.min(Math.round(MUSIC_FADE_OUT_SECONDS * fps), Math.floor(durationInFrames / 2));
  return (
    <Html5Audio
      src={staticFile(file)}
      loop
      loopVolumeCurveBehavior="extend"
      volume={f =>
        interpolate(f, [0, fadeIn, durationInFrames - fadeOut, durationInFrames], [0, volume, volume, 0], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp',
        })
      }
    />
  );
}

export function Main({ cut }: MainProps) {
  const fps = cut.fps ?? DEFAULT_FPS;
  return (
    <AbsoluteFill style={{ backgroundColor: colours.background }}>
      <Series>
        {cut.scenes.map(scene => {
          const frames = sceneFrames(scene, fps);
          const Component = SCENES[scene.kind];
          return (
            <Series.Sequence key={scene.id} durationInFrames={frames} name={`${scene.id} ${scene.title}`}>
              <SceneFrame frames={frames}>
                <Component scene={scene} frames={frames} />
              </SceneFrame>
              {scene.voice ? (
                <Sequence name={`${scene.id} voice`}>
                  <Html5Audio src={staticFile(scene.voice)} />
                </Sequence>
              ) : null}
            </Series.Sequence>
          );
        })}
      </Series>
      {cut.music ? <MusicBed file={cut.music.file} volume={cut.music.volume ?? DEFAULT_MUSIC_VOLUME} /> : null}
    </AbsoluteFill>
  );
}
