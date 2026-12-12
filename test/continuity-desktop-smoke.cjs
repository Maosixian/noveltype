'use strict';
// Two simultaneous desktop processes, two real isolated userData folders and one
// loopback-only service. No manual refresh, no access to the user's credentials.
const { _electron } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { Library } = require('../app/library.cjs');
const { createService } = require('../server/service.cjs');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'noveltype-continuity-'));
const accounts = { username: 'continuity-demo', password: randomBytes(16).toString('hex') };
const apps = [], checks = [], errors = [];
let providerCalls = 0, service, user;

function book(id, title, lines) {
  return { id, title, demo: false, position: 0, completed: [], draft: '',
    stats: { sessions: 0, characters: 0, seconds: 0 },
    segments: lines.map(translation => ({ source: '合成双机练习。', translation })) };
}
const first = book('continuity-home', '启航', ['Ready.']);
const second = book('continuity-novel', '远方来信', ['We go.', 'Fly on.', 'Sunrise.']);

async function eventually(description, read, matches, timeout = 26000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    last = await read();
    if (matches(last)) return last;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  assert.fail(description + ' timed out. Last observed ' + JSON.stringify(last));
}
async function check(description, fn) {
  await fn();
  checks.push(description);
  console.log('PASS ' + description);
}

async function launch(label) {
  const directory = path.join(temp, label);
  const library = new Library(directory);
  if (label === 'A') library.importData({ version: 1, activeBookId: first.id, books: [first, second] });
  const env = { ...process.env, NOVELTYPE_TEST_DATA: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  const executablePath = process.env.NOVELTYPE_PACKAGED_EXE;
  const args = executablePath ? ['--user-data-dir=' + directory] : [root];
  const app = await _electron.launch({ ...(executablePath ? { executablePath } : {}), args, env });
  apps.push(app);
  const actual = await app.evaluate(({ app, net }, port) => {
    const native = net.fetch.bind(net);
    globalThis.continuity = { offline: false, blocked: 0 };
    net.fetch = async (url, options) => {
      const parsed = new URL(url);
      if (parsed.origin !== 'https://continuity.invalid') {
        globalThis.continuity.blocked++;
        throw Error('Unexpected external request blocked in isolated test');
      }
      if (globalThis.continuity.offline) throw Error('Simulated offline device');
      return native('http://127.0.0.1:' + port + parsed.pathname, options);
    };
    return [app.getPath('userData'), app.getPath('sessionData')];
  }, service.server.address().port);
  for (const folder of actual) assert.equal(path.resolve(folder).toLowerCase(), path.resolve(directory).toLowerCase());
  const page = await app.firstWindow();
  page.on('pageerror', error => errors.push(label + ': ' + error.message));
  await page.locator('#open-account').click();
  await page.locator('#account-server').fill('https://continuity.invalid');
  await page.locator('#account-name').fill(accounts.username);
  await page.locator('#account-password').fill(accounts.password);
  await page.locator('#account-login').click();
  await page.waitForFunction(() => document.querySelector('#account-login-fields').hidden && !document.querySelector('#account-close').disabled);
  if (await page.locator('#account-dialog').isVisible()) await page.locator('#account-close').click();
  assert.equal(await page.locator('#book-title').textContent(), first.title);
  assert.equal(await page.locator('#book-list .book-button').count(), 2);
  return { app, page, label, input: page.locator('#typing-input') };
}
async function foreground(device) {
  await device.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus());
  await device.page.bringToFront();
}
async function network(device, online) {
  await device.app.evaluate((_, value) => { globalThis.continuity.offline = !value; }, online);
  await device.page.evaluate(value => window.dispatchEvent(new Event(value ? 'online' : 'offline')), online);
}
async function type(device, text) {
  await foreground(device);
  await device.input.focus();
  await device.input.pressSequentially(text, { delay: 25 });
}
async function visible(device, position, draft) {
  await eventually(device.label + ' should show remote book, paragraph and exact draft automatically', () => device.page.evaluate(() => ({
    title: document.querySelector('#book-title').textContent,
    index: document.querySelector('.story-passage.is-active')?.dataset.index,
    draft: document.querySelector('#typing-input').value,
    correct: document.querySelectorAll('#translation-text .correct').length,
  })), state => state.title === second.title && state.index === String(position) && state.draft === draft && state.correct === draft.length);
  const state = await device.page.evaluate(() => window.novel.getState());
  assert.equal(state.activeBookId, second.id);
  const saved = state.books.find(item => item.id === second.id);
  assert.equal(saved.position, position);
  assert.equal(saved.draft, draft);
  assert.equal(state.account.conflicts.length, 0);
  return saved;
}
function serverProgress() { return service.store.entity(user.id, 'progress', second.id)?.value; }
async function uploaded(position, draft) {
  return eventually('automatic background upload', serverProgress, entry => entry?.position === position && entry.draft === draft);
}
async function savedOffline(device, draft) {
  await eventually(device.label + ' should preserve its queued edit offline', () => device.page.evaluate(async () => {
    const state = await window.novel.getState();
    return { draft: state.books.find(book => book.id === state.activeBookId).draft, pending: state.account.pending };
  }), state => state.draft === draft && state.pending > 0);
}

(async () => {
  try {
    service = createService({ directory: path.join(temp, 'service'), masterKey: randomBytes(32),
      allowedBaseUrls: ['https://no-provider.invalid/v1'],
      fetchImpl: async () => { providerCalls++; throw Error('Unexpected provider call'); } });
    user = await service.store.createUser({ ...accounts, role: 'admin' });
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    const a = await launch('A'), b = await launch('B');
    await check('both desktops share a real account on the isolated service and have separate profiles', async () => {
      for (const device of [a, b]) {
        const status = await device.page.evaluate(() => window.novel.getAccount());
        assert.equal(status.user.id, user.id);
        assert.equal(status.pending, 0);
      }
    });
    await check('the second open window follows the first book without manual refresh', async () => {
      await type(a, 'rE');
      await eventually('A should upload typed characters in the background',
        () => service.store.entity(user.id, 'progress', first.id)?.value.draft, draft => draft === 'rE');
      await foreground(b);
      await eventually('B should show the exact draft already acknowledged by the service',
        () => b.input.inputValue(), draft => draft === 'rE');
      assert.equal(await b.page.locator('#translation-text .correct').count(), 2);
    });
    await check('A changes books and types a mixed-case half sentence, B resumes without manual sync', async () => {
      await foreground(a);
      const choose = a.page.locator('#book-list .book-button').filter({ hasText: second.title });
      assert.equal(await choose.isEnabled(), true, 'Book selection stays available after login');
      await choose.click();
      await a.page.waitForFunction(title => document.querySelector('#book-title').textContent === title, second.title);
      await type(a, 'wE ');
      await uploaded(0, 'wE ');
      await eventually('A should show the acknowledged upload',()=>a.page.locator('#open-account').textContent(),v=>v==='已同步');
      await foreground(b);
      await visible(b, 0, 'wE ');
      assert.equal(await b.input.evaluate(el => el.selectionStart), 3);
    });
    await check('B completes the sentence and A follows the next paragraph with exact statistics', async () => {
      await type(b, 'GO.fL');
      await uploaded(1, 'fL');
      await foreground(a);
      const saved = await visible(a, 1, 'fL');
      assert.deepEqual(saved.completed, [0]);
      assert.equal(saved.stats.sessions, 1);
    });
    await check('a race on A reaches B with both game results and reading progress', async () => {
      await a.page.locator('#nav-games').click();
      await a.page.locator('#game-race-open').click();
      assert.equal(await a.page.locator('#game-race-text').textContent(), 'Fly on.');
      await a.page.locator('#game-start').click();
      await a.page.locator('#game-input').pressSequentially('fLY ON.', { delay: 35 });
      await a.page.waitForFunction(() => document.querySelector('#game-save-status')?.textContent.includes('已保存'));
      await a.page.locator('#nav-reading').click();
      await uploaded(2, '');
      await foreground(b);
      const saved = await visible(b, 2, '');
      assert.deepEqual(saved.completed, [0, 1]);
      await eventually('B should receive the winning race', () => b.page.evaluate(async id => {
        const data = await window.novel.getGameData({ bookId: id });
        return data.progress.recent[0]?.won;
      }, second.id), won => won === true);
    });
    await check('divergent offline edits keep the local draft and expose an explicit conflict on reconnect', async () => {
      await network(a, false);
      await network(b, false);
      await foreground(a);
      // Returning from an intentional game pauses the reading session.
      if (await a.page.locator('#pause').getAttribute('aria-pressed') === 'true') await a.page.locator('#pause').click();
      await type(a, 'SU');
      await savedOffline(a, 'SU');
      await type(b, 'sun');
      await savedOffline(b, 'sun');
      await network(b, true);
      await uploaded(2, 'sun');
      await foreground(a);
      await network(a, true);
      await eventually('A should expose the competing progress', () => a.page.evaluate(async () =>
        (await window.novel.getAccount()).conflictItems.map(item => item.kind)), kinds => kinds.includes('progress'));
      assert.equal(await a.input.inputValue(), 'SU');
      assert.equal(serverProgress().draft, 'sun');
      await a.page.locator('#open-account').click();
      await a.page.locator('#account-conflicts button').first().waitFor({ state: 'visible' });
      assert.ok(await a.page.locator('#account-conflicts button').count() >= 2);
      assert.equal(await a.input.inputValue(), 'SU');
    });
    await check('conflict comparison and remote choice restore the selected text, leaving no pending draft',async()=>{
      const conflicts=a.page.locator('#account-conflicts');
      assert.match(await conflicts.textContent(),/本机 第 3 段，已输入 2 字符.*云端 第 3 段，已输入 3 字符/);
      await conflicts.getByText('使用云端',{exact:true}).click();
      await eventually('conflict cleared',()=>conflicts.locator('button').count(),v=>v===0);
      await a.page.locator('#account-close').click();
      await visible(a,2,'sun');
      assert.equal(serverProgress().draft,'sun');
    });
    await check('a shutdown waits for the final draft and locks further input',async()=>{
      await a.app.evaluate(({net})=>{
        globalThis.continuity.delay=true;
        const fetch=net.fetch;
        net.fetch=async (url,options)=>{
          if(globalThis.continuity.delay)await new Promise(resolve=>setTimeout(resolve,440));
          return fetch(url,options);
        };
      });
      await type(a,'r');
      const closed=a.page.waitForEvent('close',{timeout:10000});
      await a.app.evaluate(({BrowserWindow})=>{BrowserWindow.getAllWindows()[0].close();});
      await a.page.waitForFunction(()=>document.body.inert,null,{timeout:1500});
      await a.page.keyboard.type('zzz');
      await closed;
      assert.equal(serverProgress().draft,'sunr');
    });
    assert.deepEqual(errors, []);
    assert.equal(providerCalls, 0);
    for (const app of apps.slice(1)) assert.equal(await app.evaluate(() => globalThis.continuity.blocked), 0);
    console.log(JSON.stringify({ checks: checks.length, simultaneousDesktops: 2, manualSyncClicks: 0, providerCalls, errors }));
  } finally {
    await Promise.allSettled(apps.map(async app => {
      try { await app.evaluate(({ app }) => app.exit(0)); } finally { await app.close().catch(() => {}); }
    }));
    if (service) await service.close();
    assert.equal(path.dirname(temp), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temp).startsWith('noveltype-continuity-'));
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
