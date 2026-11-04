<h1 align="center">Wechat Agent</h1>
<p align="center">在桌面发起 Agent 任务，让已授权的微信会话成为工作入口。</p>
<p align="center">
  <a href="https://github.com/2720480371/wechat-agent/releases">下载 Windows 版</a> ·
  <a href="docs/桌面使用说明.md">使用说明</a> ·
  <a href="docs/ARCHITECTURE.md">架构与构建</a> ·
  <a href="docs/RELEASE-0.3.6-rc.3.md">版本说明</a>
</p>
<p align="center">
  <a href="https://github.com/2720480371/wechat-agent/releases"><img alt="Release" src="https://img.shields.io/github/v/release/2720480371/wechat-agent?include_prereleases"></a>
  <img alt="Windows x64" src="https://img.shields.io/badge/platform-Windows%20x64-0078D4">
  <a href="LICENSE"><img alt="AGPL-3.0-or-later" src="https://img.shields.io/badge/license-AGPL--3.0--or--later-blue"></a>
</p>

![Wechat Agent 的空白工作台](docs/images/workspace.png)

<details><summary>搜索配置</summary>

![Exa、Tavily 与 DeepSeek 搜索设置](docs/images/search.png)

</details>

## 一个工作台，两种入口

- **Agent 对话**：用聊天方式启动本机 Codex，查看流式输出、工具执行、审批与结果；对话支持续接、草稿、归档和导出。
- **微信工作流**：应用内扫码、个人好友和群授权、机器人、人格、知识库、定时消息投递与 OneBot。
- **应用内配置**：集中设置 Agent 路径、模型提供商、搜索服务、账号与权限。支持 OpenAI Chat Completions、OpenAI Responses、Claude Messages 和 Gemini；填写地址与密钥后可获取模型列表。
- **联网搜索**：可选 Exa、Tavily 或 DeepSeek Search，分别保存自己的密钥，支持搜索、网页正文、来源引用和调用限额。
- **真正的桌面应用**：安装器附带 Electron、Python、私有微信认证引擎与文档解析依赖，无需寻找微信目录或额外运行脚本。Agent 自身仍需单独安装和登录。

## 安装与开始

1. 在 [Releases](https://github.com/2720480371/wechat-agent/releases) 下载 `Wechat-Agent-0.3.6-rc.3-Setup.exe`，核对同页 `SHA256SUMS.txt`。
2. 安装后打开 **Wechat Agent**。新用户选择“创建新配置”；旧用户先退出原服务，再导入原目录。
3. 进入 **设置 → Agent 连接**，检查本机 Codex 安装与登录状态，必要时指定可执行文件。
4. 回到 **Agent 对话**，选择可用 Agent 与有权访问的工作目录，输入任务。该目录是 Agent 的执行边界，不要求预先创建“项目”。
5. 需要微信入口时，在“微信账号”获取二维码并用手机确认，再配置会话授权与 Agent 绑定；未授权会话不能执行本地任务。

当前版本为 `0.3.6-rc.3`，使用精简原生组件完成认证，再退出原生进程并由 Node 单独同步。构建与验证状态见 [内置微信运行时](docs/EMBEDDED-WECHAT.md)。

**系统要求**：Windows x64（本次安装验收在 Windows 开发环境完成）。安装包未代码签名，Windows 可能显示来源警告；请只从本仓库 Release 下载并核对校验和。

## Agent 能力与验证边界

| 产品 | 接入 | 当前能力 | 实际验证 |
| --- | --- | --- | --- |
| Codex | 官方本地 `app-server` JSON-RPC | 本应用启动任务、流式事件、审批、取消、同线程续接、记录 | 已完成真实任务、工具执行、续接与取消验收；需用户自己的安装和登录 |
| Claude Code | 官方 Claude Agent SDK | 本应用管理任务、输出、权限事件与取消 | 适配与 SDK 回归已测；本机未安装原生产品，未完成真实端到端验收 |
| DSH | 尚未确认产品身份 | 不计入已接通范围 | 未接入、未验证 |

不承诺接管用户任意打开的终端或正在运行的会话。发现进程不等于拥有其控制权。

## 数据、权限与网络

- 默认数据目录保留为 `%APPDATA%\WechatWorkbench`，用于兼容旧版，不因改名重置数据。
- 微信扫码由内置组件生成客户端原生认证材料；引擎运行在独立隐藏桌面，登录材料、二维码与诊断放在本应用私有目录。已有有效会话不因升级而替换。
- 安装包和源码不附带开发者的 API Key、微信凭据、联系人、聊天记录、Agent 历史或设备指纹。首次启动为空白配置。
- 本地执行不等于离线推理：任务和获准读取的内容可能由所选 Agent 发给其模型服务。模型提供商与 Exa 联网需要用户自己的凭据。
- 本机管理服务保留登录鉴权、回环访问与来源校验。桌面渲染层没有任意 Shell 或无限文件访问接口。
- 关闭窗口会停止微信同步并取消本应用的活动任务；活动任务退出前会询问。取消不能撤销已经发生的文件修改或外部操作。
- 微信协议接入是非官方实现，不隶属于腾讯。安装包不携带开发者登录态；全新数据目录的真实扫码、原生进程退出、Node NewSync 和 online 状态已验证，细节见 [内置微信运行时](docs/EMBEDDED-WECHAT.md)。

## 从源码运行

开发需要 Node.js 22.18+、Python 3.12+；桌面打包目标为 Windows x64。

```powershell
npm ci
python -m pip install -r runtime/requirements.txt
npm test
npm run build
npm run desktop
```

制作含嵌入式 Python 的安装器：

```powershell
npm run desktop:build
```

输出位于 `release/`。详见 [架构与构建](docs/ARCHITECTURE.md)。仅开发者需要这些命令，安装用户不需要。

构建机首次需运行 `npm run engine:prepare` 从已授权的本机 3.9.12.51 版本目录生成精简运行时和哈希清单；可在该命令后传入版本目录。运行时作为安装包输入，安装用户不需要原始绿色版。原目录不作删除或修改。

## 状态与限制

本版仍标记为公开预览。完整对应源码、构建脚本与安装包一起发布。请先使用非关键账号和临时工作目录评估。

- 公开包已在全新数据目录完成真实扫码与 Node 接管；后续长时间保持、另一台 PC 微信同时在线和跨版本升级仍需分别验证。
- Claude Code 原生端到端与 DSH 未完成，不能作为已交付能力计算。
- Exa / Tavily / DeepSeek Search 使用官方 HTTP 接口与用户自己的密钥，默认搜索关闭；云端实测需用户自己的服务凭据。生产依赖审计本次为 0 条公告，不等于独立安全审计。
- 未承诺自动更新、任意终端接管、插件市场、其他桌面平台或 AutoAuthKey 自动续期。

## 参与和许可

欢迎提交可复现问题与小范围改进，请先阅读 [贡献说明](CONTRIBUTING.md)。提交截图和日志前请删除密钥、微信标识、聊天正文、私人目录和会话信息。

项目按 **AGPL-3.0-or-later** 分发。知识库裁剪代码来自 AstrBot，界面保留 shadcn-admin 的 MIT 声明；见 [第三方声明](THIRD_PARTY_NOTICES.md)。ZCode 的任务/会话边界仅作机制参考，未将其运行时打包进本产品。
