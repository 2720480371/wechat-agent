# Third-party notices

Wechat Agent is distributed under AGPL-3.0-or-later. This does not replace the licenses of dependencies or the notices below. The complete source and build instructions for this release are provided in the repository and release source archive.

## Bundled source

- **AstrBot** — https://github.com/AstrBotDevs/AstrBot, commit `abf683071952375ec36baa4cad6b6f3d9c9bb03f` (4.29.3), AGPL-3.0-or-later. The chunking/text/PDF parser subset is in `runtime/vendor/astrbot`. Original license and modification notice remain alongside the files. No full AstrBot server is bundled.
- **shadcn-admin** — https://github.com/satnaing/shadcn-admin, MIT, Copyright (c) 2024 Sat Naing. The original license is preserved in `packages/napcat-wechat-admin/LICENSE` and the installer as `SHADCN-ADMIN-LICENSE`.

## Runtime dependencies

Electron includes Chromium, Node.js and their license notices. npm dependencies retain their package licenses in the installed application; the exact development dependency graph is locked in `package-lock.json`. Python is the official Windows embedded distribution, with its license retained. Python package versions are pinned in `runtime/requirements.txt`, with their distribution metadata/licenses retained in the installer.

Important runtime components include Electron (MIT), React (MIT), Vite (MIT), Tailwind CSS (MIT), Radix UI (MIT), TypeScript (Apache-2.0), sharp (Apache-2.0), cryptography (Apache-2.0/BSD), Pillow (HPND), pypdf (BSD-3-Clause), python-docx (MIT), and zstandard (BSD). Consult the exact packaged licenses, rather than treating this overview as a replacement.

The native-engine build additionally contains Frida 17.24.3 (wxWindows Library Licence 3.1) and selected proprietary Tencent WeChat 3.9.12.51 binaries from an operator-provided, version-patched portable client. The proprietary binaries retain Tencent's ownership; the project's AGPL license does not license those binaries. `runtime/wechat39-engine/manifest.json` identifies the included files and SHA-256 hashes. Miniapp, OCR, video-player bundles, third-party green launchers, advertisements and user data are excluded. These binaries are included in the corresponding GitHub Release installer; if a rights holder requires it, distribution must stop and the package must be replaced or the binaries removed.

The Anthropic SDK packages are installed from npm under their own published license and service terms. Codex is not bundled: the user installs and authenticates the official product independently. No proprietary Agent credentials or paid plugin credentials are included.

## References, not bundled products

- **ZCode** — https://github.com/zai-org/ZCode, Apache-2.0, reference commit `a60ba6a7e5a06742270ca605f5d2cc2766afa7e1`. Referenced for task/session/event boundaries; no ZCode runtime or copied screen is bundled.
- **wechat7016** — https://github.com/ByboyCn/wechat7016. Public protocol field layouts were a research reference. No upstream C# source is distributed. The public Python codec expresses observed wire fields and uses standard cryptography primitives. This repository does not grant rights to Tencent's products or marks.
- No pymmtls transport is bundled or required by the managed HTTP login path.

Wechat Agent is not affiliated with Tencent, OpenAI, Anthropic or Z.ai. Their names identify interoperability targets, not endorsements.
