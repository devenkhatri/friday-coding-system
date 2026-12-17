export default async ({ flow }) =>
  flow('The per-task Autopilot switch, from the New Task dialog to the task rail', async ({ page, step }) => {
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

    const askTaskTitle = `Autopilot ask-step check ${Date.now()}`;

    // Task #133: the switch also sits on the Ask step now, before any draft exists.
    // "Write it myself" never remounts the dialog, so it would not have caught the
    // bug this flow guards against: the board remounts NewTaskModal under a new key
    // the moment "Generate with AI" hands back a draft row, so only that path proves
    // the choice actually survives rather than just sitting in React state.
    await step('The switch is on the Ask step too, off by default, before anything is typed', async () => {
      await page.getByRole('button', { name: 'New task' }).click();
      const autopilot = page.getByRole('switch', { name: 'Autopilot' });
      await autopilot.scrollIntoViewIfNeeded();
      await require_checked(autopilot, false);
      await autopilot.click();
      await require_checked(autopilot, true);
      await page.getByText('Autopilot on', { exact: true }).waitFor();
      await page.getByLabel('What do you want done?').fill('Add a one-line note to the README about the demo project.');
      await page.getByRole('button', { name: 'Generate with AI' }).click();
      await page.getByText('Friday is writing your ticket').waitFor();
    });

    await step('The review the agent hands back keeps the switch the Ask step set', async () => {
      // The draft runs a real Claude turn; give it real time to come back to the
      // review below (the primary button's own label already reads the switch).
      await page.getByRole('button', { name: /Start on Autopilot|Start working/ }).waitFor({ timeout: 120_000 });
      await require_checked(page.getByRole('switch', { name: 'Autopilot' }), true);
      await page.getByRole('button', { name: 'Start on Autopilot' }).waitFor();
      // A known title, not the agent's own, so the next step can find this ticket
      // on the board without depending on what the agent chose to call it.
      await page.getByLabel('Title').fill(askTaskTitle);
      const save = page.getByRole('button', { name: 'Save for later' });
      await save.scrollIntoViewIfNeeded();
      await save.click();
      await settle(page);
    });

    await step('The created ticket carries the switch set on Ask, before any draft existed', async () => {
      await page.getByText(askTaskTitle, { exact: true }).first().click();
      await page.getByRole('heading', { name: askTaskTitle }).first().waitFor();
      await open_rail_if_collapsed(page);
      await require_checked(page.getByRole('switch', { name: 'Autopilot' }), true);
      await page.getByText('On', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'New task' }).waitFor();
      await settle(page);
    });

    const taskTitle = `Autopilot switch check ${Date.now()}`;

    await step('The New Task review step shows the Autopilot switch, off by default', async () => {
      await page.getByRole('button', { name: 'New task' }).click();
      await page.getByRole('button', { name: 'Write it myself' }).click();
      await page.getByLabel('Title').fill(taskTitle);
      const autopilot = page.getByRole('switch', { name: 'Autopilot' });
      await autopilot.scrollIntoViewIfNeeded();
      await require_checked(autopilot, false);
      await page.getByText('Autopilot off', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Start working' }).waitFor();
    });

    await step('Turning it on makes the primary button "Start on Autopilot"', async () => {
      await page.getByRole('switch', { name: 'Autopilot' }).click();
      await require_checked(page.getByRole('switch', { name: 'Autopilot' }), true);
      await page.getByText('Autopilot on', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Start on Autopilot' }).waitFor();
      if (await page.getByRole('button', { name: 'Start working' }).isVisible())
        throw new Error('expected "Start working" to become "Start on Autopilot" once the switch is on');
      await settle(page);
    });

    // Saved rather than started: starting would put a real agent to work on the
    // demo project, and the switch is what this flow proves. A ticket saved with
    // the switch on carries it to whoever presses play.
    await step('Saving for later keeps the switch on the ticket', async () => {
      const save = page.getByRole('button', { name: 'Save for later' });
      await save.scrollIntoViewIfNeeded();
      await save.click();
      await page.getByText(taskTitle, { exact: true }).first().click();
      await page.getByRole('heading', { name: taskTitle }).first().waitFor();
      await settle(page);
    });

    await step('The task rail shows Autopilot on after a fresh load from the server', async () => {
      await page.reload();
      await page.getByRole('heading', { name: taskTitle }).first().waitFor();
      await open_rail_if_collapsed(page);
      await require_checked(page.getByRole('switch', { name: 'Autopilot' }), true);
      // The rail's heading already says "Autopilot"; the switch names only its state.
      await page.getByText('On', { exact: true }).waitFor();
      await settle(page);
    });

    await step('Switching it off from the rail takes the task back by hand', async () => {
      await page.getByRole('switch', { name: 'Autopilot' }).click();
      await require_checked(page.getByRole('switch', { name: 'Autopilot' }), false);
      await page.getByText('Off', { exact: true }).waitFor();
      await settle(page);
    });

    await step('The change survives a reload and is on the Activity tab', async () => {
      await page.reload();
      await page.getByRole('heading', { name: taskTitle }).first().waitFor();
      await open_rail_if_collapsed(page);
      await require_checked(page.getByRole('switch', { name: 'Autopilot' }), false);
      await page.getByRole('tab', { name: /Activity/ }).click();
      await page.getByText('switched Autopilot off').waitFor();
      await settle(page);
    });
  });

// The switch's track and knob, and the task dialog's fade-in, are CSS
// transitions; the still a step ends with should show where they land, not a
// frame halfway through.
async function settle(page) {
  await page.waitForTimeout(400);
}

// Under the lg breakpoint the rail folds into a "Properties" disclosure under
// the tab bar; open it when it is there so the switch is on screen.
async function open_rail_if_collapsed(page) {
  const disclosure = page.getByRole('button', { name: 'Properties' });
  if ((await disclosure.count()) > 0 && (await disclosure.isVisible())) {
    if ((await disclosure.getAttribute('aria-expanded')) !== 'true') await disclosure.click();
  }
}

async function require_checked(locator, expected) {
  for (let i = 0; i < 25; i++) {
    if ((await locator.getAttribute('aria-checked')) === String(expected)) return;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(
    `expected the Autopilot switch to read aria-checked="${expected}", found "${await locator.getAttribute('aria-checked')}"`,
  );
}
