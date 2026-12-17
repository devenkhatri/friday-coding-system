import { describe, it, expect } from 'vitest';
import { hudStatus, type HudStatusInput } from './hudStatus';

const base: HudStatusInput = {
  state: 'idle',
  voice: false,
  desktop: false,
  wakeWord: false,
  wakeName: 'Friday',
  jobActive: false,
};

describe('hudStatus', () => {
  it('says Listening unless a job is active or words are already coming in', () => {
    expect(hudStatus({ ...base, state: 'listening' })).toBe('Listening');
    expect(hudStatus({ ...base, state: 'listening', jobActive: true })).toBe('');
    expect(hudStatus({ ...base, state: 'listening', interim: 'hel' })).toBe('');
  });
  it('keeps Thinking and Speaking while a job is active', () => {
    expect(hudStatus({ ...base, state: 'thinking', jobActive: true })).toBe('Thinking');
    expect(hudStatus({ ...base, state: 'speaking', jobActive: true })).toBe('Speaking');
  });
  it('prefers the engine status, then an error', () => {
    expect(hudStatus({ ...base, engineStatus: 'Loading', error: 'x', jobActive: true })).toBe('Loading');
    expect(hudStatus({ ...base, error: 'x', state: 'listening', jobActive: true })).toBe('x');
  });
  it('falls back to the resting prompts', () => {
    expect(hudStatus({ ...base, voice: true })).toBe('');
    expect(hudStatus({ ...base, desktop: true, wakeWord: true })).toBe('Say "Friday" or tap the orb to continue');
    expect(hudStatus(base)).toBe('Tap the orb to talk');
  });
  // The wake word is a preference, so the hint has to name the one in force rather
  // than the one this line was written with.
  it('names the configured wake word in the standby hint', () => {
    expect(hudStatus({ ...base, desktop: true, wakeWord: true, wakeName: 'Computer' })).toBe(
      'Say "Computer" or tap the orb to continue',
    );
  });
});
