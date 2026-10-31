const { app, BrowserWindow, dialog, ipcMain, Menu, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const data = process.env.NAPCAT_DESKTOP_DATA || path.join(app.getPath('appData'), 'WechatWorkbench');
app.setPath('userData', data);
let window, server, lock, quitting = false;
const root = app.isPackaged ? process.resourcesPath + '/app' : path.resolve(__dirname, '..');
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.focus(); } });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (quitting) return;
    event.preventDefault();
    void (async () => {
      if (server?.agents?.tasks.some(t => ['starting', 'running', 'approval'].includes(t.state))) {
        const result = await dialog.showMessageBox(window, { type: 'question', buttons: ['继续工作', '取消任务并退出'], defaultId: 0, cancelId: 0, message: '有本地任务尚未结束', detail: '退出会取消本应用的任务、停止微信同步。已产生的文件修改和外部操作不会回滚。' });
        if (result.response === 0) return;
      }
      quitting = true;
      await server?.close();
      if (lock && fs.existsSync(lock)) fs.unlinkSync(lock);
      app.quit();
    })().catch(error => { dialog.showErrorBox('退出失败', String(error)); quitting = true; app.exit(1); });
  });
  app.whenReady().then(start).catch(async error => {
    await server?.close();
    if (lock && fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.unlinkSync(lock);
    fs.mkdirSync(path.join(data, 'storage/logs'), { recursive: true });
    fs.appendFileSync(path.join(data, 'storage/logs/startup-error.log'), new Date().toISOString() + ' ' + String(error.stack || error) + '\n');
    if (!process.env.NAPCAT_DESKTOP_TEST) dialog.showErrorBox('Wechat Agent未能启动', `${error.message || error}\n\n数据目录：${data}\n不会接管或停止其他服务。请关闭使用同一会话的旧服务后重试。`);
    quitting = true; if (process.env.NAPCAT_DESKTOP_TEST) app.exit(1); else app.quit();
  });
}

async function importPrevious() {
  const choice = await dialog.showMessageBox({ type: 'question', title: '开始使用Wechat Agent', message: '保留你的工作', detail: '已有旧版数据？请先正常退出旧服务，再导入原项目目录。不会删除或覆盖原目录。新用户可直接创建独立配置。', buttons: ['创建新配置', '导入现有项目', '退出'], defaultId: 0, cancelId: 2 });
  if (choice.response === 2) { quitting = true; app.quit(); return false; }
  if (choice.response === 0) return true;
  const selected = await dialog.showOpenDialog({ title: '选择包含 storage 的原Wechat Agent目录', properties: ['openDirectory'] });
  if (selected.canceled) return importPrevious();
  require('./migrate.cjs')(selected.filePaths[0], data);
  return true;
}
async function start() {
  const started = performance.now();
  fs.mkdirSync(data, { recursive: true });
  if (!fs.existsSync(path.join(data, 'desktop-ready.json')) && !process.env.NAPCAT_DESKTOP_TEST) {
    if (!(await importPrevious())) return;
    fs.writeFileSync(path.join(data, 'desktop-ready.json'), JSON.stringify({ at: Date.now() }));
  }
  process.env.NAPCAT_RESOURCE_ROOT = root;
  if (app.isPackaged) process.env.NAPCAT_PYTHON = path.join(root, 'runtime/python/python.exe');
  // Use exactly the same package instance as OneBot; duplicate compiled copies break instanceof.
  const core = await import('@napcat-wechat/core');
  const onebot = await import('@napcat-wechat/onebot');
  core.protectStorage(data);
  const configStore = new onebot.ConfigStore(path.join(data, 'storage/state/network.json'));
  const config = configStore.value;
  if (config.backend !== 'protocol') throw new Error('桌面端要求 protocol 后端；隔离验证也不会加载模拟微信账号');
  // Fresh desktops choose an unused loopback port; imported OneBot configurations retain their port.
  if (!fs.existsSync(configStore.file)) {
    config.port = await new Promise((resolve, reject) => { const probe = net.createServer(); probe.once('error', reject); probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); }); });
    configStore.save(config);
  }
  const local = file => { const p = path.resolve(data, file), rel = path.relative(data, p); if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('业务数据路径不在本应用数据目录内：' + file); return p; };
  const sessionFile = local(config.protocol.sessionFile);
  lock = sessionFile + '.lock'; fs.mkdirSync(path.dirname(lock), { recursive: true });
  if (fs.existsSync(lock)) { const pid = Number(fs.readFileSync(lock, 'utf8')); let alive = true; if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('会话锁格式错误'); try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; else throw e; } if (alive) throw new Error(`此会话已有运行实例（PID ${pid}）`); fs.unlinkSync(lock); }
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  const backend = new core.ProtocolBackend({ ...config.protocol, sessionFile, cacheDir: local(config.protocol.cacheDir) });
  const auth = new onebot.AdminAuth(local('storage/private/admin-token.json'));
  server = new onebot.OneBotServer(backend, { ...config, root: data, assetsRoot: root, adminAuth: auth, configStore, onShutdown: () => app.quit(), verificationMode: !!process.env.NAPCAT_DESKTOP_TEST, stateDir: local('storage/state/assistant'), aiStore: new core.AiConfigStore(local('storage/private/ai.json')), identityFile: local('storage/private/identities.json') });
  await server.start();
  const origin = `http://${config.host === '::1' ? '[::1]' : config.host}:${config.port}`;
  const currentOrigin = () => `http://${configStore.value.host === '::1' ? '[::1]' : configStore.value.host}:${configStore.value.port}`;
  ipcMain.handle('select-directory', async e => { if (e.sender !== window.webContents || new URL(e.senderFrame.url).origin !== currentOrigin()) throw new Error('非法窗口'); const picked = await dialog.showOpenDialog(window, { properties: ['openDirectory'] }); return picked.canceled ? null : picked.filePaths[0]; });
  ipcMain.handle('desktop-info', e => { if (e.sender !== window.webContents || new URL(e.senderFrame.url).origin !== currentOrigin()) throw new Error('非法窗口'); return { dataDirectory: data, packaged: app.isPackaged, version: app.getVersion(), closeBehavior: '关闭窗口会取消本应用任务并停止微信同步' }; });
  ipcMain.handle('export-conversation', async (e, id) => {
    if (e.sender !== window.webContents || new URL(e.senderFrame.url).origin !== currentOrigin()) throw new Error('非法窗口');
    const cookies = await e.sender.session.cookies.get({ url: currentOrigin(), name: 'napcat_admin' });
    if (!auth.authorized({ headers: { cookie: cookies.map(c => c.name + '=' + c.value).join('; ') } })) throw new Error('需要本机管理员登录');
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw new Error('对话标识无效');
    const snapshot = server.agents.exportConversation(id);
    const result = await dialog.showSaveDialog(window, { title: '导出对话', defaultPath: snapshot.filename, filters: [{ name: 'Markdown', extensions: ['md'] }] });
    if (result.canceled || !result.filePath) return { saved: false };
    await fs.promises.writeFile(result.filePath, '\uFEFF' + snapshot.markdown, 'utf8');
    return { saved: true, path: result.filePath };
  });
  ipcMain.handle('open-link', async (e, value) => { if (e.sender !== window.webContents || new URL(e.senderFrame.url).origin !== currentOrigin()) throw new Error('非法窗口'); if (typeof value !== 'string' || value.length > 8192) throw new Error('链接无效'); const url = new URL(value); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('只允许普通网页链接，不打开文件或系统命令'); await shell.openExternal(url.href); });
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'Wechat Agent', submenu: [{ role: 'quit', label: '退出Wechat Agent' }] }, { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] }, { label: '视图', submenu: [{ role: 'resetZoom', label: '实际大小' }, { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' }, { role: 'togglefullscreen', label: '全屏' }] }]));
  window = new BrowserWindow({ width: 1360, height: 900, minWidth: 800, minHeight: 600, title: 'Wechat Agent', icon: path.join(__dirname, 'icon.ico'), backgroundColor: '#f6f7f6', show: false, autoHideMenuBar: true, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (e, url) => { if (new URL(url).origin !== currentOrigin()) e.preventDefault(); });
  window.webContents.on('will-attach-webview', e => e.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  await window.loadURL(origin + '/#token=' + auth.token);
  window.show();
  fs.writeFileSync(local('storage/logs/desktop-metrics.json'), JSON.stringify({ readyMs: Math.round(performance.now() - started), versions: process.versions, at: Date.now() }, null, 2));
  // Isolated packaged smoke test: the same production renderer and APIs, never a real WeChat account.
  if (process.env.NAPCAT_DESKTOP_TEST) {
    await window.webContents.executeJavaScript(`new Promise(resolve => { const check = () => document.querySelector('.chat-history-filter select option:nth-child(2)') ? resolve(true) : setTimeout(check, 100); check(); })`);
    const shot = await window.webContents.capturePage(); fs.writeFileSync(local('storage/logs/desktop-screen.png'), shot.toPNG());
    fs.writeFileSync(local('storage/logs/smoke.json'), JSON.stringify({ ready: true, url: origin, packaged: app.isPackaged, memory: app.getAppMetrics(), at: Date.now() }));
    if (process.env.NAPCAT_DESKTOP_TEST === 'qa') await require('./qa.cjs')({ window, server, origin, data });
    if (process.env.NAPCAT_DESKTOP_TEST === 'visual') await require('./visual-qa.cjs')({ window, server, origin, data });
    if (process.env.NAPCAT_DESKTOP_TEST === 'providers') await require('./provider-qa.cjs')({ window, server, origin, data });
    if (['workflow', 'workflow-restart'].includes(process.env.NAPCAT_DESKTOP_TEST)) await require('./workflow-qa.cjs')({ window, server, origin, data });
    if (process.env.NAPCAT_DESKTOP_TEST === 'fixes') await require('./fixes-qa.cjs')({ window, server, origin, data });
    if (['quit', 'qa', 'visual', 'providers', 'workflow', 'workflow-restart', 'fixes'].includes(process.env.NAPCAT_DESKTOP_TEST)) app.quit();
  }
}
