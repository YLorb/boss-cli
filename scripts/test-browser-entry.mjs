import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import vm from 'node:vm';
const { ensurePage } = await import('../dist/common/ensure_page.js');

const origin = 'https://www.zhipin.com.test';
const startUrl = origin + '/web/chat/recommend';
const targetPath = '/web/chat/job/list';
const targetUrl = origin + targetPath;
const navigate = page => ensurePage(page, {
  name: '职位管理页', targetUrl, matches: url => new URL(url).pathname === targetPath,
});

function fixture({ view = 'collapsed', destination = targetUrl } = {}) {
  let href = startUrl;
  const clicks = [];
  const loads = [];
  const item = {
    textContent: view === 'expanded' ? '职位管理' : '▣',
    closest: selector => selector === '.menu-list a' && view !== 'expanded' ? { origin, pathname: targetPath } : null,
    querySelector: () => null,
    checkVisibility: () => true,
    getBoundingClientRect: () => view === 'offscreen'
      ? { left: 700, right: 740, top: 0, bottom: 32 }
      : { left: -10, right: 40, top: 0, bottom: 32 },
    contains: hit => hit === item,
  };
  const hiddenCopy = { ...item, checkVisibility: () => false };
  const context = {
    location: {
      get href() { return href; },
      get origin() { return new URL(href).origin; },
      get pathname() { return new URL(href).pathname; },
    },
    document: {
      visibilityState: 'visible',
      documentElement: { clientWidth: 640, clientHeight: 480 },
      querySelectorAll: selector => {
        assert.equal(selector, '.menu-list .menu-item-content');
        return [hiddenCopy, item];
      },
      elementFromPoint: () => view === 'covered' ? {} : item,
    },
  };
  const run = script => vm.runInNewContext(script, context);
  const page = {
    evaluate: async script => run(script),
    waitForFunction: async script => {
      const result = run(script);
      if (!result) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      return { jsonValue: async () => result, dispose: async () => {} };
    },
    mouse: { click: async (x, y) => { clicks.push([x, y]); if (destination) href = destination; } },
    goto: async url => { loads.push(url); href = url; },
  };
  return { page, clicks, loads };
}

test('sidebar uses the visible portion of the collapsed entry and reconciles the document URL', async () => {
  const { page, clicks, loads } = fixture();
  assert.equal(await navigate(page), 'click');
  assert.equal(await navigate(page), 'current');
  assert.deepEqual(clicks, [[20, 16]]);
  assert.deepEqual(loads, []);
});

test('an expanded sidebar without a route href can be matched by the exact label', async () => {
  const { page, clicks, loads } = fixture({ view: 'expanded' });
  assert.equal(await navigate(page), 'click');
  assert.deepEqual(clicks, [[20, 16]]);
  assert.deepEqual(loads, []);
});

for (const view of ['covered', 'offscreen']) {
  test(`a ${view} sidebar falls back to one URL load without dispatching a click`, async () => {
    const { page, clicks, loads } = fixture({ view });
    assert.equal(await navigate(page), 'goto');
    assert.deepEqual(clicks, []);
    assert.deepEqual(loads, [targetUrl]);
  });
}

test('a click with no route change falls back once', async () => {
  const { page, clicks, loads } = fixture({ destination: '' });
  assert.equal(await navigate(page), 'goto');
  assert.equal(clicks.length, 1);
  assert.deepEqual(loads, [targetUrl]);
});

test('an unexpected route stops before loading the target URL', async () => {
  const { page, clicks, loads } = fixture({ destination: origin + '/web/user/' });
  await assert.rejects(navigate(page), /页面跳转到了其他地址/);
  assert.equal(clicks.length, 1);
  assert.deepEqual(loads, []);
});


test('session waits for the initial page target before enumerating existing tabs', async () => {
  let ready = false;
  let created = 0;
  const page = { isClosed: () => false, url: () => 'https://www.zhipin.com/web/chat/index' };
  const browser = {
    connected: true,
    once() {},
    waitForTarget: async predicate => {
      const target = { type: () => 'page', page: async () => { ready = true; return page; } };
      assert.equal(predicate(target), true);
      return target;
    },
    pages: async () => ready ? [page] : [],
    newPage: async () => { created++; return page; },
  };
  mock.module('../dist/browser/cdp_browser.js', { namedExports: {
    connectBrowser: async () => browser,
    clearSpawnedChromeProcessRef: () => {},
  } });
  mock.module('../dist/common/boss_page_guards.js', { namedExports: {
    installBossBrowserPageGuards: async () => assert.equal(ready, true),
    installBossPageGuards: async () => {},
  } });
  const { ensureBrowserSession, getPageRef } = await import('../dist/browser/browser_session.js');
  await ensureBrowserSession();
  assert.equal(getPageRef(), page);
  assert.equal(created, 0);
});
