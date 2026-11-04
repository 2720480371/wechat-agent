// Static audit only: never launch a client, load a worker, or read account data.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineRelative = 'runtime/wechat39-engine';
const manifest = JSON.parse(fs.readFileSync(path.join(root, engineRelative, 'manifest.json'), 'utf8'));
const names = new Set();
for (const file of manifest.files) {
  if (!file.name || file.name === '.' || file.name === '..' || /[\\/]/.test(file.name) || path.isAbsolute(file.name) || names.has(file.name)
      || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !/^[0-9a-f]{64}$/.test(file.sha256))
    throw new Error('Invalid runtime manifest entry');
  names.add(file.name);
}
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const resources = [
  'runtime/native_engine.py',
  'runtime/native_login_worker.py',
  'runtime/native_login_agent.js',
  'runtime/requirements.txt',
  'packages/napcat-wechat-core/dist/paths.js',
  'packages/napcat-wechat-core/dist/protocol/login.js',
  'packages/napcat-wechat-core/dist/protocol/backend.js',
  'packages/napcat-wechat-onebot/dist/server.js',
];
const report = {
  mode: 'static-files-only',
  at: new Date().toISOString(),
  clientStarted: false,
  networkUsed: false,
  authenticationVerified: false,
  retainedFiles: manifest.files.length,
  retainedBytes: manifest.files.reduce((total, file) => total + file.bytes, 0),
  recordedOmittedBytes: manifest.omittedBytes,
  copies: [],
};
for (const [name, directory] of [
  ['source-runtime', root],
  ['desktop-stage', path.join(root, 'storage/cache/desktop-app')],
  ['unpacked-release', path.join(root, 'release/win-unpacked/resources/app')],
]) {
  const engine = path.join(directory, engineRelative);
  if (!fs.existsSync(engine)) {
    report.copies.push({ name, present: false });
    continue;
  }
  const missing = [], mismatched = [];
  for (const file of manifest.files) {
    const actual = path.join(engine, file.name);
    if (!fs.existsSync(actual)) missing.push(file.name);
    else if (fs.statSync(actual).size !== file.bytes || hash(actual) !== file.sha256) mismatched.push(file.name);
  }
  const extraEntries = fs.readdirSync(engine).filter(name => name !== 'manifest.json' && !names.has(name));
  const changedResources = [], missingResources = [];
  if (directory !== root) for (const file of resources) {
    const actual = path.join(directory, file);
    if (!fs.existsSync(actual)) missingResources.push(file);
    else if (hash(path.join(root, file)) !== hash(actual)) changedResources.push(file);
  }
  const bundledManifest = path.join(engine, 'manifest.json');
  report.copies.push({
    name, present: true, manifestMatches: fs.existsSync(bundledManifest) && hash(bundledManifest) === hash(path.join(root, engineRelative, 'manifest.json')),
    missing, mismatched, extraEntries, changedResources, missingResources,
  });
}
if (process.argv[2]) {
  const source = path.resolve(process.argv[2]);
  const nativeFiles = manifest.files.filter(file => file.name !== 'hkcu.template.dat');
  const missing = [], mismatched = [];
  for (const file of nativeFiles) {
    const actual = path.join(source, file.name);
    if (!fs.existsSync(actual)) missing.push(file.name);
    else if (fs.statSync(actual).size !== file.bytes || hash(actual) !== file.sha256) mismatched.push(file.name);
  }
  const nativeNames = new Set(nativeFiles.map(file => file.name));
  const excludedFiles = fs.readdirSync(source, { withFileTypes: true }).filter(file => file.isFile() && !nativeNames.has(file.name))
    .map(file => ({ name: file.name, bytes: fs.statSync(path.join(source, file.name)).size }));
  report.original = {
    missing, mismatched, excludedFiles,
    excludedBytes: excludedFiles.reduce((total, file) => total + file.bytes, 0),
    retainedNativeBytes: nativeFiles.reduce((total, file) => total + file.bytes, 0),
  };
}
console.log(JSON.stringify(report, null, 2));
const differences = report.copies.some(copy => !copy.present || !copy.manifestMatches || copy.missing.length || copy.mismatched.length
  || copy.extraEntries.length || copy.changedResources.length || copy.missingResources.length)
  || report.original && (report.original.missing.length || report.original.mismatched.length);
if (differences) process.exitCode = 1;
