const { test, expect } = require('@playwright/test');
const { mkdtempSync, rmSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApplication } = require('../../server');

const words = (page) => page.locator('#word-inputs input');
async function enter(page, name, code, team) {
  await page.goto(code ? `/?room=${code}` : '/');
  await expect(page.locator('#connection')).toBeHidden();
  await page.locator('#nickname').fill(name);
  if (code) await page.locator(`input[name=team][value=${team}]`).check();
  await page.locator('#entry-submit').click();
  await expect(page.locator('#lobby-screen')).toBeVisible();
  return page.locator('#lobby-code').textContent();
}
async function table(browser, info, base) {
  const { viewport, isMobile, hasTouch } = info.project.use;
  const contexts = [],
    pages = [];
  for (let i = 0; i < 4; i++) {
    const context = await browser.newContext({
      viewport,
      isMobile,
      hasTouch,
      ...(base ? { baseURL: base } : {}),
    });
    contexts.push(context);
    pages.push(await context.newPage());
  }
  const code = await enter(pages[0], 'Ada');
  for (let i = 1; i < 4; i++) await enter(pages[i], `Dost ${i}`, code, i % 2 ? 'blue' : 'red');
  for (const page of pages) {
    for (let i = 0; i < 5; i++) await words(page).nth(i).fill(`kelime ${i}`);
    await expect(page.locator('#draft-status')).toContainText('Kaydedildi');
    await page.locator('#submit-words').click();
    await expect(page.locator('#submitted-box')).toBeVisible();
  }
  await pages[0].locator('#start-game').click();
  const start = (page) => page.getByRole('button', { name: 'Hazırım, kelimeyi çek' });
  for (const page of pages) await expect(page.locator('#game-screen')).toBeVisible();
  let narrator;
  for (let i = 0; i < 4; i++) if (await start(pages[i]).isVisible()) narrator = i;
  await start(pages[narrator]).click();
  await expect(pages[narrator].getByRole('button', { name: '✓ Bildiler!' })).toBeVisible();
  const close = async () => {
    for (const context of contexts) await context.close();
  };
  return { contexts, pages, code, narrator, close };
}

test('closing the tab keeps the seat; two open tabs hand it over without a reload', async ({
  context,
  page,
}) => {
  const code = await enter(page, 'Deniz');
  await words(page).first().fill('Uçurtma');
  await expect(page.locator('#draft-status')).toContainText('Kaydedildi');
  await page.close();

  const reopened = await context.newPage();
  await reopened.goto('/');
  await expect(reopened.locator('#lobby-code')).toHaveText(code);
  await expect(words(reopened).first()).toHaveValue('Uçurtma');
  await expect(reopened).toHaveURL(new RegExp(`room=${code}`));

  const second = await context.newPage();
  await second.goto('/');
  await expect(second.locator('#restore-box')).toBeVisible();
  await expect(second.locator('#home-screen')).toBeVisible();
  await expect(reopened.locator('#connection')).toBeHidden();
  await second.locator('#restore-button').click();
  await expect(second.locator('#lobby-code')).toHaveText(code);
  await expect(reopened.locator('#connection')).toContainText('başka bir sekmede');
  await reopened.getByRole('button', { name: 'Burada devam et' }).click();
  await expect(reopened.locator('#connection')).toBeHidden();
  await expect(second.locator('#connection')).toContainText('başka bir sekmede');
  await expect(reopened.locator('#player-count')).toHaveText('1 kişi');
});

test('an invitation to another room is not hijacked by an older seat', async ({
  browser,
  context,
  page,
}) => {
  const other = await browser.newContext();
  try {
    const code = await enter(await other.newPage(), 'Ece');
    await enter(page, 'Deniz');
    await page.close();
    const invited = await context.newPage();
    await invited.goto(`/?room=${code}`);
    await expect(invited.locator('#connection')).toBeHidden();
    await expect(invited.locator('#restore-box')).toBeVisible();
    await expect(invited.locator('#nickname')).toHaveValue('Deniz');
    await invited.locator('#entry-submit').click();
    await expect(invited.locator('#lobby-code')).toHaveText(code);
  } finally {
    await other.close();
  }
});

test('locked guesser does not stop the game; narrator closes the tab and returns to the same word', async ({
  browser,
}, info) => {
  const t = await table(browser, info);
  try {
    const guesser = (t.narrator + 2) % 4;
    const word = await t.pages[t.narrator].locator('.word-card .word').textContent();
    await t.pages[guesser].close();
    const seated = t.pages[(t.narrator + 1) % 4];
    await expect(seated.locator('#game-players')).toContainText('Çevrimdışı, yeri duruyor');
    await expect(t.pages[t.narrator].getByRole('button', { name: '✓ Bildiler!' })).toBeVisible();

    await t.pages[t.narrator].close();
    await expect(seated.getByText('Masa seni bekler.')).toBeVisible();
    const back = await t.contexts[t.narrator].newPage();
    await back.goto('/');
    await expect(back.getByRole('button', { name: '✓ Bildiler!' })).toBeVisible();
    await expect(back.locator('.word-card .word')).toHaveText(word);

    const returned = await t.contexts[guesser].newPage();
    await returned.goto('/');
    await expect(returned.getByText('Kulaklar sende!')).toBeVisible();
    await expect(seated.locator('#game-players')).not.toContainText('Çevrimdışı');
  } finally {
    await t.close();
  }
});

test('admin passes the turn of an absent narrator; a new phone can join the running game', async ({
  browser,
}, info) => {
  const t = await table(browser, info);
  try {
    await t.pages[t.narrator].close();
    const rest = t.pages.filter((_, i) => i !== t.narrator);
    const skip = (page) => page.getByRole('button', { name: 'Sırayı takım arkadaşına ver' });
    await expect(rest[0].getByText('Masa seni bekler.')).toBeVisible();
    let admin;
    await expect
      .poll(async () => {
        for (const page of rest) if (await skip(page).isVisible()) admin = page;
        return !!admin;
      })
      .toBe(true);
    await admin.screenshot({ path: info.outputPath('narrator-away.png'), fullPage: true });
    await skip(admin).click();
    const mate = t.pages[(t.narrator + 2) % 4];
    await mate.getByRole('button', { name: 'Hazırım, kelimeyi çek' }).click();
    await expect(mate.getByRole('button', { name: '✓ Bildiler!' })).toBeVisible();

    const phone = await browser.newContext();
    t.contexts.push(phone);
    const late = await phone.newPage();
    await late.goto(`/?room=${t.code}`);
    await expect(late.locator('#connection')).toBeHidden();
    await late.locator('#nickname').fill('Geç kalan');
    await late.locator('#entry-submit').click();
    await expect(late.locator('#game-screen')).toBeVisible();
    await expect(mate.locator('#game-players')).toContainText('Geç kalan');
  } finally {
    await t.close();
  }
});

test('waking up replaces a silently dead connection, keeps the screen on and saves the draft', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.locks = { active: 0, requests: 0 };
    Object.defineProperty(Navigator.prototype, 'wakeLock', {
      configurable: true,
      value: {
        async request() {
          window.locks.active++;
          window.locks.requests++;
          const lock = new EventTarget();
          lock.release = async () => {
            window.locks.active--;
            lock.dispatchEvent(new Event('release'));
          };
          window.currentLock = lock;
          return lock;
        },
      },
    });
    let hidden = false;
    Object.defineProperty(Document.prototype, 'hidden', { get: () => hidden });
    window.setHidden = (value) => {
      hidden = value;
      if (value) window.currentLock?.release();
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
  await enter(page, 'Uykucu');
  await expect.poll(() => page.evaluate(() => window.locks.active)).toBe(1);
  await words(page).first().fill('Yastık');
  await page.evaluate(() => window.setHidden(true));
  await expect(page.locator('#pool-count')).toHaveText('1');
  expect(await page.evaluate(() => window.locks.active)).toBe(0);
  // The browser still believes the socket is open, but nothing leaves the device.
  const before = await page.evaluate(() => {
    /* global socket */
    socket.io.engine.transport.send = () => {};
    return socket.id;
  });
  await page.evaluate(() => window.setHidden(false));
  await expect
    .poll(() => page.evaluate(() => socket.connected && socket.id), { timeout: 8000 })
    .not.toBe(before);
  await expect.poll(() => page.evaluate(() => socket.connected)).toBe(true);
  await expect(page.locator('#connection')).toBeHidden();
  await expect(words(page).first()).toHaveValue('Yastık');
  expect(await page.evaluate(() => window.locks.active)).toBe(1);
  await page.locator('#leave-lobby').click();
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#home-screen')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.locks.active)).toBe(0);
  await page.reload();
  await expect(page.locator('#connection')).toBeHidden();
  await expect(page.locator('#restore-box')).toBeHidden();
});

test('a server restart brings everybody back to the same game', async ({ browser }, info) => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'kh-restart-'));
  const listen = (app, port) =>
    new Promise((resolve) => app.server.listen(port, '127.0.0.1', resolve));
  let app = createApplication({ stateDir });
  await listen(app, 0);
  const { port } = app.server.address();
  let t;
  try {
    t = await table(browser, info, `http://127.0.0.1:${port}`);
    const narrator = t.pages[t.narrator];
    await narrator.getByRole('button', { name: '✓ Bildiler!' }).click();
    await expect(narrator.locator('#remaining-count')).toContainText('19 / 20');
    const word = await narrator.locator('.word-card .word').textContent();
    await app.close();
    await expect(narrator.locator('#connection')).toBeVisible();
    app = createApplication({ stateDir });
    await listen(app, port);
    for (const page of t.pages)
      await expect(page.locator('#connection')).toBeHidden({ timeout: 15000 });
    await expect(narrator.locator('#game-players')).not.toContainText('Çevrimdışı');
    await narrator.getByRole('button', { name: 'Kaldığımız yerden devam' }).click();
    await expect(narrator.locator('.word-card .word')).toHaveText(word);
    await expect(narrator.locator('#remaining-count')).toContainText('19 / 20');
    // The original admin kept the role although others may have reconnected first.
    await expect(t.pages[0].locator('#reset-game')).toBeVisible();
  } finally {
    if (t) await t.close();
    await app.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
