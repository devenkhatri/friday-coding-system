import { describe, it, expect, afterEach } from 'vitest';
import type { AssistantJobRow } from '../../db/rows.js';
import { addPromptSection, clearPromptSections, operatorPrompt, operatorSystemPrompt } from './operatorPrompt.js';

const job = { id: 1, user_id: 2, goal: 'rename the report to final' } as AssistantJobRow;
const user = { id: 2, name: 'Jwal' };

afterEach(() => clearPromptSections());

describe('operatorSystemPrompt', () => {
  it('carries the result line and the confirmation rule', () => {
    const text = operatorSystemPrompt();
    expect(text).toContain('FRIDAY_JOB_RESULT {"status":"done"');
    expect(text).toContain('A tool answer that starts with "needs_confirmation"');
    expect(text).toContain('A tool answer that starts with "refused"');
  });

  it('tells the operator to use the browser tools by name on the web', () => {
    const text = operatorSystemPrompt();
    expect(text).toContain('- On the web, use the browser tools: browser_open, then browser_read');
    expect(text).toContain('They take names, never coordinates.');
  });
});

describe('operatorPrompt', () => {
  it('names the person, the platform and the goal', () => {
    const text = operatorPrompt(job, user);
    expect(text).toContain('## Who you are working for\nJwal.');
    expect(text).toContain(process.platform);
    expect(text).toContain('## The goal\nrename the report to final');
    expect(text).not.toContain('A first attempt failed');
  });

  it('adds registered sections, skipping empty ones, in order', () => {
    addPromptSection(() => '## Memories\nLikes dark mode');
    addPromptSection(() => '');
    const text = operatorPrompt(job, user);
    expect(text).toContain('## Memories\nLikes dark mode');
    expect(text).not.toMatch(/\n\n\n/);
    expect(text.indexOf('## The goal')).toBeLessThan(text.indexOf('## Memories'));
  });

  it('adds the prior-attempt block only when given', () => {
    const text = operatorPrompt(job, user, { priorAttempt: 'Could not find the file.' });
    expect(text).toContain(
      '## A first attempt failed\nCould not find the file.\nDo it differently: read more before acting, and check each step.',
    );
  });
});
