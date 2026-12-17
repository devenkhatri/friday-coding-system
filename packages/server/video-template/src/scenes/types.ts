import type { Scene } from '../storyboard';

export interface SceneProps {
  scene: Scene;
  /** The scene's length in frames. */
  frames: number;
}
