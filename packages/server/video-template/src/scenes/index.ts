import type { ComponentType } from 'react';
import type { SceneKind } from '../storyboard';
import { Caption } from './Caption';
import { Clip } from './Clip';
import { LogoOutro } from './LogoOutro';
import { Picture } from './Picture';
import { Title } from './Title';
import type { SceneProps } from './types';

// Scene kind to component. A new kind is a new component here and a new entry
// in SCENE_KINDS in src/storyboard.ts.
export const SCENES: Record<SceneKind, ComponentType<SceneProps>> = {
  title: Title,
  caption: Caption,
  clip: Clip,
  picture: Picture,
  'logo-outro': LogoOutro,
};

export type { SceneProps } from './types';
