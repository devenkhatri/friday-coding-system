import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROJECTS_DIR } from '../env.js';
import * as memory from './memory.js';
import * as repoContext from './repoContext.js';
import { parseUnits, selectUnits, promptBlock } from './memorySelect.js';

// Each test gets its own project folder so the project tier is a clean slate;
// see docs/memory-plan.md, Phase 3.
function makeProject(): { dir: string } {
  const dir = `memsel-${crypto.randomUUID()}`;
  fs.mkdirSync(path.join(PROJECTS_DIR, dir), { recursive: true });
  return { dir };
}

test('parseUnits keeps a bullet and its indented continuation as one unit, and drops headings and comments', () => {
  const content = [
    '# Heading',
    '<!-- a comment -->',
    '',
    '- Bullet one',
    '  continuation line',
    '- Bullet two',
    '',
    '3. Numbered item',
    '',
    'A paragraph line one',
    'a paragraph line two',
    '',
  ].join('\n');

  assert.deepEqual(parseUnits(content), [
    '- Bullet one\ncontinuation line',
    '- Bullet two',
    '3. Numbered item',
    'A paragraph line one\na paragraph line two',
  ]);
});

test('parseUnits drops blank lines and never emits an empty unit', () => {
  assert.deepEqual(parseUnits('\n\n# Only a heading\n\n<!-- only a comment -->\n\n'), []);
});

test('selectUnits ranks by word overlap, never splits a unit, and skips one that does not fit to try a smaller one', () => {
  const units = ['- unrelated topic entirely', '- about the login form validation', '- also unrelated'];
  const picked = selectUnits(units, 'fix the login form', 40);
  assert.deepEqual(picked, ['- about the login form validation']);
});

test('a tier under its budget goes in verbatim, in file order', () => {
  const project = makeProject();
  memory.writeFile('project', project, 'lessons', '# lessons\n- keep the join order intact\n- another lesson here\n');
  memory.writeFile('project', project, 'notes', '# notes\nA short paragraph nobody would cut.\n');

  const block = promptBlock(project, { text: 'anything at all' });
  assert.equal(
    block,
    "## Memory (your team's notes and standing rules)\n" +
      '### Project memory\n' +
      '- keep the join order intact\n' +
      '- another lesson here\n' +
      'A short paragraph nobody would cut.',
  );
});

test('a tier over its budget keeps the units that share words with the text and drops the rest, whole', () => {
  const project = makeProject();
  const relevant = '- when running the deploy stage, always check the rollout dashboard first';
  const bullets = Array.from(
    { length: 60 },
    (_, i) => `- unrelated filler lesson number ${i} about nothing in particular`,
  );
  bullets.push(relevant);
  memory.writeFile('project', project, 'lessons', `# lessons\n${bullets.join('\n')}\n`);

  // A budget that fits the one relevant bullet (73 chars) but leaves no room
  // for even the shortest filler bullet alongside it.
  const block = promptBlock(project, { text: 'Task: run the deploy stage safely' }, { project: 80 });
  const bulletLines = block.split('\n').filter(l => l.startsWith('-'));
  assert.deepEqual(bulletLines, [relevant], 'only the relevant bullet is carried, and it is not cut');
  assert.doesNotMatch(block, /\.\.\.\[truncated\]/);
});

test('always.md is pinned first, whole, even when it shares nothing with the task text', () => {
  const project = makeProject();
  memory.writeFile('project', project, 'always', '# always\n- never touch the production database directly\n');
  memory.writeFile(
    'project',
    project,
    'lessons',
    '# lessons\n- when fixing the login flow, check the redirect param\n',
  );

  const block = promptBlock(project, { text: 'fix the login flow redirect' }, { project: 120 });
  const projectSection = block.split('### Project memory\n')[1];
  assert.match(projectSection, /^- never touch the production database directly/);
});

test('files synced from a repository are excluded from the memory block', () => {
  const project = makeProject();
  memory.writeFile('project', project, 'lessons', '# lessons\n- a real lesson worth carrying\n');
  memory.writeFile(
    'project',
    project,
    repoContext.memoryName({ name: 'web' }),
    '<!-- synced from repository "web" -->\n# web\n## Conventions\n- use two-space indentation\n',
  );

  const block = promptBlock(project, { text: 'anything' });
  assert.match(block, /a real lesson worth carrying/);
  assert.doesNotMatch(block, /two-space indentation/);
});

test('an empty project produces an empty block', () => {
  const project = makeProject();
  assert.equal(promptBlock(project, { text: 'anything' }), '');
});

// ---------- category-named files (docs/memory-categories-plan.md, Phase 2) ----------

test('a git.md unit outranks an equally overlapping architecture.md unit for a stage wanting git', () => {
  const project = makeProject();
  memory.writeFile(
    'project',
    project,
    'architecture',
    '# architecture\n- always check the deploy dashboard before shipping\n',
  );
  memory.writeFile('project', project, 'git', '# git\n- always check the deploy dashboard before merging\n');

  // A budget that fits exactly one of the two equally-overlapping bullets.
  const block = promptBlock(project, { text: 'the deploy dashboard', categories: ['git'] }, { project: 70 });
  assert.match(block, /before merging/, 'the git.md unit wins on its category bonus');
  assert.doesNotMatch(block, /before shipping/);
});

test('with no categories named, the two ties resolve by file order instead', () => {
  const project = makeProject();
  memory.writeFile(
    'project',
    project,
    'architecture',
    '# architecture\n- always check the deploy dashboard before shipping\n',
  );
  memory.writeFile('project', project, 'git', '# git\n- always check the deploy dashboard before merging\n');

  const block = promptBlock(project, { text: 'the deploy dashboard' }, { project: 70 });
  // listFiles sorts alphabetically (lessons.md aside), so architecture.md comes
  // before git.md and wins the tie by original position, not by category.
  assert.match(block, /before shipping/);
  assert.doesNotMatch(block, /before merging/);
});

test('a tier that fits its budget is carried verbatim regardless of categories', () => {
  const project = makeProject();
  memory.writeFile('project', project, 'git', '# git\n- a short git note\n');
  memory.writeFile('project', project, 'lessons', '# lessons\n- a short unrelated note\n');

  const block = promptBlock(project, { text: 'anything at all', categories: ['git'] });
  assert.match(block, /a short git note/);
  assert.match(block, /a short unrelated note/);
});
