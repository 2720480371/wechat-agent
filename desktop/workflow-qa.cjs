const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { dialog, app } = require('electron');

module.exports = async function workflowQa({ window, server, origin, data }) {
  const out = path.join(data, 'storage/logs/workflow-review'); fs.mkdirSync(out, { recursive: true });
  const markerFile = path.join(out, 'fixture-ids.json');
  const restart = process.env.NAPCAT_DESKTOP_TEST === 'workflow-restart';
  const report = { version: app.getVersion(), packaged: app.isPackaged, restart, verification: 'labelled UI fixtures; native export writes a real isolated Markdown file; no model or WeChat sends', checks: [], captures: [] };
  const js = code => window.webContents.executeJavaScript(code);
  async function wait(code, timeout = 15000) { await js(`new Promise((resolve,reject)=>{const end=Date.now()+${timeout};const tick=()=>{if(${code})resolve();else if(Date.now()>end)reject(new Error('workflow wait: '+${JSON.stringify(code)}));else setTimeout(tick,35)};tick()})`); }
  async function value(selector, text) { await js(`(()=>{const el=document.querySelector(${JSON.stringify(selector)}),type=el.tagName==='TEXTAREA'?HTMLTextAreaElement:el.tagName==='SELECT'?HTMLSelectElement:HTMLInputElement;Object.getOwnPropertyDescriptor(type.prototype,'value').set.call(el,${JSON.stringify(text)});el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));})()`); }
  async function clickText(text) { await js(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)}).click()`); }
  async function menu(text) { await js(`document.querySelector('button[aria-label="对话操作"]').focus();document.querySelector('button[aria-label="对话操作"]').click()`); await wait(`document.querySelector('#conversation-actions').matches(':popover-open')`); if (text) await clickText(text); }
  async function shot(name) {
    await sleep(150); const metrics = await js(`({viewport:[innerWidth,innerHeight],overflow:document.documentElement.scrollWidth>innerWidth+1,inputVisible:document.querySelector('#agent-prompt').getBoundingClientRect().bottom<=innerHeight,node:typeof require})`);
    assert.equal(metrics.overflow, false, name + ' overflow'); assert.equal(metrics.node, 'undefined');
    fs.writeFileSync(path.join(out, name + '.png'), (await window.webContents.capturePage()).toPNG()); report.captures.push({ name, ...metrics });
  }
  const originalSaveDialog = dialog.showSaveDialog;
  const originalCodex = server.agents.codex;
  try {
    window.setMinimumSize(360, 500); window.setContentSize(1440, 950);
    if (restart) {
      const ids = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
      await wait(`document.querySelector('.chat-context h2')?.textContent==='项目复盘 · 隔离验收'`);
      assert.equal(await js(`document.querySelector('#agent-prompt').value`), '退出重启后仍需保留的草稿');
      assert.equal(server.agents.conversation(ids.target).title, '项目复盘 · 隔离验收');
      assert.equal(server.agents.tasks.length, ids.taskCount);
      assert.equal(await js(`document.querySelectorAll('.conversation-turn').length`), 2);
      await shot('restart-restored'); report.checks.push({ draftAndSelectionSurvivedProcessRestart: true, noAutomaticTaskReplay: true, titlePersisted: true });
    } else {
      const base = server.agents.createConversation({}), now = Date.now();
      const rows = Array.from({ length: 260 }, (_, i) => ({ ...base, id: randomUUID(), title: `隔离历史样例 ${i + 1}`, updatedAt: now - 500000 + i }));
      server.agents.conversations.push(...rows);
      const target = rows[0];
      const task = (prompt, result, more = {}) => ({ id: randomUUID(), conversationId: target.id, agent: 'codex', cwd: server.agents.conversation(target.id).workspace.cwd, mode: 'read-only', state: 'completed', createdAt: now, source: 'desktop', threadId: 'ui-fixture-not-native-thread', result, prompt, events: [{ seq: 1, time: now, type: 'state', text: 'UI fixture, not native execution' }], ...more });
      server.agents.tasks.push(task('[隔离协议样例] 分析一个工作流程', '这是隔离 UI 验收样例，不是真实 Agent 执行。\n\nolder-answer-marker-033\n\n' + Array.from({ length: 35 }, (_, i) => `### 流程观察 ${i + 1}\n\n保留输入、明确权限、反馈过程，并让结果可以复用。`).join('\n\n')));
      server.agents.tasks.push(task('[隔离协议样例] 被中断的下一轮', '这是中断时已收到的正文。', { state: 'interrupted', error: '隔离样例：未自动重放，请检查上次操作结果' }));
      for (const row of server.agents.tasks) server.agents.event(row, 'fixture', 'isolated workflow fixture');
      server.agents.contextDirty = true; await server.agents.close();
      const elapsed = [];
      for (let i = 0; i < 5; i++) { const at = performance.now(); server.agents.conversationPage({ search: 'older-answer-marker-033', limit: 50 }); elapsed.push(performance.now() - at); }
      report.historyMeasurement = { conversations: server.agents.conversations.length, samplesMs: elapsed, claim: 'single isolated dataset; not a before/after benchmark' };
      await window.loadURL(origin + '/'); await wait(`document.querySelectorAll('.chat-history-row').length===50`);
      report.indexPayload = await js(`(async()=>{const legacy=await fetch('/webui/api/agents').then(r=>r.json()),compact=await fetch('/webui/api/agents?history=off').then(r=>r.json());return {legacyBytes:new TextEncoder().encode(JSON.stringify(legacy)).length,compactBytes:new TextEncoder().encode(JSON.stringify(compact)).length,legacyConversations:legacy.conversations.length,compactConversations:compact.conversations.length,compactTasks:compact.tasks.length}})()`);
      assert.equal(report.indexPayload.compactConversations, 0); assert.equal(report.indexPayload.compactTasks, 0);
      await clickText('加载更多'); await wait(`document.querySelectorAll('.chat-history-row').length===100`);
      report.checks.push({ historyPagination: true });
      await value('#agent-prompt', '还没发出的新对话草稿');
      await window.loadURL(origin + '/admin/preferences'); await wait(`document.querySelector('.settings-directory')`);
      await window.loadURL(origin + '/'); await wait(`document.querySelector('#agent-prompt')?.value==='还没发出的新对话草稿'`);
      report.checks.push({ draftSurvivedRouteUnmount: true });
      await value('input[aria-label="搜索对话"]', 'older-answer-marker-033'); await wait(`document.querySelectorAll('.chat-history-row').length===1`);
      await shot('search-entire-history'); await js(`document.querySelector('.chat-history-row').click()`); await wait(`document.querySelectorAll('.conversation-turn').length===2`);
      assert.equal(await js(`document.querySelector('#agent-prompt').value`), '');
      await value('#agent-prompt', '这段对话独立保存的草稿');
      await clickText('新对话'); await wait(`document.querySelector('#agent-prompt').value==='还没发出的新对话草稿'`);
      await js(`document.querySelector('.chat-history-row').click()`); await wait(`document.querySelector('#agent-prompt').value==='这段对话独立保存的草稿'`);
      report.checks.push({ answerSearchBeyond200: true, draftsSeparatePerConversation: true });
      await menu('重命名'); await wait(`document.querySelector('input[aria-label="对话名称"]')`);
      await value('input[aria-label="对话名称"]', '项目复盘 · 隔离验收'); await js(`document.querySelector('.conversation-rename').requestSubmit()`);
      await wait(`document.querySelector('.chat-context h2').textContent==='项目复盘 · 隔离验收' && !document.querySelector('.conversation-rename')`);
      await menu(); await shot('conversation-menu'); await js(`document.querySelector('#conversation-actions').hidePopover()`);
      const exportFile = path.join(out, 'exported-conversation.md');
      dialog.showSaveDialog = async () => ({ canceled: true }); await menu('导出 Markdown'); await sleep(150); assert(!fs.existsSync(exportFile));
      dialog.showSaveDialog = async (_w, options) => { assert.equal(options.filters[0].extensions[0], 'md'); return { canceled: false, filePath: exportFile }; };
      await menu('导出 Markdown'); await wait(`[...document.querySelectorAll('[data-sonner-toast]')].some(t=>t.textContent.includes('对话已导出'))`);
      const markdown = fs.readFileSync(exportFile, 'utf8'); assert(markdown.includes('older-answer-marker-033') && markdown.includes('项目复盘 · 隔离验收'));
      assert(!markdown.includes('这段对话独立保存的草稿') && !markdown.includes('UI fixture, not native execution'));
      assert.equal(await js(`window.desktop.exportConversation('../arbitrary-path').then(()=>false,()=>true)`), true);
      const cookie = (await window.webContents.session.cookies.get({ url: origin, name: 'napcat_admin' }))[0];
      await window.webContents.session.cookies.remove(origin, 'napcat_admin');
      assert.equal(await js(`window.desktop.exportConversation(${JSON.stringify(target.id)}).then(()=>false,()=>true)`), true);
      await window.webContents.session.cookies.set({ url: origin, name: cookie.name, value: cookie.value, path: '/', httpOnly: true, sameSite: 'strict' });
      report.checks.push({ renameThroughUi: true, nativeExportWritten: true, cancelledExportWritesNothing: true, draftAndRawLogsExcluded: true, arbitraryExportIdRejected: true });
      report.checks.push({ exportRequiresAdministratorSession: true });
      await menu('归档对话'); await wait(`document.querySelector('.archived-notice')`); assert.equal(await js(`document.querySelector('.execute-button').disabled`), true);
      await clickText('已归档'); await wait(`document.querySelector('.chat-history-row')?.textContent.includes('项目复盘')`); await shot('archived');
      await js(`document.querySelector('.archived-notice button').click()`); await wait(`!document.querySelector('.archived-notice')`); await clickText('最近');
      assert.equal(server.agents.conversation(target.id).turns.length, 2); report.checks.push({ archiveAndRestoreWithoutTaskDeletion: true });
      // Re-edit is deliberately not a Run button, and must not replace an existing new-chat draft.
      const before = server.agents.tasks.length; await clickText('重新编辑'); await sleep(100);
      assert.equal(await js(`document.querySelector('#agent-prompt').value`), '这段对话独立保存的草稿');
      await clickText('新对话'); await value('#agent-prompt', ''); await js(`document.querySelector('.chat-history-row').click()`); await wait(`document.querySelectorAll('.conversation-turn').length===2`);
      await clickText('重新编辑'); await wait(`document.querySelector('#agent-prompt').value.includes('被中断的下一轮') && !document.querySelector('.conversation-turn')`);
      assert.equal(server.agents.tasks.length, before); report.checks.push({ reeditPreservesOtherDrafts: true, reeditDoesNotExecute: true });
      await value('#agent-prompt', ''); await js(`document.querySelector('.chat-history-row').click()`); await wait(`document.querySelector('.chat-context h2').textContent==='项目复盘 · 隔离验收'`);
      await js(`document.querySelector('.chat-scroll').scrollTop=0`); await wait(`document.querySelector('.jump-latest')`);
      const oldTop = await js(`document.querySelector('.chat-scroll').scrollTop`);
      const last = server.agents.tasks.at(-1); server.agents.event(last, 'output', '隔离增量，不是真实执行'); await sleep(400);
      assert.equal(await js(`document.querySelector('.chat-scroll').scrollTop`), oldTop);
      await clickText('回到最新'); await wait(`!document.querySelector('.jump-latest')`); report.checks.push({ updatesDoNotStealReadingPosition: true, jumpLatest: true });
      await js(`window.__originalSetItem=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(k.startsWith('workbench-chat-v1:draft:'))throw new DOMException('isolated quota','QuotaExceededError');return window.__originalSetItem.call(this,k,v)};true`);
      await value('#agent-prompt', '存储错误时当前输入也不能丢'); await wait(`document.querySelector('.agent-chat>.task-error')`); assert.equal(await js(`document.querySelector('#agent-prompt').value`), '存储错误时当前输入也不能丢'); await shot('draft-storage-error');
      await js(`Storage.prototype.setItem=window.__originalSetItem;true`); await value('#agent-prompt', '退出重启后仍需保留的草稿'); await wait(`!document.querySelector('.agent-chat>.task-error')`);
      report.checks.push({ quotaErrorVisibleAndInputPreserved: true, storageRecoveryClearsWarning: true });
      // Exercise the real admission/receipt pipeline with an explicitly substituted executor, not a cloud model.
      let executions = 0;
      server.agents.codex = async task => { executions++; task.threadId = 'labelled-receipt-fixture'; task.result = '隔离回执样例：非真实模型执行。'; server.agents.finish(task, 'completed'); };
      await clickText('新对话'); await value('#agent-prompt', '[隔离回执样例] 不得重复执行');
      await js(`window.__receiptFetch=window.fetch;window.fetch=async(...args)=>{const response=await window.__receiptFetch(...args);if(String(args[0]).endsWith('/messages')){window.__receiptHeld=true;await new Promise(()=>{});}return response;};true`);
      await js(`document.querySelector('.execute-button').click()`); await wait(`window.__receiptHeld===true`);
      const admitted = server.agents.tasks.at(-1); assert(admitted.requestId); assert.equal(executions, 1);
      await value('#agent-prompt', '回执丢失时保留后来输入的新草稿'); await window.loadURL(origin + '/');
      await wait(`document.querySelector('#agent-prompt')?.value==='回执丢失时保留后来输入的新草稿' && document.querySelector('.agent-markdown')?.textContent.includes('隔离回执样例')`);
      const duplicate = await js(`fetch('/webui/api/agents/conversations/${admitted.conversationId}/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify({ prompt: admitted.prompt, requestId: admitted.requestId, skillPaths: [] })})}).then(r=>r.json())`);
      assert.equal(duplicate.id, admitted.id); assert.equal(executions, 1); server.agents.codex = originalCodex;
      report.checks.push({ lostReceiptReloadPreservesNewDraft: true, duplicateReceiptDoesNotExecuteTwice: true, verification: 'real UI/admission with labelled substituted executor' });
      await value('input[aria-label="搜索对话"]', '项目复盘'); await wait(`document.querySelector('.chat-history-row')?.textContent.includes('项目复盘')`); await js(`document.querySelector('.chat-history-row').click()`);
      await wait(`document.querySelector('#agent-prompt').value==='退出重启后仍需保留的草稿' && document.querySelectorAll('.conversation-turn').length===2`);
      for (const [name, width, height, zoom] of [['desktop', 1440, 950, 1], ['compact', 800, 760, 1], ['zoom150', 1440, 950, 1.5], ['narrow', 390, 844, 1]]) {
        window.webContents.setZoomFactor(zoom); window.setContentSize(width, height); await sleep(100); await menu(); await shot(name + '-menu');
        const bounds = await js(`(()=>{const r=document.querySelector('#conversation-actions').getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,w:innerWidth,h:innerHeight}})()`);
        assert(bounds.left >= 0 && bounds.right <= bounds.w && bounds.top >= 0 && bounds.bottom <= bounds.h);
        if (name === 'desktop') {
          window.webContents.debugger.attach('1.3');
          try { for (const type of ['keyDown', 'keyUp']) await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); }
          finally { window.webContents.debugger.detach(); }
          await wait(`!document.querySelector('#conversation-actions').matches(':popover-open')`);
          assert.equal(await js(`document.activeElement.id`), 'conversation-menu-button'); report.checks.push({ menuEscapeClosesAndReturnsFocus: true });
        } else await js(`document.querySelector('#conversation-actions').hidePopover()`);
        assert.equal(await js(`document.querySelector('#agent-prompt').getBoundingClientRect().bottom<=innerHeight`), true, name + ' composer');
      }
      window.webContents.setZoomFactor(1); window.setContentSize(1440, 950); await js(`document.querySelector('button[aria-label="切换深色主题"]').click()`); await shot('dark'); await js(`document.querySelector('button[aria-label="切换浅色主题"]').click()`);
      fs.writeFileSync(markerFile, JSON.stringify({ target: target.id, taskCount: server.agents.tasks.length }));
    }
    fs.writeFileSync(path.join(out, restart ? 'restart-report.json' : 'report.json'), JSON.stringify(report, null, 2));
  } catch (e) {
    report.error = String(e); fs.writeFileSync(path.join(out, restart ? 'restart-report.json' : 'report.json'), JSON.stringify(report, null, 2)); fs.writeFileSync(path.join(out, 'failure.png'), (await window.webContents.capturePage()).toPNG()); throw e;
  } finally { dialog.showSaveDialog = originalSaveDialog; server.agents.codex = originalCodex; }
};
