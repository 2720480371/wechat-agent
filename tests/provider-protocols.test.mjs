import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { ProductStore, ProviderSchema } from '@napcat-wechat/core';
import { chat } from '../packages/napcat-wechat-core/dist/product/provider.js';
import { providerBase } from '../packages/napcat-wechat-core/dist/product/provider-http.js';
import { fixture, listen, closeHttp } from './product-support.mjs';

const key = 'ISOLATED_UNSAVED_API_KEY';
const message = [{ role: 'system', content: '测试人格' }, { role: 'user', content: '测试问题' }];
const tool = { type: 'function', function: { name: 'wechat_status', description: '只读', parameters: { type: 'object', properties: {}, additionalProperties: false } } };
const response = output => ({ status: 'completed', output });
const responseText = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const gemini = parts => ({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] });
async function endpoint(t, handler) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const call = { path: req.url, headers: req.headers, body: text ? JSON.parse(text) : undefined };
    calls.push(call); res.setHeader('Content-Type', 'application/json');
    await handler(call, res);
  });
  const port = await listen(server); t.after(() => closeHttp(server));
  return { base: `http://127.0.0.1:${port}`, calls };
}
const config = (kind, baseUrl, extra = {}) => ProviderSchema.parse({ name: '隔离协议验证', kind, baseUrl, model: 'native-test', apiKey: key, stream: true, tools: true, vision: true, ...extra });
async function sse(res, events, fragmented = false, named = false) {
  res.setHeader('Content-Type', 'text/event-stream');
  const bytes = Buffer.from(events.map(e => `${named ? `event: ${e.type}\r\n` : ''}data: ${JSON.stringify(e)}\r\n\r\n`).join(''));
  if (fragmented) for (let i = 0; i < bytes.length; i += 7) { res.write(bytes.subarray(i, i + 7)); await new Promise(r => setTimeout(r, 1)); }
  else res.write(bytes);
  res.end();
}

test('all four protocols discover actual draft models, use protocol auth and never save draft keys', async t => {
  const f = await fixture(t), before = readFileSync(f.store.file, 'utf8');
  for (const kind of ['openai', 'responses', 'anthropic', 'gemini']) {
    const ep = await endpoint(t, (c, res) => {
      assert.equal(c.body, undefined);
      if (kind === 'gemini') {
        assert.equal(c.headers['x-goog-api-key'], key);
        assert(!c.path.includes(key));
        res.end(JSON.stringify(c.path.includes('pageToken=next') ? { models: [{ name: 'models/gemini-b', displayName: 'Gemini B', supportedGenerationMethods: ['generateContent'] }] }
          : { models: [{ name: 'models/embedding-only', supportedGenerationMethods: ['embedContent'] }, { name: 'models/gemini-a', supportedGenerationMethods: ['generateContent'] }], nextPageToken: 'next' }));
      } else {
        assert.equal(kind === 'anthropic' ? c.headers['x-api-key'] : c.headers.authorization, kind === 'anthropic' ? key : `Bearer ${key}`);
        if (kind === 'anthropic') assert.equal(c.headers['anthropic-version'], '2023-06-01');
        res.end(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a', display_name: '模型 A' }, { id: 'model-b' }], ...(kind === 'anthropic' ? { has_more: !c.path.includes('after_id='), last_id: 'model-b' } : {}) }));
      }
    });
    const result = await f.api('providers/models', { kind, baseUrl: ep.base + (kind === 'gemini' ? '/v1beta' : kind === 'anthropic' ? '/v1' : '/v1/chat/completions/'), apiKey: key });
    assert.equal(result.models.length, 2); assert.equal(result.truncated, false);
    assert.equal(ep.calls[0].path.split('?')[0], kind === 'gemini' ? '/v1beta/models' : '/v1/models');
    assert.equal(readFileSync(f.store.file, 'utf8'), before);
    assert(!JSON.stringify(result).includes(key));
  }
});

test('draft discovery distinguishes auth/format/empty errors and preserves existing saved configuration', async t => {
  const f = await fixture(t); let status = 401, raw = 'PRIVATE_PROVIDER_ERROR ' + key;
  const ep = await endpoint(t, (_c, res) => { res.statusCode = status; res.end(raw); });
  const draft = { kind: 'openai', baseUrl: ep.base, apiKey: key };
  await assert.rejects(f.api('providers/models', draft), e => /401.*密钥/.test(e.message) && !e.message.includes(key));
  status = 200; raw = '<html>not an API</html>';
  await assert.rejects(f.api('providers/models', draft), /JSON/);
  raw = '{}'; await assert.rejects(f.api('providers/models', draft), /列表/);
  raw = '{"data":[]}'; assert.deepEqual((await f.api('providers/models', draft)).models, []);
  assert.equal(f.store.value.providers.length, 1);
});

test('stored key reuse is explicit, clear-key works, and changed origin cannot receive the old secret', async t => {
  const f = await fixture(t), ep = await endpoint(t, (c, res) => {
    assert.equal(c.headers.authorization, `Bearer ${key}`); res.end('{"data":[{"id":"saved"}]}');
  });
  const saved = await f.api('providers', { name: '已保存模型', baseUrl: ep.base + '/v1', apiKey: key, model: 'saved' });
  const publicSaved = f.store.public().providers.find(p => p.id === saved.id);
  assert(!JSON.stringify(publicSaved).includes(key));
  assert.equal((await f.api('providers/models', { ...publicSaved, apiKey: '' })).models[0].id, 'saved');
  for (const route of ['providers', 'providers/models', 'providers/preview']) {
    await assert.rejects(f.api(route, { ...publicSaved, baseUrl: 'http://127.0.0.1:1', apiKey: '', clearApiKey: 'not-a-boolean' }), /重新填写密钥/);
  }
  assert.equal(ep.calls.length, 1);
  await f.api('providers', { ...publicSaved, clearApiKey: true });
  assert.equal(f.store.value.providers.find(p => p.id === saved.id).apiKey, '');
});

test('native endpoints normalize complete URLs, preserve gateway paths and reject unsupported purpose mixes', () => {
  for (const [kind, url, expected] of [
    ['openai', 'https://x.test/proxy/v1/chat/completions/', 'https://x.test/proxy/v1'],
    ['responses', 'https://x.test/v1/responses', 'https://x.test/v1'],
    ['anthropic', 'https://x.test/proxy/v1/messages', 'https://x.test/proxy'],
    ['gemini', 'https://x.test', 'https://x.test/v1beta'],
    ['gemini', 'https://x.test/proxy/v1beta', 'https://x.test/proxy/v1beta'],
  ]) assert.equal(providerBase({ kind, baseUrl: url }), expected);
  for (const kind of ['anthropic', 'responses', 'gemini']) assert.throws(() => config(kind, 'https://x.test', { purposes: ['embedding'] }), /仅支持对话/);
  assert.throws(() => config('openai', 'https://x.test', { purposes: ['chat', 'rerank'] }), /独立用途/);
});

test('Responses uses native input, image, stateless encrypted reasoning and function output across real HTTP turns', async t => {
  const ep = await endpoint(t, (c, res) => {
    assert.equal(c.path, '/v1/responses'); assert.equal(c.body.store, false); assert(!('messages' in c.body));
    if (c.body.input.some(i => i.type === 'function_call_output')) {
      assert(c.body.input.some(i => i.type === 'reasoning' && i.encrypted_content === 'encrypted-test'));
      assert.equal(c.body.input.at(-1).call_id, 'call-test');
      res.end(JSON.stringify(response([responseText('工具结果已收到')])));
    } else {
      assert.equal(c.body.input[0].content[1].type, 'input_image');
      assert.equal(c.body.tools[0].name, 'wechat_status');
      res.end(JSON.stringify(response([{ type: 'reasoning', encrypted_content: 'encrypted-test' }, { type: 'function_call', call_id: 'call-test', name: 'wechat_status', arguments: '{}' }])));
    }
  });
  const p = config('responses', ep.base + '/v1'), input = [{ role: 'system', content: '测试人格' }, { role: 'user', content: [{ type: 'text', text: '图片测试' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }] }];
  const first = await chat(p, input, new AbortController().signal, { tools: [tool] });
  assert.equal(first.content, null); assert.equal(first.tool_calls[0].id, 'call-test');
  const second = await chat(p, [...input, first, { role: 'tool', tool_call_id: 'call-test', content: '{"online":false}' }], new AbortController().signal, { tools: [tool] });
  assert.equal(second.content, '工具结果已收到');
});

test('Gemini preserves native thought signatures and parallel tool results without exposing private thinking', async t => {
  const ep = await endpoint(t, (c, res) => {
    assert.equal(c.path, '/v1beta/models/native-test:generateContent'); assert.equal(c.headers['x-goog-api-key'], key);
    assert.equal(c.body.systemInstruction.parts[0].text, '测试人格');
    const last = c.body.contents.at(-1);
    if (last.parts.some(p => p.functionResponse)) {
      assert.equal(last.parts.length, 2);
      assert.equal(last.parts[0].functionResponse.id, 'gemini-call');
      assert.equal(c.body.contents.at(-2).parts[1].thoughtSignature, 'opaque-native-signature');
      res.end(JSON.stringify(gemini([{ text: '原生工具完成' }])));
    } else {
      assert.equal(last.parts[1].inlineData.mimeType, 'image/png');
      assert(c.body.tools[0].functionDeclarations[0].parametersJsonSchema);
      res.end(JSON.stringify(gemini([{ text: 'PRIVATE_THOUGHT', thought: true }, { functionCall: { name: 'wechat_status', args: {}, id: 'gemini-call' }, thoughtSignature: 'opaque-native-signature' }, { functionCall: { name: 'wechat_status', args: {} } }])));
    }
  });
  const p = config('gemini', ep.base + '/v1beta');
  const input = [message[0], { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }] }];
  const first = await chat(p, input, new AbortController().signal, { tools: [tool] });
  assert.equal(first.content, null); assert.equal(first.tool_calls.length, 2);
  const second = await chat(p, [...input, first, ...first.tool_calls.map(c => ({ role: 'tool', tool_call_id: c.id, content: '{}' }))], new AbortController().signal, { tools: [tool] });
  assert.equal(second.content, '原生工具完成'); assert(!second.content.includes('PRIVATE_THOUGHT'));
});

for (const kind of ['responses', 'gemini']) {
  test(`${kind} streams fragmented UTF-8/SSE text and aggregates native tools`, async t => {
    const ep = await endpoint(t, (_c, res) => sse(res, kind === 'responses' ? [
      { type: 'response.reasoning_text.delta', delta: 'PRIVATE_THOUGHT' },
      { type: 'response.output_text.delta', delta: '你好' }, { type: 'response.output_text.delta', delta: '，完成' },
      { type: 'response.completed', response: response([responseText('你好，完成'), { type: 'function_call', call_id: 'stream-call', name: 'wechat_status', arguments: '{}' }]) },
    ] : [
      { candidates: [{ content: { parts: [{ text: 'PRIVATE_THOUGHT', thought: true }, { text: '你好' }] } }] },
      gemini([{ text: '，完成' }, { functionCall: { name: 'wechat_status', args: {} }, thoughtSignature: 'stream-signature' }]),
    ], true));
    const text = [], p = config(kind, ep.base + (kind === 'gemini' ? '/v1beta' : '/v1'));
    const result = await chat(p, message, new AbortController().signal, { stream: true, tools: [tool], onText: delta => text.push(delta) });
    assert.equal(text.join(''), '你好，完成'); assert.equal(result.content, '你好，完成'); assert.equal(result.tool_calls.length, 1);
  });

  test(`${kind} rejects interrupted streams and honors cancellation without retries`, async t => {
    let cancelled = false;
    const ep = await endpoint(t, (_c, res) => {
      if (cancelled) { res.setHeader('Content-Type', 'text/event-stream'); res.flushHeaders(); return; }
      return sse(res, kind === 'responses' ? [{ type: 'response.output_text.delta', delta: '未完成' }] : [{ candidates: [{ content: { parts: [{ text: '未完成' }] } }] }]);
    });
    const p = config(kind, ep.base + (kind === 'gemini' ? '/v1beta' : '/v1'));
    await assert.rejects(chat(p, message, new AbortController().signal, { stream: true }), /完整|结束/);
    cancelled = true;
    const abort = new AbortController(), pending = chat(p, message, abort.signal, { stream: true });
    setTimeout(() => abort.abort(), 30); await assert.rejects(pending);
    assert.equal(ep.calls.length, 2);
  });

  test(`${kind} runs through ProductRuntime simulation and persists configuration without sending WeChat`, async t => {
    const ep = await endpoint(t, (_c, res) => res.end(JSON.stringify(kind === 'responses' ? response([responseText('隔离原生回复')]) : gemini([{ text: '隔离原生回复' }]))));
    const f = await fixture(t);
    const saved = await f.api('providers', { ...config(kind, ep.base + (kind === 'gemini' ? '/v1beta' : '/v1')), id: undefined, tools: false });
    await f.api('bots', { ...f.store.value.bots[0], providerId: saved.id, agent: false });
    await f.api('settings', { testMode: true });
    const result = await f.runtime.simulate('default-bot', '隔离测试，不外发');
    assert.equal(result.state, 'complete', result.error); assert.equal(result.text, '隔离原生回复'); assert.equal(f.backend.sends.length, 0);
    const reload = new ProductStore(f.store.file, f.config.value);
    assert.equal(reload.value.providers.find(p => p.id === saved.id).kind, kind);
    assert(!JSON.stringify(reload.public()).includes(key));
  });

  test(`${kind} executes an authorized read-only tool through the existing ProductRuntime pipeline`, async t => {
    const ep = await endpoint(t, (c, res) => {
      const hasResult = kind === 'responses' ? c.body.input.some(i => i.type === 'function_call_output') : c.body.contents.at(-1).parts.some(p => p.functionResponse);
      const result = kind === 'responses' ? response(hasResult ? [responseText('只读工具闭环完成')] : [{ type: 'function_call', call_id: 'runtime-call', name: 'wechat_status', arguments: '{}' }])
        : gemini(hasResult ? [{ text: '只读工具闭环完成' }] : [{ functionCall: { id: 'runtime-call', name: 'wechat_status', args: {} }, thoughtSignature: 'runtime-signature' }]);
      res.end(JSON.stringify(result));
    });
    const f = await fixture(t);
    const p = await f.api('providers', { ...config(kind, ep.base + (kind === 'gemini' ? '/v1beta' : '/v1')), id: undefined });
    await f.api('providers/test', { id: p.id, capability: 'tools' });
    await f.api('bots', { ...f.store.value.bots[0], providerId: p.id, agent: true });
    await f.api('settings', { testMode: true });
    const result = await f.runtime.simulate('default-bot', '调用只读状态工具，不外发');
    assert.equal(result.state, 'complete', result.error); assert.equal(result.text, '只读工具闭环完成'); assert.equal(f.backend.sends.length, 0);
    assert(result.tools.some(t => t.name === 'wechat_status'));
  });
}

test('Claude Messages SDK streams public text and aggregates actual native tool events', async t => {
  const ep = await endpoint(t, (c, res) => {
    assert.equal(c.path, '/v1/messages'); assert.equal(c.body.stream, true); assert.equal(c.body.tools[0].name, 'wechat_status');
    return sse(res, [
      { type: 'message_start', message: { id: 'fixture-claude', type: 'message', role: 'assistant', model: 'native-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude 协议' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'claude-call', name: 'wechat_status', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ], false, true);
  });
  const deltas = [], reply = await chat(config('anthropic', ep.base), message, new AbortController().signal, { stream: true, tools: [tool], onText: text => deltas.push(text) });
  assert.equal(reply.content, 'Claude 协议'); assert.equal(deltas.join(''), reply.content); assert.equal(reply.tool_calls[0].id, 'claude-call');
});

test('preview tests the unsaved model and stream without changing saved checks, secrets or configuration', async t => {
  const f = await fixture(t), before = readFileSync(f.store.file, 'utf8');
  const draft = { ...f.store.public().providers[0], id: undefined, name: '未保存检查', apiKey: 'NEW_DRAFT_KEY', stream: true };
  const result = await f.api('providers/preview', draft);
  assert.equal(result.ok, true); assert.equal(f.calls.at(-1).body.stream, true);
  assert.equal(readFileSync(f.store.file, 'utf8'), before);
  const ep = await endpoint(t, (_c, res) => { res.statusCode = 400; res.end(JSON.stringify({ error: { message: key } })); });
  await assert.rejects(f.api('providers/preview', { ...draft, kind: 'anthropic', baseUrl: ep.base, apiKey: key }), e => !e.message.includes(key));
  assert.equal(readFileSync(f.store.file, 'utf8'), before);
});
