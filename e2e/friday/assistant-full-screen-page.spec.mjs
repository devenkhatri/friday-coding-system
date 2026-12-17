// Task #145: the Friday assistant used to live only in the bottom-right corner -
// a 420px panel or a voice HUD. It now also has a page of its own at /assistant,
// reached from a "Friday" entry in the sidebar nav.
//
// The thing worth proving here is not that a new page exists, it is that it is
// the SAME conversation as the corner's and not a second one. So the flow sends a
// message on the page, leaves for the Dashboard and finds that message still in
// the corner surface, then comes back and finds it on the page again. It also
// checks the corner stands down while the page is up (the resolved open question)
// and comes back on the way out, and that the nav entry is in the mobile drawer
// too, not just on the desktop rail.

const MESSAGE = 'a message typed on the full-screen page';

export default async ({ flow }) =>
  flow('The Friday assistant has a full-screen page sharing the corner conversation', async ({ page, step }) => {
    const orb = page.getByRole('button', { name: 'Open Friday assistant' });
    const cornerPanel = page.getByRole('dialog', { name: 'Friday assistant' });
    const navEntry = page.getByRole('link', { name: 'Friday' });
    const pageHeading = page.getByRole('heading', { name: 'Friday', level: 1 });
    const composer = page.getByPlaceholder('Type what you want done');
    const myTurn = page.getByText(MESSAGE, { exact: true });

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
      const dashboardHeading = page.getByRole('heading', { name: /, Dana$/ });
      await goButton.or(dashboardHeading).waitFor();
      if (await goButton.isVisible()) await goButton.click();
      await dashboardHeading.waitFor();
    });

    await step('On the Dashboard, Friday is the floating orb in the corner, as it always was', async () => {
      await orb.waitFor();
    });

    await step('The sidebar nav carries a Friday entry, second under Dashboard', async () => {
      await navEntry.waitFor();
      const href = await navEntry.getAttribute('href');
      if (href !== '/assistant') throw new Error(`the Friday nav entry points at ${href}, not /assistant`);
      // Order on the rail: Dashboard, Friday, Marketplace.
      const hrefs = await page.locator('nav a').evaluateAll(els => els.map(e => e.getAttribute('href')));
      const order = hrefs.slice(0, 3).join(' ');
      if (order !== '/ /assistant /marketplace') throw new Error(`unexpected nav order: ${order}`);
    });

    await step('Clicking it opens the conversation as a page of its own', async () => {
      await navEntry.click();
      await pageHeading.waitFor();
      await composer.waitFor();
    });

    // The conversation outlives a browser session, so an earlier run of this flow
    // would otherwise leave its message behind. Ending it from the page is both
    // the reset and a check that the page's own End conversation button works.
    await step('End conversation clears it, back to the empty state the corner panel shows', async () => {
      await page.getByTitle('End conversation').click();
      await page.getByText(/Ask for anything you would do by hand/).waitFor();
      await page.getByRole('button', { name: 'Read me the board' }).waitFor();
      await myTurn.waitFor({ state: 'detached' });
    });

    await step('Re-opening the page starts the session again, still empty', async () => {
      await page.getByRole('link', { name: 'Dashboard' }).click();
      await page.getByRole('heading', { name: /, Dana$/ }).waitFor();
      await navEntry.click();
      await pageHeading.waitFor();
      await page.getByText(/Ask for anything you would do by hand/).waitFor();
    });

    await step('It fills the window rather than sitting in a 420px corner', async () => {
      const box = await composer.locator('xpath=ancestor::div[contains(@class,"rounded-2xl")][1]').boundingBox();
      if (!box) throw new Error('the conversation card has no box');
      if (box.width < 700) throw new Error(`the conversation is only ${Math.round(box.width)}px wide`);
      if (box.height < 400) throw new Error(`the conversation is only ${Math.round(box.height)}px tall`);
    });

    await step('While the page is up, the floating orb and corner panel stand down', async () => {
      await orb.waitFor({ state: 'hidden' });
      await cornerPanel.waitFor({ state: 'hidden' });
    });

    await step('Typing a message on the page puts it in the conversation', async () => {
      await composer.fill(MESSAGE);
      await composer.press('Enter');
      await myTurn.waitFor();
    });

    await step('Leaving for the Dashboard hands Friday back to the corner, still holding that message', async () => {
      await page.getByRole('link', { name: 'Dashboard' }).click();
      await page.getByRole('heading', { name: /, Dana$/ }).waitFor();
      // The conversation is still open, so what comes back is the corner panel
      // carrying it - the same turn, in the small surface this time.
      await cornerPanel.or(orb).first().waitFor();
      await cornerPanel.getByText(MESSAGE, { exact: true }).waitFor();
    });

    await step('Coming back to the page shows the same conversation, not a fresh one', async () => {
      await navEntry.click();
      await pageHeading.waitFor();
      await myTurn.waitFor();
      await orb.waitFor({ state: 'hidden' });
    });

    // Below lg the rail becomes a slide-in drawer behind a hamburger. The drawer
    // stays in the DOM when shut - it is translated off the left edge rather than
    // removed - so "is it in the drawer" has to be asked of where it actually is
    // on screen, not of whether it exists.
    const entryLeftEdge = async () => (await navEntry.boundingBox())?.x ?? null;
    const waitForEntryOnScreen = async onScreen => {
      for (let i = 0; i < 60; i++) {
        const x = await entryLeftEdge();
        if (x !== null && x >= 0 === onScreen) return x;
        await page.waitForTimeout(100);
      }
      throw new Error(`the Friday entry never settled ${onScreen ? 'on' : 'off'} screen (x=${await entryLeftEdge()})`);
    };

    await step('On a phone-sized window the rail is gone, behind a hamburger', async () => {
      await page.setViewportSize({ width: 420, height: 820 });
      await page.getByRole('button', { name: 'Open menu' }).waitFor();
      // Shut: the whole drawer, Friday entry included, sits off the left edge.
      await waitForEntryOnScreen(false);
    });

    await step('The mobile drawer carries the Friday entry too, and it opens the page', async () => {
      await page.getByRole('button', { name: 'Open menu' }).click();
      await waitForEntryOnScreen(true);
      await navEntry.click();
      // Picking it shuts the drawer behind you, the way every other entry does.
      await waitForEntryOnScreen(false);
      await pageHeading.waitFor();
      await myTurn.waitFor();
      await composer.waitFor();
    });

    // Left to the end so the two stills above are taken at phone size rather
    // than catching the window mid-resize.
    await step('Back at desktop size the rail returns, with Friday still on it', async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await waitForEntryOnScreen(true);
      await pageHeading.waitFor();
      await myTurn.waitFor();
    });
  });
