#!/usr/bin/env node
import { parseArgs } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync, openSync, closeSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { BridgeError, type Backend } from '@napcat-wechat/protocol';
import { AiConfigStore, ProtocolBackend } from '@napcat-wechat/core';
import { OneBotServer, LoopbackReplayBackend, loadFixture, ConfigStore, validateConfig, AdminAuth } from '@napcat-wechat/onebot';
import { migrateStorage } from './storage.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const options = parseArgs({ allowPositionals: true, options: { backend: { type: 'string' }, config: { type: 'string' }, port: { type: 'string' }, offline: { type: 'boolean' }, help: { type: 'boolean' } } });
function local(file: string) {
  const resolved = path.resolve(root, file), relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new BridgeError('ERR_PATH', 'Configuration and cache paths must stay inside this workspace');
  return resolved;
}
async function main() {
  if (options.values.help) { console.log('NapCatWechat: start [--backend protocol|loopback] [--config FILE] [--port PORT] [--offline]\nNode 处理协议收发，Python 仅用于扫码认证；不运行或修改微信客户端。--offline 使用独立缓存，不读取真实会话。'); return; }
  const command = options.positionals[0] ?? 'start';
  if (!['start', 'serve'].includes(command)) throw new BridgeError('ERR_COMMAND', 'Only start and serve are supported by the independent launcher');
  const offline = options.values.offline === true;
  if(!offline)migrateStorage(root);
  const store = new ConfigStore(local(offline ? 'storage/cache/offline/network.json' : options.values.config ?? 'storage/state/network.json'));
  const config = validateConfig({ ...store.value, ...(options.values.backend ? { backend: options.values.backend } : {}), ...(options.values.port ? { port: Number(options.values.port) } : {}), ...(process.env.NAPCAT_WECHAT_ACCESS_TOKEN ? { accessToken: process.env.NAPCAT_WECHAT_ACCESS_TOKEN } : {}) });
  store.value = config;
  const sessionFile = local(offline ? 'storage/cache/offline/session.json' : config.protocol.sessionFile);
  // One owner per credential file, even when a second instance uses another port.
  const lock = sessionFile + '.lock'; mkdirSync(path.dirname(lock), { recursive: true });
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, 'utf8'));
    let running = true; try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') running = false; else throw e; }
    if (running) throw new BridgeError('ERR_INSTANCE', `此会话已有运行实例（PID ${pid}），请先停止，避免重复同步`);
    unlinkSync(lock);
  }
  const fd = openSync(lock, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd);
  process.once('exit', () => { if (existsSync(lock) && readFileSync(lock, 'utf8') === String(process.pid)) unlinkSync(lock); });
  const backend: Backend = config.backend === 'protocol'
    ? new ProtocolBackend({ ...config.protocol, sessionFile, cacheDir: local(offline ? 'storage/cache/offline/accounts' : config.protocol.cacheDir) })
    : new LoopbackReplayBackend(loadFixture(JSON.parse(readFileSync(local(config.fixture), 'utf8'))));
  const adminAuth = new AdminAuth(local(offline ? 'storage/cache/offline/admin-token.json' : 'storage/private/admin-token.json'));
  const server = new OneBotServer(backend, { ...config, root, adminAuth, verificationMode: offline, stateDir: local(offline ? 'storage/cache/offline/assistant' : 'storage/state/assistant'), configStore: store, aiStore: new AiConfigStore(local(offline ? 'storage/cache/offline/ai.json' : 'storage/private/ai.json')), identityFile: local(offline ? 'storage/cache/offline/identities.json' : 'storage/private/identities.json'), onDiagnostic: text => console.error(text) });
  let closing = false;
  const shutdown = () => { if (!closing) { closing = true; void server.close().catch(error => { console.error(String(error)); process.exitCode = 1; }); } };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  await server.start();
  console.log(`NapCatWechat ${offline ? '隔离验证：不读取真实会话与模型配置' : config.backend === 'loopback' ? 'OFFLINE SIMULATION' : 'INDEPENDENT PC PROTOCOL'}\n管理后台: http://${config.host === '::1' ? '[::1]' : config.host}:${config.port}/#token=${adminAuth.token}\n管理口令保存在 storage/private；请勿转发此链接。\nOneBot 11: HTTP /<action>, WS /ws /api /event\n自动回复仅按已保存的全局开关和授权私聊策略执行。`);
}
main().catch(error => { console.error(error instanceof BridgeError ? JSON.stringify(error.toJSON()) : String(error)); process.exitCode = 1; });
