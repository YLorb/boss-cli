import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mock, test } from 'node:test';
import vm from 'node:vm';

let activePage;
mock.module('../dist/common/boss_session_page.js', {
  namedExports: { withBossSessionPage: async callback => callback(activePage) },
});
mock.module('../dist/toolset/check.js', {
  namedExports: { withReadOnlyPage: async callback => callback(activePage) },
});
const { runNormalSearch, runSearchControl } = await import('../dist/toolset/normal-search.js');
const { assertFormalCommand } = await import('../dist/cli/formal_arguments.js');

function setup(labels, { withButton = true, withResponse = true, selectedLabel, resetCityOnJob = false, reloadCity } = {}) {
  const events = [];
  const page = new EventEmitter();
  let url = 'https://www.zhipin.com/web/chat/search';
  const main = { url: () => url };
  page.url = main.url;
  page.mainFrame = () => main;
  let currentFrame;
  function reload(route = url) {
    const previous = currentFrame;
    currentFrame = { ...previous, detached: false };
    previous.detached = true;
    url = route;
    page.emit('framenavigated', main);
    page.emit('framedetached', previous);
  }
  let menuOpen = false;
  let job = '当前岗位';
  const model = {
    $options: { name: 'SearchCandidatesIndex' }, loadding$: false, isInitPage$: false,
    params$: { jobId: 'original', cityName: '', city: '', keywords: '原关键词', page: 1 },
    renderList$: [],
  };
  const element = (textContent = '') => ({
    textContent, getClientRects: () => [{}], getAttribute: () => null, matches: () => false,
  });
  class HTMLInputElement {
    value = '原关键词';
    focus() {}
    closest(selector) {
      assert.equal(selector, '.search-container');
      return searchForm;
    }
    getClientRects() { return [{}]; }
    dispatchEvent(event) {
      if (event.type === 'input') events.push(['keyword', this.value]);
    }
  }
  const input = new HTMLInputElement();
  const cityInput = { ...element(), value: '', click() {}, dispatchEvent() {} };
  const city = { ...element('深圳'), click() {
    events.push(['city', '深圳']);
    if (reloadCity === 'redirect') {
      reload('https://www.zhipin.com/web/user/');
      throw Error('Execution context was destroyed');
    }
    Object.assign(model.params$, { cityName: '深圳', city: '101280600' });
    if (reloadCity === 'wrong-job') model.params$.jobId = 'different';
    if (reloadCity === 'after' || reloadCity === 'wrong-job') {
      reload();
      throw Error('Execution context was destroyed');
    }
  }};
  const opener = { ...element(), get textContent() { return job; }, click() { menuOpen = !menuOpen; } };
  const rows = labels.map((label, index) => ({
    ...element(label), classList: { contains: () => false }, querySelector: () => null,
    click() {
      events.push(['job', label]);
      job = selectedLabel ?? label;
      menuOpen = false;
      model.params$.jobId = 'job-' + index;
      if (resetCityOnJob) Object.assign(model.params$, { cityName: '', city: '' });
      input.value = '';
    },
  }));
  const button = { ...element(), closest: () => null, click() {
    events.push(['submit', input.value]);
    if (!withResponse) {
      assert.equal(page.listenerCount('response'), 0);
      return;
    }
    const params = new URLSearchParams({ jobId: model.params$.jobId, page: '1' });
    if (model.params$.city) params.set('city', model.params$.city);
    if (input.value) params.set('keywords', input.value);
    model.params$.keywords = input.value || undefined;
    const request = { frame: () => currentFrame, url: () => 'https://fixture.invalid/wapi/zpitem/web/boss/search/geeks.json?' + params };
    page.emit('request', request);
    page.emit('response', { request: () => request, ok: () => true, json: async () => ({ code: 0, zpData: { geeks: [] } }) });
  }};
  const searchForm = {
    __vue__: model,
    querySelectorAll(selector) {
      assert.equal(selector, '.icon-search');
      return withButton ? [button] : [];
    },
  };
  const document = {
    querySelectorAll(selector) {
      if (selector === '.search-container') return [searchForm];
      if (selector === '.search-input') return [input];
      if (selector === '.empty-tips') return [element()];
      if (selector.endsWith('.search-current-job')) return [opener];
      if (selector.includes('search_select_job')) return menuOpen ? rows : [];
      if (selector.endsWith('.search-result-item')) return [city];
      return [];
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
  };
  const context = vm.createContext({
    document, HTMLInputElement, Event: class { constructor(type) { this.type = type; } },
    getComputedStyle: () => ({ visibility: 'visible' }),
  });
  const frame = {
    page: () => page,
    parentFrame: () => main,
    url: () => 'https://www.zhipin.com/web/frame/search/',
    async evaluate(script) {
      if (this.detached) throw Error('Attempted to use detached Frame');
      return vm.runInContext(script, context);
    },
    waitForFunction: async script => assert.ok(vm.runInContext(script, context), script),
    $$: async () => [{
      click: async () => {},
      evaluate: async fn => vm.runInContext('(' + fn.toString() + ')(cityInput)', context),
    }],
  };
  context.cityInput = cityInput;
  currentFrame = frame;
  page.frames = () => [currentFrame];
  page.waitForSelector = async () => ({ contentFrame: async () => currentFrame });
  page.waitForFunction = async script => {
    const host = {
      contentDocument: { ...document, location: new URL(currentFrame.url()) },
      contentFrame: async () => currentFrame,
    };
    const result = vm.runInNewContext(script, {
      document: { querySelectorAll: () => [host] }, location: new URL(url),
    });
    assert.equal(result, host, '确认必须在当前搜索页的 iframe 中看到目标状态');
    return { asElement: () => host, dispose: async () => {} };
  };
  page.keyboard = { type: async value => {
    cityInput.value += value;
    if (reloadCity === 'before') {
      reload();
      throw Error('Execution context was destroyed');
    }
  } };
  activePage = page;
  return events;
}

test('job selection matches the full title and verifies a display label with city and salary', async () => {
  const selectedLabel = '后训练平台 _ 深圳 20-30K';
  const events = setup(['后训练平台工程师', '后训练平台'], { selectedLabel });
  const result = JSON.parse(await runSearchControl({ action: 'job', value: '后训练平台【北京】' }, true));
  assert.equal(result.job, selectedLabel);
  assert.equal(result.city, '');
  assert.deepEqual(events, [['job', '后训练平台']]);
});

test('ambiguous or unmatched jobs return options and leave the search unsubmitted', async () => {
  for (const [labels, reason] of [
    [['后训练平台工程师', '后训练平台负责人'], 'not-found'],
    [['后训练平台工程师'], 'not-found'],
    [['后训练平台 _ 深圳', '后训练平台 _ 北京'], 'ambiguous'],
    [['其他岗位'], 'not-found'],
  ]) {
    const events = setup(labels);
    const result = JSON.parse(await runNormalSearch('新关键词', true, { job: '后训练平台' }));
    assert.equal(result.status, 'needs-confirmation');
    assert.equal(result.submitted, false);
    assert.equal(result.reason, reason);
    assert.deepEqual(result.options, labels);
    assert.deepEqual(events, []);
    assert.equal(result.candidates, undefined);
  }
});

test('combined search selects the job, sets the city, clears the keyword, then clicks once', async () => {
  const events = setup(['后训练平台工程师']);
  const result = JSON.parse(await runNormalSearch('', true, { city: '深圳市', job: '后训练平台工程师' }));
  assert.deepEqual(events, [['job', '后训练平台工程师'], ['city', '深圳'], ['keyword', ''], ['submit', '']]);
  assert.equal(result.keyword, '');
  assert.equal(result.job, '后训练平台工程师');
  assert.deepEqual(result.candidates, []);
});

test('combined search sets the city just once, after job selection clears it', async () => {
  const events = setup(['后训练平台工程师'], { resetCityOnJob: true });
  const result = JSON.parse(await runNormalSearch('', true, { city: '深圳', job: '后训练平台工程师' }));
  assert.deepEqual(events, [['job', '后训练平台工程师'], ['city', '深圳'], ['keyword', ''], ['submit', '']]);
  assert.equal(result.city, '深圳');
});

test('a city click can reload the workbench and combined search uses the replacement frame', async () => {
  const events = setup(['后训练平台工程师'], { reloadCity: 'after' });
  const result = JSON.parse(await runNormalSearch('SFT', true, { city: '深圳', job: '后训练平台工程师' }));
  assert.equal(result.city, '深圳');
  assert.deepEqual(events, [['job', '后训练平台工程师'], ['city', '深圳'], ['keyword', 'SFT'], ['submit', 'SFT']]);
});

test('search stops if the workbench navigates before the city click or leaves the search page after it', async () => {
  for (const [reloadCity, stage] of [['before', '键入城市'], ['redirect', '点击后确认']]) {
    const events = setup([], { reloadCity });
    await assert.rejects(runSearchControl({ action: 'city', value: '深圳' }, true), new RegExp('顶层页面导航.*阶段=' + stage));
    assert.deepEqual(events, reloadCity === 'before' ? [] : [['city', '深圳']]);
  }
});

test('an updated city with a different job ID does not confirm a reload', async () => {
  const events = setup([], { reloadCity: 'wrong-job' });
  await assert.rejects(runSearchControl({ action: 'city', value: '深圳' }, true), /阶段=点击后确认/);
  assert.deepEqual(events, [['city', '深圳']]);
});

test('split submit allows empty city and keyword and uses a single search click', async () => {
  const events = setup(['后训练平台工程师']);
  await runSearchControl({ action: 'city', value: '' }, true);
  await runSearchControl({ action: 'job', value: '后训练平台工程师' }, true);
  await runSearchControl({ action: 'keyword', value: '' }, true);
  const result = JSON.parse(await runSearchControl({ action: 'submit' }, true));
  assert.deepEqual(events, [['job', '后训练平台工程师'], ['keyword', ''], ['submit', '']]);
  assert.equal(result.submitted, true);
  assert.equal(result.city, '');
  assert.equal(result.candidates, undefined);
});

test('city readback and read-only result check accept the optional 市 suffix', async () => {
  const events = setup(['后训练平台工程师']);
  const city = JSON.parse(await runSearchControl({ action: 'city', value: '深圳市' }, true));
  assert.equal(city.city, '深圳');
  const expected = { job: '当前岗位', keyword: '新关键词', city: '深圳市' };
  await runSearchControl({ action: 'keyword', value: expected.keyword }, true);
  assert.equal(await runSearchControl({ action: 'check', expected }, true), 'false');
  await runSearchControl({ action: 'submit' }, true);
  assert.equal(await runSearchControl({ action: 'check', expected }, true), 'true');
  assert.equal(await runSearchControl({ action: 'check', expected: { ...expected, city: '深' } }, true), 'false');
  assert.deepEqual(events, [['city', '深圳'], ['keyword', '新关键词'], ['submit', '新关键词']]);
});

test('submit returns after the click even when the response has not arrived', async () => {
  const events = setup([], { withResponse: false });
  await runSearchControl({ action: 'keyword', value: '新关键词' }, true);
  const result = JSON.parse(await runSearchControl({ action: 'submit' }, true));
  assert.equal(result.submitted, true);
  assert.equal(result.candidates, undefined);
  assert.equal(await runSearchControl({ action: 'check', expected: { job: '当前岗位', keyword: '新关键词' } }, true), 'false');
  assert.deepEqual(events, [['keyword', '新关键词'], ['submit', '新关键词']]);
});

test('missing search button exposes the failure without submitting', async () => {
  const events = setup(['后训练平台工程师'], { withButton: false });
  await assert.rejects(runSearchControl({ action: 'submit' }, true), /搜索按钮缺失或不唯一/);
  assert.deepEqual(events, []);
});

test('opens AI deep search only after a single unobstructed click and a verified destination', async t => {
  const origin = 'https://www.zhipin.com';
  const searchUrl = `${origin}/web/chat/search`;
  const targetUrl = `${origin}/web/chat/aiform`;
  for (const scenario of [
    { name: 'top document', clicks: [[20, 25]] },
    { name: 'search iframe', inFrame: true, clicks: [[121, 77]] },
    { name: 'duplicate entry', duplicate: true, clicks: [], error: /缺失或不唯一/ },
    { name: 'obstructed entry', blocked: true, clicks: [], error: /被遮挡/ },
    { name: 'wrong source', source: targetUrl, clicks: [], error: /要求当前位于常规搜索页/ },
    { name: 'wrong destination', destination: `${origin}/web/chat/index`, clicks: [[20, 25]], error: /非预期页面/ },
    { name: 'no navigation', destination: searchUrl, clicks: [[20, 25]], error: /未能确认页面切换/ },
  ]) await t.test(scenario.name, async () => {
    let location = new URL(scenario.source ?? searchUrl);
    const clicks = [];
    const inner = { location: new URL(`${origin}/web/frame/search/`) };
    const host = {
      contentDocument: inner, clientLeft: 1, clientTop: 2,
      getBoundingClientRect: () => ({ left: 100, top: 50 }),
    };
    const document = {
      querySelectorAll: selector => selector === 'body *' ? topLabels : [host],
      elementFromPoint: () => scenario.inFrame ? host : scenario.blocked ? null : label,
    };
    const label = {
      textContent: 'AI 深度搜索', children: [], ownerDocument: scenario.inFrame ? inner : document,
      checkVisibility: () => true, closest: selector => selector.startsWith('button') ? label : null,
      contains: node => node === label,
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 20, height: 30 }),
    };
    const topLabels = scenario.inFrame ? [] : scenario.duplicate ? [label, { ...label }] : [label];
    inner.querySelectorAll = () => scenario.inFrame ? [label] : [];
    inner.elementFromPoint = () => label;
    const evaluate = script => vm.runInNewContext(script, { location, document });
    activePage = {
      evaluate, url: () => location.href,
      mouse: { click: (x, y) => { clicks.push([x, y]); location = new URL(scenario.destination ?? targetUrl); } },
      waitForFunction: script => {
        if (!evaluate(script)) throw Error('timeout');
        return { dispose() {} };
      },
    };
    const opening = runSearchControl({ action: 'open-ai-deep-search' }, true);
    if (scenario.error) await assert.rejects(opening, scenario.error);
    else assert.deepEqual(JSON.parse(await opening), {
      action: 'open-ai-deep-search', status: 'opened', clicked: true, fromUrl: searchUrl, url: targetUrl,
    });
    assert.deepEqual(clicks, scenario.clicks);
  });
});

test('formal search allows empty values in split and combined forms', () => {
  for (const args of [
    ['--city', ''], ['--keyword', ''], ['--job', '后训练平台'],
    ['', '--job', '后训练平台'], ['--city', '', '--job', '后训练平台'],
    ['关键词', '--job', '后训练平台'], ['--submit'], ['--open-ai-deep-search'],
    ['--check', '--job', '后训练平台', '--keyword', '', '--city', ''],
  ]) assert.doesNotThrow(() => assertFormalCommand(['search', ...args, '--json']));
  assert.throws(() => assertFormalCommand(['search', '--job', '', '--json']));
  assert.throws(() => assertFormalCommand(['search', '--check', '--submit', '--job', '后训练平台', '--keyword', '', '--json']));
  assert.throws(() => assertFormalCommand(['search', '--open-ai-deep-search', '--submit', '--json']));
});
