import type { Frame } from 'puppeteer-core';

export function isSelectionContextLost(error: unknown): boolean {
  return error instanceof Error &&
    /execution context was destroyed|detached frame|frame got detached|cannot find context with specified id|node with given id does not belong to the document/i.test(error.message);
}

/** A selection may replace its document only after the final option click has started. */
export function watchSelectionNavigation(
  frame: Frame, expectedUrl: string, description: string, frameName: string,
  allowWorkbenchReload = true,
) {
  const page = frame.page();
  const expected = new URL(expectedUrl);
  const sameWorkbench = (url: string) => {
    if (!URL.canParse(url)) return false;
    const actual = new URL(url);
    return actual.origin === expected.origin && actual.pathname.replace(/\/+$/, '') === expected.pathname;
  };
  let stage = '准备';
  let confirming = false;
  let interrupted: string | undefined;
  const onNavigation = (changed: Frame) => {
    if (changed === page.mainFrame()) {
      const url = changed.url();
      if (!confirming || !allowWorkbenchReload || !sameWorkbench(url)) interrupted ??= `顶层页面导航至 ${url}`;
    } else if (changed === frame && !confirming) {
      interrupted ??= `${frameName} iframe 导航`;
    }
  };
  const onDetached = (changed: Frame) => {
    if (changed === frame && !confirming) interrupted ??= `${frameName} iframe 已分离`;
  };
  const verify = (cause?: unknown) => {
    const url = page.url();
    const reason = interrupted ?? (!sameWorkbench(url) ? `顶层页面导航至 ${url}` :
      !confirming && frame.detached ? `${frameName} iframe 已分离` : undefined);
    if (reason) throw new Error(`${description}中止：${reason}，阶段=${stage}`, {cause});
  };
  verify();
  page.on('framenavigated', onNavigation);
  page.on('framedetached', onDetached);
  return {
    verify,
    stage(next: string) { verify(); stage = next; },
    beginConfirmation() { verify(); confirming = true; stage = '点击后确认'; },
    fail(cause: unknown): never {
      verify(cause);
      throw new Error(`${description}失败：阶段=${stage}；${cause instanceof Error ? cause.message : String(cause)}`, {cause});
    },
    dispose() {
      page.off('framenavigated', onNavigation);
      page.off('framedetached', onDetached);
    },
  };
}
