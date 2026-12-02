import type { ElementHandle, Frame } from 'puppeteer-core';
import { waitForFrameAttachment } from '../common/resume_frame_locator.js';
import { isSelectionContextLost, watchSelectionNavigation } from '../common/selection_navigation.js';
import { SEARCH_STATE_SCRIPT, searchCityKey } from './search_query.js';
import { jobTitleKey } from './recommend_job.js';

export type SearchFilters = {city?: string; job: string};
type JobSelection =
  | {status: 'selected'; job: string}
  | {status: 'needs-confirmation'; requestedJob: string; reason: 'not-found' | 'ambiguous'; options: string[]};
const visible = "(e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden')";
const jobLabel = "document.querySelector('.search-current-job')?.textContent.trim()";
const cityOptions = '.city-wrap .city-box.searching .search-result-item';
const jobOptions = '.search-job-list-C li[ka="search_select_job"]';
const cityInput = '.city-wrap .search-city-kw input';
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
  return `(() => {
    const s = ${SEARCH_STATE_SCRIPT};
    const n = ${norm};
    const t = ${titleKey};
    return ${filters.city === undefined ? 'true' : `n(s.params.cityName) === n(${JSON.stringify(filters.city)})`} &&
      t(${jobLabel} ?? '') === t(${JSON.stringify(filters.job)}) && ${jobTitleKey(filters.job) === '不限职位' ? '!s.params.jobId' : '!!s.params.jobId'};
  })()`;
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
    return {city:s.params.cityName || '', job:${jobLabel}, keyword:s.keyword, jobId:s.params.jobId, cityCode:s.params.city};
  })()`) as Promise<{city:string;job:string;keyword:string;jobId:string;cityCode:string|number}>;
}
