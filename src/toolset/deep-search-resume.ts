import type { ElementHandle, Frame, Page } from 'puppeteer-core';
import { ONLINE_RESUME_IFRAME_WAIT_MAX_MS } from '../browser/human_delay.js';
import { ResumeFrameOpenError, waitForFrameAttachment } from '../common/resume_frame_locator.js';

const VIEWER_SCRIPT = `
  if (location.origin !== 'https://www.zhipin.com' || location.pathname.replace(/\\/+$/, '') !== '/web/chat/aiform') {
    throw Error('当前不在深度搜索页：' + location.href);
  }
  const visible = element => element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const viewers = [...document.querySelectorAll('.ai-form-right .ai-resume')].filter(visible);
  if (viewers.length > 1) throw Error('深度搜索内嵌简历查看器不唯一：' + viewers.length);
  const viewer = viewers[0];
`;
const IFRAME_SCRIPT = `
  const iframes = [...viewer.querySelectorAll('.content iframe[src*="c-resume"]')].filter(visible);
  if (iframes.length > 1) throw Error('深度搜索查看器里的在线简历 iframe 不唯一：' + iframes.length);
`;
const CLOSE_CONTROL_SCRIPT = `
  const buttons = [...viewer.querySelectorAll(':scope > .header .operation-top .btn-quxiao')].filter(visible);
  const button = buttons.length === 1 ? buttons[0] : null;
  const rect = button?.getBoundingClientRect();
  const hit = rect && document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  const canClose = !!button && !!hit && button.contains(hit) &&
    !button.closest(':disabled, [disabled], [aria-disabled="true"], [inert]');
`;

export async function hasDeepSearchResume(page: Page): Promise<boolean> {
  return await page.evaluate(`(() => { ${VIEWER_SCRIPT} return !!viewer; })()`) as boolean;
}

export async function readDeepSearchResumeLayout(page: Page) {
  return await page.evaluate(`(() => {
    ${VIEWER_SCRIPT}
    if (!viewer) return null;
    ${IFRAME_SCRIPT}
    ${CLOSE_CONTROL_SCRIPT}
    return { framePath: iframes[0] ? new URL(iframes[0].src).pathname : null,
      closeControlCount: buttons.length, canClose };
  })()`) as { framePath: string | null; closeControlCount: number; canClose: boolean } | null;
}

/**
 * 深度搜索页的候选人 ID 不在卡片上，只在已打开的 .ai-resume 查看器组件实例里。
 * 收藏必须靠它做身份核验，否则无法区分「同一批里两个同名打码候选人」。
 */
export async function readDeepSearchResumeIdentity(page: Page) {
  return await page.evaluate(`(() => {
    ${VIEWER_SCRIPT}
    if (!viewer) return null;
    const vm = viewer.__vue__;
    if (!vm || vm.$options?.name !== 'ai-resume') throw Error('深度搜索查看器组件不符');
    const data = vm.$data || {};
    const info = vm.geekInfo || {};
    const id = data.encryptGeekId;
    if (typeof id !== 'string' || !id.trim()) throw Error('深度搜索查看器缺少候选人 ID');
    if (info.encryptGeekId !== id) throw Error('深度搜索查看器候选人 ID 双源不一致：viewer=' + id + ' geekInfo=' + info.encryptGeekId);
    if (typeof data.collected !== 'boolean') throw Error('深度搜索查看器收藏状态缺失');
    if (typeof data.isLikeLoading !== 'boolean') throw Error('深度搜索查看器收藏请求状态缺失');
    return { candidateId: id, name: (info.geekName || '').trim(), collected: data.collected, busy: data.isLikeLoading };
  })()`) as { candidateId: string; name: string; collected: boolean; busy: boolean } | null;
}

/** 卡片在页面上没有 geekId，只能靠「批次序号 + 卡片序号」定位；名字打码后同名的很常见。 */
export type DeepSearchCardLocator = { group: number; index: number };

function locatorScript(locator: DeepSearchCardLocator) {
  return `
    const lists = [...document.querySelectorAll('.ai-form-right .geek-card-list')]
      .filter(list => list.querySelectorAll('.geek-card-item').length > 0);
    const group = ${locator.group}, index = ${locator.index};
    if (group < 0 || group >= lists.length) throw Error('深度搜索批次序号越界：' + group + '，实际批次=' + lists.length);
    const cards = [...lists[group].querySelectorAll('.geek-card-item')].filter(visible);
    if (index < 0 || index >= cards.length) throw Error('深度搜索卡片序号越界：' + index + '，该批次卡片=' + cards.length);
    const card = cards[index];
  `;
}

export async function readDeepSearchGroups(page: Page) {
  return await page.evaluate(`(() => {
    ${VIEWER_SCRIPT}
    const norm = value => (value ?? '').replace(/\\s+/g, ' ').trim();
    const lists = [...document.querySelectorAll('.ai-form-right .geek-card-list')]
      .filter(list => list.querySelectorAll('.geek-card-item').length > 0);
    return lists.map((list, group) => ({
      group,
      label: norm(list.querySelector('.match-date-left')?.textContent),
      isLatest: !!list.querySelector('.match-date-highlight'),
      cards: [...list.querySelectorAll('.geek-card-item')].filter(visible).map((card, index) => ({
        index,
        name: norm(card.querySelector('.geek-name')?.textContent),
        summary: norm(card.textContent).slice(0, 120),
        chatting: norm(card.querySelector('.geek-chat')?.textContent).includes('继续沟通'),
      })),
    }));
  })()`) as Promise<{
    group: number; label: string; isLatest: boolean;
    cards: { index: number; name: string; summary: string; chatting: boolean }[];
  }[]>;
}

export async function openDeepSearchResume(
  page: Page, name: string, locator?: DeepSearchCardLocator,
): Promise<Frame> {
  await page.evaluate(`(() => {
    ${VIEWER_SCRIPT}
    if (viewer) throw Error('深度搜索已有内嵌简历打开，请先关闭');
    const norm = value => (value ?? '').replace(/\\s+/g, ' ').trim();
    const name = norm(${JSON.stringify(name)});
    ${locator ? locatorScript(locator) : `
    const cards = [...document.querySelectorAll('.ai-form-right .geek-card-list .geek-card-item')]
      .filter(card => visible(card) && norm(card.querySelector('.geek-name')?.textContent) === name);
    if (cards.length !== 1) throw Error('深度搜索候选人姓名缺失或不唯一：' + name + '，匹配数=' + cards.length);
    const card = cards[0];
    `}
    if (norm(card.querySelector('.geek-name')?.textContent) !== name)
      throw Error('深度搜索卡片定位与姓名不符：期望 ' + name + '，实际 ' + norm(card.querySelector('.geek-name')?.textContent));
    if (norm(card.querySelector('.geek-chat')?.textContent).includes('继续沟通')) {
      throw Error('候选人已进入沟通状态：' + name);
    }
    card.scrollIntoView({ block: 'nearest' });
    card.click();
  })()`);

  const deadline = Date.now() + ONLINE_RESUME_IFRAME_WAIT_MAX_MS;
  const handle = await page.waitForFunction(`(() => {
    ${VIEWER_SCRIPT}
    if (!viewer) return false;
    ${IFRAME_SCRIPT}
    return iframes[0] ?? false;
  })()`, { timeout: ONLINE_RESUME_IFRAME_WAIT_MAX_MS }).catch(cause => {
    throw new ResumeFrameOpenError(`深度搜索内嵌简历 iframe 未确认：${String(cause)}`, { cause });
  });
  try {
    const iframe = handle.asElement() as ElementHandle<HTMLIFrameElement> | null;
    if (!iframe) throw Error('深度搜索内嵌简历缺少 iframe 元素');
    const frame = await waitForFrameAttachment(iframe, deadline);
    if (!frame || frame.detached || frame.parentFrame() !== page.mainFrame()) {
      throw Error('深度搜索在线简历 iframe 未挂接到当前页面');
    }
    const ready = await frame.waitForFunction(`(() => {
      if (location.origin !== 'https://www.zhipin.com' || !/^\\/web\\/frame\\/c-resume(?:\\/|$)/.test(location.pathname)) return false;
      const canvas = document.querySelector('canvas#resume');
      return document.readyState === 'complete' && canvas && canvas.width > 0 && canvas.height > 0 && canvas.getClientRects().length > 0;
    })()`, { timeout: 15_000 });
    await ready.dispose();
    return frame;
  } finally {
    await handle.dispose();
  }
}

export async function closeDeepSearchResume(page: Page): Promise<void> {
  const url = page.url();
  await page.evaluate(`(() => {
    ${VIEWER_SCRIPT}
    if (location.href !== ${JSON.stringify(url)} || !viewer) throw Error('关闭前深度搜索查看器或页面已变化');
    ${CLOSE_CONTROL_SCRIPT}
    if (!button) throw Error('深度搜索查看器右上角关闭按钮缺失或不唯一：' + buttons.length);
    if (!canClose) throw Error('深度搜索查看器右上角关闭按钮被遮挡或不可用');
    button.click();
  })()`);
  const closed = await page.waitForFunction(`(() => {
    ${VIEWER_SCRIPT}
    if (location.href !== ${JSON.stringify(url)}) throw Error('关闭内嵌简历时意外离开深度搜索结果');
    return !viewer;
  })()`, { timeout: 5_000 });
  await closed.dispose();
}
