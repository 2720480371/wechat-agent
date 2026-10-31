import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { WebService } from '../packages/napcat-wechat-core/dist/product/web.js';
import { fixture, listen, closeHttp, until } from './product-support.mjs';

test('search credentials stay separate, survive restart, redact all secrets and invalidate stale checks', async t => {
  const f = await fixture(t);
  await f.api('settings', { exa: { apiKey: 'TEST_EXA_ONLY', tavilyApiKey: 'TEST_TAVILY_ONLY', deepseekApiKey: 'TEST_DEEPSEEK_ONLY', provider: 'tavily' } });
  assert.equal(f.store.public().settings.exa.apiKeyConfigured, true);
  assert(!JSON.stringify(f.store.public()).includes('TEST_'));
  assert(!f.store.safeError(new Error('TEST_EXA_ONLY TEST_TAVILY_ONLY TEST_DEEPSEEK_ONLY')).includes('TEST_'));
  f.store.value.checks.exa = { at: Date.now(), ok: true, detail: 'previous connection' };
  await f.api('settings', { exa: { provider: 'exa', apiKey: '  ', tavilyApiKey: '' } });
  assert.equal(f.store.value.checks.exa, undefined);
  const saved = JSON.parse(fs.readFileSync(f.store.file, 'utf8'));
  assert.equal(saved.settings.exa.apiKey, 'TEST_EXA_ONLY');
  assert.equal(saved.settings.exa.tavilyApiKey, 'TEST_TAVILY_ONLY');
  assert.equal(saved.settings.exa.deepseekApiKey, 'TEST_DEEPSEEK_ONLY');
  await f.api('settings', { exa: { clearTavilyApiKey: true } });
  assert.equal(f.store.value.settings.exa.tavilyApiKey, '');
  assert.equal(f.store.value.settings.exa.apiKey, 'TEST_EXA_ONLY');
  await f.api('settings', {exa:{provider:'deepseek', deepseekApiKey:'   '}});
  assert.equal(f.store.value.settings.exa.deepseekApiKey, 'TEST_DEEPSEEK_ONLY');
  assert.equal(f.store.public().settings.exa.apiKeyConfigured, true);
  await f.api('settings', {exa:{clearDeepseekApiKey:true}});
  assert.equal(f.store.value.settings.exa.deepseekApiKey, '');
  assert.equal(f.store.value.settings.exa.apiKey, 'TEST_EXA_ONLY');
  for (const exa of [{provider: 'unknown'}, {apiKey: 123}, {clearApiKey: 'yes'}, {clearTavilyApiKey: 1}, {clearDeepseekApiKey:'yes'}])
    await assert.rejects(f.api('settings', {exa}));
});

test('DeepSeek Search and Fetch use distinct official endpoints, codepoint limits and single-page response shape', async t => {
  const calls=[];
  const server=http.createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;
    calls.push({url:req.url,body:JSON.parse(raw)});
    assert.equal(req.headers.authorization,'Bearer TEST_DEEPSEEK_ONLY');
    assert.equal(req.headers['x-api-key'],undefined);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify(req.url.endsWith('/fetch') ? {title:'Page',content:'# Fetched article'}
      : {results:[{title:'Result',url:'https://example.com/deepseek',content:'',summary:'Verified summary fixture',snippet:'Short snippet',date:'2026-10-31T00:00:00Z',rerank_score:2.4}]}));
  });
  const port=await listen(server);t.after(()=>closeHttp(server));
  const f=await fixture(t);
  await f.api('settings',{exa:{enabled:true,provider:'deepseek',deepseekApiKey:'TEST_DEEPSEEK_ONLY'}});
  const client=new WebService(f.store,`http://127.0.0.1:${port}`),signal=new AbortController().signal;
  const [result]=await client.request('search','🔎'.repeat(128),signal);
  assert.equal(result.text,'Verified summary fixture');assert.equal(result.score,2.4);
  const url='https://example.com/'+ 'a'.repeat(560);
  const [page]=await client.request('contents',url,signal);
  assert.equal(page.text,'# Fetched article');assert.equal(page.url,url);
  assert.deepEqual(calls.map(c=>c.url),['/v1/tools/search','/v1/tools/fetch']);
  assert.equal(calls[0].body.need_content,true);assert.equal(calls[0].body.count,3);
  assert.equal(calls[0].body.ori_question,undefined);assert.equal(calls[0].body.localization,undefined);
  assert.equal(calls[1].body.url,url);
  await assert.rejects(client.request('search','🔎'.repeat(129),signal),/128.*Unicode/);
  assert.equal(calls.length,2);assert.equal(f.store.value.exaUsage.calls,2);
});

test('DeepSeek Fetch safety rejection and missing content are not misreported as bad API keys', async t=>{
  let status=403;
  const server=http.createServer((_req,res)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end('{"error":{"message":"TEST_DEEPSEEK_ONLY private"}}');});
  const port=await listen(server);t.after(()=>closeHttp(server));
  const f=await fixture(t);await f.api('settings',{exa:{enabled:true,provider:'deepseek',deepseekApiKey:'TEST_DEEPSEEK_ONLY'}});
  const client=new WebService(f.store,`http://127.0.0.1:${port}`),signal=new AbortController().signal;
  for(const [code,pattern] of [[403,/安全策略/],[404,/未能抓取/],[401,/密钥无效/],[402,/额度不足/],[429,/频繁/]]){
    status=code;await assert.rejects(client.request('contents','https://example.com',signal),e=>pattern.test(e.message)&&!e.message.includes('TEST_'));
  }
});

test('DeepSeek results participate in the existing AI workflow with bounded public queries and citations', async t=>{
  const queries=[];
  const server=http.createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;queries.push(JSON.parse(raw));res.setHeader('Content-Type','application/json');res.end(JSON.stringify({results:[{title:'News fixture',url:'https://example.com/news',content:'Public news',summary:'Summary',snippet:'Snippet',date:null,rerank_score:2}]}));});
  const port=await listen(server);t.after(()=>closeHttp(server));
  const f=await fixture(t,body=>{
    if(body.messages[0].content.includes('只提取检索'))return {content:'科'.repeat(140)};
    assert.equal(body.tools.find(tool=>tool.function.name==='exa_search').function.parameters.properties.query.maxLength,128);
    return {content:'已整理公开资料。'};
  });
  await f.api('settings',{testMode:true,exa:{enabled:true,provider:'deepseek',deepseekApiKey:'TEST_DEEPSEEK_ONLY'}});
  await f.api('bots',{...f.store.value.bots[0],network:'always'});
  f.runtime.web=new WebService(f.store,`http://127.0.0.1:${port}`);
  const result=await f.api('simulate',{botId:'default-bot',input:'请整理最新公开新闻'});
  assert.equal(result.state,'complete');assert.equal(result.sources[0].url,'https://example.com/news');
  assert.equal(queries[0].query.length,128);assert.equal(f.backend.sends.length,0);
});

test('an in-flight connection check cannot mark a different search provider as verified', async t => {
  let respond;
  const server = http.createServer((_req, res) => { respond = () => {res.setHeader('Content-Type','application/json');res.end(JSON.stringify({results:[{url:'https://example.com',content:'fixture'}]}));}; });
  const port = await listen(server); t.after(() => closeHttp(server));
  const f = await fixture(t);
  await f.api('settings',{exa:{provider:'tavily',tavilyApiKey:'TEST_TAVILY_ONLY'}});
  f.runtime.web = new WebService(f.store, `http://127.0.0.1:${port}`);
  const pending = f.api('exa/test',{});
  await until(() => !!respond);
  await f.api('settings',{exa:{provider:'exa'}});
  respond();
  await assert.rejects(pending, /配置已改变/);
  assert.equal(f.store.value.checks.exa, undefined);
});

test('Tavily search and extract use official HTTP shapes and never send the Exa credential', async t => {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    calls.push({url: req.url, body: JSON.parse(raw)});
    assert.equal(req.headers.authorization, 'Bearer TEST_TAVILY_ONLY');
    assert.equal(req.headers['x-api-key'], undefined);
    assert(!raw.includes('TEST_EXA_ONLY'));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({results: req.url === '/search'
      ? [{url:'https://example.com/news', title:'Search fixture', content:'public result', published_date:'2026-10-31'}]
      : [{url:'https://example.com/news', raw_content:'extracted page'}], failed_results: []}));
  });
  const port = await listen(server); t.after(() => closeHttp(server));
  const f = await fixture(t);
  await f.api('settings', {exa:{enabled:true,provider:'tavily',apiKey:'TEST_EXA_ONLY',tavilyApiKey:'TEST_TAVILY_ONLY',numResults:4}});
  const client = new WebService(f.store, `http://127.0.0.1:${port}`);
  const signal = new AbortController().signal;
  const [result] = await client.request('search', 'public query', signal);
  assert.equal(result.text, 'public result'); assert.equal(result.publishedAt, '2026-10-31');
  const [page] = await client.request('contents', result.url, signal);
  assert.equal(page.text, 'extracted page');
  assert.deepEqual(calls.map(c=>c.url), ['/search','/extract']);
  assert.equal(calls[0].body.max_results, 4);
  assert.deepEqual(calls[1].body.urls, ['https://example.com/news']);
  assert.equal(f.store.value.exaUsage.calls, 2);
  await f.api('settings', {network:false});
  await assert.rejects(client.request('search','query',signal), /关闭/);
  assert.equal(calls.length, 2);
});

test('Tavily HTTP, malformed response and extraction failures remain visible without leaking server bodies', async t => {
  let status = 401, raw = {error:'TEST_TAVILY_ONLY private error body'}, calls = 0;
  const server = http.createServer((_req,res) => { calls++;res.writeHead(status, {'Content-Type':'application/json'});res.end(JSON.stringify(raw)); });
  const port = await listen(server); t.after(() => closeHttp(server));
  const f = await fixture(t);
  await f.api('settings',{exa:{enabled:true,provider:'tavily',tavilyApiKey:'TEST_TAVILY_ONLY'}});
  const client = new WebService(f.store, `http://127.0.0.1:${port}`), signal = new AbortController().signal;
  for (const [code, expected] of [[401,/密钥无效/],[432,/额度不足/],[429,/频繁/],[200,/不符合协议/]]) {
    status = code;
    await assert.rejects(client.request('search','query',signal), e => expected.test(e.message) && !e.message.includes('TEST_') && !e.message.includes('private'));
  }
  raw = {results:[],failed_results:[{error:'TEST_TAVILY_ONLY'}]};
  await assert.rejects(client.request('contents','https://example.com/missing',signal), /未取得网页正文/);
  raw = {results:[{url:'javascript:alert(1)',content:'unsafe'}]};
  await assert.rejects(client.request('search','query',signal), /不符合协议/);
  assert.equal(calls, 6, 'no automatic retries');
});

test('Tavily timeout, cancellation and shared daily cap do not restart or silently switch providers', async t => {
  let calls = 0;
  const server = http.createServer(() => { calls++; });
  const port = await listen(server); t.after(() => closeHttp(server));
  const f = await fixture(t);
  await f.api('settings',{exa:{enabled:true,provider:'tavily',tavilyApiKey:'TEST_TAVILY_ONLY',timeoutMs:1000,dailyLimit:2}});
  const client = new WebService(f.store, `http://127.0.0.1:${port}`);
  await assert.rejects(client.request('search','query',new AbortController().signal), /超时/);
  const abort = new AbortController();
  const pending = client.request('search','query',abort.signal);
  setTimeout(()=>abort.abort(),30);
  await assert.rejects(pending, /取消/);
  await f.api('settings',{exa:{provider:'exa',apiKey:'TEST_EXA_ONLY'}});
  await assert.rejects(client.request('search','query',new AbortController().signal), /今日.*上限/);
  assert.equal(calls, 2);
  assert.equal(f.store.value.exaUsage.calls, 2);
});
