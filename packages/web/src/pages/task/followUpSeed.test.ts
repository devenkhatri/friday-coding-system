import { describe, expect, it } from 'vitest';
import { followUpSeed } from './followUpSeed';
import { makeProjectDetail } from './thread/fixtures';
import { makeTask } from './thread/fixtureRows';

// Task #140: the words the New Task dialog opens on when somebody presses
// "Create the follow-up task" on a finished investigation.

const proposal = {
  title: 'Batch the board refetch into one query',
  description: 'Today every card refetches on its own.',
};

describe('followUpSeed', () => {
  it("keeps the report's own words and says which ticket they came from", () => {
    const seed = followUpSeed(proposal, makeTask({ title: 'Why is the board slow to open?' }), makeProjectDetail());

    expect(seed.title).toBe('Batch the board refetch into one query');
    expect(seed.description).toBe(
      'Today every card refetches on its own.\n\nFollows up on #42: Why is the board slow to open?',
    );
  });

  it("names the ticket by the project's own prefix when it has one", () => {
    const project = makeProjectDetail();
    const seed = followUpSeed(proposal, makeTask({ title: 'Why is the board slow to open?' }), {
      ...project,
      project: { ...project.project, prefix: 'REP' },
    });

    expect(seed.description).toContain('Follows up on REP-42: Why is the board slow to open?');
  });

  it('is still a usable ticket when the proposal carried only a title', () => {
    const seed = followUpSeed(
      { title: 'Batch the board refetch', description: '' },
      makeTask({ title: 'Why is the board slow to open?' }),
      makeProjectDetail(),
    );

    expect(seed.description).toBe('Follows up on #42: Why is the board slow to open?');
  });

  it("carries the investigation's priority and repositories, and leaves the workflow to the form", () => {
    const seed = followUpSeed(proposal, makeTask({ priority: 'P1', repo_ids: [3, 4] }), makeProjectDetail());

    expect(seed.priority).toBe('P1');
    expect(seed.repo_ids).toEqual([3, 4]);
    expect(seed.workflow_id).toBeNull();
    expect(seed.label_ids).toEqual([]);
  });
});
