# AstrBot 裁剪源码

来源：AstrBotDevs/AstrBot，commit `abf683071952375ec36baa4cad6b6f3d9c9bb03f`（4.29.3）。

实际复制：`astrbot/core/knowledge_base/chunking/{base,fixed_size}.py`、`parsers/{base,text_parser,pdf_parser}.py`。保留原文，两个 parser 仅把绝对 import 改为本目录相对 import。许可证为 AGPL-3.0-or-later，全文见 LICENSE；修改日期 2026-10-29。这些文件及适用的整合/修改作品不能重新宣称 MIT；分发时须履行对应源码提供等义务。

未整仓移植 AstrBot，也没有运行其第二套后台。Node 产品层参考其 PersonaManager、CronJobManager/FutureTaskTool 的对象/授权语义；没有声称兼容其所有插件或完整混合检索实现。
