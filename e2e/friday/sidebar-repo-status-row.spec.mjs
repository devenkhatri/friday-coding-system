import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Task #132: the VS Code style status row, pinned to the bottom of the window
// as a footer for whichever project is open (moved out of the sidebar by Task
// #111).
//
// The row reads a repository's working copy on disk, so this flow builds one to
// read: a bare origin plus a clone of it, in a temp folder, with a second branch
// and a commit the clone has not pulled yet. That is the only part not done
// through the product - the branch, the repo picker, the branch switcher and the
// sync are all driven the way a person would, and the flow checks the effect on
// disk after each one so a green step cannot mean "the UI said so".
const FIXTURE = path.join(os.tmpdir(), 'friday-verify-132');
const SEED = path.join(FIXTURE, 'seed');
const ORIGIN = path.join(FIXTURE, 'origin.git');
const CLONE = path.join(FIXTURE, 'docs-site');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });

function buildFixtureRepos() {
  fs.rmSync(FIXTURE, { recursive: true, force: true });
  fs.mkdirSync(SEED, { recursive: true });
  git(SEED, 'init', '-q', '-b', 'main');
  git(SEED, 'config', 'user.email', 'dana@example.com');
  git(SEED, 'config', 'user.name', 'Dana Lee');
  fs.writeFileSync(path.join(SEED, 'README.md'), 'main\n');
  git(SEED, 'add', '-A');
  git(SEED, 'commit', '-q', '-m', 'on main');
  git(SEED, 'checkout', '-q', '-b', 'release');
  fs.writeFileSync(path.join(SEED, 'README.md'), 'release\n');
  git(SEED, 'commit', '-q', '-am', 'on release');
  git(SEED, 'checkout', '-q', 'main');

  git(FIXTURE, 'clone', '-q', '--bare', SEED, ORIGIN);
  git(FIXTURE, 'clone', '-q', ORIGIN, CLONE);

  // A commit the clone does not have yet, so the sync button has something real
  // to fast-forward.
  git(SEED, 'checkout', '-q', 'release');
  fs.writeFileSync(path.join(SEED, 'README.md'), 'release, moved on\n');
  git(SEED, 'commit', '-q', '-am', 'newer release commit');
  git(SEED, 'push', '-q', ORIGIN, 'release');
}

export default async ({ flow }) =>
  flow('The window footer shows branch, repo picker and sync for the open project', async ({ page, step }) => {
    // Everything asserted here is the row in the window footer, never the
    // Settings > Repositories row that offers the same two actions.
    const footer = page.locator('footer');
    const branchOf = name => footer.getByRole('combobox', { name: new RegExp(`^Branch of ${name}`) });
    // Both tabs are picked by href: "Settings" also names the instance-wide page
    // in the sidebar and a link in the GitHub section's prose, and
    // "Repositories" also names an anchor further down the page.
    const openRepoSettings = async () => {
      await page.locator('a[href^="/projects/"][href$="/settings"]').click();
      await page.getByRole('heading', { name: 'Project settings' }).waitFor();
      await page.locator('a[href$="/settings/repositories"]').click();
      await page.getByRole('heading', { name: 'Repositories' }).waitFor();
    };

    await step('Build a repository for the row to read (git, outside the product)', async () => {
      buildFixtureRepos();
    });

    await page.goto('/');

    // A fresh database shows first-run setup; a database this flow already set up
    // on an earlier run shows the login screen instead - sign back into the same
    // account rather than failing, so the flow can run more than once in a row.
    await step('Sign in, creating the owner account on first run', async () => {
      const setupHeading = page.getByRole('heading', { name: 'Set up Friday' });
      const loginHeading = page.getByRole('heading', { name: 'Welcome back' });
      await setupHeading.or(loginHeading).waitFor();
      if (await setupHeading.isVisible()) {
        await page.getByLabel('Your name').fill('Dana Lee');
        await page.getByLabel('Email').fill('dana@example.com');
        await page.getByLabel('Password').fill('password123');
        await page.getByRole('button', { name: 'Create workspace' }).click();
      } else {
        await page.getByLabel('Email').fill('dana@example.com');
        await page.getByLabel('Password').fill('password123');
        await page.getByRole('button', { name: 'Sign in' }).click();
      }
    });

    await step('Skip the machine setup screen if it appears', async () => {
      const goButton = page.getByRole('button', { name: 'Go to Friday' });
      const demoButton = page.getByRole('button', { name: 'Create demo project' });
      const projectLink = page.locator('a[href^="/projects/"][href$="/board"]').first();
      await goButton.or(demoButton).or(projectLink).waitFor();
      if (await goButton.isVisible()) await goButton.click();
    });

    await step('Open a project, creating the demo project if none exists yet', async () => {
      const demoButton = page.getByRole('button', { name: 'Create demo project' });
      const projectLink = page.locator('a[href^="/projects/"][href$="/board"]').first();
      await demoButton.or(projectLink).waitFor();
      if (await demoButton.isVisible()) await demoButton.click();
      else await projectLink.click();
      await page.getByRole('button', { name: 'New task' }).waitFor();
    });

    await step('Start from one repository, dropping what an earlier run of this flow added', async () => {
      await openRepoSettings();
      const leftover = page.getByRole('button', { name: 'Unregister docs-site' });
      if (await leftover.isVisible().catch(() => false)) {
        await leftover.click();
        await leftover.waitFor({ state: 'detached' });
      }
      await page.getByRole('link', { name: 'Tasks' }).click();
      await page.getByRole('button', { name: 'New task' }).waitFor();
    });

    await step('The footer for the open project shows its repo on main, with a sync button', async () => {
      await branchOf('guestbook').waitFor();
      await branchOf('guestbook').filter({ hasText: 'main' }).waitFor();
      // The demo repo was never cloned from anywhere, so there is nothing to
      // pull and the sync button says so rather than failing when pressed.
      const sync = footer.getByRole('button', { name: 'Sync guestbook' });
      await sync.waitFor();
      if (!(await sync.isDisabled())) throw new Error('sync should be disabled for a repo with no remote');
      if ((await sync.getAttribute('title')) !== 'guestbook has no remote to pull from') {
        throw new Error(`unexpected sync title: ${await sync.getAttribute('title')}`);
      }
    });

    await step('Add a second repository to the project in Settings > Repositories', async () => {
      await openRepoSettings();
      await page.getByPlaceholder('C:\\path\\to\\repo').fill(CLONE);
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      await page.getByText(CLONE, { exact: true }).waitFor();
    });

    await step('The row now offers a repo picker; pick the repository just added', async () => {
      const repoPicker = footer.getByRole('combobox', { name: /^Repository this row shows/ });
      await repoPicker.waitFor();
      await repoPicker.click();
      await page.getByRole('option', { name: 'docs-site' }).click();
      await branchOf('docs-site').waitFor();
    });

    await step('Switch that repository onto its release branch from the row', async () => {
      await branchOf('docs-site').click();
      await page.getByRole('option', { name: 'release' }).click();
      await page.getByText('docs-site is on release').waitFor();
      await branchOf('docs-site').filter({ hasText: 'release' }).waitFor();
    });

    await step('The checkout really moved the working copy on disk', async () => {
      const branch = git(CLONE, 'rev-parse', '--abbrev-ref', 'HEAD').toString().trim();
      if (branch !== 'release') throw new Error(`the clone is on ${branch}, not release`);
    });

    await step('Sync pulls the commit the clone was missing', async () => {
      await footer.getByRole('button', { name: 'Sync docs-site' }).click();
      await page.getByText('docs-site updated').waitFor();
      const head = fs.readFileSync(path.join(CLONE, 'README.md'), 'utf8');
      if (head.trim() !== 'release, moved on') throw new Error(`the clone did not fast-forward: ${head.trim()}`);
    });

    await step('A switch git refuses is reported rather than silently dropped', async () => {
      // Uncommitted work that main would overwrite: git refuses the switch, and
      // the row shows the reason it gave.
      fs.writeFileSync(path.join(CLONE, 'README.md'), 'edited, not committed\n');
      await branchOf('docs-site').click();
      await page.getByRole('option', { name: 'main' }).click();
      await page.getByText(/could not switch docs-site to main/).waitFor();
      const branch = git(CLONE, 'rev-parse', '--abbrev-ref', 'HEAD').toString().trim();
      if (branch !== 'release') throw new Error(`the clone left release for ${branch}`);
    });

    await step('The uncommitted edit shows as a dirty marker on the branch', async () => {
      await branchOf('docs-site').filter({ hasText: 'release*' }).waitFor();
    });

    await step('Unregister the added repository so the next run starts where this one did', async () => {
      await openRepoSettings();
      const added = page.getByRole('button', { name: 'Unregister docs-site' });
      await added.click();
      await added.waitFor({ state: 'detached' });
      await branchOf('guestbook').waitFor();
    });
  });
