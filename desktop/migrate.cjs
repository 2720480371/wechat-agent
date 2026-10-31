const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

module.exports = function importStorage(from, data) {
  const source = fs.realpathSync(from), destination = path.resolve(data), target = path.join(destination, 'storage');
  const relative = path.relative(source, destination);
  if (!relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) throw new Error('不能导入到原目录或其子目录');
  const hasDiagnostics = fs.existsSync(target) && fs.readdirSync(target).every(n => n === 'logs');
  if (fs.existsSync(target) && !hasDiagnostics) throw new Error('目标已有数据，未覆盖。请保留当前数据并检查之前的导入结果');
  if (!fs.existsSync(path.join(source, 'storage/state/network.json'))) throw new Error('原目录没有 storage/state/network.json，请先按旧版说明迁移');
  for (const name of ['storage/private/protocol/session.json.lock', '.cache/protocol/session.json.lock']) {
    const file = path.join(source, name); if (!fs.existsSync(file)) continue;
    const pid = Number(fs.readFileSync(file, 'utf8')); if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('原实例锁无效，请核实旧服务已退出');
    let alive = true; try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; else throw e; }
    if (alive) throw new Error(`旧服务仍在运行（PID ${pid}），未复制活动凭据或游标`);
  }
  fs.mkdirSync(destination, { recursive: true });
  const stage = path.join(destination, 'import-staging-' + crypto.randomUUID()), files = [];
  fs.mkdirSync(stage);
  function copy(a, b) {
    const stat = fs.lstatSync(a); if (stat.isSymbolicLink()) throw new Error('原数据包含链接，未继续：' + a);
    if (stat.isDirectory()) { fs.mkdirSync(b, { recursive: true }); for (const n of fs.readdirSync(a)) if (!n.endsWith('.lock')) copy(path.join(a, n), path.join(b, n)); return; }
    if (/-(wal|shm)$/i.test(a)) throw new Error('检测到活动数据库辅助文件，请先一致性导出');
    const original = fs.readFileSync(a); let value = original;
    if (a.endsWith('.json')) {
      const remap = (key, item) => {
        if (typeof item === 'string' && ['file','path','directory','sessionFile','cacheDir'].includes(key) && (item === source || item.startsWith(source + path.sep))) return destination + item.slice(source.length);
        return item;
      };
      value = Buffer.from(JSON.stringify(JSON.parse(original.toString('utf8'), remap)));
    }
    fs.mkdirSync(path.dirname(b), { recursive: true }); fs.writeFileSync(b, value);
    const hash = crypto.createHash('sha256').update(value).digest('hex'); if (hash !== crypto.createHash('sha256').update(fs.readFileSync(b)).digest('hex')) throw new Error('导入副本校验失败');
    files.push({ path: path.relative(stage, b), originalSha256: crypto.createHash('sha256').update(original).digest('hex'), sha256: hash, bytes: value.length });
  }
  for (const dir of ['state', 'private', 'media', 'knowledge']) if (fs.existsSync(path.join(source, 'storage', dir))) copy(path.join(source, 'storage', dir), path.join(stage, dir));
  const acl = path.join(stage, 'state/private-acl-v1.json'); if (fs.existsSync(acl)) fs.unlinkSync(acl);
  if (hasDiagnostics) fs.renameSync(target, path.join(destination, 'previous-startup-logs-' + crypto.randomUUID()));
  fs.renameSync(stage, target);
  const report = { at: Date.now(), source, files, originalRetained: true };
  fs.writeFileSync(path.join(destination, 'import-report.json'), JSON.stringify(report, null, 2));
  return report;
};
