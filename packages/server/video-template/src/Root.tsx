import { Composition, type CalculateMetadataFunction } from 'remotion';
import rawCut from './cut.json';
import { Main, type MainProps } from './Main';
import { DEFAULT_FPS, DIMENSIONS, FORMATS, parseCut, totalFrames, type Format } from './storyboard';

// One composition, Main. Its input is the cut (src/cut.json unless a render
// passes another) and a format, which wins over the cut's own when given.
const defaultCut = parseCut(rawCut);

const calculateMetadata: CalculateMetadataFunction<MainProps> = ({ props }) => {
  const cut = parseCut(props.cut);
  const format: Format = FORMATS.includes(props.format) ? props.format : cut.format;
  return {
    props: { format, cut: { ...cut, format } },
    fps: cut.fps ?? DEFAULT_FPS,
    durationInFrames: totalFrames(cut),
    ...DIMENSIONS[format],
  };
};

export function Root() {
  return (
    <Composition
      id="Main"
      component={Main}
      defaultProps={{ format: defaultCut.format, cut: defaultCut }}
      calculateMetadata={calculateMetadata}
      fps={defaultCut.fps ?? DEFAULT_FPS}
      durationInFrames={totalFrames(defaultCut)}
      {...DIMENSIONS[defaultCut.format]}
    />
  );
}
