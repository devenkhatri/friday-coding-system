import { describe, expect, it } from 'vitest';
import { parsePlanOverview, splitPlanOverview } from './planOverview';

const CODE = [
  '```overview',
  'headline: Add CSV export',
  'goal: Let people export',
  'changes: the reports page',
  'decisions: none',
  'risks: low',
  'checks: a flow',
  'effort: light - one page',
  '```',
  '',
  '## Detail',
].join('\n');

const VIDEO = [
  '```overview',
  'Headline: Launch teaser',
  'Length: 30 seconds',
  'Format: 9:16',
  'Voice: warm, female',
  'Scenes: 01 title (4s)',
  '02 clip (10s)',
  'Generated: 2 clips, 1 still, about $1.20',
  'Effort: standard - a plain cut',
  '```',
  '',
  '## Scene 01',
].join('\n');

describe('parsePlanOverview', () => {
  it('still reads the code overview', () => {
    const p = parsePlanOverview(CODE);
    expect(p?.overview.headline).toBe('Add CSV export');
    expect(p?.overview.fields.map(f => f.label)).toEqual([
      'Goal',
      'What changes',
      'Key decisions',
      'Risks',
      'How it will be checked',
      'Effort',
    ]);
    expect(p?.rest).toBe('## Detail');
  });

  it('reads the video overview, keeping a multi-line Scenes field whole', () => {
    const p = parsePlanOverview(VIDEO);
    expect(p?.overview.headline).toBe('Launch teaser');
    expect(p?.overview.fields.map(f => f.label)).toEqual([
      'Length',
      'Format',
      'Voice',
      'Scenes',
      'Generated',
      'Effort',
    ]);
    expect(p?.overview.fields.find(f => f.label === 'Scenes')?.value).toBe('01 title (4s)\n02 clip (10s)');
    expect(p?.rest).toBe('## Scene 01');
  });

  it('is not an overview when required fields are missing', () => {
    expect(parsePlanOverview('```overview\nHeadline: x\nLength: 5s\n```')).toBeNull();
  });
});

describe('splitPlanOverview', () => {
  it('keeps the prose on either side of the fence in place', () => {
    const s = splitPlanOverview(`I read the kit.\n\n${VIDEO}`);
    expect(s?.before).toBe('I read the kit.');
    expect(s?.overview.headline).toBe('Launch teaser');
    expect(s?.after).toBe('## Scene 01');
  });

  it('is null when there is no overview block or it is not a plan', () => {
    expect(splitPlanOverview('just some prose')).toBeNull();
    expect(splitPlanOverview('```overview\nnot: a plan\n```')).toBeNull();
  });
});
