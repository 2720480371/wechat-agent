const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');

module.exports = async function fixesQa({ window, server, origin, data }) {
  const out = path.join(data, 'storage/logs/fixes-review'); fs.mkdirSync(out, { recursive: true });
  const report = { version: require('electron').app.getVersion(), packaged: require('electron').app.isPackaged, verification: 'Production renderer, HTTP, WebSocket and persistence; explicitly synthetic executor/tasks; no model/WeChat sends.', checks: [], captures: [] };
  const js = code => window.webContents.executeJavaScript(code);
  async function wait(code, timeout = 20000) { await js(`new Promise((resolve,reject)=>{const until=Date.now()+${timeout};const tick=()=>{if(${code})resolve();else if(Date.now()>until)reject(new Error(${JSON.stringify('wait: ' + code)}));else setTimeout(tick,30)};tick()})`); }
  async function shot(name) {
    const metrics = await js(`({viewport:[innerWidth,innerHeight],overflow:document.documentElement.scrollWidth>innerWidth+1,composer:document.querySelector('#agent-prompt').getBoundingClientRect().bottom<=innerHeight,node:typeof require})`);
    assert(!metrics.overflow && metrics.composer && metrics.node === 'undefined', name);
    fs.writeFileSync(path.join(out, name + '.png'), (await window.webContents.capturePage()).toPNG()); report.captures.push({ name, ...metrics });
  }
  const a = server.agents, oldCodex = a.codex, network = [], requests = new Map();
  const onNetwork = (_event, method, params) => {
    if (method === 'Network.requestWillBeSent') requests.set(params.requestId, params.request.url);
    if (method === 'Network.loadingFinished') network.push({ url: requests.get(params.requestId), bytes: params.encodedDataLength });
  };
  let attached = false;
  try {
    const c = a.createConversation({}), cwd = a.conversation(c.id).workspace.cwd;
    for (let i = 0; i < 100; i++) {
      const t = { id: randomUUID(), conversationId: c.id, agent: 'codex', cwd, mode: 'read-only', prompt: `隔离历史 ${i + 1}`, state: 'completed', createdAt: Date.now() + i, endedAt: Date.now(), source: 'desktop', threadId: 'ui-fixture-thread', result: 'R'.repeat(8192), events: Array.from({ length: 100 }, (_, n) => ({ seq: n + 1, time: Date.now(), type: 'tool-output', text: 'E'.repeat(160) })) };
      a.tasks.push(t); a.event(t, 'fixture', 'synthetic history, not native execution');
    }
    const task = a.tasks.at(-1); task.state = 'running'; delete task.endedAt; a.event(task, 'state', 'running'); a.flush();
    a.owners.set(task.id, { stop() {} });
    await js(`localStorage.setItem('workbench-chat-v1:view',JSON.stringify({selected:${JSON.stringify(c.id)},workspaceId:'',agent:'codex',mode:'read-only'}))`);
    await window.loadURL(origin + '/'); await wait(`document.querySelectorAll('.conversation-turn').length===100 && document.querySelector('.stop-chat')`);
    window.webContents.debugger.attach('1.3'); attached = true; window.webContents.debugger.on('message', onNetwork); await window.webContents.debugger.sendCommand('Network.enable');
    await sleep(250); network.length = 0;
    for (let i = 0; i < 10; i++) { task.result += `\nstream-marker-${i}`; a.event(task, 'output', `stream-marker-${i}`); await sleep(240); }
    a.finish(task, 'completed');
    await wait(`document.querySelector('.conversation-turn:last-child .chat-state')?.title==='已完成' && document.querySelector('.conversation-turn:last-child .agent-markdown').textContent.includes('stream-marker-9')`);
    const streaming = network.filter(r => r.url?.includes('/api/agents/'));
    const full = streaming.filter(r => r.url.endsWith('/conversations/' + c.id)), single = streaming.filter(r => r.url.endsWith('/tasks/' + task.id));
    assert.equal(full.length, 0); assert(single.length >= 3);
    report.streaming = { turns: 100, fullConversationRequests: full.length, taskRequests: single.length, taskBytes: single.map(r => r.bytes), allAgentBytes: streaming.reduce((n,r) => n + r.bytes, 0) };
    report.checks.push({ realWebSocketSingleTaskRefresh: true, historyNotRedownloaded: true, completionVisible: true });

    // Slow snapshots must not overwrite a newer turn or lose the final event.
    await js(`window.originalFetch=window.fetch;window.snapshotDelay=0;window.snapshotFail=false;window.fetch=async(...args)=>{if(String(args[0]).includes('/agents/tasks/')){if(window.snapshotDelay)await new Promise(r=>setTimeout(r,window.snapshotDelay));if(window.snapshotFail)throw new Error('隔离测试：任务刷新暂时失败');}return window.originalFetch(...args);};true`);
    a.codex = async next => { next.threadId = task.threadId; next.state = 'running'; a.owners.set(next.id, { stop() {} }); a.event(next, 'connected', 'synthetic executor'); };
    const next = await a.sendMessage(c.id, { prompt: '隔离慢请求测试', requestId: randomUUID() });
    await wait(`document.querySelectorAll('.conversation-turn').length===101 && document.querySelector('.stop-chat')`);
    await js(`window.snapshotDelay=500`); network.length = 0;
    for (let i = 0; i < 6; i++) { next.result += `slow-marker-${i}\n`; a.event(next, 'output', `slow-marker-${i}`); await sleep(210); }
    a.finish(next, 'completed');
    await wait(`document.querySelector('.conversation-turn:last-child .chat-state')?.title==='已完成' && document.querySelector('.conversation-turn:last-child .agent-markdown')?.textContent.includes('slow-marker-5')`);
    assert.equal(network.filter(r => r.url?.endsWith('/conversations/' + c.id)).length, 0);
    report.checks.push({ slowSnapshotsDoNotLoseFinalState: true, obsoleteFetchCancellation: true });
    await js(`window.snapshotDelay=0`);
    const third = await a.sendMessage(c.id, { prompt: '隔离审批与停止测试', requestId: randomUUID() });
    await wait(`document.querySelectorAll('.conversation-turn').length===102 && document.querySelector('.stop-chat')`);
    third.state = 'approval'; third.approval = { id: 'qa-approval', kind: '隔离只读操作', detail: '明确标记的 UI 夹具，不执行本机命令' };
    a.owners.get(third.id).approve = accept => { assert(accept); delete third.approval; third.state = 'running'; a.event(third, 'decision', 'fixture accepted'); };
    a.event(third, 'approval', 'fixture');
    await wait(`document.querySelector('.approval-panel')`); await js(`[...document.querySelectorAll('.approval-panel button')].find(b=>b.textContent==='允许本次').click()`); await wait(`!document.querySelector('.approval-panel')`);
    await js(`window.snapshotFail=true`); a.event(third, 'output', 'force explicit refresh error');
    await wait(`document.body.textContent.includes('隔离测试：任务刷新暂时失败')`);
    await js(`window.snapshotFail=false`); a.event(third, 'output', 'recover explicit refresh');
    await wait(`!document.body.textContent.includes('隔离测试：任务刷新暂时失败')`);
    await js(`document.querySelector('.stop-chat').click()`); await wait(`document.querySelector('.conversation-turn:last-child .chat-state')?.title==='已停止'`);
    assert.equal(third.state, 'cancelled'); report.checks.push({ approvalStillWorks: true, refreshErrorVisibleAndRecoverable: true, cancelVisibleAndTerminal: true });

    const fourth = await a.sendMessage(c.id, { prompt: '隔离断连对账测试', requestId: randomUUID() });
    await wait(`document.querySelectorAll('.conversation-turn').length===103 && document.querySelector('.stop-chat')`);
    for (const [socket, channel] of server.channels) if (channel === 'WebUI') socket.terminate();
    await wait(`document.querySelector('.task-index-foot')`); fourth.result = 'offline-reconciliation-marker'; a.finish(fourth, 'completed');
    await wait(`document.querySelector('.conversation-turn:last-child .agent-markdown')?.textContent==='offline-reconciliation-marker' && document.querySelector('.conversation-turn:last-child .chat-state')?.title==='已完成'`, 15000);
    report.checks.push({ disconnectedPollingReconcilesCompletion: true });
    const count = a.tasks.length;
    await window.loadURL(origin + '/'); await wait(`document.querySelectorAll('.conversation-turn').length===103`);
    assert.equal(a.tasks.length, count); assert.equal(await js(`document.querySelector('.conversation-turn:last-child .agent-markdown').textContent`), 'offline-reconciliation-marker');
    report.checks.push({ pageReloadRestoresWithoutReplay: true });
    window.setMinimumSize(360, 500);
    for (const [name, width, height, zoom] of [['desktop',1440,950,1],['compact',800,760,1],['zoom150',1440,950,1.5]]) { window.webContents.setZoomFactor(zoom); window.setContentSize(width,height); await sleep(150); await shot(name); }
    window.webContents.setZoomFactor(1);
    report.taskCount = count; report.conversationId = c.id;
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  } catch (e) { report.error = String(e); fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2)); throw e; }
  finally { a.codex = oldCodex; if (attached) { window.webContents.debugger.removeListener('message', onNetwork); window.webContents.debugger.detach(); } }
};
