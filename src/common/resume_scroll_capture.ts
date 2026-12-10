import type { ElementHandle, Frame, Page } from 'puppeteer-core';
import { PNG } from 'pngjs';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { traceResumeCapture } from './resume_capture_trace.js';
import { LIVE_RESUME_FRAME_FN } from './resume_dom_predicates.js';

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const MAX_PIXELS = 80_000_000;
// A rounded crop origin can shift by half a pixel even when its far edge
// is trimmed by one pixel to match the bitmap.
const MAX_CROP_SIZE_DELTA = 1.5;

/** One reading pause after opening the resume, before any capture scrolling. */
export function resumeReadingDelayMs(random = Math.random): number {
  return 2_000 + Math.floor(random() * 3_001);
}

/** Reading interval between complete scroll segments, not between wheel pulses. */
export function resumeScrollIntervalMs(random = Math.random): number {
  return 500 + Math.floor(random() * 2_501);
}

// One scroll surface only. Ambiguous/nested scrolling must be diagnosed, not guessed.
export const RESUME_SCROLL_ROOT_SCRIPT = `(() => {
  const doc = document.scrollingElement;
  const roots = Array.from(document.querySelectorAll('*')).filter(el => {
    if (el === doc) return false;
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return s.visibility !== 'hidden' && r.width > 100 && r.height > 100 && el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(s.overflowY);
  });
  if (doc.scrollHeight > doc.clientHeight + 1) roots.push(doc);
  if (roots.length > 1) throw new Error('在线简历存在多个滚动容器，无法确认完整截图范围');
  return roots.length === 1 ? roots[0] : doc;
})()`;

export const RESUME_SCROLL_METRICS_SCRIPT = `((el, sourceUrl, skipObstruction) => {
  const source = new URL(sourceUrl);
  const warnOnFixedOverlay = source.origin === 'https://www.zhipin.com' &&
    ['/web/chat/recommend', '/web/chat/search'].includes(source.pathname.replace(/\\/+$/, ''));
  const obstructionMessages = [];
  if (!el.isConnected) throw new Error('在线简历滚动容器已被替换');
  const documentRoot = el === document.scrollingElement;
  const r = el.getBoundingClientRect();
  const x = documentRoot ? 0 : r.x + el.clientLeft;
  const y = documentRoot ? 0 : r.y + el.clientTop;
  const width = el.clientWidth, height = el.clientHeight;
  if (el.scrollWidth > width + 1) throw new Error('在线简历存在横向溢出，无法确认完整截图');
  if (x < 0 || y < 0 || x + width > innerWidth + 1 || y + height > innerHeight + 1)
    throw new Error('在线简历滚动区域未完整显示在 iframe 内');
  // 滚动根就是简历自身文档时，其内部 fixed 层属于简历内容，不构成外部遮挡。
  for (const node of skipObstruction ? [] : document.querySelectorAll('*')) {
    if (node === el || node.contains(el)) continue;
    if (node.closest('.dialog-wrap.deactive')) continue;
    const s = getComputedStyle(node);
    if (s.position !== 'fixed' && s.position !== 'sticky') continue;
    const b = node.getBoundingClientRect();
    if (s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0 && b.width > 0 && b.height > 0 &&
        b.right > x && b.left < x + width && b.bottom > y && b.top < y + height) {
      const hit = document.elementFromPoint((Math.max(x,b.left)+Math.min(x+width,b.right))/2,
        (Math.max(y,b.top)+Math.min(y+height,b.bottom))/2);
      if (hit && (node === hit || node.contains(hit))) {
        const detail = 'element=' + node.tagName + '.' + node.className + '；position=' + s.position + '；rect=' + JSON.stringify({x:b.x,y:b.y,width:b.width,height:b.height});
        if (!warnOnFixedOverlay) throw new Error('在线简历有固定/吸顶元素遮挡截图区域，停止拼接；' + detail);
        obstructionMessages.push(detail);
      }
    }
  }
  return { x, y, width, height, top: el.scrollTop, total: el.scrollHeight, obstructionMessages };
})`;

type Metrics = { x: number; y: number; width: number; height: number; top: number; total: number };
export type ResumeTile = { top: number; image: PNG };

/** Randomized acceleration/deceleration, with an exact total wheel distance. */
export function wheelDeltas(distance: number, random = Math.random): number[] {
  const count = 10 + Math.floor(random() * 7);
  const weights = Array.from({ length: count }, (_, i) =>
    Math.sin(Math.PI * (i + 1) / (count + 1)) * (0.85 + random() * 0.3));
  const sum = weights.reduce((a, b) => a + b, 0);
  const deltas = weights.map(w => distance * w / sum);
  deltas[count - 1] += distance - deltas.reduce((a, b) => a + b, 0);
  return deltas;
}

/** Verify overlapping pixels before removing duplicates; never silently bridge a gap. */
export function stitchResumeTiles(tiles: ResumeTile[], cssWidth: number, cssHeight: number, total: number, scale: number): Buffer {
  if (!tiles.length || Math.abs(tiles[0].top) > 0.5) throw new Error('简历截图缺少顶部');
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('简历截图像素缩放比例无效');
  const width = tiles[0].image.width;
  if (Math.abs(width - cssWidth * scale) > MAX_CROP_SIZE_DELTA ||
      Math.abs(tiles[0].image.height - cssHeight * scale) > MAX_CROP_SIZE_DELTA)
    throw new Error('简历截图尺寸与实际像素缩放不一致');
  const last = tiles[tiles.length - 1];
  if (Math.abs(last.top + cssHeight - total) > 1) throw new Error('简历截图未覆盖到底部');
  // clientHeight/scrollHeight are integer CSS pixels. Use the measured final tile
  // extent once the bottom is verified, rather than inventing a rounded extra row.
  const height = Math.round(last.top * scale) + last.image.height;
  if (width * height > MAX_PIXELS) throw new Error('简历截图超过像素上限');
  const output = new PNG({ width, height });
  let covered = 0;
  for (const { top, image } of tiles) {
    const start = Math.round(top * scale);
    if (image.width !== width || image.height !== tiles[0].image.height)
      throw new Error('简历截图尺寸在滚动过程中发生变化');
    if (start > covered || (covered && start + image.height <= covered))
      throw new Error(`简历截图存在缺口或滚动未前进：top=${top}, start=${start}, covered=${covered}, tileHeight=${image.height}, scale=${scale}`);
    const overlap = covered - start;
    if (covered && overlap < Math.min(32, image.height / 4)) throw new Error('简历截图重叠区域不足');
    if (overlap > 0) {
      let different = 0, samples = 0;
      // Compare 5x5 area averages: fractional DPR scrolling changes text antialiasing
      // even at the correct physical-pixel offset. Retain positional/content checks.
      let absoluteDifference = 0;
      for (let y = 3; y + 5 < overlap - 3; y += 5) for (let x = 3; x + 5 < width - 3; x += 5) {
        for (let c = 0; c < 3; c++) {
          let a = 0, b = 0;
          for (let dy = 0; dy < 5; dy++) for (let dx = 0; dx < 5; dx++) {
            a += output.data[((start + y + dy) * width + x + dx) * 4 + c];
            b += image.data[((y + dy) * width + x + dx) * 4 + c];
          }
          const difference = Math.abs(a - b) / 25;
          samples++; absoluteDifference += difference; if (difference > 20) different++;
        }
      }
      traceResumeCapture('overlap', { top, start, overlap, scale, differentRatio: different / samples, meanDifference: absoluteDifference / samples });
      // differentRatio 是主判据（错位/漏内容会让大量补丁点整体改变）；
      // meanDifference 对 scale=1.25 这类分数 DPR 的抗锯齿噪声过于敏感，
      // 实测 4 例 differentRatio 0.66%~0.89% 却因 mean 2.01~2.15 被拦，故放宽到 3.0。
      if (samples && (different / samples > 0.015 || absoluteDifference / samples > 3)) throw new Error(`简历截图重叠校验失败：内容变化、遮挡或位置不一致；top=${top}；scale=${scale}；differentRatio=${different / samples}；meanDifference=${absoluteDifference / samples}`);
    }
    const end = Math.min(height, start + image.height);
    image.data.copy(output.data, covered * width * 4, overlap * width * 4, (end - start) * width * 4);
    covered = end;
  }
  if (covered !== height) throw new Error('简历截图未覆盖到底部');
  return PNG.sync.write(output);
}

/** Retain the iframe header/footer and surrounding information once, outside the scrolling body. */
export function composeResumeFrame(shell: PNG, body: PNG, x: number, y: number, visibleHeight: number): Buffer {
  const extra = body.height - visibleHeight;
  if (extra < 0 || x < 0 || y < 0 || x + body.width > shell.width || y + visibleHeight > shell.height)
    throw new Error('简历拼接区域与 iframe 尺寸不一致');
  const height = shell.height + extra;
  if (shell.width * height > MAX_PIXELS) throw new Error('完整简历截图超过像素上限');
  const output = new PNG({ width: shell.width, height });
  output.data.fill(255);
  const bottom = y + visibleHeight;
  PNG.bitblt(shell, output, 0, 0, shell.width, bottom, 0, 0);
  if (bottom < shell.height) PNG.bitblt(shell, output, 0, bottom, shell.width, shell.height - bottom, 0, bottom + extra);
  PNG.bitblt(body, output, 0, 0, body.width, body.height, x, y);
  return PNG.sync.write(output);
}

/** Capture only the current viewport; crop locally without a browser clip override. */
export async function captureVisibleRegion(page: Page, clip: { x: number; y: number; width: number; height: number }, scale: number): Promise<PNG> {
  const viewport = await page.evaluate('({width:innerWidth,height:innerHeight,x:scrollX,y:scrollY,scale:devicePixelRatio})') as {width:number;height:number;x:number;y:number;scale:number};
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('简历截图像素缩放比例无效');
  if (viewport.scale !== scale) throw new Error('截图期间像素缩放发生变化');
  const left = clip.x - viewport.x, top = clip.y - viewport.y;
  const right = clip.x + clip.width - viewport.x, bottom = clip.y + clip.height - viewport.y;
  if (!(left >= 0 && top >= 0 && right > left && bottom > top && right <= viewport.width && bottom <= viewport.height))
    throw new Error(`截图区域超出当前 CSS 视口：clip=${JSON.stringify(clip)}；viewport=${JSON.stringify(viewport)}`);

  const image = PNG.sync.read(Buffer.from(await page.screenshot({ type: 'png', fullPage: false, captureBeyondViewport: false })));
  const after = await page.evaluate('({width:innerWidth,height:innerHeight,x:scrollX,y:scrollY,scale:devicePixelRatio})');
  if (JSON.stringify(viewport) !== JSON.stringify(after)) throw new Error('截图期间主页面视口或滚动位置变化');
  const expectedWidth = viewport.width * scale, expectedHeight = viewport.height * scale;
  if (Math.abs(image.width - expectedWidth) > 1 || Math.abs(image.height - expectedHeight) > 1)
    throw new Error(`视口截图位图尺寸异常：PNG=${image.width}×${image.height}；CSS×DPR=${expectedWidth}×${expectedHeight}；DPR=${scale}`);

  const x = Math.round(left * scale), y = Math.round(top * scale);
  const pixelRight = Math.round(right * scale), pixelBottom = Math.round(bottom * scale);
  // The CSS bounds passed above. Allow only a one-pixel rounding difference at the bitmap edge.
  const width = Math.min(pixelRight, image.width) - x;
  const height = Math.min(pixelBottom, image.height) - y;
  if (width <= 0 || height <= 0 || pixelRight > image.width + 1 || pixelBottom > image.height + 1)
    throw new Error(`视口截图像素裁剪边界异常：bounds=(${x},${y})–(${pixelRight},${pixelBottom})；PNG=${image.width}×${image.height}；DPR=${scale}`);
  const cropped = new PNG({ width, height });
  PNG.bitblt(image, cropped, x, y, width, height, 0, 0);
  return cropped;
}

/**
 * 内嵌查看器（/web/chat/aiform）的简历不用 iframe 内滚动，而是外层容器滚动 + iframe 被撑到全高，
 * 且 iframe 里的 canvas 是 `position:fixed` 的固定视口窗口（尺寸恒等于 iframe 视口），
 * 靠 `transform: translateY(scrollTop)` 反向位移并用同一块 bitmap 重绘。
 *
 * 这种布局必须按 canvas bitmap 取帧：窗口截图会把 translateY 造成的亚像素位移叠进去，
 * 相邻帧在重叠区出现 2%~6% 的假差异，正是「简历截图重叠校验失败」的来源。
 * 实测（2026-12-10）：整数滚动位置 + 以 translateY 为拼接基准时，相邻帧重叠区 diffRatio = 0，
 * 逐像素完全一致；而用 scrollTop 基准会在尾端（scrollTop=2112.667 / translateY=2112）产生 2.16% 假差异。
 */
type CanvasViewportProbe = {
  mode: 'canvas-viewport';
  translateY: number;
  cssWidth: number;
  cssHeight: number;
  bitmapWidth: number;
  bitmapHeight: number;
};

/** canvas 含跨域资源导致无法导出位图；调用方据此回退到窗口截图。 */
class CanvasTaintedError extends Error {}

async function probeCanvasViewport(
  page: Page,
  frame: Frame,
  rootFrame: Frame,
  key: string,
): Promise<CanvasViewportProbe | null> {
  // 只有滚动根不是简历自身文档时（外层容器滚动）才可能是该布局。
  if (rootFrame === frame) return null;
  return (await frame.evaluate(`(() => {
    const canvas = document.querySelector('canvas#resume');
    if (!(canvas instanceof HTMLCanvasElement)) return null;
    const style = getComputedStyle(canvas);
    if (style.position !== 'fixed') return null;
    const rect = canvas.getBoundingClientRect();
    const m = (canvas.getAttribute('style') || '').match(/translateY\\((-?[0-9.]+)px\\)/);
    return { mode: 'canvas-viewport', translateY: m ? parseFloat(m[1]) : 0,
      cssWidth: rect.width, cssHeight: rect.height,
      bitmapWidth: canvas.width, bitmapHeight: canvas.height };
  })()`)) as CanvasViewportProbe | null;
}

/** 取当前 canvas 帧的 PNG 位图（不走窗口截图，避免合成层亚像素位移）。 */
async function grabCanvasFrame(frame: Frame): Promise<{ image: PNG; translateY: number }> {
  const raw = (await frame.evaluate(`(() => {
    const canvas = document.querySelector('canvas#resume');
    if (!(canvas instanceof HTMLCanvasElement)) throw Error('在线简历 canvas 已移除');
    const m = (canvas.getAttribute('style') || '').match(/translateY\\((-?[0-9.]+)px\\)/);
    let dataUrl = '';
    try { dataUrl = canvas.toDataURL('image/png'); }
    catch (error) { return { tainted: true, reason: String(error && error.message || error), translateY: m ? parseFloat(m[1]) : 0 }; }
    return { dataUrl, translateY: m ? parseFloat(m[1]) : 0 };
  })()`)) as { dataUrl?: string; tainted?: boolean; reason?: string; translateY: number };
  // 简历里出现跨域图片时 canvas 会被污染，toDataURL 直接抛 SecurityError。
  // 这是内容限制而非拼接问题，交给调用方回退到窗口截图，不要在这里猜。
  if (raw.tainted) return { image: null as unknown as PNG, translateY: raw.translateY };
  if (!raw.dataUrl || !raw.dataUrl.startsWith('data:image/png;base64,')) throw Error('在线简历 canvas 读取失败');
  return { image: PNG.sync.read(Buffer.from(raw.dataUrl.slice('data:image/png;base64,'.length), 'base64')), translateY: raw.translateY };
}

/**
 * 拉高视口让整份简历落进一屏，然后只截一帧。
 *
 * 该 canvas 的尺寸恒等于查看器可视高度，视口拉高后 canvas 同步长高、clientHeight 追平 scrollHeight，
 * 此后没有滚动、没有重叠区、也不需要拼接——既避开逐帧合成的亚像素假差异，
 * 也不依赖 canvas 能否导出位图（因此对含跨域资源、被污染的 canvas 同样有效）。
 * 做不到（超高、或视口拉高后仍放不下）时返回 null，由调用方按原方案处理。
 */
async function trySingleViewportCapture(
  page: Page,
  rootFrame: Frame,
  key: string,
  path: string,
): Promise<'captured' | 'too-tall' | 'not-grown' | null> {
  const readShape = async (): Promise<{
    iw: number; ih: number; dpr: number; client: number; total: number; chrome: number;
    x: number; y: number; w: number; h: number;
  } | null> => await page.evaluate(`(() => {
    const el = document.querySelector('.resume-detail-wrap');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio,
             client: el.clientHeight, total: el.scrollHeight,
             chrome: innerHeight - el.clientHeight,
             x: r.x, y: r.y, w: r.width, h: r.height };
  })()`) as Promise<{
    iw: number; ih: number; dpr: number; client: number; total: number; chrome: number;
    x: number; y: number; w: number; h: number;
  } | null>;

  const original = await readShape();
  if (!original) return null;
  if (original.client >= original.total) return null; // 已放得下，交原有逻辑处理即可

  const targetHeight = original.total + original.chrome + 20;
  // 视口高度上限：Chrome 视口理论上限约 16384，留余量取 12000；
  // 超过它的极长简历（实测 8636px 可容纳）走逐帧回退。
  if (targetHeight > 12_000) {
    traceResumeCapture('single-viewport', { result: 'too-tall', targetHeight });
    return 'too-tall';
  }

  try {
    await page.setViewport({
      width: original.iw, height: targetHeight, deviceScaleFactor: original.dpr,
      isMobile: false, hasTouch: false, isLandscape: false,
    });
    const deadline = Date.now() + 10_000;
    let shape = await readShape();
    while (Date.now() < deadline && shape && shape.client < shape.total) {
      await pause(250);
      shape = await readShape();
    }
    if (!shape || shape.client < shape.total) {
      traceResumeCapture('single-viewport', { result: 'not-grown', client: shape?.client, total: shape?.total });
      return 'not-grown';
    }
    // 整份简历此刻都在这一屏内：只截一帧，没有重叠区需要校验。
    const inside = shape.x >= 0 && shape.y >= 0 &&
      shape.x + shape.w <= shape.iw + 1 && shape.y + shape.h <= shape.ih + 1;
    if (!inside) throw new Error('拉高视口后简历区域仍超出可视范围');

    await rootFrame.evaluate(`((el) => { el.scrollTop = 0; })(globalThis[${key}])`).catch(() => undefined);
    await pause(400);
    // 查看器左右两侧的「上一位/下一位」翻页按钮（.btn-back/.btn-next）垂直居中于可视区。
    // 视口拉高后可视区等于整份简历，按钮就压到正文中间（实测压住「教育经历」标题行），
    // 会被 OCR 当成正文并与其他行争归属。它们不是简历内容，截图期间临时隐藏。
    await page.evaluate(`(() => {
      const hit = [...document.querySelectorAll('.btn-back, .btn-next')].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      globalThis.__bossHiddenPagers = hit.map(el => [el, el.style.visibility]);
      for (const el of hit) el.style.visibility = 'hidden';
      return hit.length;
    })()`);
    await pause(120);
    let image: PNG;
    try {
      image = PNG.sync.read(Buffer.from(await page.screenshot({
        type: 'png', clip: { x: Math.round(shape.x), y: Math.round(shape.y), width: Math.round(shape.w), height: Math.round(shape.h) },
        captureBeyondViewport: false,
      })));
    } finally {
      await page.evaluate(`(() => {
        for (const [el, v] of (globalThis.__bossHiddenPagers || [])) el.style.visibility = v;
        delete globalThis.__bossHiddenPagers;
      })()`).catch(() => undefined);
    }
    if (image.height < 100 || image.width < 100) throw new Error('单帧简历截图尺寸异常');
    await writeFile(path, PNG.sync.write(image), { flag: 'wx' });
    traceResumeCapture('file-written', { mode: 'single-viewport', viewport: targetHeight, image: `${image.width}x${image.height}` });
    return 'captured';
  } finally {
    // 无论成败都还原原视口，不能改变用户窗口。
    await page.setViewport({
      width: original.iw, height: original.ih, deviceScaleFactor: original.dpr,
      isMobile: false, hasTouch: false, isLandscape: original.iw > original.ih,
    }).catch(() => undefined);
    await pause(500);
  }
}

/**
 * canvas 视口布局的完整截图：按整数滚动位置逐帧取 canvas 位图，以 translateY 为纵向拼接基准。
 * 首尾与相邻重叠区都用逐像素校验兜底，任何未对齐都直接失败而不是拼出一份错图。
 */
async function captureCanvasViewportResume(
  page: Page,
  frame: Frame,
  rootFrame: Frame,
  key: string,
  root: ElementHandle<Element>,
  path: string,
): Promise<void> {
  const readMetrics = async () => await rootFrame.evaluate(
    `((el) => ({ top: el.scrollTop, total: el.scrollHeight, client: el.clientHeight, x: el.getBoundingClientRect().x, y: el.getBoundingClientRect().y }))(globalThis[${key}])`,
  ) as { top: number; total: number; client: number; x: number; y: number };

  const setTop = async (target: number) => {
    await rootFrame.evaluate(`((el, t) => { el.scrollTop = t; })(globalThis[${key}], ${target})`);
    await pause(1_200);
  };

  const initial = await readMetrics();
  const client = Math.floor(initial.client);
  const total = initial.total;
  if (client <= 0) throw new Error('在线简历可视高度无效');

  // 整数步长 + 整数位置：亚像素滚动会让 canvas 的 translateY 取整，导致拼接基准漂移。
  const step = Math.floor(client * 0.65);
  if (step <= 0) throw new Error('在线简历滚动步长无效');
  const positions: number[] = [];
  for (let top = 0; top < total - client; top += step) positions.push(top);
  const lastTop = Math.floor(total - client);
  if (positions[positions.length - 1] !== lastTop) positions.push(lastTop);

  const frames: { translateY: number; image: PNG }[] = [];
  for (const top of positions) {
    await setTop(top);
    const probed = await probeCanvasViewport(page, frame, rootFrame, key);
    if (!probed) throw new Error('在线简历 canvas 在截图期间消失');
    const grab = await grabCanvasFrame(frame);
    if (!grab.image) {
      traceResumeCapture('canvas-tainted', { top });
      throw new CanvasTaintedError('在线简历 canvas 含跨域资源，无法读取位图');
    }
    frames.push({ translateY: grab.translateY, image: grab.image });
    traceResumeCapture('canvas-frame', { top, translateY: grab.translateY, bitmap: `${grab.image.width}x${grab.image.height}` });
    if (frames.length > 100) throw new Error('在线简历超过 100 屏，未确认到底，停止截图');
  }

  const first = frames[0]!;
  const probedFirst = await probeCanvasViewport(page, frame, rootFrame, key);
  const scale = probedFirst ? probedFirst.bitmapWidth / probedFirst.cssWidth : 0;
  if (!(scale > 0)) throw new Error('在线简历 canvas 位图比例无效');

  // 以 translateY 为基准逐帧校验重叠区，任何非零差异都视为拼接不可信。
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1]!, cur = frames[i]!;
    const offset = Math.round((cur.translateY - prev.translateY) * scale);
    const overlap = prev.image.height - offset;
    if (overlap < 24) continue;
    let different = 0, samples = 0;
    for (let y = 3; y + 5 < overlap - 3; y += 5) for (let x = 3; x + 5 < prev.image.width - 3; x += 5) {
      for (let c = 0; c < 3; c++) {
        let a = 0, b = 0;
        for (let dy = 0; dy < 5; dy++) for (let dx = 0; dx < 5; dx++) {
          a += prev.image.data[((offset + y + dy) * prev.image.width + x + dx) * 4 + c];
          b += cur.image.data[((y + dy) * cur.image.width + x + dx) * 4 + c];
        }
        samples++; if (Math.abs(a - b) / 25 > 20) different++;
      }
    }
    traceResumeCapture('canvas-overlap', { index: i, offset, overlap, differentRatio: samples ? different / samples : 0 });
    if (samples && different / samples > 0) {
      throw new Error(`在线简历分屏拼接不一致：第 ${i} 帧与前一帧重叠区差异 ${(different / samples * 100).toFixed(2)}%，停止生成`);
    }
  }

  const width = first.image.width;
  const height = Math.round(frames[frames.length - 1]!.translateY * scale) + first.image.height;
  if (width * height > MAX_PIXELS) throw new Error('完整简历截图超过像素上限');
  const output = new PNG({ width, height });
  output.data.fill(255);
  for (const item of frames) {
    const start = Math.round(item.translateY * scale);
    PNG.bitblt(item.image, output, 0, 0, item.image.width, item.image.height, 0, start);
  }

  // 还原到顶部，避免把查看器留在底部影响后续操作。
  await setTop(0);
  await writeFile(path, PNG.sync.write(output), { flag: 'wx' });
  traceResumeCapture('file-written', { bytes: PNG.sync.write(output).length, mode: 'canvas-viewport', frames: frames.length });
}

export async function captureResumeByWheel(page: Page, iframe: ElementHandle<Element>, path: string): Promise<void> {
  const frame = await iframe.contentFrame();
  if (!frame) throw new Error('无法读取在线简历 iframe 的滚动信息');
  // BOSS may size c-resume to its content and scroll its parent dialog instead.
  // Select the actual scroll surface before capture; never retry with a different mechanism.
  const parentFrame = iframe.frame;
  if (process.env.BOSS_CLI_TRACE === 'true' || process.env.BOSS_CLI_TRACE === '1') {
    // Read-only probe: record the real container shape before any capture assumption fails.
    const probe = await parentFrame.evaluate(`(() => {
      const vis = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 8 && r.height > 8 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const box = el => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) }; };
      const frames = [...document.querySelectorAll('iframe')].map(f => ({ src: (f.getAttribute('src') || '').slice(0, 90), visible: vis(f), ...box(f) })).slice(0, 12);
      const wraps = [...document.querySelectorAll('[class*="dialog"],[class*="popup"],[class*="drawer"]')]
        .slice(0, 12)
        .map(e => ({ cls: String(e.className).slice(0, 70), pos: getComputedStyle(e).position, hasCResume: !!e.querySelector('iframe[src*="c-resume"]'), ...box(e) }));
      const panels = [...document.querySelectorAll('.resume-middle-wrap')].map(e => ({ visible: vis(e), ...box(e) }));
      const self = [...document.querySelectorAll('iframe[src*="c-resume"]')].find(vis) || null;
      const ancestors = [];
      for (let n = self && self.parentElement; n && ancestors.length < 10; n = n.parentElement) {
        const s = getComputedStyle(n);
        ancestors.push({ cls: n.tagName + '.' + String(n.className).slice(0, 46), overflowY: s.overflowY,
          scrollH: n.scrollHeight, clientH: n.clientHeight, pos: s.position, ...box(n) });
      }
      return {
        url: location.href,
        cResumeAll: frames.filter(f => /c-resume/.test(f.src)).length,
        cResumeVisible: frames.filter(f => /c-resume/.test(f.src) && f.visible).length,
        frames, wraps, panels, ancestors,
      };
    })()`) as Record<string, unknown>;
    traceResumeCapture('dom-probe', probe);
  }

  const key = JSON.stringify('__bossResumeCapture_' + randomUUID().replaceAll('-', ''));
  const iframeScript = `(() => {
    const live = ${LIVE_RESUME_FRAME_FN};
    const items = Array.from(document.querySelectorAll('iframe[src*="c-resume"]')).filter(live);
    const active = items.filter(el => el.closest('.dialog-wrap.active'));
    const pick = active.length === 1 ? active : items;
    if (pick.length !== 1) throw new Error('可见在线简历 iframe 数量异常');
    return pick[0];
  })()`;
  const outerHandle = await parentFrame.evaluateHandle(`globalThis[${key}] = ((el) => {
    const roots = [];
    for (let node = el.parentElement; node; node = node.parentElement) {
      const s = getComputedStyle(node);
      if (/auto|scroll/.test(s.overflowY) && node.scrollHeight > node.clientHeight + 1) roots.push(node);
    }
    if (roots.length > 1) throw new Error('在线简历外层有多个滚动容器');
    return roots.length === 1 ? roots[0] : null;
  })(${iframeScript})`);
  const outer = outerHandle.asElement() as ElementHandle<Element> | null;
  if (!outer) { await outerHandle.dispose(); await parentFrame.evaluate(`delete globalThis[${key}]`); }
  const rootFrame = outer ? parentFrame : frame;
  const rootHandle = outer ? outerHandle : await frame.evaluateHandle(`globalThis[${key}] = ${RESUME_SCROLL_ROOT_SCRIPT}`);
  const root = rootHandle.asElement() as ElementHandle<Element> | null;
  if (!root) { await rootHandle.dispose(); throw new Error('未找到在线简历滚动容器'); }
  if (process.env.BOSS_CLI_TRACE === 'true' || process.env.BOSS_CLI_TRACE === '1') {
    const shape = await rootFrame.evaluate(`((el) => {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      const chain = [];
      for (let n = el; n && chain.length < 8; n = n.parentElement) chain.push(n.tagName + '.' + String(n.className).slice(0, 40));
      return { tag: el.tagName, cls: String(el.className).slice(0, 60), scrollTop: el.scrollTop,
        total: el.scrollHeight, client: el.clientHeight, overflowY: s.overflowY,
        isDocRoot: el === document.scrollingElement, rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        chain };
    })(globalThis[${key}])`) as Record<string, unknown>;
    traceResumeCapture('root-choice', { outer: !!outer, rootFrame: outer ? 'parent' : 'iframe', ...shape });
  }
  // 内嵌查看器的 canvas 固定视口布局：必须按 canvas 位图取帧，窗口截图会带入亚像素假差异。
  // 若简历里含跨域图片，canvas 会被污染而无法导出位图，此时退回下方原有的窗口截图逻辑
  // （回退路径改用整数 scrollTop，避免 canvas 取整位移造成假差异）。
  const canvasProbe = await probeCanvasViewport(page, frame, rootFrame, key);
  const canvasFixedViewport = !!canvasProbe;
  if (canvasProbe) {
    traceResumeCapture('capture-mode', { canvasViewport: canvasProbe });
    // 首选单屏：拉高视口让整份简历落进一屏，只截一帧。零滚动、零拼接、不依赖 canvas 导出。
    const single = await trySingleViewportCapture(page, rootFrame, key, path);
    if (single === 'captured') return;
    try {
      await captureCanvasViewportResume(page, frame, rootFrame, key, root, path);
      return;
    } catch (error) {
      if (!(error instanceof CanvasTaintedError)) throw error;
      traceResumeCapture('canvas-fallback', { reason: error.message });
      await rootFrame.evaluate(`((el) => { el.scrollTop = 0; })(globalThis[${key}])`).catch(() => undefined);
      await pause(600);
    }
  }
  const reportedObstructions = new Set<string>();
  const read = async (): Promise<Metrics> => {
    const sourceUrl = page.url();    const { obstructionMessages, ...metrics } = await rootFrame.evaluate(
      `${RESUME_SCROLL_METRICS_SCRIPT}(globalThis[${key}], ${JSON.stringify(sourceUrl)}, ${rootFrame === frame})`,
    ) as Metrics & { obstructionMessages: string[] };
    for (const detail of obstructionMessages) {
      if (reportedObstructions.has(detail)) continue;
      reportedObstructions.add(detail);
      // Warnings remain visible even without tracing, and never contaminate JSON stdout.
      console.error('[boss-cli][resume] 在线简历检测到固定/吸顶元素，继续截图并保留完整性校验；page=' + new URL(sourceUrl).pathname + '；' + detail);
    }
    return metrics;
  };
  let initialBox: { x: number; y: number; width: number; height: number } | undefined;
  const stable = async (): Promise<Metrics> => {
    let previous = await read(), unchanged = 0;
    for (let i = 0; i < 30; i++) {
      await pause(100);
      const current = await read();
      unchanged = JSON.stringify(current) === JSON.stringify(previous) ? unchanged + 1 : 0;
      if (unchanged >= 3) return current;
      previous = current;
    }
    throw new Error('在线简历滚动或布局持续变化，未能稳定');
  };
  const geometry = async (m: Metrics) => {
    const box = await (outer ? root : iframe).boundingBox();
    if (!box) throw new Error('在线简历 iframe 不可见');
    const border = await (outer ? rootFrame : parentFrame).evaluate(`((el) => ({ x: el.clientLeft, y: el.clientTop }))(${outer ? `globalThis[${key}]` : iframeScript})`) as { x: number; y: number };
    const clip = { x: box.x + border.x + (outer ? 0 : m.x), y: box.y + border.y + (outer ? 0 : m.y), width: m.width, height: m.height };
    const viewport = await page.evaluate('({ width: innerWidth, height: innerHeight, x: scrollX, y: scrollY })') as { width: number; height: number; x: number; y: number };
    if (viewport.x || viewport.y || clip.x < 0 || clip.y < 0 || clip.x + clip.width > viewport.width || clip.y + clip.height > viewport.height)
      throw new Error('在线简历截图区域超出当前视口，请调整窗口后重试');
    if (initialBox && JSON.stringify(initialBox) !== JSON.stringify(clip)) throw new Error('在线简历截图区域位置或尺寸发生变化');
    initialBox = clip;
    return clip;
  };
  const wheel = async (distance: number, m: Metrics) => {
    const clip = await geometry(m);
    await page.mouse.move(clip.x + clip.width / 2, clip.y + clip.height / 2);
    for (const deltaY of wheelDeltas(distance)) {
      await page.mouse.wheel({ deltaY });
      await pause(16 + Math.floor(Math.random() * 17));
    }
    return stable();
  };
  let hasScrolled = false;
  const scrollSegment = async (distance: number, m: Metrics) => {
    if (hasScrolled) {
      const waitMs = resumeScrollIntervalMs(), started = performance.now();
      traceResumeCapture('segment-wait-start', { waitMs });
      await pause(waitMs);
      traceResumeCapture('segment-wait-end', { elapsedMs: Math.round(performance.now() - started) });
    }
    hasScrolled = true;
    traceResumeCapture('segment-start', { top: m.top, distance });
    const result = await wheel(distance, m);
    traceResumeCapture('segment-end', { top: result.top });
    return result;
  };
  const moveTo = async (target: number) => {
    // canvas 固定视口布局下滚轮会产生亚像素 top（如 372.6667），使 canvas 只能取整位移，
    // 窗口截图的重叠区因此出现成片假差异。此处直接写整数 scrollTop，让位移落在整像素上。
    if (canvasFixedViewport) {
      await rootFrame.evaluate(`((el, t) => { el.scrollTop = t; })(globalThis[${key}], ${Math.round(target)})`);
      await pause(900);
      const m = await stable();
      if (Math.abs(m.top - Math.round(target)) > 0.5)
        throw new Error(`在线简历未滚动至目标位置：${target}，实际=${m.top}`);
      return m;
    }
    let m = await stable();
    for (let i = 0; Math.abs(m.top - target) > 0.5 && i < 100; i++) {
      const before = m.top;
      m = await scrollSegment(Math.sign(target - m.top) * Math.min(Math.abs(target - m.top), m.height * 0.65), m);
      if (Math.abs(m.top - before) < 0.5) throw new Error(`在线简历滚轮无响应：当前位置=${m.top}，目标=${target}`);
    }
    if (Math.abs(m.top - target) > 0.5) throw new Error(`在线简历未滚动至目标位置：${target}`);
    return m;
  };
  let failure: unknown;
  let result: Buffer | undefined;
  try {
    const waitMs = resumeReadingDelayMs(), started = performance.now();
    traceResumeCapture('reading-wait-start', { waitMs, scrollSurface: outer ? 'outer' : 'iframe' });
    await pause(waitMs);
    traceResumeCapture('reading-wait-end', { elapsedMs: Math.round(performance.now() - started) });
    // Do not classify an opening/loading overlay as a capture obstruction before
    // the promised initial reading pause. Persistent obstructions still fail.
    await stable();
    let m = await moveTo(0);
    const bodyClip = await geometry(m);
    const frameBox = await iframe.boundingBox();
    if (!frameBox) throw new Error('在线简历 iframe 不可见');
    if (outer) {
      const inner = await frame.evaluate('({height:innerHeight, width:innerWidth, total:document.scrollingElement.scrollHeight})') as {height:number;width:number;total:number};
      if (inner.total > inner.height + 1 || Math.abs(frameBox.x - bodyClip.x) > 1 || Math.abs(frameBox.y - bodyClip.y) > 1 ||
          Math.abs(frameBox.width - bodyClip.width) > 1 || Math.abs(frameBox.height - m.total) > 1)
        throw new Error('在线简历外层滚动区域与完整 iframe 边界不一致');
    }
    const viewport = await page.evaluate('({ width: innerWidth, height: innerHeight, pixelRatio: devicePixelRatio })') as { width: number; height: number; pixelRatio: number };
    if (!outer && (frameBox.x < 0 || frameBox.y < 0 || frameBox.x + frameBox.width > viewport.width || frameBox.y + frameBox.height > viewport.height))
      throw new Error('在线简历 iframe 未完整显示，无法保留顶部和底部信息');
    const shellBox = outer ? bodyClip : frameBox;
    const scale = viewport.pixelRatio;
    const shell = await captureVisibleRegion(page, shellBox, scale);
    traceResumeCapture('pixel-scale', { scale, cssWidth: shellBox.width, imageWidth: shell.width });
    const insetX = Math.round(bodyClip.x * scale) - Math.round(shellBox.x * scale);
    const insetY = Math.round(bodyClip.y * scale) - Math.round(shellBox.y * scale);
    const tiles: ResumeTile[] = [];
    let complete = false, pixels = 0;
    for (let i = 0; i < 100; i++) {
      const clip = await geometry(m);
      const image = outer && i === 0 ? shell : await captureVisibleRegion(page, clip, scale);
      const after = await read();
      if (JSON.stringify(m) !== JSON.stringify(after)) throw new Error('截图期间在线简历发生滚动或布局变化');
      pixels += image.width * image.height;
      if (pixels > MAX_PIXELS) throw new Error('简历分屏截图超过像素预算');
      tiles.push({ top: m.top, image });
      traceResumeCapture('tile', { index: i, top: m.top, height: m.height, total: m.total });
      if (Math.abs(m.top + m.height - m.total) <= 1) {
        await pause(750);
        const bottom = await stable();
        if (JSON.stringify(bottom) === JSON.stringify(m)) { complete = true; break; }
        throw new Error('到达底部后简历内容仍在变化，请待加载完成后重试');
      }
      const before = m;
      // canvas 固定视口布局按整数位置逐屏推进，避免亚像素滚动。
      const nextTop = canvasFixedViewport
        ? Math.min(Math.floor(m.top) + Math.floor(m.height * 0.65), Math.floor(m.total - m.height))
        : null;
      m = nextTop !== null
        ? await moveTo(nextTop)
        : await scrollSegment(Math.min(m.height * 0.65, m.total - m.height - m.top), m);
      if (m.top <= before.top + 0.5) throw new Error('在线简历滚轮无响应，停止截图');
      if (m.total !== before.total) throw new Error('简历高度在滚动时变化，请待加载完成后重试');
    }
    if (!complete) throw new Error('在线简历超过 100 屏，未确认到底，停止截图');
    const body = PNG.sync.read(stitchResumeTiles(tiles, m.width, m.height, m.total, scale));
    result = composeResumeFrame(shell, body, insetX, insetY, tiles[0].image.height);
  } catch (error) { failure = error; }
  finally { await rootHandle.dispose(); await rootFrame.evaluate(`delete globalThis[${key}]`); }
  if (failure) throw failure;
  if (!result) throw new Error('简历截图没有生成有效拼接结果');
  // Keep the final scroll position. Only a complete, verified image is written.
  await writeFile(path, result, { flag: 'wx' });
  traceResumeCapture('file-written', { bytes: result.length, scrollPosition: 'bottom' });
}
