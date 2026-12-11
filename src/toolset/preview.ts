/**
 * 在线简历预览：须在「推荐」页、「深度搜索 aiform」页或「常规搜索」页且列表已加载；不自动跳转，否则报错。
 */
import { openSearchResumeOnly } from './open-search-resume.js';
import type { Frame } from 'puppeteer-core';
import { resumeOcrRequest } from '../common/resume_ocr.js';
import { readRecommendCandidateId, assertRecommendResumeIdentity } from './recommend_identity.js';
import { visibleResumeFrame } from './search-greet.js';
import { join } from 'node:path';
import { ONLINE_RESUME_IFRAME_WAIT_MAX_MS } from '../browser/index.js';
import { withBossSessionPage } from '../common/boss_session_page.js';
import { captureResumeByWheel } from '../common/resume_scroll_capture.js';
import { ResumeFrameOpenError } from '../common/resume_frame_locator.js';
import { openDeepSearchResume, readDeepSearchResumeIdentity } from './deep-search-resume.js';
import {
  closeBossPaywallPopupIfPresent,
  describeBossPaywallPopupIfPresent,
  waitForCResumeIframeOrPaywall,
} from '../common/boss_paywall_popup.js';
import {
  captureCResumeIframeToFile,
  closeCResumePanel,
  safeResumeScreenshotFileBase,
  waitForVisibleCResumeIframeReady,
} from '../common/c_resume_capture.js';
import { ensureAppDataLayout, RESUME_SCREENSHOTS_DIR } from '../config.js';
import {
  ensureInDeepSearchPage,
  isBossChatAiFormUrl,
  readAiFormSelectedJobLabel,
} from './deep-search.js';
import {
  assertRecommendPageReadyForPreview,
  isBossChatRecommendUrl,
  openRecommendResumePreview,
  readCurrentRecommendJobLabel,
} from './recommend.js';
import {
  assertNormalSearchPageReadyForPreview,
  isBossChatSearchUrl,
  readNormalSearchSelectedJobLabel,
} from './normal-search.js';

export type PreviewOptions = {
  json?: boolean;
  candidateTarget: string;
  candidateId?: string;
  /** 深度搜索页专用：批次序号（0=最新匹配记录）与卡片序号，用于重名候选人唯一定位 */
  cardGroup?: number;
  cardIndex?: number;
  openOnly?: boolean;
  reopenOnFrameError?: boolean;
};

export async function runPreview(options: PreviewOptions): Promise<string> {
  let stage='precheck';
  const target = options.candidateTarget.trim();
  if (!target) {
    throw new Error('请提供候选人姓名。');
  }
  try {
    return await withBossSessionPage(async (page) => {
      const url = page.url();
      if(options.reopenOnFrameError && (!isBossChatSearchUrl(url)||!options.candidateId))throw Error('--reopen-on-frame-error 仅支持常规搜索并要求 --candidate-id');
      if (options.candidateId && !isBossChatSearchUrl(url) && !isBossChatRecommendUrl(url)) throw new Error('--candidate-id 仅支持常规搜索页或推荐页');
      let verifiedCandidateId: string | undefined;
      let resumeHost: Frame | undefined;
      let inlineResume: Frame | undefined;
      let recovery: unknown;
      if (options.openOnly && !isBossChatAiFormUrl(url)) {
        stage='open-frame';
        if (!isBossChatSearchUrl(url)) throw new Error('preview --open-only 当前仅支持常规搜索页或深度搜索页');
        const result = await openSearchResumeOnly(page, target, options.candidateId, options.reopenOnFrameError);
        return options.json ? JSON.stringify(result) : `在线简历已打开并核对：${target}；保持展开，未截图、未沟通`;
      }
      let jobLine: string;
      let job: string;
      let opened: boolean;

      if (isBossChatAiFormUrl(url)) {
        await ensureInDeepSearchPage(page);
        const label = await readAiFormSelectedJobLabel(page);
        job = label;
        jobLine = `当前岗位：${label}`;
        stage = 'open-inline-resume';
        try {
          const locator = options.cardGroup !== undefined && options.cardIndex !== undefined
            ? { group: options.cardGroup, index: options.cardIndex }
            : undefined;
          if (locator && !options.openOnly && !options.json) {
            throw new Error('--card-group/--card-index 仅在深度搜索页定位重名候选人，需同时给 --open-only 或 --json');
          }
          inlineResume = await openDeepSearchResume(page, target, locator);
        } catch (error) {
          if (error instanceof ResumeFrameOpenError) {
            const paywall = await describeBossPaywallPopupIfPresent(page);
            if (paywall) throw new Error(paywall, { cause: error });
          }
          throw error;
        }
        if (options.openOnly) {
          const identity = await readDeepSearchResumeIdentity(page);
          const result = { name: target, job, status: 'open', sourceUrl: url, resumePath: new URL(inlineResume.url()).pathname,
            ...(identity ? { candidateId: identity.candidateId } : {}),
            layout: 'inline', screenshot: false, closed: false };
          return options.json ? JSON.stringify(result) : `已打开深度搜索内嵌简历：${target}`;
        }
        opened = true;
      } else if (isBossChatRecommendUrl(url)) {
        const frame = await assertRecommendPageReadyForPreview(page);
        resumeHost=frame;
        job = options.json ? await readCurrentRecommendJobLabel(frame) : '';
        jobLine = '当前岗位：当前推荐列表';
        verifiedCandidateId = await readRecommendCandidateId(frame,target,options.candidateId);
        const resume = await visibleResumeFrame(page,frame,6_000);
        if(resume) {
          if(resume.parentFrame()!==frame) throw new Error('推荐简历 iframe 不属于当前推荐页，停止预览');
          await assertRecommendResumeIdentity(frame,verifiedCandidateId);
          opened = true;
        } else opened = await openRecommendResumePreview(frame,target,verifiedCandidateId);
      } else if (isBossChatSearchUrl(url)) {
        const frame = await assertNormalSearchPageReadyForPreview(page);
        const label = await readNormalSearchSelectedJobLabel(frame);
        job = label;
        jobLine = `当前岗位：${label}`;
        stage='open-frame';
        const result = await openSearchResumeOnly(page, target, options.candidateId, options.reopenOnFrameError);
        resumeHost=page.mainFrame();
        if('recovery' in result)recovery=result.recovery;
        verifiedCandidateId = result.candidateId;
        opened = true;
      } else {
        throw new Error('当前不在推荐列表页、深度搜索页或常规搜索页，无法预览候选人。');
      }

      if (!opened) {
        throw new Error('未在列表中找到该候选人，或点击未能打开简历预览。');
      }

      stage='ready-check';
      if (!inlineResume) {
        const outcome = await waitForCResumeIframeOrPaywall(page, ONLINE_RESUME_IFRAME_WAIT_MAX_MS,resumeHost);
        if (outcome !== 'iframe') {
          const paywall = await describeBossPaywallPopupIfPresent(page);
          await closeBossPaywallPopupIfPresent(page);
          if (paywall) throw new Error(paywall);
          throw new Error('点击后未出现在线简历 iframe（c-resume）。');
        }
        await waitForVisibleCResumeIframeReady(page, 6_000, resumeHost);
      }
      if(isBossChatRecommendUrl(url)) {
        const frame=await assertRecommendPageReadyForPreview(page);
        await readRecommendCandidateId(frame,target,verifiedCandidateId);
        const resume=await visibleResumeFrame(page,frame);
        if(!resume||resume.parentFrame()!==frame) throw new Error('推荐简历 iframe 不属于当前推荐页，停止预览');
        await assertRecommendResumeIdentity(frame,verifiedCandidateId!);
      }
      ensureAppDataLayout();
      const fileName = `preview-${safeResumeScreenshotFileBase(target)}-${Date.now()}.png`;
      const absPath = join(RESUME_SCREENSHOTS_DIR, fileName);

      stage='capture-keep-open';
      if (inlineResume) {
        const iframe = await inlineResume.frameElement();
        if (!iframe) throw new Error('深度搜索内嵌简历 iframe 已移除');
        try {
          await captureResumeByWheel(page, iframe, absPath);
        } finally {
          await iframe.dispose();
        }
      } else if (!await captureCResumeIframeToFile(page, absPath, {host:resumeHost,afterCapture:'keep-open'})) {
        await closeCResumePanel(page);
        throw new Error('在线简历 iframe 截图失败。');
      }

      const disclaimer =
        '说明：平台对在线简历的每日可查看次数有限，请按需使用、谨慎查看。';

      if (options.json) {
        // 深度搜索页的候选人 ID 只能从已打开的查看器组件读取，用于后续 favorite 身份核验。
        if (inlineResume && !verifiedCandidateId) {
          const identity = await readDeepSearchResumeIdentity(page);
          if (identity) verifiedCandidateId = identity.candidateId;
        }
        return JSON.stringify({ name: target, ...(verifiedCandidateId ? {candidateId: verifiedCandidateId, identityVerified:true} : {}), ...(recovery?{recovery}:{}), sourceUrl: url, job, path: absPath, type: 'online-resume-screenshot', closed:false, next:'await-agent-result', ocr: resumeOcrRequest(absPath) });
      }

      return [jobLine, `简历预览截图：${absPath}`, `OCR 待由 Agent 后台执行：ocr ${JSON.stringify(absPath)} --layout boss-online-resume --json`, '', disclaimer].join('\n');
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(`简历预览失败：stage=${stage}；candidateId=${options.candidateId||'未提供'}；${message}`,{cause:e});
  }
}
