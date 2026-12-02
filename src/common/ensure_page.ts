import type { Page } from 'puppeteer-core';
import { isBossChatShellUrl } from './auth.js';
import { sidebarMenuLabel, waitForSidebarRoute, waitForSidebarTarget } from './spa_nav.js';

export type EnsurePageOptions = {
  name: string;
  targetUrl: string;
  matches: (url: string) => boolean;
  timeoutMs?: number;
};

export type EnsurePageVia = 'current' | 'click' | 'goto';

export async function ensurePage(page: Page, opts: EnsurePageOptions): Promise<EnsurePageVia> {
  const startUrl = await page.evaluate('location.href') as string;
  const start = new URL(startUrl);
  const target = new URL(opts.targetUrl);
  const label = sidebarMenuLabel(target);
  if (start.origin !== target.origin || !isBossChatShellUrl(startUrl) || !label) {
    throw new Error(`进入${opts.name}失败，当前页面或目标不属于受支持的工作台导航：${startUrl} → ${target.href}`);
  }
  if (opts.matches(startUrl)) return 'current';

  const timeout = opts.timeoutMs ?? 60_000;
  const sidebar = await waitForSidebarTarget(page, startUrl, target, label, Math.min(timeout, 3_000));
  if (sidebar?.point) {
    await page.mouse.click(sidebar.point.x, sidebar.point.y);
    await waitForSidebarRoute(page, start, Math.min(timeout, 15_000));
  }

  const afterClick = await page.evaluate('location.href') as string;
  if (new URL(afterClick).origin === target.origin && opts.matches(afterClick)) {
    return sidebar?.point ? 'click' : 'current';
  }
  if (afterClick !== startUrl) {
    throw new Error(`进入${opts.name}时页面跳转到了其他地址：${startUrl} → ${afterClick}；目标=${target.href}`);
  }

  const reason = sidebar?.point ? '点击后未到达目标' : '当前视图没有唯一可点击的侧栏入口';
  console.error(`[boss-cli] ${reason}，加载目标 URL：${startUrl} → ${target.href}`);
  try {
    await page.goto(target.href, { waitUntil: 'load', timeout });
  } catch (error) {
    throw new Error(`进入${opts.name}失败（${reason}）；目标=${target.href}：${String(error)}`, { cause: error });
  }
  const currentUrl = await page.evaluate('location.href') as string;
  if (new URL(currentUrl).origin !== target.origin || !opts.matches(currentUrl)) {
    throw new Error(`进入${opts.name}失败（${reason}）；起始=${startUrl}；当前=${currentUrl}；目标=${target.href}`);
  }
  return 'goto';
}
