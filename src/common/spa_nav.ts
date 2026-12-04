import type { Page } from 'puppeteer-core';

const MENU_LABELS: Readonly<Record<string, string>> = {
  '/web/chat/index': '沟通',
  '/web/chat/search': '搜索',
  '/web/chat/recommend': '推荐牛人',
  '/web/chat/aiform': '深度搜索',
  '/web/chat/job/list': '职位管理',
  '/web/chat/interaction': '互动',
};

export function sidebarMenuLabel(target: URL): string | undefined {
  return MENU_LABELS[target.pathname.replace(/\/+$/, '')];
}

type SidebarState = { point?: { x: number; y: number } };

/** Wait for a single menu item that can receive a click in the current view. */
export async function waitForSidebarTarget(
  page: Page, startUrl: string, target: URL, label: string, timeout: number,
): Promise<SidebarState | undefined> {
  const args = JSON.stringify({
    startUrl, origin: target.origin, path: target.pathname.replace(/\/+$/, ''), label,
  });
  try {
    const handle = await page.waitForFunction(
      `(({ startUrl, origin, path, label }) => {
        if (location.href !== startUrl) return {};
        if (document.visibilityState !== "visible") return false;
        const viewport = document.documentElement;
        const points = [];
        for (const item of document.querySelectorAll(".menu-list .menu-item-content")) {
          const link = item.closest(".menu-list a");
          const sameRoute = link?.origin === origin && link.pathname.replace(/\\/+$/, "") === path;
          const text = (item.querySelector("span")?.textContent || item.textContent || "").replace(/\\s+/g, "");
          if (!sameRoute && text !== label) continue;
          if (item.closest(":disabled, [disabled], [aria-disabled='true'], [inert]")) continue;
          if (!item.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
          const rect = item.getBoundingClientRect();
          const left = Math.max(0, rect.left), right = Math.min(viewport.clientWidth, rect.right);
          const top = Math.max(0, rect.top), bottom = Math.min(viewport.clientHeight, rect.bottom);
          if (left >= right || top >= bottom) continue;
          const x = (left + right) / 2, y = (top + bottom) / 2;
          const hit = document.elementFromPoint(x, y);
          if (hit && item.contains(hit)) points.push({ x, y });
        }
        return points.length === 1 ? { point: points[0] } : false;
      })(${args})`,
      { polling: 100, timeout },
    );
    try {
      return await handle.jsonValue() as SidebarState;
    } finally {
      await handle.dispose();
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') return undefined;
    throw error;
  }
}

export async function waitForSidebarRoute(page: Page, start: URL, timeout: number): Promise<void> {
  const route = JSON.stringify({ origin: start.origin, path: start.pathname.replace(/\/+$/, '') });
  try {
    const handle = await page.waitForFunction(
      `(({ origin, path }) => location.origin !== origin ||
        location.pathname.replace(/\\/+$/, "") !== path)(${route})`,
      { polling: 100, timeout },
    );
    await handle.dispose();
  } catch (error) {
    if (!(error instanceof Error && error.name === 'TimeoutError')) throw error;
  }
}
