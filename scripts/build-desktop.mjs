import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = path.join(root, 'storage/cache/desktop-app');
const runtime = path.join(root, 'storage/cache/desktop-python');
function run(cmd, args, cwd = root) { const r = spawnSync(cmd, args, { cwd, windowsHide: true, stdio: 'inherit', shell: cmd.endsWith('.cmd') }); if (r.status !== 0) throw new Error(`${cmd} failed (${r.status})`); }
// Node 22.23 fs.cpSync crashes in this Windows environment; copy explicit release inputs only.
function copyTree(from, to, filter = () => true) {
  if (!filter(from)) return;
  if (fs.statSync(from).isDirectory()) { fs.mkdirSync(to, { recursive: true }); for (const name of fs.readdirSync(from)) copyTree(path.join(from, name), path.join(to, name), filter); }
  else { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); }
}
run('npm.cmd', ['run', 'build']);
if (path.relative(root, stage) !== path.join('storage', 'cache', 'desktop-app')) throw new Error('Unexpected staging directory');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
const core = JSON.parse(fs.readFileSync(path.join(root, 'packages/napcat-wechat-core/package.json')));
const deps = { ...core.dependencies, ws: '^8.18.3' }; delete deps['@napcat-wechat/protocol'];
for (const name of ['core','protocol','onebot']) deps['@napcat-wechat/' + name] = 'file:packages/napcat-wechat-' + name;
const manifest = { name: 'wechat-agent', version: '0.3.5', description: '微信渠道与本地 Agent 桌面工作台', author: 'Wechat Agent contributors', license: 'AGPL-3.0-or-later', private: true, main: 'desktop/main.cjs', dependencies: deps };
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2));
for (const name of ['core', 'protocol', 'onebot']) {
  const packageName = 'napcat-wechat-' + name;
  const from = path.join(root, 'packages', packageName);
  const to = path.join(stage, 'packages', packageName);
  fs.mkdirSync(to, { recursive: true }); copyTree(path.join(from, 'dist'), path.join(to, 'dist'));
  fs.copyFileSync(path.join(from, 'package.json'), path.join(to, 'package.json'));
}
fs.copyFileSync(path.join(root, 'desktop/runtime-package-lock.json'), path.join(stage, 'package-lock.json'));
const runtimeLock = JSON.parse(fs.readFileSync(path.join(stage, 'package-lock.json'), 'utf8'));
if (!isDeepStrictEqual(runtimeLock.packages[''].dependencies, deps) || Object.entries(runtimeLock.packages).some(([name, entry]) => name.startsWith('..') || entry.link && !entry.resolved.startsWith('packages/')))
  throw new Error('Runtime lock contains undeclared dependencies or links outside release packages');
run('npm.cmd', ['ci', '--omit=dev', '--no-audit', '--no-fund'], stage);
copyTree(path.join(root, 'packages/napcat-wechat-admin/dist'), path.join(stage, 'packages/napcat-wechat-admin/dist'));
fs.mkdirSync(path.join(stage, 'desktop'), { recursive: true });
for (const name of ['main.cjs', 'preload.cjs', 'migrate.cjs', 'icon.ico']) fs.copyFileSync(path.join(root, 'desktop', name), path.join(stage, 'desktop', name));
copyTree(path.join(root, 'runtime'), path.join(stage, 'runtime'), file => { const s = fs.statSync(file); return s.isDirectory() ? !file.includes('__pycache__') : /\.(py|txt|md)$/.test(file) || /^(LICENSE|NOTICE)/.test(path.basename(file)); });
if (!fs.existsSync(path.join(runtime, 'ready.json'))) {
  fs.mkdirSync(runtime, { recursive: true });
  const url = 'https://www.python.org/ftp/python/3.13.9/python-3.13.9-embed-amd64.zip';
  const zip = path.join(root, 'storage/cache/python-3.13.9-embed-amd64.zip');
  if (!fs.existsSync(zip)) run('powershell.exe', ['-NoProfile', '-Command', `Invoke-WebRequest -Uri '${url}' -OutFile '${zip.replaceAll("'", "''")}' -TimeoutSec 60`]);
  run('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip.replaceAll("'", "''")}' -DestinationPath '${runtime.replaceAll("'", "''")}' -Force`]);
  fs.appendFileSync(path.join(runtime, 'python313._pth'), '\nLib/site-packages\nimport site\n');
  run('python', ['-m', 'pip', 'install', '--target', path.join(runtime, 'Lib/site-packages'), '--python-version', '3.13', '--platform', 'win_amd64', '--implementation', 'cp', '--abi', 'cp313', '--only-binary=:all:', '-r', path.join(root, 'runtime/requirements.txt')]);
  run(path.join(runtime, 'python.exe'), ['-c', 'import cryptography,PIL,pypdf,docx,zstandard; print("Bundled Python dependencies verified")']);
  fs.writeFileSync(path.join(runtime, 'ready.json'), JSON.stringify({ source: url, sha256: createHash('sha256').update(fs.readFileSync(zip)).digest('hex'), at: Date.now() }));
}
// Embedded Python isolates sys.path: workers live one directory above python.exe.
fs.writeFileSync(path.join(runtime, 'python313._pth'), 'python313.zip\n.\n..\nLib/site-packages\nimport site\n');
// pip's developer-only console wrappers embed the build machine's Python path.
copyTree(runtime, path.join(stage, 'runtime/python'), file => path.relative(runtime, file) !== path.join('Lib', 'site-packages', 'bin') && !file.includes('__pycache__') && !file.endsWith('.pyc') && path.basename(file) !== 'ready.json');
const checkDir=fs.mkdtempSync(path.join(root,'storage/tmp/desktop-worker-'));
const checkFile=path.join(checkDir,'fixture.md'); fs.writeFileSync(checkFile,'Packaged document parser verification.');
const worker=spawnSync(path.join(stage,'runtime/python/python.exe'),['-X','utf8',path.join(stage,'runtime/knowledge_worker.py')],{cwd:checkDir,windowsHide:true,input:JSON.stringify({name:'fixture.md',path:checkFile,chunkSize:500,overlap:50}),encoding:'utf8'});
if(worker.status!==0 || !JSON.parse(worker.stdout).chunks?.length) throw new Error('随包文档解析验证失败：'+worker.stderr+worker.stdout);
run(path.join(stage,'runtime/python/python.exe'),[path.join(stage,'runtime/login_worker.py'),'--help'],checkDir);
fs.copyFileSync(path.join(root, 'packages/napcat-wechat-admin/LICENSE'), path.join(stage, 'SHADCN-ADMIN-LICENSE'));
fs.copyFileSync(path.join(root, 'docs/桌面使用说明.md'), path.join(stage, '使用说明.md'));
for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) fs.copyFileSync(path.join(root, name), path.join(stage, name));
// Test harnesses remain in source, but cannot activate inside the distributed application.
const mainFile = path.join(stage, 'desktop/main.cjs');
let mainSource = fs.readFileSync(mainFile, 'utf8');
mainSource = mainSource.slice(0, mainSource.indexOf('  // Isolated packaged smoke test:')) + '}\n';
mainSource = mainSource.replaceAll('process.env.NAPCAT_DESKTOP_TEST', 'false');
fs.writeFileSync(mainFile, mainSource);
run(process.execPath, [path.join(root, 'node_modules/electron-builder/out/cli/cli.js'), '--config', path.join(root, 'desktop-builder.json'), '--win', 'nsis', '--x64']);
