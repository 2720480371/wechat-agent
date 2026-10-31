# 架构与构建

## 模块边界

| 模块 | 职责 |
| --- | --- |
| `packages/napcat-wechat-admin` | React/Vite 工作台，Agent 聊天与业务设置，共用后端 API |
| `desktop` | Electron 窗口、受约束 IPC、原生目录选择、生命周期与旧数据导入 |
| `packages/napcat-wechat-core` | Agent 任务与会话编排、模型、知识库、微信协议与授权逻辑 |
| `packages/napcat-wechat-onebot` | 鉴权后的本机 API、事件流、OneBot 服务 |
| `packages/napcat-wechat-protocol` | 内部协议类型与错误 |
| `packages/napcat-wechat-launcher` | 保留的开发/服务启动入口 |
| `runtime` | Python 登录与文档辅助、AstrBot 裁剪解析器 |

沿用内部 `@napcat-wechat/*` 包名和 `WechatWorkbench` 数据目录以减少兼容风险，不代表依赖 NapCat 客户端 Hook。没有新增第二条微信同步链路。

Electron 直接复用现有 Node 服务与 Python 辅助，比同时引入 Rust/Tauri 更少打包和维护边界。渲染层关闭 Node 集成，启用隔离与受限预加载；日常配置保存在同一业务后端。

Codex 使用本应用拥有的 `app-server` 进程；Claude 使用官方 SDK。发现安装/登录状态、读取历史、启动任务与接管外部会话是不同能力，不作混淆。

## 构建

Windows x64，Node.js 22.18+，Python 3.12+：

```powershell
npm ci
python -m pip install -r runtime/requirements.txt
npm test
npm run build
npm run desktop
npm run desktop:build
```

打包脚本下载官方 Python 3.13.9 嵌入式发行版，安装锁定的 Windows CPython 3.13 wheel，验证解析 worker 后生成 NSIS 安装器。首次打包需要访问 npm、python.org 与 PyPI。依赖许可证保留；安装用户不需要源码、Node 或系统 Python。

`storage/cache/desktop-app` 是可重新生成的打包暂存目录，每次打包重建；它不是用户数据。打包仅选择编译结果、桌面宿主、必要 runtime、使用说明和许可证，不复制整个工程。内部 QA 脚本不进入安装器，发布宿主移除测试启动入口。

## 任务持久化

任务采用 `agents/task-snapshots/<id>.json` 原子快照，兼容读取旧 `agents/tasks.json`。活动任务启动时标记 interrupted，不重放可能已产生副作用的操作。实时订阅刷新当前任务，而不是每次下载整个对话历史。

## 发布资料

公开版来源是允许清单副本，而非原工作区整体上传。排除私人 storage/config、账号、聊天、逆向材料、缓存、旧安装器与内部记录。仓库提供测试与构建所需的合成 fixtures，不提供真实账号数据。

## 搜索 API

沿用 `settings.exa` 作为持久化键以保留旧配置，其中 `provider` 选择 Exa/Tavily/DeepSeek，三种密钥分别保存。旧 `exa_search` / `exa_contents` 工具标识作为内部兼容名称保留，实际请求按所选服务发送；不向界面伪称仅接入 Exa。默认关闭，不继承开发客户端插件凭据。

实现依据：
- https://docs.exa.ai/reference/search
- https://docs.exa.ai/reference/get-contents
- https://docs.tavily.com/documentation/api-reference/endpoint/search
- https://docs.tavily.com/documentation/api-reference/endpoint/extract
- https://api-docs.deepseek.com/guides/tool_calls

DeepSeek Search 使用独立官方工具接口，Bearer 鉴权，搜索词按 128 个 Unicode 字符校验，Fetch 返回单页 Markdown；不发送原始聊天或定位 IP。参考 https://api-docs.deepseek.com/zh-cn/guides/search/ 、 https://api-docs.deepseek.com/zh-cn/api/search 与 https://api-docs.deepseek.com/zh-cn/api/fetch 。

DeepSeek Search / Fetch 按请求计费，账户限额与定价以官方文档为准。本应用的每日计数是所有提供商共用的本地尝试上限，不是服务商账单。
