import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {EventEmitter} from 'node:events';

let page;
mock.module('../dist/common/boss_session_page.js',{namedExports:{withBossSessionPage:async fn=>fn(page)}});
mock.module('../dist/common/ensure_page.js',{namedExports:{ensurePage:async()=>{}}});
mock.module('../dist/browser/index.js',{namedExports:{RESUME_PREVIEW_OPEN_GAP_MS:{min:0,max:0},sleepRandom:async()=>{}}});
const {runNormalSearch}=await import('../dist/toolset/normal-search.js');

function fixture(rejectInput=false) {
  const state={$options:{name:'SearchCandidatesIndex'},loadding$:false,isInitPage$:false,params$:{keywords:'',jobId:'job',page:1},renderList$:[]};
  class Input {
    value='';
    focus() {}
    getClientRects() { return [{}]; }
    closest() { return form; }
    dispatchEvent(event) {
      if (event.type === 'input' && rejectInput) this.value='旧词';
    }
  }
  const input=new Input();
  const button={
    getClientRects:()=>[{}],
    closest:()=>null,
    click() {
      const keyword=input.value;
      state.params$.keywords=keyword;
      const req={frame:()=>frame,url:()=>`https://www.zhipin.com/wapi/zpitem/web/boss/search/geeks.json?keywords=${encodeURIComponent(keyword)}&jobId=job&page=1`};
      page.emit('request',req);
      page.emit('response',{request:()=>req,ok:()=>true,json:async()=>({code:0,zpData:{geeks:[]}})});
    },
  };
  const form={__vue__:state,querySelectorAll:selector=>selector==='.icon-search'?[button]:[]};
  const sandbox={HTMLInputElement:Input,Event:class {constructor(type){this.type=type;}},getComputedStyle:()=>({visibility:'visible'}),
    document:{
      querySelector:selector=>selector==='.search-input'?input:selector==='.empty-tips'?{}:null,
      querySelectorAll:selector=>selector==='.search-container'?[form]:selector==='.search-input'?[input]:[],
    }};
  const waits=[];
  const frame={page:()=>page,url:()=> 'https://www.zhipin.com/web/frame/search',evaluate:async script=>vm.runInNewContext(script,sandbox),
    waitForFunction:async script=>{
      const result=vm.runInNewContext(script,sandbox);
      assert.equal(typeof result,'boolean','wait script must execute its predicate, not return a function');
      waits.push(result);
      if(!result)throw Error('keyword predicate did not match');
    }};
  page=Object.assign(new EventEmitter(),{waitForSelector:async()=>({contentFrame:async()=>frame})});
  return {input,waits};
}

test('keyword wait executes an escaped string predicate and returns the observed keyword',async()=>{
  const {input,waits}=fixture();
  const keyword='C++ "平台"';
  const result=JSON.parse(await runNormalSearch(keyword,true));
  assert.equal(input.value,keyword);
  assert.equal(result.keyword,keyword);
  assert.deepEqual(waits,[true,true]);
});

test('rejected keyword input stops before reading candidate results',async()=>{
  const {waits}=fixture(true);
  await assert.rejects(runNormalSearch('新词',true),/提交前搜索条件变化/);
  assert.deepEqual(waits,[true]);
});
