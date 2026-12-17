import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export default async ({ flow }) =>
  flow('Uploading several documents at once, by picker and by drag-and-drop', async ({ page, step }) => {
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
      await page.getByRole('link', { name: 'Docs' }).waitFor();
    });

    await step('Open the Docs tab', async () => {
      await page.getByRole('link', { name: 'Docs' }).click();
      await page.getByPlaceholder('Search documents').waitFor();
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-multi-upload-'));
    const stamp = Date.now();
    const pickerFiles = [
      writeTmpFile(tmp, `picker-one-${stamp}.md`, '# Picker one\nUploaded via the file picker.'),
      writeTmpFile(tmp, `picker-two-${stamp}.md`, '# Picker two\nUploaded via the file picker.'),
    ];
    const dropFiles = [
      { name: `dropped-one-${stamp}.txt`, content: 'Dropped file one.' },
      { name: `dropped-two-${stamp}.txt`, content: 'Dropped file two.' },
    ];

    await step('Selecting two files at once in the picker uploads both', async () => {
      await page.getByTestId('doc-upload').setInputFiles(pickerFiles);
      await page.getByRole('button', { name: new RegExp(`^picker-one-${stamp}`) }).waitFor();
      await page.getByRole('button', { name: new RegExp(`^picker-two-${stamp}`) }).waitFor();
    });

    await step('Dropping two files at once on the list uploads both', async () => {
      // Playwright cannot drag real OS files onto a page, so the drop is
      // synthesized with a DataTransfer built in-page - the same technique this
      // repo's own component tests use for a drop, but here it runs in a real
      // browser against the real compiled app and the real server.
      const dropTarget = page.locator('.rounded-xl').first();
      const dataTransfer = await page.evaluateHandle(files => {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(new File([f.content], f.name, { type: 'text/plain' }));
        return dt;
      }, dropFiles);
      await dropTarget.dispatchEvent('drop', { dataTransfer });
      await page.getByRole('button', { name: new RegExp(`^dropped-one-${stamp}`) }).waitFor();
      await page.getByRole('button', { name: new RegExp(`^dropped-two-${stamp}`) }).waitFor();
    });

    await step('All four documents from this run are in the list', async () => {
      for (const name of [
        `picker-one-${stamp}`,
        `picker-two-${stamp}`,
        `dropped-one-${stamp}`,
        `dropped-two-${stamp}`,
      ]) {
        await page.getByRole('button', { name: new RegExp(`^${name}`) }).waitFor();
      }
    });
  });

function writeTmpFile(dir, name, content) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}
