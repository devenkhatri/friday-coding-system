import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Attachment, EvidenceSet } from '../api';
import { makeAttachment, makeEvidenceSet } from '../pages/task/thread/fixtureRows';
import { Storyboard } from './Storyboard';

afterEach(cleanup);

const files: Attachment[] = [
  makeAttachment({ id: 50, filename: 'cut-v1.mp4', media_type: 'video/mp4' }),
  makeAttachment({ id: 51, filename: 'scene1.png' }),
  makeAttachment({ id: 52, filename: 'scene2.png' }),
];

function cut(overrides: Partial<EvidenceSet> = {}): EvidenceSet {
  return makeEvidenceSet({
    flow: 'Launch video',
    video_attachment_id: 50,
    steps: [
      { name: '01 Meet Friday', at: 0, status: 'passed', error: null, attachment_id: 51 },
      { name: '02 Ship it', at: 4.5, status: 'passed', error: null, attachment_id: 52 },
    ],
    ...overrides,
  });
}

function video() {
  return document.querySelector('video') as HTMLVideoElement;
}

describe('Storyboard with a cut', () => {
  it('uses the first scene still as the poster and offers the download', () => {
    render(<Storyboard set={cut()} attachments={files} />);

    expect(video()).toHaveAttribute('poster', '/api/attachments/51');
    const link = screen.getByRole('link', { name: /Download/ });
    expect(link).toHaveAttribute('href', '/api/attachments/50');
    expect(link).toHaveAttribute('download', 'cut-v1.mp4');
  });

  it('labels each scene once, without a second number', () => {
    render(<Storyboard set={cut()} attachments={files} />);

    const strip = screen.getByRole('list', { name: 'Scenes' });
    expect(within(strip).getAllByText('01 Meet Friday')).toHaveLength(1);
    expect(within(strip).queryByText(/^1$/)).not.toBeInTheDocument();
  });

  it('seeks to the scene start when its still is clicked, and highlights it', async () => {
    const user = userEvent.setup();
    render(<Storyboard set={cut()} attachments={files} />);

    await user.click(screen.getByRole('button', { name: /02 Ship it/ }));

    expect(video().currentTime).toBe(4.5);
    expect(screen.getByRole('button', { name: /02 Ship it/ })).toHaveAttribute('aria-current', 'step');
    expect(screen.getByRole('button', { name: /01 Meet Friday/ })).not.toHaveAttribute('aria-current');
  });

  it('follows playback: the scene being played is the highlighted one', () => {
    render(<Storyboard set={cut()} attachments={files} />);

    video().currentTime = 5;
    fireEvent.timeUpdate(video());

    expect(screen.getByRole('button', { name: /02 Ship it/ })).toHaveAttribute('aria-current', 'step');
  });

  it('sizes the player to a portrait video instead of a landscape box', () => {
    render(<Storyboard set={cut()} attachments={files} />);
    expect(video().style.aspectRatio).toBe(`${16 / 9} / 1`);

    Object.defineProperty(video(), 'videoWidth', { value: 1080 });
    Object.defineProperty(video(), 'videoHeight', { value: 1920 });
    fireEvent.loadedMetadata(video());

    expect(video().style.aspectRatio).toBe(`${1080 / 1920} / 1`);
  });

  it('keeps a plain screenshot flow on the old layout', () => {
    render(
      <Storyboard
        set={makeEvidenceSet({
          video_attachment_id: null,
          steps: [{ name: 'Open', at: null, status: 'passed', error: null, attachment_id: 51 }],
        })}
        attachments={files}
      />,
    );

    expect(screen.getByRole('list', { name: 'Steps' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Download/ })).not.toBeInTheDocument();
  });
});
