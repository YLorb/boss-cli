/**
 * 互动页（/web/chat/interaction）：BOSS 招聘者侧「互动」列表的读取与简历打开。
 * 内容渲染在 iframe /web/frame/recommend/interaction（推荐系同源应用），
 * 卡片结构与推荐页一致（.candidate-card-wrap > .card-inner[data-geek]）。
 * 选择器依据 2026-12-03 interaction --inspect 实测。
 */
import type { Frame, Page } from 'puppeteer-core';
import { sleepRandom } from '../browser/index.js';
import { withBossSessionPage } from '../common/boss_session_page.js';
import { ensurePage } from '../common/ensure_page.js';
import { resumeOcrRequest } from '../common/resume_ocr.js';
import {
  closeBossPaywallPopupIfPresent,
  describeBossPaywallPopupIfPresent,
  waitForCResumeIframeOrPaywall,
} from '../common/boss_paywall_popup.js';
import {
  captureCResumeIframeToFile,
  safeResumeScreenshotFileBase,
  waitForVisibleCResumeIframeReady,
} from '../common/c_resume_capture.js';
import { ensureAppDataLayout, RESUME_SCREENSHOTS_DIR } from '../config.js';
import { join } from 'node:path';

export const BOSS_CHAT_INTERACTION_URL = 'https://www.zhipin.com/web/chat/interaction';
const INTERACTION_FRAME_PATH = '/web/frame/recommend/interaction';

const INTERACTION_SETTLE_MS = { min: 2_400, max: 4_200 } as const;
const TAB_SETTLE_MS = { min: 1_200, max: 2_000 } as const;
const RESUME_OPEN_GAP_MS = { min: 600, max: 1_400 } as const;

export function isBossChatInteractionUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (!u.hostname.includes('zhipin.com')) {
      return false;
    }
    const p = u.pathname.replace(/\/+$/, '') || '/';
    return p === '/web/chat/interaction';
  } catch {
    return false;
  }
}

async function ensureInteractionPage(page: Page): Promise<'current' | 'click' | 'goto'> {
  const via = await ensurePage(page, {
    name: '互动页',
    targetUrl: BOSS_CHAT_INTERACTION_URL,
    matches: isBossChatInteractionUrl,
  });
  if (via !== 'current') await sleepRandom(INTERACTION_SETTLE_MS.min, INTERACTION_SETTLE_MS.max);
  return via;
}

/** 互动内容 iframe：主文档下唯一一个 /web/frame/recommend/interaction。 */
async function waitForInteractionFrame(page: Page, timeoutMs = 20_000): Promise<Frame> {
  const deadline = Date.now() + timeoutMs;
  let lastSeen = 0;
  while (Date.now() < deadline) {
    const frames = page.frames().filter((f) => {
      try {
        const u = new URL(f.url() || 'about:blank');
        return u.hostname === 'www.zhipin.com' && u.pathname.startsWith(INTERACTION_FRAME_PATH);
      } catch {
        return false;
      }
    });
    lastSeen = frames.length;
    if (frames.length === 1 && !frames[0]!.detached && frames[0]!.parentFrame() === page.mainFrame()) {
      return frames[0]!;
    }
    await sleepRandom(220, 460);
  }
  throw new Error(`互动内容 iframe 缺失或不唯一：path=${INTERACTION_FRAME_PATH} count=${lastSeen}`);
}

type InteractionTab = { title: string; selected: boolean };
type InteractionCard = {
  geekId: string;
  name: string;
  salary: string;
  baseInfo: string;
  expect: string;
  current: string;
  education: string[];
};

async function readInteractionTabs(frame: Frame): Promise<{ tabs: InteractionTab[]; jobFilter: string; curr: string }> {
  return (await frame.evaluate(
    `(() => {
      const norm = (v) => (v ?? "").replace(/\\s+/g, " ").trim();
      const items = Array.from(document.querySelectorAll(".tab-list .tab-item"));
      const tabs = items.map((el) => ({
        title: norm(el.getAttribute("title")) || norm(el.textContent),
        selected: el.classList.contains("curr"),
      })).filter((t) => t.title);
      const curr = tabs.find((t) => t.selected)?.title ?? "";
      const jobFilter = norm(document.querySelector(".job-selecter-wrap .ui-dropmenu-label")?.textContent);
      return { tabs, jobFilter, curr };
    })()`,
  )) as { tabs: InteractionTab[]; jobFilter: string; curr: string };
}

async function selectInteractionTab(page: Page, frame: Frame, title: string): Promise<void> {
  const changed = (await frame.evaluate(
    `(() => {
      const title = ${JSON.stringify(title)};
      const items = Array.from(document.querySelectorAll(".tab-list .tab-item"));
      const target = items.find((el) => (el.getAttribute("title") || "").trim() === title);
      if (!target) {
        throw new Error("未找到互动子页签：" + title + "；现有：" + items.map((el) => el.getAttribute("title")).join(","));
      }
      if (target.classList.contains("curr")) return false;
      if (!(target instanceof HTMLElement)) throw new Error("互动页签不是可点击元素");
      target.click();
      return true;
    })()`,
  )) as boolean;
  if (!changed) return;
  await sleepRandom(TAB_SETTLE_MS.min, TAB_SETTLE_MS.max);
  const label = JSON.stringify(title);
  await page.waitForFunction(
    `(() => {
      const frames = Array.from(document.querySelectorAll("iframe"));
      for (const host of frames) {
        const doc = host.contentDocument;
        if (!doc) continue;
        const items = Array.from(doc.querySelectorAll(".tab-list .tab-item"));
        const target = items.find((el) => (el.getAttribute("title") || "").trim() === ${label});
        if (target && target.classList.contains("curr")) return true;
      }
      return false;
    })()`,
    { timeout: 10_000 },
  );
  await sleepRandom(TAB_SETTLE_MS.min, TAB_SETTLE_MS.max);
}

function readCardsScript(): string {
  return `(() => {
    const norm = (v) => (v ?? "").replace(/\\s+/g, " ").trim();
    const cards = Array.from(document.querySelectorAll(".candidate-card-wrap"));
    return cards.map((card) => {
      const inner = card.querySelector(".card-inner") || card;
      const geekId = inner.getAttribute("data-geekid") || inner.getAttribute("data-geek") || "";
      const name = norm(card.querySelector(".name-wrap .name")?.textContent) || norm(card.querySelector(".name")?.textContent);
      const salary = norm(card.querySelector(".salary-wrap span")?.textContent);
      const baseInfo = norm(card.querySelector(".base-info")?.textContent);
      const expect = norm(card.querySelector(".expect-wrap .content")?.textContent);
      const current = norm(card.querySelector(".lately-work .content")?.textContent);
      const education = Array.from(card.querySelectorAll(".edu-exps .timeline-item .content"))
        .map((el) => norm(el.textContent)).filter(Boolean);
      return { geekId, name, salary, baseInfo, expect, current, education };
    }).filter((x) => x.name && x.geekId);
  })()`;
}

/** 滚动互动列表收集全部卡片（懒加载）。超轮数上限时返回已收集部分（complete=false）。 */
async function readAllInteractionCards(page: Page, frame: Frame, maxRounds = 80): Promise<{ cards: InteractionCard[]; complete: boolean }> {
  const found = new Map<string, InteractionCard>();
  let idle = 0;
  for (let round = 0; round < maxRounds; round++) {
    const items = (await frame.evaluate(readCardsScript())) as InteractionCard[];
    const before = found.size;
    for (const item of items) {
      const previous = found.get(item.geekId);
      if (previous && previous.name !== item.name) {
        throw new Error(`互动列表候选人身份漂移：${item.geekId} ${previous.name} → ${item.name}`);
      }
      found.set(item.geekId, item);
    }
    const moved = (await frame.evaluate(
      `(() => {
        const card = document.querySelector(".candidate-card-wrap");
        let node = card ? card.parentElement : null;
        while (node) {
          const style = getComputedStyle(node);
          if ((style.overflowY === "auto" || style.overflowY === "scroll") && node.scrollHeight > node.clientHeight) break;
          node = node.parentElement;
        }
        let movedNode = false;
        if (node) {
          const before = node.scrollTop;
          node.scrollTop = Math.min(node.scrollTop + Math.max(200, Math.floor(node.clientHeight * 0.8)), node.scrollHeight);
          movedNode = node.scrollTop !== before;
        }
        const body = document.scrollingElement || document.body;
        const beforeTop = body.scrollTop;
        body.scrollTop = Math.min(body.scrollTop + Math.max(200, Math.floor(window.innerHeight * 0.8)), body.scrollHeight);
        const movedBody = body.scrollTop !== beforeTop;
        window.dispatchEvent(new Event("scroll"));
        return movedNode || movedBody;
      })()`,
    )) as boolean;
    idle = (found.size > before || moved) ? 0 : idle + 1;
    if (idle >= 2) return { cards: [...found.values()], complete: true };
    await sleepRandom(420, 980);
  }
  return { cards: [...found.values()], complete: false };
}

export type InteractionListOptions = { tab?: string; json?: boolean };

export async function runInteractionList(opts: InteractionListOptions = {}): Promise<string> {
  const tab = (opts.tab ?? '').trim();
  return withBossSessionPage(async (page) => {
    await ensureInteractionPage(page);
    const frame = await waitForInteractionFrame(page);
    if (tab) {
      await selectInteractionTab(page, frame, tab);
    }
    await sleepRandom(400, 900);
    const state = await readInteractionTabs(frame);
    const { cards, complete } = await readAllInteractionCards(page, frame);
    const payload = {
      url: BOSS_CHAT_INTERACTION_URL,
      frameUrl: frame.url(),
      tab: state.curr,
      tabs: state.tabs.map((t) => t.title),
      jobFilter: state.jobFilter,
      complete,
      total: cards.length,
      candidates: cards,
    };
    if (opts.json) return JSON.stringify(payload);
    const lines = cards.map((c, i) => {
      const edu = c.education.join('；');
      return `${i + 1}. ${c.name}｜ID:${c.geekId}｜${c.salary}｜${c.baseInfo}｜期望:${c.expect}｜现任:${c.current}${edu ? '｜' + edu : ''}`;
    });
    return [
      `互动页「${state.curr}」共读取 ${cards.length} 人（页签：${state.tabs.map((t) => (t.selected ? '[' + t.title + ']' : t.title)).join(' ')}）。`,
      `岗位筛选：${state.jobFilter || '全部牛人'}`,
      `候选人明细：\n${lines.join('\n') || '（空）'}`,
    ].join('\n');
  }, { ensureMenuList: false });
}

export type InteractionOpenOptions = {
  name: string;
  candidateId: string;
  openOnly?: boolean;
  json?: boolean;
};

const TARGET_CARD_SCRIPT = `((name, expected) => {
  const cards = Array.from(document.querySelectorAll(".candidate-card-wrap"));
  const items = cards.map((card) => {
    const inner = card.querySelector(".card-inner") || card;
    const geekId = inner.getAttribute("data-geekid") || inner.getAttribute("data-geek") || "";
    const nameEl = card.querySelector(".name-wrap .name") || card.querySelector(".name");
    const name = (nameEl?.textContent || "").replace(/\\s+/g, "").trim();
    return { card, geekId, name };
  });
  const matches = items.filter((x) => x.name === name && (!expected || x.geekId === expected));
  if (matches.length !== 1) {
    throw new Error("互动候选人姓名或ID不唯一，暂停：" + JSON.stringify({ name, candidateId: expected, matches: matches.map((x) => ({ name: x.name, geekId: x.geekId })) }));
  }
  const target = matches[0];
  if (items.filter((x) => x.geekId && x.geekId === target.geekId).length !== 1) {
    throw new Error("互动列表候选人ID重复，暂停：" + target.geekId);
  }
  return target;
})`;

/** 打开在线简历（兼容推荐系两种组件 props 命名）。 */
const INTERACTION_RESUME_IDENTITY_SCRIPT = `(() => {
  const visible = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden"; };
  const panels = Array.from(document.querySelectorAll(".resume-middle-wrap")).filter(visible);
  if (panels.length !== 1) throw new Error("可见简历面板不唯一：" + panels.length);
  const boxes = Array.from(panels[0].querySelectorAll(".resume-right-side .resume-simple-box")).filter(visible);
  if (boxes.length !== 1) throw new Error("简历身份组件不唯一：" + boxes.length);
  const props = boxes[0].__vue__ ? boxes[0].__vue__.$props : null;
  if (!props) throw new Error("简历身份组件缺失");
  const pick = (v) => (v && typeof v === "object" ? v.encryptGeekId || "" : "");
  const geekId = pick(props.geekInfo) || pick(props.dataSource) || "";
  const resumeId = pick(props.resumeInfo) || pick(props.personInfo) || "";
  return { geekId, resumeId };
})()`;

export async function runInteractionOpenResume(opts: InteractionOpenOptions): Promise<string> {
  const name = opts.name.trim();
  const candidateId = opts.candidateId.trim();
  if (!name || !candidateId) {
    throw new Error('interaction-preview 需要 <姓名> 与 --candidate-id');
  }
  let stage = 'precheck';
  try {
    return await withBossSessionPage(async (page) => {
      await ensureInteractionPage(page);
      const frame = await waitForInteractionFrame(page);
      stage = 'locate-card';
      // 虚拟列表：目标卡片可能不在当前 DOM，从顶部向下滚动查找
      const targetLiteral = JSON.stringify(name);
      const idLiteral = JSON.stringify(candidateId);
      const located = (await frame.evaluate(
        `(() => {
          const body = document.scrollingElement || document.body;
          body.scrollTop = 0;
          let found = false;
          try { (${TARGET_CARD_SCRIPT})(${targetLiteral}, ${idLiteral}); found = true; } catch (e) { found = false; }
          return { found };
        })()`,
      )) as { found: boolean };
      if (!located.found) {
        let idle = 0;
        let seen = false;
        for (let round = 0; round < 90; round++) {
          const state = (await frame.evaluate(
            `(() => {
              const target = (() => { try { return (${TARGET_CARD_SCRIPT})(${targetLiteral}, ${idLiteral}); } catch (e) { return null; } })();
              if (target) return { found: true };
              const body = document.scrollingElement || document.body;
              const before = body.scrollTop;
              body.scrollTop = Math.min(body.scrollTop + Math.max(200, Math.floor(window.innerHeight * 0.8)), body.scrollHeight);
              return { found: false, moved: body.scrollTop !== before, top: body.scrollTop, height: body.scrollHeight };
            })()`,
          )) as { found: boolean; moved?: boolean; top?: number; height?: number };
          if (state.found) {
            seen = true;
            break;
          }
          idle = state.moved ? 0 : idle + 1;
          if (idle >= 2) break;
          await sleepRandom(300, 700);
        }
        if (!seen) {
          // 回到顶部，避免列表停在底部影响后续操作
          await frame.evaluate(`(() => { const body = document.scrollingElement || document.body; body.scrollTop = 0; })()`);
          throw new Error(`互动列表中未找到候选人：${name} ${candidateId}（已滚动查找）`);
        }
      }
      const clicked = (await frame.evaluate(
        `(() => {
          const target = (${TARGET_CARD_SCRIPT})(${targetLiteral}, ${idLiteral});
          const inner = target.card.querySelector(".card-inner");
          if (!(inner instanceof HTMLElement)) throw new Error("互动候选人卡片主体缺失");
          inner.scrollIntoView({ block: "center", inline: "nearest" });
          inner.click();
          return true;
        })()`,
      )) as boolean;
      if (!clicked) throw new Error(`未在互动列表中找到候选人：${name} ${candidateId}`);
      await sleepRandom(RESUME_OPEN_GAP_MS.min, RESUME_OPEN_GAP_MS.max);

      stage = 'wait-resume';
      const outcome = await waitForCResumeIframeOrPaywall(page, 20_000);
      if (outcome !== 'iframe') {
        const paywall = await describeBossPaywallPopupIfPresent(page);
        await closeBossPaywallPopupIfPresent(page);
        if (paywall) throw new Error(paywall);
        throw new Error('点击卡片后未出现在线简历 iframe（c-resume）。');
      }
      await waitForVisibleCResumeIframeReady(page, 8_000);

      stage = 'identity';
      const identity = (await frame.evaluate(INTERACTION_RESUME_IDENTITY_SCRIPT)) as { geekId: string; resumeId: string };
      if (identity.geekId !== candidateId || identity.resumeId !== candidateId) {
        throw new Error(`互动简历身份核验失败：expected=${candidateId}；actual=${JSON.stringify(identity)}`);
      }

      if (opts.openOnly) {
        const result = { name, candidateId, status: 'open', identityVerified: true, sourceUrl: page.url(), screenshot: false, closed: false };
        return opts.json ? JSON.stringify(result) : `在线简历已打开并核对：${name}；保持展开，未截图、未沟通`;
      }

      ensureAppDataLayout();
      const fileName = `interaction-${safeResumeScreenshotFileBase(name)}-${Date.now()}.png`;
      const absPath = join(RESUME_SCREENSHOTS_DIR, fileName);
      stage = 'capture';
      const ok = await captureCResumeIframeToFile(page, absPath, { host: frame, afterCapture: 'keep-open' });
      if (!ok) throw new Error('在线简历 iframe 截图失败。');

      const disclaimer = '说明：平台对在线简历的每日可查看次数有限，请按需使用、谨慎查看。';
      if (opts.json) {
        return JSON.stringify({ name, candidateId, identityVerified: true, sourceUrl: page.url(), path: absPath, type: 'online-resume-screenshot', closed: false, next: 'await-agent-result', ocr: resumeOcrRequest(absPath) });
      }
      return [
        `简历预览截图：${absPath}`,
        `OCR 待由 Agent 后台执行：ocr ${JSON.stringify(absPath)} --layout boss-online-resume --json`,
        '',
        disclaimer,
      ].join('\n');
    }, { ensureMenuList: false });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(`互动页简历预览失败：stage=${stage}；candidateId=${candidateId || '未提供'}；${message}`, { cause: e });
  }
}

type InteractionDump = {
  url: string;
  title: string;
  text: string;
  repeatedClasses: string[];
  tabs: { text: string; className: string; href: string | null }[];
  candidates: { text: string; attrs: Record<string, string> }[];
};

/** 只读结构探测：供开发与口径核对，不点击任何元素。 */
export async function runInteractionInspect(): Promise<string> {
  return withBossSessionPage(async (page) => {
    await ensureInteractionPage(page);
    await sleepRandom(600, 1_200);
    const dump = (await page.evaluate(
      `(() => {
        const norm = (v) => (v ?? "").replace(/\\s+/g, " ").trim();
        const text = norm(document.body?.innerText ?? "");
        const tabs = Array.from(document.querySelectorAll('a'))
          .map((el) => {
            const t = norm(el.textContent).slice(0, 20);
            if (!t) return null;
            return { text: t, className: String(el.className || ''), href: el.getAttribute('href') };
          })
          .filter(Boolean)
          .slice(0, 40);
        return { url: location.href, title: document.title, text: text.slice(0, 2000), tabs };
      })()`,
    )) as InteractionDump;
    const frames = [];
    for (const frame of page.frames()) {
      const u = new URL(frame.url() || 'about:blank');
      if (u.hostname !== 'www.zhipin.com') continue;
      let info: Record<string, unknown> = { url: frame.url() };
      try {
        info = (await frame.evaluate(
          `(() => {
            const norm = (v) => (v ?? "").replace(/\\s+/g, " ").trim();
            const text = norm(document.body?.innerText ?? "");
            const tabs = norm(document.querySelector(".tab-list")?.textContent);
            const jobFilter = norm(document.querySelector(".job-selecter-wrap .ui-dropmenu-label")?.textContent);
            const cards = ${readCardsScript()};
            const pagination = Array.from(document.querySelectorAll('.page, .pagination, .el-pagination, [class*="pager"], [class*="load-more"]'))
              .map((e) => ({ cls: String(e.className || ''), text: norm(e.textContent).slice(0, 60) }))
              .filter((x) => x.text)
              .slice(0, 10);
            const card = document.querySelector(".candidate-card-wrap");
            let host = card ? card.parentElement : null;
            while (host) {
              const st = getComputedStyle(host);
              if ((st.overflowY === "auto" || st.overflowY === "scroll") && host.scrollHeight > host.clientHeight) break;
              host = host.parentElement;
            }
            const body = document.scrollingElement || document.body;
            const scrollInfo = {
              hostClass: host ? String(host.className) : null,
              hostScroll: host ? [host.scrollTop, host.scrollHeight, host.clientHeight] : null,
              bodyScroll: [body.scrollTop, body.scrollHeight, body.clientHeight],
            };
            return { text: text, tabs, jobFilter, cards: cards.slice(0, 50), pagination, scrollInfo };
          })()`,
        )) as Record<string, unknown>;
        info.url = frame.url();
      } catch (error) {
        info.error = error instanceof Error ? error.message : String(error);
      }
      frames.push(info);
    }
    return JSON.stringify({ main: dump, frames });
  }, { ensureMenuList: false });
}
