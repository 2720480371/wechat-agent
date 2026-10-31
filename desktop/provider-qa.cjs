const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

// Isolated production-renderer acceptance. All model replies below are labelled local fixtures.
module.exports = async function providerQa({ window, server, origin, data }) {
  const out = path.join(data, 'storage/logs/provider-review'); fs.mkdirSync(out, { recursive: true });
  const report = { version: require('electron').app.getVersion(), packaged: require('electron').app.isPackaged, verification: 'isolated loopback protocol fixture; no cloud model or WeChat send', checks: [], captures: [] };
  let modelMode = 'normal';
  const calls = [];
  const model = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    calls.push({ path: req.url, method: req.method, at: Date.now() });
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') {
      if (modelMode === 'auth') { res.statusCode = 401; res.end('{"error":"QA-NONSECRET-KEY"}'); return; }
      if (modelMode === 'slow') await sleep(450);
      if (req.url.startsWith('/gemini/')) res.end(JSON.stringify({ models: [{ name: 'models/fixture-gemini', displayName: 'Gemini · 隔离协议样例', supportedGenerationMethods: ['generateContent'] }] }));
      else res.end(JSON.stringify({ data: Array.from({ length: 123 }, (_, i) => ({ id: 'fixture-model-' + String(i + 1).padStart(3, '0') })), has_more: false }));
      return;
    }
    const body = JSON.parse(raw), text = '隔离协议样例：请求已收到，非云模型验证。';
    if (req.url.endsWith('/responses')) res.end(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] }));
    else if (req.url.includes(':generateContent')) res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] }));
    else if (req.url.endsWith('/messages')) res.end(JSON.stringify({ id: 'fixture-msg', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
    else res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${model.address().port}`;
  const js = code => window.webContents.executeJavaScript(code);
  async function wait(code, timeout = 15000) { await js(`new Promise((resolve,reject)=>{const end=Date.now()+${timeout};const tick=()=>{if(${code})resolve();else if(Date.now()>end)reject(new Error('provider UI wait: '+${JSON.stringify(code)}));else setTimeout(tick,30)};tick()})`); }
  async function clickText(text) { await js(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)}).click()`); }
  async function value(selector, text) { await js(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});const type=el.tagName==='SELECT'?HTMLSelectElement:HTMLInputElement;Object.getOwnPropertyDescriptor(type.prototype,'value').set.call(el,${JSON.stringify(text)});el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));})()`); }
  async function shot(name) {
    await sleep(150); await js('document.fonts.ready.then(()=>true)');
    const metrics = await js(`({viewport:[innerWidth,innerHeight],overflow:document.documentElement.scrollWidth>innerWidth+1,focus:document.activeElement?.getAttribute('aria-label'),node:typeof require})`);
    assert.equal(metrics.overflow, false, name + ' overflow'); assert.equal(metrics.node, 'undefined');
    fs.writeFileSync(path.join(out, name + '.png'), (await window.webContents.capturePage()).toPNG()); report.captures.push({ name, ...metrics });
  }
  const protocol = 'select:has(option[value="responses"])';
  const address = '.editor-panel input[type="url"]';
  const key = 'input[aria-label="API Key"]';
  try {
    window.setMinimumSize(360, 500); window.setContentSize(1440, 1000);
    await window.loadURL(origin + '/admin/models'); await wait(`document.querySelector('h1')?.textContent==='模型提供商'`);
    const existing = server.product.store.value.providers.map(p => ({ id: p.id, kind: p.kind, model: p.model }));
    report.existingAfterRestart = existing;
    await clickText('添加模型'); await wait(`document.querySelector('.editor-panel')`);
    assert.equal(await js(`document.querySelectorAll(${JSON.stringify(protocol)}+' option').length`), 4);
    await shot('first-use');
    for (const [kind, suffix] of [['openai', '/compatible/v1'], ['responses', '/native/v1'], ['anthropic', '/claude'], ['gemini', '/gemini/v1beta']]) {
      if (kind !== 'openai') { await clickText('添加模型'); await wait(`document.querySelector('.editor-panel')`); }
      await value(protocol, kind); await value(address, base + suffix); await value(key, 'QA-NONSECRET-KEY');
      await js(`(()=>{const input=document.querySelector('input[aria-label="API Key"]');[...document.querySelectorAll('label')].find(l=>l.htmlFor===input.id).click()})()`);
      assert.equal(await js(`document.activeElement.getAttribute('aria-label')`), 'API Key');
      const before = server.product.store.value.providers.length;
      await clickText('获取模型'); await wait(`document.querySelector('.model-catalog-options button')`);
      assert.equal(server.product.store.value.providers.length, before, 'fetch must not save');
      if (kind === 'openai') {
        assert.equal(await js(`document.querySelectorAll('.model-catalog-options button').length`), 100);
        await value('input[aria-label="搜索模型"]', '123'); await wait(`document.querySelectorAll('.model-catalog-options button').length===1`); await shot('models-fetched');
      }
      await js(`document.querySelector('.model-catalog-options button').click()`); await wait(`!document.querySelector('.model-catalog').open`);
      assert.equal(await js(`document.activeElement.getAttribute('aria-label')`), '模型 ID');
      await clickText('检查当前配置'); await wait(`document.querySelector('.provider-preview .check-line')`);
      assert.equal(server.product.store.value.providers.length, before, 'preview must not save');
      await shot(kind + '-checked'); await clickText('保存模型'); await wait(`!document.querySelector('.editor-panel')`);
      const saved = server.product.store.value.providers.at(-1); assert.equal(saved.kind, kind); assert.equal(saved.name, saved.model);
      report.checks.push({ kind, modelDiscovery: true, unsavedPreview: true, actualRoute: calls.at(-1).path, saveThroughUi: true });
    }
    await shot('saved-protocols');
    // Edit existing model: blank key reuses the stored secret, switching protocol preserves custom URL.
    await js(`document.querySelectorAll('.object-main')[${existing.length}].click()`); await wait(`document.querySelector('.editor-panel')`);
    const savedAddress = await js(`document.querySelector(${JSON.stringify(address)}).value`);
    await value(protocol, 'responses'); assert.equal(await js(`document.querySelector(${JSON.stringify(address)}).value`), savedAddress);
    await value(protocol, 'openai'); await clickText('获取模型'); await wait(`document.querySelector('.model-catalog-options button')`);
    report.checks.push({ retainedKeyDiscovery: true, customUrlPreservedOnProtocolSwitch: true });
    await wait(`!document.querySelector('[data-sonner-toast][data-visible="true"]')`);
    report.checks.push({ previousSaveToastDismissedDuringEditing: true, apiKeyLabelFocus: true });
    await js(`document.querySelector('.model-catalog summary').click()`);
    modelMode = 'auth'; await clickText('获取模型'); await wait(`document.querySelector('.provider-model-picker [role="alert"]')`);
    assert.equal(await js(`document.body.innerText.includes('QA-NONSECRET-KEY')`), false); await shot('auth-error');
    modelMode = 'slow'; await clickText('获取模型'); await value(address, base + '/changed/v1'); await sleep(700);
    assert.equal(await js(`!!document.querySelector('.model-catalog')`), false); report.checks.push({ obsoleteDiscoveryDiscarded: true });
    await value(address, savedAddress); modelMode = 'normal';
    await js(`document.querySelector('button[aria-label="显示密钥"]').click()`); assert.equal(await js(`document.querySelector('input[aria-label="API Key"]').type`), 'text');
    await js(`document.querySelector('button[aria-label="隐藏密钥"]').click()`); assert.equal(await js(`document.querySelector('input[aria-label="API Key"]').type`), 'password');
    await clickText('获取模型'); await wait(`document.querySelector('.model-catalog-options button')`);
    await value('input[aria-label="搜索模型"]', '__empty__'); await wait(`document.querySelector('.model-catalog-options p')?.textContent==='没有匹配的模型'`); await shot('no-model-match');
    await value('input[aria-label="搜索模型"]', '001'); await wait(`document.querySelector('.model-catalog-options button')?.textContent.includes('fixture-model-001')`);
    window.focus(); window.webContents.focus(); await js(`document.querySelector('.model-catalog-options button').focus()`); await sleep(50);
    // CDP delivers trusted keyboard input even when Windows starts the acceptance process hidden.
    window.webContents.debugger.attach('1.3');
    try {
      await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    } finally { window.webContents.debugger.detach(); }
    await wait(`document.querySelector('input[aria-label="模型 ID"]').value==='fixture-model-001' && !document.querySelector('.model-catalog').open`);
    assert.equal(await js(`document.activeElement.getAttribute('aria-label')`), '模型 ID'); report.checks.push({ keyboardModelSelectionAndFocus: true, emptySearch: true, revealKey: true });
    for (const [name, width, height, zoom] of [['compact', 800, 760, 1], ['zoom150', 1440, 1000, 1.5], ['narrow', 390, 844, 1]]) {
      window.webContents.setZoomFactor(zoom); window.setContentSize(width, height); await js('scrollTo(0,0)'); await shot(name);
      await js(`document.querySelector('.editor-actions').scrollIntoView({block:'end'})`);
      assert.equal(await js(`(()=>{const r=document.querySelector('.editor-actions').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight+1})()`), true, name + ' actions reachable'); await shot(name + '-actions');
    }
    window.webContents.setZoomFactor(1); window.setContentSize(1440, 1000); await js('scrollTo(0,0)');
    await js(`document.querySelector('button[aria-label="切换深色主题"]').click()`); await shot('dark');
    await js(`document.querySelector('button[aria-label="切换浅色主题"]').click()`);
    await clickText('取消'); await window.loadURL(origin + '/admin/models'); await wait(`document.querySelectorAll('.object-main').length>=4`);
    const publicResult = await js(`fetch('/webui/api/product').then(r=>r.json())`); assert(!JSON.stringify(publicResult).includes('QA-NONSECRET-KEY'));
    const unauth = await fetch(origin + '/webui/api/product/providers/models', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); assert.equal(unauth.status, 401);
    report.checks.push({ rendererReloadPreserved: true, publicApiMasksKeys: true, unauthenticatedDiscoveryRejected: true });
    report.calls = calls; report.productIds = server.product.store.value.providers.map(p => p.id);
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  } catch (error) {
    fs.writeFileSync(path.join(out, 'failure.png'), (await window.webContents.capturePage()).toPNG());
    report.error = String(error); report.ui = await js(`({focus:document.activeElement?.outerHTML,model:document.querySelector('input[aria-label="模型 ID"]')?.value,open:document.querySelector('.model-catalog')?.open})`);
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2)); throw error;
  } finally { model.closeAllConnections(); await new Promise(resolve => model.close(resolve)); }
};
