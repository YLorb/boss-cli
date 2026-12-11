import type { Frame, Page } from 'puppeteer-core';
import { withBossSessionPage } from '../common/boss_session_page.js';

type FavoriteContext = { candidateId: string; pageUrl: string; hostUrl: string; recommend: boolean };
/** check 只读；add 只向「未收藏→已收藏」推进；remove 只向「已收藏→未收藏」推进。两者都不做反向翻转。 */
type FavoriteMode = 'check' | 'add' | 'remove';
type FavoriteReceipt = { status: string; clicked: boolean; favorited: boolean; busy: boolean; identityVerified: true; candidateId: string; rect: {x:number;y:number;width:number;height:number} };

const SIDEBAR_FAVORITE = '.resume-right-side .resume-simple-box .operation-button-list .like-icon-and-text';
const INLINE_FAVORITE = '.geek-base-info-wrap .operate > .interested';
const RECOMMEND_FOOTER_FAVORITE = '.resume-simple-box .communication.icon-coop-forward.shareReport .dialog-footer .pull-left .like-icon-and-text';

/** Select exactly one visible control across the supported layouts and click through the DOM. */
function favoriteScript(context: FavoriteContext, mode: FavoriteMode): string {
  const selectors = [SIDEBAR_FAVORITE, INLINE_FAVORITE];
  if (context.recommend) selectors.push(RECOMMEND_FOOTER_FAVORITE);
  return `(() => {
    const expected=${JSON.stringify(context)};
    const mode=${JSON.stringify(mode)},want=mode==='add';
    if(location.href!==expected.hostUrl||top.location.href!==expected.pageUrl)throw Error('收藏期间页面导航，停止');
    const visible=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
    const unique=(selector,root)=>{const nodes=[...root.querySelectorAll(selector)].filter(visible);if(nodes.length!==1)throw Error('收藏控件范围不唯一：'+selector+' count='+nodes.length);return nodes[0];};
    if(expected.recommend&&[...top.document.querySelectorAll('.resume-middle-wrap')].some(visible))throw Error('推荐页主文档出现非预期简历面板');
    const panel=unique('.resume-middle-wrap',document);
    const resumeFrame=unique('iframe[src*="c-resume"]',panel),resumeUrl=new URL(resumeFrame.src);
    if(resumeUrl.origin!=='https://www.zhipin.com'||!resumeUrl.pathname.startsWith('/web/frame/c-resume/'))throw Error('简历 iframe 来源不符');
    const button=unique(${JSON.stringify(selectors.join(', '))},panel);
    const inline=button.matches(${JSON.stringify(INLINE_FAVORITE)});
    const footer=expected.recommend&&button.matches(${JSON.stringify(RECOMMEND_FOOTER_FAVORITE)});
    const componentRoot=button.closest(inline?'.geek-base-info-wrap':'.resume-simple-box');
    const vm=componentRoot?.__vue__,props=vm?.$props;
    if(!props)throw Error('收藏按钮所属组件缺失');

    const ancestors=[],seen=new Set();
    for(let parent=vm.$parent;parent;parent=parent.$parent){
      if(seen.has(parent))throw Error('收藏组件父级关联循环');
      seen.add(parent);
      ancestors.push(parent);
    }
    const owners=ancestors.filter(parent=>parent.$options?.name==='ResumeRoot'&&
      (inline||footer||parent.handleInterested===props.handleInterested));
    if(owners.length!==1)throw Error('收藏请求组件关联不唯一：count='+owners.length);
    const owner=owners[0];
    let card,resume;
    if(inline){
      const sources=ancestors.filter(parent=>parent.$options?.name==='LibStandardResume');
      const source=sources[0];
      if(vm.$options?.name!=='GeekBaseInfoAnonymous'||props.showCollect!==true||sources.length!==1||
          ancestors.indexOf(source)>=ancestors.indexOf(owner))throw Error('简历星标组件关联不符');
      const listeners=owner._events?.interested;
      if(typeof vm.handleInterest!=='function'||!Array.isArray(listeners)||listeners.length!==1||
          typeof owner.handleInterested!=='function'||listeners[0]!==owner.handleInterested)throw Error('收藏处理函数关联缺失');
      card=source.$props?.currGeek?.geekCard;
      resume=source.$props?.resumeInfo;
    }else{
      if(footer ? vm.$options?.name!=='ResumeSimple'||typeof vm.setLikeStatus!=='function' : typeof props.handleInterested!=='function') {
        throw Error('收藏处理函数关联缺失');
      }
      card=props[expected.recommend?'dataSource':'geekInfo'];
      resume=props[expected.recommend?'personInfo':'resumeInfo'];
    }
    if(card?.encryptGeekId!==expected.candidateId||resume?.encryptGeekId!==expected.candidateId)throw Error('收藏候选人双 ID 核验失败');
    if(owner.resumeInfo?.encryptGeekId!==expected.candidateId)throw Error('收藏请求组件候选人 ID 不符');
    const component=inline?props.alreadyInterested:footer?vm.enshrineGeek:vm.alreadyInterested;
    if(![0,1,false,true].includes(component))throw Error('收藏组件状态缺失或未知');
    const favorited=component===1||component===true;
    if(inline){
      const state=owner.resumeInfo.alreadyInterested;
      const icon=unique('i.icon',button);
      if(![0,1,false,true].includes(state)||(state===1||state===true)!==favorited||
          button.getAttribute('aria-label')!==(favorited?'取消收藏':'收藏牛人')||
          button.classList.contains('already-interested')!==favorited||
          icon.classList.contains('iboss-xingbiao-mian')!==favorited||
          icon.classList.contains('iboss-xingbiao-xian')===favorited)throw Error('收藏文案、图标与组件状态不一致');
    }else{
      const label=unique('.btn-text',button).textContent.trim(),icon=unique('.like-icon',button);
      if(label!==(favorited?'已收藏':'收藏')||icon.classList.contains('like-icon-active')!==favorited)throw Error('收藏文案、图标与组件状态不一致');
    }
    const requestOwner=footer?vm:owner;
    if(typeof requestOwner.isLikeLoading!=='boolean')throw Error('收藏请求状态缺失或未知：component='+(footer?'ResumeSimple':'ResumeRoot')+' type='+typeof requestOwner.isLikeLoading);
    const busy=requestOwner.isLikeLoading,r=button.getBoundingClientRect();
    const result={status:favorited?'already-favorited':'not-favorited',clicked:false,favorited,busy,identityVerified:true,candidateId:expected.candidateId,rect:{x:r.x,y:r.y,width:r.width,height:r.height}};
    if(mode==='check')return result;
    if(busy)throw Error((want?'收藏':'取消收藏')+'请求正在进行，未点击');
    // 幂等：add 只推进到已收藏，remove 只推进到未收藏，绝不把另一方向翻转回来。
    if(favorited===want)return result;
    if(button.matches(':disabled,[disabled],[aria-disabled="true"]')||/disabled|forbid|ban/i.test(button.className)||getComputedStyle(button).pointerEvents==='none')throw Error((want?'收藏':'取消收藏')+'按钮不可用，未点击');
    const x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);
    if(x<0||y<0||x>=innerWidth||y>=innerHeight||!hit||(hit!==button&&!button.contains(hit)))throw Error('收藏按钮在视口外或被遮挡，未点击');
    if(expected.recommend){
      const frame=window.frameElement,fr=frame?.getBoundingClientRect();
      if(!frame||!fr)throw Error('推荐 iframe 关联缺失，未点击');
      const sx=fr.left+frame.clientLeft+x,sy=fr.top+frame.clientTop+y;
      if(sx<0||sy<0||sx>=top.innerWidth||sy>=top.innerHeight||top.document.elementFromPoint(sx,sy)!==frame)throw Error('推荐 iframe 被遮挡或在视口外，未点击');
    }
    button.click();return {...result,status:favorited?'unfavorite-clicked':'favorite-clicked',clicked:true};
  })()`;
}

/** 深度搜索页的收藏控件在 .ai-resume 查看器头部，与搜索/推荐页的 DOM 完全不同，独立实现。 */
function deepSearchFavoriteScript(context: FavoriteContext, mode: FavoriteMode): string {
  return `(() => {
    const expected=${JSON.stringify(context)};
    const mode=${JSON.stringify(mode)},want=mode==='add';
    if(location.href!==expected.pageUrl)throw Error('收藏期间页面导航，停止');
    if(location.origin!=='https://www.zhipin.com'||location.pathname.replace(/\\/+$/,'')!=='/web/chat/aiform')throw Error('当前不在深度搜索页');
    const visible=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
    const unique=(selector,root)=>{const nodes=[...root.querySelectorAll(selector)].filter(visible);if(nodes.length!==1)throw Error('收藏控件范围不唯一：'+selector+' count='+nodes.length);return nodes[0];};
    const viewer=unique('.ai-form-right .ai-resume',document);
    const vm=viewer.__vue__;
    if(!vm||vm.$options?.name!=='ai-resume')throw Error('深度搜索查看器组件不符');
    const data=vm.$data||{},info=vm.geekInfo||{};
    if(data.encryptGeekId!==expected.candidateId)throw Error('收藏候选人 ID 与查看器不符');
    if(info.encryptGeekId!==expected.candidateId)throw Error('收藏候选人双 ID 核验失败');
    if(typeof data.collected!=='boolean'||typeof data.isLikeLoading!=='boolean')throw Error('收藏状态缺失或未知');
    const iframe=unique('.content iframe[src*="c-resume"]',viewer),frameUrl=new URL(iframe.src);
    if(frameUrl.origin!=='https://www.zhipin.com'||!frameUrl.pathname.startsWith('/web/frame/c-resume/'))throw Error('简历 iframe 来源不符');
    const button=unique(':scope > .header .operation-top .btn-collect',viewer);
    const icon=unique('.like-icon',button);
    const favorited=data.collected===true;
    // 文案、图标与组件状态三重一致，避免误判成已收藏而跳过点击。
    if(icon.classList.contains('like-icon-active')!==favorited)throw Error('收藏图标与组件状态不一致');
    const busy=data.isLikeLoading,r=button.getBoundingClientRect();
    const result={status:favorited?'already-favorited':'not-favorited',clicked:false,favorited,busy,identityVerified:true,candidateId:expected.candidateId,rect:{x:r.x,y:r.y,width:r.width,height:r.height}};
    if(mode==='check')return result;
    if(busy)throw Error((want?'收藏':'取消收藏')+'请求正在进行，未点击');
    // 幂等：add 只推进到已收藏，remove 只推进到未收藏。
    if(favorited===want)return result;
    if(button.matches(':disabled,[disabled],[aria-disabled="true"],[inert]')||/disabled|forbid|ban/i.test(button.className)||getComputedStyle(button).pointerEvents==='none')throw Error((want?'收藏':'取消收藏')+'按钮不可用，未点击');
    const x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);
    if(x<0||y<0||x>=innerWidth||y>=innerHeight||!hit||(hit!==button&&!button.contains(hit)))throw Error((want?'收藏':'取消收藏')+'按钮在视口外或被遮挡，未点击');
    button.click();return {...result,status:favorited?'unfavorite-clicked':'favorite-clicked',clicked:true};
  })()`;
}

/** Explicit, current-resume-only favorite operation. add/remove 各自单向幂等，绝不反向翻转。 */
export async function favoriteResume(candidateId: string, mode: FavoriteMode = 'add'): Promise<string> {
  if(!candidateId.trim())throw Error('favorite 必须提供当前简历 candidate-id');
  if(!['check','add','remove'].includes(mode))throw Error('favorite 模式无效：'+mode);
  return withBossSessionPage(async page=>{
    const pageUrl=page.url(),url=new URL(pageUrl);
    const deepSearch=url.origin==='https://www.zhipin.com'&&url.pathname.replace(/\/+$/,'')==='/web/chat/aiform';
    if(!deepSearch&&(url.origin!=='https://www.zhipin.com'||!['/web/chat/search','/web/chat/recommend'].includes(url.pathname)))throw Error('favorite 仅支持当前搜索／推荐／深度搜索页已打开的简历，不自动导航');
    const recommend=url.pathname==='/web/chat/recommend';
    let host: Page|Frame=page;
    if(recommend){
      const elements=await page.$$('iframe[name="recommendFrame"]');
      if(elements.length!==1)throw Error('推荐 iframe 缺失或不唯一');
      const frame=await elements[0]!.contentFrame();
      if(!frame||frame.parentFrame()!==page.mainFrame())throw Error('推荐 iframe 父页面关联不符');
      const frameUrl=new URL(frame.url());
      if(frameUrl.origin!==url.origin||frameUrl.pathname.replace(/\/+$/,'')!=='/web/frame/recommend')throw Error('推荐 iframe 来源不符');
      host=frame;
    }
    const context={candidateId:candidateId.trim(),pageUrl,hostUrl:host.url(),recommend};
    const check=deepSearch?deepSearchFavoriteScript(context,'check'):favoriteScript(context,'check');
    const action=deepSearch?deepSearchFavoriteScript(context,mode):favoriteScript(context,mode);
    const want=mode==='add';
    let navigated=false,stage='precheck',clicked=false;
    const onNavigation=(frame:Frame)=>{if(frame===page.mainFrame()||frame===host)navigated=true;};
    const guard=()=>{if(navigated||page.url()!==pageUrl||host.url()!==context.hostUrl)throw Error('收藏期间页面导航，停止');};
    page.on('framenavigated',onNavigation);
    try {
      guard();
      stage=check?'check':(want?'atomic-check-and-click':'atomic-check-and-unclick');
      const result=await host.evaluate(action) as FavoriteReceipt;
      clicked=result.clicked;
      guard();
      const pageKind=deepSearch?'deep-search':recommend?'recommend':'search';
      if(!clicked)return JSON.stringify({...result,checkOnly:mode==='check',page:pageKind,coordinateSpace:deepSearch?'deep-search-viewer':recommend?'recommend-frame':'main-document'});
      stage='confirm';
      // 确认目标状态：add 要 true，remove 要 false。
      const handle=await host.waitForFunction(`(() => {
        try {const result=${check};return result.favorited===${JSON.stringify(want)}&&!result.busy?result:false;}
        catch(error){return {error:error.message};}
      })()`,{timeout:5000});
      try {const result=await handle.jsonValue() as FavoriteReceipt&{error?:string};if(result.error)throw Error(result.error);}
      finally {await handle.dispose();}
      guard();
      const after=await host.evaluate(check) as FavoriteReceipt;
      guard();
      if(after.favorited!==want||after.busy)throw Error((want?'收藏':'取消收藏')+'确认后状态变化');
      return JSON.stringify({...after,status:want?'favorited':'unfavorited',clicked:true,checkOnly:false,page:pageKind,coordinateSpace:deepSearch?'deep-search-viewer':recommend?'recommend-frame':'main-document'});
    }catch(error){
      throw Error(`收藏操作失败 candidateId=${context.candidateId} mode=${mode} stage=${stage} clicked=${clicked}；${error instanceof Error?error.message:String(error)}；原子点击阶段异常时动作可能未确认，不自动重试`);
    }finally{page.off('framenavigated',onNavigation);}
  },{ensureChatShell:false,ensureMenuList:false});
}
