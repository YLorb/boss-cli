import type { Frame, Page } from 'puppeteer-core';
import { RESUME_PREVIEW_OPEN_GAP_MS, sleepRandom } from '../browser/index.js';
import { withBossSessionPage } from '../common/boss_session_page.js';
import { ensurePage } from '../common/ensure_page.js';
import { withReadOnlyPage } from './check.js';
import { BOSS_CHAT_SEARCH_URL, selectCity, readSearchSettings, selectSearchJob, selectSchoolLevel, searchFiltersMatch, type SearchFilters } from './search_filters.js';
import { SEARCH_STATE_SCRIPT, searchCityKey, submitSearchQuery, searchMatchesEvidenceScript, type SearchQueryEvidence } from './search_query.js';

const SEARCH_FRAME_READY_TIMEOUT_MS = 18_000;

export type NormalSearchCandidate = {
  candidateId: string;
  name: string;
  active: string;
  labels: string[];
  basicInfo: string;
  summary: string;
  tags: string[];
  expectation: string;
  work: string[];
  education: string;
  reason: string;
  contactText: string;
};

export function isBossChatSearchUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (!u.hostname.includes('zhipin.com')) {
      return false;
    }
    const p = u.pathname.replace(/\/+$/, '') || '/';
    return p === '/web/chat/search';
  } catch {
    return false;
  }
}

async function getSearchFrame(page: Page): Promise<Frame> {
  const iframe = await page.waitForSelector('iframe[name="searchFrame"]', {
    timeout: SEARCH_FRAME_READY_TIMEOUT_MS,
  });
  if (!iframe) {
    throw new Error('未找到常规搜索 iframe（iframe[name="searchFrame"]）。');
  }

  const deadline = Date.now() + SEARCH_FRAME_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const frame = await iframe.contentFrame();
    if (frame && frame.url().includes('/web/frame/search')) {
      return frame;
    }
    await sleepRandom(120, 220);
  }

  const iframeSrc = (await page.evaluate(
    `(() => document.querySelector('iframe[name="searchFrame"]')?.getAttribute("src") ?? "")()`,
  )) as string;
  const frameUrls = page.frames().map((f) => f.url()).join(' | ');
  throw new Error(
    `已检测到常规搜索 iframe，但无法获取其页面上下文。iframe src：${iframeSrc || 'unknown'}；frames：${frameUrls || 'empty'}`,
  );
}

async function ensureSearchFrameReady(frame: Frame): Promise<void> {
  await frame.waitForFunction(
    `(() => {
      const input = document.querySelector(".search-input");
      if (!(input instanceof HTMLInputElement)) return false;
      const hasCard = document.querySelectorAll(".geek-info-card").length > 0;
      const empty = document.querySelector(".empty-tips");
      const s=${SEARCH_STATE_SCRIPT};
      return !s.loading && s.initializing===false && (hasCard || !!empty) && JSON.stringify(s.cards)===JSON.stringify(s.rendered);
    })()`,
    { timeout: SEARCH_FRAME_READY_TIMEOUT_MS },
  );
}

async function ensureInNormalSearchPage(page: Page): Promise<Frame> {
  await ensurePage(page, {
    name: '常规搜索页',
    targetUrl: BOSS_CHAT_SEARCH_URL,
    matches: isBossChatSearchUrl,
  });
  const frame = await getSearchFrame(page);
  await ensureSearchFrameReady(frame);
  return frame;
}

export async function assertNormalSearchPageReadyForPreview(page: Page): Promise<Frame> {
  if (!isBossChatSearchUrl(page.url())) {
    throw new Error('当前不在常规搜索页（/web/chat/search），请先通过 boss search 进入。');
  }
  const frame = await getSearchFrame(page);
  await ensureSearchFrameReady(frame);
  return frame;
}

async function clickSearch(frame: Frame, keyword: string, filters?: SearchFilters, submitOnly = false): Promise<void> {
  const kwLiteral = JSON.stringify(keyword);
  await frame.evaluate(`(() => {
      const state = ${SEARCH_STATE_SCRIPT};
      if (state.loading || state.initializing !== false) throw Error('搜索列表仍在加载，不能提交新查询');
      const inputs = [...document.querySelectorAll('.search-input')].filter(el => el.getClientRects().length);
      if (inputs.length !== 1 || !(inputs[0] instanceof HTMLInputElement)) throw Error('关键词输入框缺失或不唯一');
      const input = inputs[0];
      const kw = ${kwLiteral};
      ${submitOnly ? '' : `input.focus();
      input.value = kw;
      input.dispatchEvent(new Event('input', {bubbles:true}));
      input.dispatchEvent(new Event('change', {bubbles:true}));`}
      if (input.value !== kw${filters ? ` || !(${searchFiltersMatch(filters)})` : ''}) throw Error('提交前搜索条件变化');
      const form = input.closest('.search-container');
      if (!form) throw Error('关键词输入框不在搜索表单内');
      const buttons = [...form.querySelectorAll('.icon-search')]
        .filter(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible');
      if (buttons.length !== 1) throw Error('搜索按钮缺失或不唯一：' + buttons.length);
      if (buttons[0].closest(':disabled, [disabled], [aria-disabled="true"]')) throw Error('搜索按钮不可用');
      buttons[0].click();
  })()`);
}

function runKeywordSearch(frame: Frame, keyword: string, filters?: SearchFilters): Promise<SearchQueryEvidence> {
  return submitSearchQuery(frame, keyword, () => clickSearch(frame, keyword, filters), 20_000, filters?.city);
}

const AI_DEEP_SEARCH_PATH = '/web/chat/aiform';
const SEARCH_ROUTE_SCRIPT = `location.origin + location.pathname.replace(/\\/+$/, '')`;

async function openAiDeepSearch(): Promise<string> {
  return withBossSessionPage(async page => {
    const fromUrl = await page.evaluate('location.href') as string;
    const point = await page.evaluate(`(() => {
      if (${SEARCH_ROUTE_SCRIPT} !== ${JSON.stringify(BOSS_CHAT_SEARCH_URL)}) {
        throw Error('打开 AI 深度搜索要求当前位于常规搜索页：' + location.href);
      }
      const frames = document.querySelectorAll('iframe[name="searchFrame"]');
      if (frames.length > 1) throw Error('搜索 iframe 不唯一：' + frames.length);
      const frame = frames[0];
      const documents = [document];
      const inner = frame?.contentDocument;
      if (inner?.location.origin === location.origin && inner.location.pathname.replace(/\\/+$/, '') === '/web/frame/search') {
        documents.push(inner);
      }
      const isLabel = element => (element.textContent ?? '').replace(/\\s+/g, '') === 'AI深度搜索';
      const matches = documents.flatMap(doc => [...doc.querySelectorAll('body *')].filter(element =>
        isLabel(element) && ![...element.children].some(isLabel) &&
        element.checkVisibility({ opacityProperty: true, visibilityProperty: true })));
      if (matches.length !== 1) throw Error('可见的「AI深度搜索」入口缺失或不唯一：' + matches.length);
      const label = matches[0];
      const doc = label.ownerDocument;
      const control = label.closest('button, a, [role="button"], [role="link"]');
      if ((!control && doc.defaultView.getComputedStyle(label).cursor !== 'pointer') ||
          label.closest(':disabled, [disabled], [aria-disabled="true"], [inert]')) {
        throw Error('「AI深度搜索」入口不可点击');
      }
      const rect = label.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      if (!label.contains(doc.elementFromPoint(x, y))) throw Error('「AI深度搜索」入口被遮挡或超出视口');
      if (doc === document) return { x, y };
      const frameRect = frame.getBoundingClientRect();
      const topX = frameRect.left + frame.clientLeft + x;
      const topY = frameRect.top + frame.clientTop + y;
      if (document.elementFromPoint(topX, topY) !== frame) throw Error('常规搜索 iframe 被遮挡或超出视口');
      return { x: topX, y: topY };
    })()`) as { x: number; y: number };
    if (await page.evaluate('location.href') !== fromUrl) throw Error('点击前已离开原搜索页面');
    await page.mouse.click(point.x, point.y);
    try {
      const route = await page.waitForFunction(`${SEARCH_ROUTE_SCRIPT} !== ${JSON.stringify(BOSS_CHAT_SEARCH_URL)}`, { timeout: 10_000 });
      await route.dispose();
    } catch (cause) {
      throw new Error(`点击「AI深度搜索」后未能确认页面切换：${page.url()}`, { cause });
    }
    const url = new URL(await page.evaluate('location.href') as string);
    if (url.origin !== new URL(BOSS_CHAT_SEARCH_URL).origin || url.pathname.replace(/\/+$/, '') !== AI_DEEP_SEARCH_PATH) {
      throw Error(`点击「AI深度搜索」后到了非预期页面：${url.href}，目标=${AI_DEEP_SEARCH_PATH}`);
    }
    return JSON.stringify({ action: 'open-ai-deep-search', status: 'opened', clicked: true, fromUrl, url: url.href });
  }, { ensureMenuList: false });
}

export type SearchControl =
  | { action: 'city' | 'job' | 'keyword'; value: string }
  | { action: 'submit' }
  | { action: 'open-ai-deep-search' }
  | { action: 'check'; expected: SearchFilters & { keyword: string } };

async function checkSearchResults(expected: SearchFilters & { keyword: string }): Promise<string> {
  return withReadOnlyPage(async page => {
    if (!isBossChatSearchUrl(page.url())) return 'false';
    const frames = page.frames().filter(frame => {
      const url = new URL(frame.url() || 'about:blank');
      return url.origin === new URL(BOSS_CHAT_SEARCH_URL).origin && url.pathname.replace(/\/+$/, '') === '/web/frame/search';
    });
    if (frames.length !== 1) throw Error(`搜索 iframe 缺失或不唯一：count=${frames.length}`);
    return JSON.stringify(await frames[0]!.evaluate(`(() => {
      const s = ${SEARCH_STATE_SCRIPT};
      const keyword = ${JSON.stringify(expected.keyword)};
      return !s.loading && s.initializing === false && s.params.page === 1 &&
        s.keyword === keyword && (s.params.keywords ?? '') === keyword &&
        ${searchFiltersMatch(expected)} && ${expected.city ? '!!s.params.city' : 'true'} &&
        s.cards.every(card => card.id && card.lid) &&
        new Set(s.cards.map(card => card.id)).size === s.cards.length &&
        (s.cards.length > 0 || !!document.querySelector('.empty-tips')?.getClientRects().length) &&
        JSON.stringify(s.cards) === JSON.stringify(s.rendered);
    })()`));
  });
}

export async function runSearchControl(control:SearchControl,json=false):Promise<string> {
  if (control.action === 'open-ai-deep-search') return openAiDeepSearch();
  if (control.action === 'check') return checkSearchResults(control.expected);
  return withBossSessionPage(async page=>{
    let frame=await assertNormalSearchPageReadyForPreview(page);
    const before=await readSearchSettings(frame);
    if(control.action==='city' && control.value) frame=await selectCity(frame,control.value);
    if(control.action==='job') {
      const selection=await selectSearchJob(frame,control.value);
      if(selection.status==='needs-confirmation') {
        return JSON.stringify({action:'job',submitted:false,...before,...selection},null,json?undefined:2);
      }
    }
    if(control.action==='keyword') {
      await frame.evaluate(`(() => {
        const inputs=[...document.querySelectorAll('.search-input')].filter(el=>el.getClientRects().length);
        if(inputs.length!==1)throw Error('关键词输入框缺失或不唯一');
        const input=inputs[0];
        input.focus();input.value=${JSON.stringify(control.value)};
        input.dispatchEvent(new Event('input',{bubbles:true}));
      })()`);
    }
    if(control.action==='submit') {
      if(typeof before.keyword!=='string'||!before.job)throw Error('提交前须确认岗位与关键词输入框');
      await clickSearch(frame,before.keyword,{job:before.job,city:before.city},true);
      return JSON.stringify({action:'submit',submitted:true,...before},null,json?undefined:2);
    }
    const settings=await readSearchSettings(frame);
    if(control.action==='city'&&control.value&&searchCityKey(settings.city)!==searchCityKey(control.value) ||
       control.action==='keyword'&&(settings.keyword!==control.value||settings.city!==before.city||settings.job!==before.job)) throw Error('独立设置后的搜索条件核验失败');
    const result={action:control.action,submitted:false,...settings};
    return json?JSON.stringify(result):JSON.stringify(result,null,2);
  });
}

async function readNormalSearchKeyword(frame: Frame): Promise<string> {
  return (await frame.evaluate(
    `(() => document.querySelector(".search-input")?.value?.trim() ?? "")()`,
  )) as string;
}

async function readCurrentSearchJob(frame: Frame): Promise<string> {
  return (await frame.evaluate(
    `(() => (document.querySelector(".search-current-job")?.textContent ?? "").replace(/\\s+/g, " ").trim())()`,
  )) as string;
}

export async function readNormalSearchSelectedJobLabel(frame: Frame): Promise<string> {
  const label = await readCurrentSearchJob(frame);
  return label || '默认';
}

export async function openNormalSearchResumePreview(frame: Frame, target: string, candidateId?: string): Promise<boolean> {
  const targetLiteral = JSON.stringify(target.trim());
  const opened = (await frame.evaluate(`(() => {
    const raw = ${targetLiteral};
    const norm = (v) => (v ?? "").replace(/\\s+/g, " ").trim();
    const cards = Array.from(document.querySelectorAll(".geek-info-card"));
    const matches = cards.filter(item => norm(item.querySelector(".name-label")?.textContent) === raw && (!${JSON.stringify(candidateId)} || item.__vue__?.$props?.geek?.geekCard?.encryptGeekId === ${JSON.stringify(candidateId)}));
    if (matches.length !== 1) throw new Error('候选人姓名须唯一精确匹配：' + raw + '；candidateId=' + ${JSON.stringify(candidateId)} + '；matches=' + matches.length);
    const targetCard = matches[0];
    const geek = targetCard.__vue__?.$props?.geek?.geekCard;
    if (!geek?.encryptGeekId || norm(geek.name) !== raw) throw new Error("候选人卡片姓名或ID缺失/不符");

    function tryOpen(el) {
      if (!(el instanceof HTMLElement)) return false;
      const st = window.getComputedStyle(el);
      if (st.pointerEvents === "none" || Number(st.opacity) < 0.3) return false;
      el.scrollIntoView({ block: "center", inline: "nearest" });
      el.click();
      return true;
    }

    return tryOpen(targetCard.querySelector(".name-label"));
  })()`)) as boolean;
  if (opened) {
    await sleepRandom(RESUME_PREVIEW_OPEN_GAP_MS.min, RESUME_PREVIEW_OPEN_GAP_MS.max);
  }
  return opened;
}

export async function readNormalSearchCandidates(frame: Frame): Promise<NormalSearchCandidate[]> {
  return (await frame.evaluate(`(() => {
    const norm = (v) => (v ?? "").replace(/\\s+/g, " ").trim();
    const unique = (items) => Array.from(new Set(items.map(norm).filter(Boolean)));
    return Array.from(document.querySelectorAll(".geek-info-card")).map((card) => {
      const labels = unique(Array.from(card.querySelectorAll(".card-label")).map((el) => el.textContent));
      const tags = unique(
        Array.from(card.querySelectorAll(".info-tags:not(.info-tags-measure) .info-tags-item"))
          .map((el) => el.textContent),
      );
      const work = Array.from(card.querySelectorAll(".work-exp-box .work-exp-item"))
        .map((el) => norm(el.textContent))
        .filter(Boolean);
      return {
        candidateId: typeof card.__vue__?.$props?.geek?.geekCard?.encryptGeekId === 'string' ? card.__vue__.$props.geek.geekCard.encryptGeekId : '',
        name: norm(card.querySelector(".name-label")?.textContent),
        active: norm(card.querySelector(".active-desc-text")?.textContent),
        labels,
        basicInfo: norm(card.querySelector(".info-labels")?.textContent),
        summary: norm(card.querySelector(".info-detail")?.textContent),
        tags,
        expectation: norm(card.querySelector(".expect-exp-box")?.textContent),
        work,
        education: norm(card.querySelector(".edu-exp-box")?.textContent),
        reason: norm(card.querySelector(".recommend-reason")?.textContent),
        contactText: norm(card.querySelector(".btn-getcontact")?.textContent),
      };
    }).filter((item) => item.name);
  })()`)) as NormalSearchCandidate[];
}

function renderNormalSearchCandidates(
  candidates: NormalSearchCandidate[],
  meta: { keyword: string; job: string },
): string {
  const titleKeyword = meta.keyword ? `关键词：${meta.keyword}` : '关键词：默认/热门词';
  const lines = [
    `常规搜索结果（${titleKeyword}${meta.job ? `；当前岗位：${meta.job}` : ''}）`,
    `共 ${candidates.length} 人`,
  ];
  if (candidates.length === 0) {
    return lines.join('\n');
  }

  lines.push('');
  candidates.forEach((item, idx) => {
    const labelText = item.labels.length > 0 ? `｜标签:${item.labels.join('/')}` : '';
    const activeText = item.active ? `｜${item.active}` : '';
    lines.push(`${idx + 1}. ${item.name}${activeText}${item.basicInfo ? `｜${item.basicInfo}` : ''}${labelText}`);
    if (item.summary) {
      lines.push(`   摘要: ${item.summary}`);
    }
    if (item.tags.length > 0) {
      lines.push(`   亮点: ${item.tags.join(' / ')}`);
    }
    if (item.expectation) {
      lines.push(`   ${item.expectation}`);
    }
    if (item.work.length > 0) {
      lines.push(`   经历: ${item.work.join('；')}`);
    }
    if (item.education) {
      lines.push(`   ${item.education}`);
    }
    if (item.reason) {
      lines.push(`   ${item.reason}`);
    }
  });
  return lines.join('\n');
}

export async function runNormalSearch(keyword?: string, json = false, filters?: SearchFilters): Promise<string> {
  const kw = (keyword ?? '').trim();
  if (kw.length > 20) {
    throw new Error('常规搜索关键词最多 20 个字符。');
  }
  try {
    return await withBossSessionPage(async (page) => {
      let frame = filters ? await assertNormalSearchPageReadyForPreview(page) : await ensureInNormalSearchPage(page);
      if (filters) {
        const selection = await selectSearchJob(frame, filters.job);
        if (selection.status === 'needs-confirmation') {
          const settings = await readSearchSettings(frame);
          return JSON.stringify({action:'job',submitted:false,...settings,...selection},null,json?undefined:2);
        }
        if (filters.city) frame = await selectCity(frame, filters.city);
        if (filters.schoolLevel?.length) await selectSchoolLevel(frame, filters.schoolLevel);
        filters = {city:filters.city || undefined,job:selection.job, ...(filters.schoolLevel?.length ? {schoolLevel:filters.schoolLevel} : {})};
      }
      let evidence:SearchQueryEvidence|undefined;
      if (kw || filters) {
        evidence=await runKeywordSearch(frame, kw, filters);
      }

      const [currentKeyword, currentJob, candidates, settings] = await Promise.all([
        readNormalSearchKeyword(frame),
        readCurrentSearchJob(frame),
        readNormalSearchCandidates(frame),
        readSearchSettings(frame),
      ]);
      if(evidence && !(await frame.evaluate(searchMatchesEvidenceScript(evidence))))throw Error('读取结果期间搜索条件或列表已变化，停止');
      if(evidence && JSON.stringify(candidates.map(x=>x.candidateId))!==JSON.stringify(evidence.cards.map(x=>x.id)))throw Error('输出候选人与本次搜索响应不一致');
      if (filters && !await frame.evaluate(searchFiltersMatch(filters))) throw Error('读取结果期间城市或岗位变化');
      if (json) return JSON.stringify({ keyword: currentKeyword || kw, job: currentJob, city: settings.city, jobId: settings.jobId, cityCode: settings.cityCode, schoolLevel: settings.schoolLevel, schoolLevelLabels: settings.schoolLevelLabels, candidates });
      return renderNormalSearchCandidates(candidates, {
        keyword: currentKeyword || kw,
        job: currentJob,
      });
    }, { ensureMenuList: filters !== undefined });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(`读取常规搜索列表失败：${message}`);
  }
}
