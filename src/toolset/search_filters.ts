import type { ElementHandle, Frame } from 'puppeteer-core';
import { waitForFrameAttachment } from '../common/resume_frame_locator.js';
import { isSelectionContextLost, watchSelectionNavigation } from '../common/selection_navigation.js';
import { SEARCH_STATE_SCRIPT, searchCityKey } from './search_query.js';
import { jobTitleKey } from './recommend_job.js';

export type SearchFilters = {city?: string; job: string; schoolLevel?: string[]};
type JobSelection =
  | {status: 'selected'; job: string}
  | {status: 'needs-confirmation'; requestedJob: string; reason: 'not-found' | 'ambiguous'; options: string[]};
const visible = "(e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden')";
const jobLabel = "document.querySelector('.search-current-job')?.textContent.trim()";
const cityOptions = '.city-wrap .city-box.searching .search-result-item';
const jobOptions = '.search-job-list-C li[ka="search_select_job"]';
const cityInput = '.city-wrap .search-city-kw input';
// 院校要求：选项与取值的唯一真源是页面组件 DegreeCommon 的 $data.schoolLevelList，
// 不在此处硬编码 1101/1102 之类的码值，避免平台改版后静默错配。
export const SCHOOL_CODES_JS = `(() => {
  const root = document.querySelector('.degree-condition-ui');
  const list = root && root.__vue__ && root.__vue__.$data ? root.__vue__.$data.schoolLevelList : null;
  if (!Array.isArray(list) || !list.length) throw Error('院校要求选项表缺失，无法解析院校筛选值');
  return list.map(x => ({value: Number(x.value), label: String(x.label), checked: !!x.checked}));
})()`;
const SCHOOL_CODES_SAFE_JS = `(() => { try { return ${SCHOOL_CODES_JS}; } catch (e) { return []; } })()`;
// 平台对 schoolLevel 的序列化不统一：未选时是 [-1]，单选时退化为数字 1103，多选可能是 "1103,1104"。
// 一律归一化成数字数组再比较，避免 typeof 假设。
export const SCHOOL_CODES_NORMALIZE_JS = `((value) => {
  if (value === null || value === undefined || value === '') return [];
  if (Array.isArray(value)) return value.map(Number).filter(n => Number.isFinite(n));
  if (typeof value === 'number') return Number.isFinite(value) ? [value] : [];
  return String(value).split(/[,，\\s]+/).map(s => Number(s)).filter(n => Number.isFinite(n));
})`;
export const SCHOOL_LEVEL_LABELS = ['不限', '统招本科', '双一流院校', '211院校', '985院校', '留学生', 'QS 100', 'QS 500'];
export const BOSS_CHAT_SEARCH_URL = 'https://www.zhipin.com/web/chat/search';
const CITY_CONFIRM_TIMEOUT_MS = 8_000;
// Tolerate whitespace and the optional 市 suffix; a stricter predicate silently matches nothing and times out.
const norm = `(${searchCityKey.toString()})`;
const titleKey = `(${jobTitleKey.toString()})`;

type CityNavigation = ReturnType<typeof watchSelectionNavigation>;

async function pickCityOption(frame: Frame, label: string, before: Awaited<ReturnType<typeof readSearchSettings>>, navigation: CityNavigation) {
  const matches = `[...document.querySelectorAll(${JSON.stringify(cityOptions)})].filter(${visible})
    .filter(el => { const n = ${norm}; return n(el.textContent) === n(${JSON.stringify(label)}); })`;
  navigation.stage('等待城市选项');
  await frame.waitForFunction(`${matches}.length > 0`, {timeout:8000});
  navigation.beginConfirmation();
  try {
    await frame.evaluate(`(() => {
      const s = ${SEARCH_STATE_SCRIPT};
      const n = ${norm};
      if (s.params.jobId !== ${JSON.stringify(before.jobId)} || (${jobLabel} ?? '') !== ${JSON.stringify(before.job)} ||
          n(s.params.cityName) !== ${JSON.stringify(searchCityKey(before.city))}) throw Error('选城点击前的岗位或城市已变化');
      const matches = ${matches};
      if (matches.length !== 1) throw Error('筛选选项未唯一匹配：' + ${JSON.stringify(label)} + ' count=' + matches.length);
      matches[0].click();
    })()`);
  } catch (error) {
    if (!isSelectionContextLost(error)) throw error;
  }
  navigation.verify();
}

async function firstVisible(frame: Frame, selector: string) {
  for (const h of await frame.$$(selector)) {
    if (await h.evaluate((el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')) return h;
  }
  return null;
}

// Typing alone only fills the box and never produces a selectable result: the box must be opened and typed
// into with real key events, otherwise the option list never renders and the wait times out.
async function fillCityInput(frame: Frame, city: string, navigation: CityNavigation) {
  navigation.stage('查找城市输入框');
  let input = await firstVisible(frame, cityInput);
  if (!input) {
    navigation.stage('打开城市面板');
    const opener = await firstVisible(frame, '.city-wrap .city-label') || await firstVisible(frame, '.city-wrap');
    if (!opener) throw Error('城市筛选入口缺失');
    await opener.click();
    await new Promise(r => setTimeout(r, 400));
    input = await firstVisible(frame, cityInput);
    if (!input) throw Error('城市搜索输入框缺失');
  }
  navigation.stage('聚焦并清空城市输入框');
  await input.click();
  await input.evaluate((el: Element) => {
    const i = el as HTMLInputElement;
    i.value = '';
    i.dispatchEvent(new Event('input',{bubbles:true}));
  });
  navigation.stage('键入城市');
  for (const character of city) {
    navigation.verify();
    await frame.page().keyboard.type(character, {delay:60});
  }
}

export async function selectCity(frame: Frame, city: string): Promise<Frame> {
  const before = await readSearchSettings(frame);
  if (searchCityKey(before.city) === searchCityKey(city)) return frame;
  if (!before.job) throw Error('选城前无法确认当前搜索岗位');

  const page = frame.page();
  const navigation = watchSelectionNavigation(frame, BOSS_CHAT_SEARCH_URL, `常规搜索选城（目标=${city}）`, '搜索');
  try {
    await fillCityInput(frame, city, navigation);
    await pickCityOption(frame, city, before, navigation);
    const confirmed = `(() => {
      if (![...document.querySelectorAll('.search-container')].some(el => el.__vue__?.$options?.name === 'SearchCandidatesIndex')) return false;
      const s = ${SEARCH_STATE_SCRIPT}, cityKey = ${norm};
      return !s.loading && s.initializing === false && !!s.params.city &&
        cityKey(s.params.cityName) === ${JSON.stringify(searchCityKey(city))} &&
        s.params.jobId === ${JSON.stringify(before.jobId)} && ${jobLabel} === ${JSON.stringify(before.job)} &&
        JSON.stringify(s.cards) === JSON.stringify(s.rendered);
    })()`;
    const deadline = Date.now() + CITY_CONFIRM_TIMEOUT_MS;
    const handle = await page.waitForFunction(`(() => {
      if (location.origin + location.pathname.replace(/\\/+$/, '') !== ${JSON.stringify(BOSS_CHAT_SEARCH_URL)}) return false;
      const frames = document.querySelectorAll('iframe[name="searchFrame"]');
      if (frames.length > 1) throw Error('搜索 iframe 不唯一');
      const host = frames[0], doc = host?.contentDocument;
      if (!doc || doc.location.origin !== location.origin || doc.location.pathname.replace(/\\/+$/, '') !== '/web/frame/search') return false;
      return ((document) => ${confirmed})(doc) ? host : false;
    })()`, {timeout: CITY_CONFIRM_TIMEOUT_MS});
    try {
      navigation.verify();
      const host = handle.asElement() as ElementHandle<HTMLIFrameElement> | null;
      if (!host) throw Error('选城确认缺少搜索 iframe');
      const confirmedFrame = await waitForFrameAttachment(host, deadline);
      if (!confirmedFrame || confirmedFrame.detached || confirmedFrame.parentFrame() !== page.mainFrame() ||
          !await confirmedFrame.evaluate(confirmed)) throw Error('复核时城市或岗位未确认');
      navigation.verify();
      return confirmedFrame;
    } finally {
      await handle.dispose();
    }
  } catch (error) {
    return navigation.fail(error);
  } finally {
    navigation.dispose();
  }
}

export function searchFiltersMatch(filters: SearchFilters): string {
  const school = filters.schoolLevel === undefined ? 'true' : `(() => {
    const table = ${SCHOOL_CODES_JS};
    const toCodes = ${SCHOOL_CODES_NORMALIZE_JS};
    const want = ${JSON.stringify(filters.schoolLevel)}.map(label => {
      if (label === '不限') return -1; // 复位项不在选项表里，固定 -1
      const hit = table.find(t => t.label === label);
      if (!hit) throw Error('院校选项不存在：' + label + '；可选：' + table.map(t => t.label).join('/'));
      return hit.value;
    }).sort((a, b) => a - b);
    const cur = toCodes(s.params.schoolLevel).sort((a, b) => a - b);
    return JSON.stringify(cur) === JSON.stringify(want);
  })()`;
  return `(() => {
    const s = ${SEARCH_STATE_SCRIPT};
    const n = ${norm};
    const t = ${titleKey};
    return ${filters.city === undefined ? 'true' : `n(s.params.cityName) === n(${JSON.stringify(filters.city)})`} &&
      t(${jobLabel} ?? '') === t(${JSON.stringify(filters.job)}) && ${jobTitleKey(filters.job) === '不限职位' ? '!s.params.jobId' : '!!s.params.jobId'} && ${school};
  })()`;
}

/**
 * 设置「院校要求」多选。取值由页面组件实时解析，不硬编码码值。
 * 点击前校验面板可见与选项唯一，点击后回读 params.schoolLevel 与渲染列表一致性。
 */
export async function selectSchoolLevel(frame: Frame, labels: string[]): Promise<number[]> {
  const requested = [...new Set(labels.map(label => label.trim()).filter(Boolean))];
  if (!requested.length) throw Error('院校筛选不能为空；如需清空请传「不限」');
  const before = await readSearchSettings(frame);
  if (!before.job) throw Error('设置院校筛选前无法确认当前搜索岗位');

  await frame.waitForFunction(`!(${SEARCH_STATE_SCRIPT}).loading`, {timeout: 8_000});

  const plan = (await frame.evaluate(`(() => {
    const table = ${SCHOOL_CODES_JS};
    const requested = ${JSON.stringify(requested)};
    const want = requested.map(label => {
      if (label === '不限') return {value: -1, label: '不限'};
      const hit = table.find(t => t.label === label);
      if (!hit) throw Error('院校选项不存在：' + label + '；可选：' + table.map(t => t.label).join('/'));
      return {value: hit.value, label: hit.label};
    });
    const schoolUi = document.querySelector('.school-ui');
    if (!schoolUi) throw Error('院校要求面板缺失');
    if (!schoolUi.getClientRects().length) throw Error('院校要求面板不可见，需先展开筛选面板');
    const current = ${SCHOOL_CODES_NORMALIZE_JS}((${SEARCH_STATE_SCRIPT}).params.schoolLevel);
    return {want, current, table};
  })()`)) as {want: {value: number; label: string}[]; current: number[]; table: {value: number; label: string; checked: boolean}[]};

  const wantCodes = plan.want.map(item => item.value).sort((a, b) => a - b);
  const sameSet = (left: number[], right: number[]) =>
    JSON.stringify([...left].sort((a, b) => a - b)) === JSON.stringify([...right].sort((a, b) => a - b));

  if (!sameSet(wantCodes, plan.current)) {
    if (wantCodes.length === 1 && wantCodes[0] === -1) {
      // 「不限」是复位项，与其余选项互斥。
      await frame.evaluate(`(() => {
        const norm = ${norm};
        const schoolUi = document.querySelector('.school-ui');
        if (!schoolUi) throw Error('院校要求面板缺失');
        const reset = [...schoolUi.children].find(el => el.tagName === 'SPAN' && norm(el.textContent) === '不限');
        if (!reset) throw Error('院校「不限」按钮缺失');
        if (!reset.getClientRects().length) throw Error('院校「不限」按钮不可见');
        reset.click();
      })()`);
      await frame.waitForFunction(`(() => {
        const s = ${SEARCH_STATE_SCRIPT};
        const cur = ${SCHOOL_CODES_NORMALIZE_JS}(s.params.schoolLevel);
        return !s.loading && JSON.stringify(cur) === '[-1]';
      })()`, {timeout: 10_000});
    } else {
      // 多选是累加语义：按目标集合对账，多退少补，而不是只加不减。
      const ops = [
        ...plan.table.filter(item => item.checked && !wantCodes.includes(item.value)).map(item => ({value: item.value, label: item.label, want: false})),
        ...plan.want.filter(item => !plan.current.includes(item.value)).map(item => ({value: item.value, label: item.label, want: true})),
      ];
      for (const op of ops) {
        await frame.evaluate(`(() => {
          const norm = ${norm};
          const label = ${JSON.stringify(op.label)};
          const want = ${op.want};
          const table = ${SCHOOL_CODES_JS};
          const row = [...document.querySelectorAll('.school-ui .school-item')].filter(el => norm(el.textContent) === norm(label));
          if (row.length !== 1) throw Error('院校选项行不唯一或缺失：' + label + ' count=' + row.length);
          const item = table.find(t => t.label === label);
          if (!item) throw Error('院校选项表缺少该项：' + label);
          if (item.checked === want) return;
          const box = row[0].querySelector('label.checkbox');
          if (!box) throw Error('院校选项勾选框缺失：' + label);
          if (!box.getClientRects().length) throw Error('院校选项不可见：' + label);
          box.click();
        })()`);
        await frame.waitForFunction(`(() => {
          const s = ${SEARCH_STATE_SCRIPT};
          const cur = ${SCHOOL_CODES_NORMALIZE_JS}(s.params.schoolLevel);
          return !s.loading && cur.includes(${op.value}) === ${op.want};
        })()`, {timeout: 10_000});
      }
    }
  }

  await frame.waitForFunction(`(() => {
    const s = ${SEARCH_STATE_SCRIPT};
    const want = ${JSON.stringify(wantCodes)};
    const cur = ${SCHOOL_CODES_NORMALIZE_JS}(s.params.schoolLevel).sort((a, b) => a - b);
    return !s.loading && JSON.stringify(cur) === JSON.stringify(want) &&
      JSON.stringify(s.cards) === JSON.stringify(s.rendered);
  })()`, {timeout: 15_000});

  const after = await readSearchSettings(frame);
  if (after.job !== before.job || after.jobId !== before.jobId) {
    throw Error('设置院校筛选后搜索岗位发生变化，停止');
  }
  return wantCodes;
}

export async function selectSearchJob(frame: Frame, job: string): Promise<JobSelection> {
  // Inspect the menu even when the displayed title already matches: duplicate titles cannot identify a job.
  await frame.evaluate(`(() => {
    const controls = [...document.querySelectorAll('.search-job-list-C .search-current-job')].filter(${visible});
    if (controls.length !== 1) throw Error('搜索岗位菜单缺失或不唯一');
    if (![...document.querySelectorAll('${jobOptions}')].some(${visible})) controls[0].click();
  })()`);
  const visibleOptions = `[...document.querySelectorAll(${JSON.stringify(jobOptions)})].filter(${visible})`;
  await frame.waitForFunction(`${visibleOptions}.length > 0`, {timeout:8000});
  const selection = await frame.evaluate(`(() => {
    const requestedJob = ${JSON.stringify(job)};
    const normalize = ${titleKey};
    const key = normalize(requestedJob);
    const rows = ${visibleOptions}.map(element => ({
      element, label: (element.querySelector('.job-name') || element).textContent.trim()
    }));
    if (!rows.length) throw Error('搜索岗位选项在匹配前已消失');
    const matches = rows.filter(row => normalize(row.label) === key);
    if (matches.length !== 1) {
      return {
        status:'needs-confirmation', requestedJob,
        reason:matches.length ? 'ambiguous' : 'not-found',
        options:(matches.length ? matches : rows).map(row => row.label)
      };
    }
    const {element, label} = matches[0];
    if (element.classList.contains('active')) {
      const controls = [...document.querySelectorAll('.search-job-list-C .search-current-job')].filter(${visible});
      if (controls.length !== 1) throw Error('搜索岗位菜单缺失或不唯一');
      controls[0].click();
    } else {
      element.click();
    }
    return {status:'selected', job:label};
  })()`) as JobSelection;
  if (selection.status === 'needs-confirmation') return selection;
  await frame.waitForFunction(`(() => {
    const s = ${SEARCH_STATE_SCRIPT};
    const t = ${titleKey};
    return t(${jobLabel} ?? '') === t(${JSON.stringify(selection.job)}) && !s.loading && !${visibleOptions}.length;
  })()`,{timeout:8000});
  if (!await frame.evaluate(searchFiltersMatch({job:selection.job}))) {
    throw Error('选岗后的岗位核验失败，未提交搜索');
  }
  return selection;
}

export async function readSearchSettings(frame: Frame) {
  return frame.evaluate(`(() => {
    const s = ${SEARCH_STATE_SCRIPT};
    const table = ${SCHOOL_CODES_SAFE_JS};
    const codes = ${SCHOOL_CODES_NORMALIZE_JS}(s.params.schoolLevel);
    const label = code => code === -1 ? '不限' : ((table.find(t => t.value === code) || {}).label || String(code));
    return {city:s.params.cityName || '', job:${jobLabel}, keyword:s.keyword, jobId:s.params.jobId, cityCode:s.params.city,
      schoolLevel:codes, schoolLevelLabels:codes.map(label),
      degree:(s.params.degree || []).map(Number), experience:(s.params.experience || []).map(Number)};
  })()`) as Promise<{city:string;job:string;keyword:string;jobId:string;cityCode:string|number;
    schoolLevel:number[];schoolLevelLabels:string[];degree:number[];experience:number[]}>;
}
