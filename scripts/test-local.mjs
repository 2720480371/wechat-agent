import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  tmp = path.join(root, "storage/tmp");
mkdirSync(tmp, { recursive: true });
const env = {
  ...process.env,
  TEMP: tmp,
  TMP: tmp,
  TMPDIR: tmp,
  PYTHONPYCACHEPREFIX: path.join(root, "storage/cache/python"),
};
// Keep the shell only for npm's Windows shim, not for filesystem operations.
for (const [cmd, args] of [
  [process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"]],
  [process.execPath, ["--test", "tests/*.test.mjs"]],
  ["python", ["-m", "unittest", "discover", "-s", "tests", "-p", "*_test.py"]],
]) {
  const result = spawnSync(cmd, args, {
    cwd: root,
    env,
    stdio: "inherit",
    shell: process.platform === "win32" && cmd === "npm.cmd",
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
