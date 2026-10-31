'use strict';
const $ = id => document.getElementById(id);
let token = sessionStorage.getItem('napcat-token') || '';
let socket, reconnectTimer, statusTimer, networkConfig, directory = [], records = [], latestState, toastTimer, aiLoaded = false;
const names = { overview: '运行总览', ai: 'AI 管家', session: '会话凭据', network: 'OneBot 连接', directory: '联系人与群', events: '实时事件', tester: '接口调试' };
const text = (id, value) => { $(id).textContent = value ?? '—'; };
function error(e) { text('global-error', e.message || String(e)); $('global-error').hidden = false; }
function toast(value) { text('toast', value); $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 3500); }
async function request(path, body) {
  const response = await fetch(path, { headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  if (response.status === 401) { $('auth-form').hidden = false; throw new Error('请输入面板访问令牌后重新连接。'); }
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || `请求失败：HTTP ${response.status}`);
  return result;
}
async function busy(button, action) {
  button.disabled = true; $('global-error').hidden = true;
  try { await action(); } catch (e) { error(e); } finally { button.disabled = false; }
}
function showTab(name) {
  if (!names[name]) name = 'overview';
  for (const page of document.querySelectorAll('.page')) page.hidden = page.id !== name;
  for (const button of document.querySelectorAll('.nav-item')) { const active = button.dataset.tab === name; button.classList.toggle('active', active); if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current'); }
  text('page-label', names[name]); history.replaceState(null, '', '#' + name);
  window.scrollTo(0, 0);
  if (name === 'ai' && !aiLoaded) loadAi().catch(error);
  if (name === 'network') loadNetwork().catch(error);
  if (name === 'session') loadSession().catch(error);
  if (name === 'directory') loadDirectory().catch(error);
  if (name === 'events') renderLogs();
}
for (const button of document.querySelectorAll('[data-tab]')) button.addEventListener('click', () => showTab(button.dataset.tab));
$('auth-toggle').onclick = () => { $('auth-form').hidden = !$('auth-form').hidden; if (!$('auth-form').hidden) $('auth-token').focus(); };
$('auth-form').onsubmit = e => { e.preventDefault(); token = $('auth-token').value.trim(); sessionStorage.setItem('napcat-token', token); aiLoaded = false; connect(); showTab(location.hash.slice(1)); };
$('forget-token').onclick = () => { token = ''; $('auth-token').value = ''; sessionStorage.removeItem('napcat-token'); aiLoaded = false; connect(); };
const states = { 'session-missing': '等待导入凭据', 'credential-error': '凭据格式错误', connecting: '正在连接协议', reconnecting: '连接中断，正在重连', online: '协议在线', stopped: '已停止', error: '协议异常' };
const date = value => value ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false }) : '尚无';
function renderStatus(s) {
  latestState = s;
  const d = s.diagnostics || {}, connection = d.connection || {}, credentials = d.credentials || {}, a = d.account;
  const status = s.mode === 'loopback' ? '离线模拟' : s.online ? '协议在线' : states[d.state] || '协议离线';
  text('connection-badge', status); $('connection-badge').classList.toggle('good', s.online);
  text('rail-state', status); $('rail-dot').classList.toggle('good', s.online);
  text('nickname', a?.nickname || '等待会话凭据'); text('wxid', a?.id || '尚未导入 wxid');
  text('account-uin', a ? `uin ${a.uin} · OneBot ${s.selfId || '等待协议验证'}` : '尚未读取账号');
  text('latency', connection.latencyMs == null ? '—' : `${connection.latencyMs} ms`);
  text('frames', `${connection.txFrames ?? 0} / ${connection.rxFrames ?? 0}`);
  text('clients', (s.network?.forwardConnected || 0) + (s.network?.reverseConnected || 0));
  text('ai-completed', s.ai?.completed || 0);
  text('edge', connection.host ? `${connection.host}:${connection.port}` : '等待连接');
  text('cursor-state', credentials.cursorBytes ? `${credentials.cursorBytes} 字节 · 已持久化` : '等待导入');
  text('last-sync', date(d.sync?.lastSyncAt));
  text('heartbeat-state', credentials.heartbeatAvailable ? d.sync?.lastHeartbeatAt ? `ACK ${date(d.sync.lastHeartbeatAt)}` : '已载入取证材料，等待 ACK' : '缺少心跳材料 · 使用 NewSync 活跃探测');
  text('queue-state', `${d.sendQueue || 0} 条待发送`);
  text('cache-count', `${d.cache?.contacts || 0} / ${d.cache?.groups || 0}`);
  text('message-count', `${d.received || 0} / ${d.sent || 0}`);
  text('http-endpoint', location.origin); text('ws-endpoint', `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
  text('updated-at', `更新于 ${date(Date.now())}`);
  $('protocol-error').hidden = !d.lastError; text('protocol-error', d.lastError);
  text('ai-badge', s.ai?.enabled ? '已启用' : '尚未启用'); $('ai-badge').classList.toggle('good', !!s.ai?.enabled);
  const missing = !credentials.present, enabled = !!s.ai?.enabled;
  text('setup-title', missing ? '连接你的微信会话' : !s.online ? '会话正在等待协议确认' : enabled ? 'AI 管家已就绪' : '让 AI 接住下一条消息');
  text('setup-copy', missing ? '导入已有凭据后，服务会自行建立协议连接。' : !s.online ? '请检查凭据是否有效，以及保存的边缘是否仍可用。' : enabled ? '只回复符合规则的新消息；可在实时事件中查看服务端确认。' : '配置模型与触发规则，保存后即可启用自动回复。');
  $('setup-action').dataset.tab = missing || !s.online ? 'session' : 'ai';
  $('setup-action').replaceChildren(document.createTextNode(missing || !s.online ? '管理凭据' : '配置 AI 管家'));
  if (!$('session').hidden) renderCredential(credentials);
}
function addRecord(row) { records.push(row); if (records.length > 300) records.shift(); if (!$('events').hidden) renderLogs(); }
function renderLogs() {
  const filter = $('log-filter').value.toLowerCase(); $('logs').replaceChildren();
  for (const row of records) {
    const json = JSON.stringify(row, null, 2); if (!json.toLowerCase().includes(filter)) continue;
    const item = document.createElement('div'); item.className = 'log-row'; item.textContent = json; $('logs').append(item);
  }
  if (!records.length) { const p = document.createElement('p'); p.textContent = '等待协议事件。'; $('logs').append(p); }
}
$('log-filter').oninput = renderLogs; $('clear-log').onclick = () => { records = []; renderLogs(); };
async function refreshStatus() { renderStatus(await request('/webui/api/status')); }
function connect() {
  clearTimeout(reconnectTimer); clearInterval(statusTimer);
  if (socket) { socket.onclose = null; socket.close(); }
  refreshStatus().then(() => { $('global-error').hidden = true; }).catch(error);
  const current = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/webui/ws${token ? '?access_token=' + encodeURIComponent(token) : ''}`); socket = current;
  current.onmessage = e => { try { const row = JSON.parse(e.data); if (row.type === 'status') renderStatus(row.data); else if (row.type === 'logs') { records = row.data.slice(-300); renderLogs(); } else addRecord(row); } catch { error(new Error('面板收到无法解析的状态数据。')); } };
  current.onclose = () => { if (socket !== current) return; text('rail-state', '面板连接中断'); $('rail-dot').classList.remove('good'); reconnectTimer = setTimeout(connect, 3000); };
  statusTimer = setInterval(() => { if (!document.hidden) refreshStatus().catch(error); }, 5000);
}
const aiKeys = ['enabled', 'baseUrl', 'model', 'systemPrompt', 'temperature', 'maxTokens', 'contextTokens', 'maxTurns', 'idleMinutes', 'timeoutMs', 'privateMode', 'prefix', 'privateAllowlist', 'groupMention', 'groupKeywords', 'maxInboundAgeSeconds'];
function aiDraft() {
  const draft = {};
  for (const key of aiKeys) { const el = $('ai-' + key); draft[key] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : ['privateAllowlist', 'groupKeywords'].includes(key) ? el.value.split(/[,，\n]/).map(v => v.trim()).filter(Boolean) : el.value; }
  draft.apiKey = $('ai-apiKey').value; draft.clearApiKey = $('ai-clear-key').checked; return draft;
}
async function loadAi() {
  const data = await request('/webui/api/ai'), c = data.config;
  for (const key of aiKeys) { const el = $('ai-' + key); if (el.type === 'checkbox') el.checked = c[key]; else el.value = Array.isArray(c[key]) ? c[key].join(', ') : c[key]; }
  $('ai-apiKey').value = ''; $('ai-clear-key').checked = false;
  $('ai-apiKey').placeholder = c.apiKeyConfigured ? '已有密钥，留空保留；不会回传明文' : '填写密钥；本地 Ollama 通常可留空'; aiLoaded = true;
}
$('ai-provider').onchange = () => { if ($('ai-provider').value) $('ai-baseUrl').value = $('ai-provider').value; };
$('ai-form').onsubmit = e => { e.preventDefault(); busy($('save-ai'), async () => { const data = await request('/webui/api/ai', aiDraft()); $('ai-apiKey').value = ''; $('ai-clear-key').checked = false; $('ai-apiKey').placeholder = data.config.apiKeyConfigured ? '已有密钥，留空保留；不会回传明文' : '填写密钥；本地 Ollama 通常可留空'; text('ai-feedback', data.config.enabled ? '已启用，仅回复此刻之后的新文本。' : '已保存，AI 处于关闭状态。'); await refreshStatus(); }); };
$('test-ai').onclick = () => busy($('test-ai'), async () => { text('ai-test-result', '正在连接模型…'); try { const data = await request('/webui/api/ai/test', aiDraft()); text('ai-test-result', `${data.model} · ${data.latencyMs} ms · ${data.reply}`); } catch (e) { text('ai-test-result', e.message); throw e; } });
function renderCredential(c) { text('credential-badge', c.present ? '已导入 · ' + c.cursorBytes + ' 字节游标' : c.error || '尚未导入'); $('credential-badge').classList.toggle('good', c.present); }
async function loadSession() { renderCredential(await request('/webui/api/session')); }
$('session-file').onchange = async () => { const file = $('session-file').files[0]; if (!file) return; if (file.size > 1024 * 1024) { error(new Error('凭据文件不能超过 1 MiB。')); return; } try { $('session-json').value = await file.text(); } catch (e) { error(e); } };
$('session-form').onsubmit = e => { e.preventDefault(); busy($('import-session'), async () => { const raw = JSON.parse($('session-json').value); const data = await request('/webui/api/session', raw); $('session-json').value = ''; $('session-file').value = ''; renderCredential(data); text('session-feedback', '已保存并开始连接，在线状态以协议响应为准。'); await refreshStatus(); }); };
function endpointEditor(kind, data = {}) {
  const root = document.createElement('div'); root.className = 'endpoint-editor'; const grid = document.createElement('div'); grid.className = 'field-grid'; root.append(grid);
  const fields = kind === 'reverse' ? [['url', 'WebSocket URL', 'url'], ['role', '连接角色', 'select'], ['accessToken', 'Access Token', 'password'], ['reconnectMs', '重连间隔（毫秒）', 'number']] : [['url', 'HTTP URL', 'url'], ['secret', 'HMAC Secret', 'password'], ['accessToken', 'Access Token', 'password'], ['timeoutMs', '超时（毫秒）', 'number']];
  for (const [key, title, type] of fields) {
    const label = document.createElement('label'); label.textContent = title; const input = document.createElement(type === 'select' ? 'select' : 'input');
    if (type === 'select') for (const value of ['Universal', 'API', 'Event']) { const option = document.createElement('option'); option.textContent = value; input.append(option); }
    else input.type = type;
    if (type === 'number') { input.min = 1000; input.max = 60000; }
    input.dataset.field = key; input.value = data[key] ?? (key === 'role' ? 'Universal' : key === 'reconnectMs' ? 3000 : key === 'timeoutMs' ? 10000 : ''); input.required = key === 'url' || type === 'number'; label.append(input); grid.append(label);
  }
  const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'plain'; remove.textContent = '移除此连接'; remove.onclick = () => root.remove(); root.append(remove); $(kind === 'reverse' ? 'reverse-list' : 'post-list').append(root);
}
async function loadNetwork() {
  networkConfig = await request('/webui/api/config'); text('config-feedback', '更改端口会迁移当前面板连接。');
  $('config-host').value = networkConfig.host; $('config-port').value = networkConfig.port; $('config-token').value = networkConfig.accessToken; $('config-forward').checked = networkConfig.forwardWs;
  $('reverse-list').replaceChildren(); $('post-list').replaceChildren();
  for (const data of networkConfig.reverse) endpointEditor('reverse', data);
  for (const data of networkConfig.httpPost) endpointEditor('post', data);
}
$('add-reverse').onclick = () => endpointEditor('reverse'); $('add-post').onclick = () => endpointEditor('post');
function readEndpoints(id) { return [...$(id).children].map(row => Object.fromEntries([...row.querySelectorAll('[data-field]')].map(el => [el.dataset.field, el.type === 'number' ? Number(el.value) : el.value]))); }
$('network-form').onsubmit = e => { e.preventDefault(); busy($('save-config'), async () => { if (!networkConfig) throw new Error('请先读取网络配置。'); const next = { ...networkConfig, host: $('config-host').value, port: Number($('config-port').value), accessToken: $('config-token').value, forwardWs: $('config-forward').checked, reverse: readEndpoints('reverse-list'), httpPost: readEndpoints('post-list') }; const result = await request('/webui/api/config', next); networkConfig = result.config; token = next.accessToken; sessionStorage.setItem('napcat-token', token); text('config-feedback', '已保存并应用。'); if (new URL(result.url).host !== location.host) { const url = new URL(result.url); url.hash = 'network'; if (token) { url.hash = 'network'; toast('端口已迁移；新地址需要重新输入访问令牌。'); } location.assign(url.href); } else connect(); }); };
async function onebot(action, params = {}) { const r = await request('/' + action, params); if (r.status !== 'ok') throw new Error(r.message || '接口返回失败'); return r.data; }
async function loadDirectory() {
  const [friends, groups] = await Promise.all([onebot('get_friend_list'), onebot('get_group_list')]);
  directory = [...friends.map(c => ({ name: c.remark || c.nickname, wxid: c.wxid, id: c.user_id, type: '联系人' })), ...groups.map(g => ({ name: g.group_name, wxid: g.x_wechat_id, id: g.group_id, type: '群聊' }))]; renderDirectory();
}
function renderDirectory() {
  const filter = $('directory-search').value.toLowerCase(), filtered = directory.filter(r => Object.values(r).join(' ').toLowerCase().includes(filter));
  text('directory-count', `${filtered.length} 条记录`); $('directory-body').replaceChildren(); $('directory-empty').hidden = !!filtered.length;
  for (const row of filtered.slice(0, 500)) { const tr = document.createElement('tr'); for (const value of [row.name, row.wxid, row.id, row.type]) { const td = document.createElement('td'); td.textContent = value; tr.append(td); } $('directory-body').append(tr); }
}
$('directory-search').oninput = renderDirectory; $('refresh-directory').onclick = () => busy($('refresh-directory'), loadDirectory);
$('api-action').onchange = () => { const action = $('api-action').value; $('send-warning').hidden = !action.startsWith('send_'); $('confirm-send').checked = false; const samples = { send_private_msg: { user_id: '', message: [{ type: 'text', data: { text: '' } }] }, send_group_msg: { group_id: '', message: [{ type: 'text', data: { text: '' } }] }, get_group_member_list: { group_id: '' }, get_msg: { message_id: '' } }; $('api-params').value = JSON.stringify(samples[action] || {}, null, 2); };
$('tester-form').onsubmit = e => { e.preventDefault(); busy($('run-api'), async () => { const action = $('api-action').value; if (action.startsWith('send_') && !$('confirm-send').checked) throw new Error('发送真实消息前，请勾选确认。'); const params = JSON.parse($('api-params').value), at = performance.now(); const result = await request('/' + action, params); text('api-result', JSON.stringify(result, null, 2)); text('api-duration', `${Math.round(performance.now() - at)} ms`); $('confirm-send').checked = false; }); };
connect(); showTab(location.hash.slice(1));
