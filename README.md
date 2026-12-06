<p align="center">
  <img src="apps/web/public/brand/zhiying-logo.svg" alt="知影 Local Studio" width="292">
</p>

# 知影：本地 AI 知识视频生成器

语言版本：[简体中文](README.md) · [English](README.en.md) · [日本語](README.ja.md)

知影（Local Studio）是一个运行在 Windows 本机的 PDF、PPTX、Markdown、公开网页和文本讲解视频工作台。它使用 Ollama 整理内容和生成分镜，用 F5-TTS 根据用户提供的声音参考生成旁白，最后由 Remotion 和 FFmpeg 导出横屏或竖屏 1080p H.264 MP4。导出后还能检查字幕与语音问题、校验成片文件，并把 MP4、字幕、封面和项目备份打包成交付 ZIP。项目源文件、声音参考、图片素材、生成音频和视频默认保存在本地；网页抽取和 Wikimedia Commons 搜索/下载仅在用户主动操作时访问互联网。

## 功能

### 资料导入与故事板生成

- 支持 PDF、PPTX、Markdown（`.md` / `.markdown`）、粘贴文本和无需登录的公开网页正文。导入后先显示抽取结果，允许检查页序、预览和编辑正文，再继续生成故事板。
- Markdown 表格会作为结构化表格内容交给分镜生成；fenced code（``` / ~~~）保留为结构化代码块（语言与源码原文），代码对理解重要时可生成代码讲解场景并逐行聚焦，代码只是附带示例时仍按内容解释。
- PDF 可提取文本；扫描页可选用本地 Tesseract OCR（需自行安装程序和语言包）。PPTX 支持提取内容重建或保留原页画面；保留原页需要本机安装 PowerPoint 或 LibreOffice，备注可优先作为旁白依据。
- 网页抽取面向公开文章，不访问登录内容；会阻止本机和私有网络地址，并在抽取失败时提供错误信息，用户可改用粘贴文本。
- 本地 Ollama 分析资料、生成讲稿与故事板。长文按章节/批次生成并保存检查点；输入和配置未变时可从失败步骤继续。

### 分镜编辑与画面

- 提供标题、文本、两层要点、表格、对比、代码、时间线、公式、图片，以及合并为同一类型的图表/图示场景；图表/图示可按结构数据渲染数值图、流程节点或表格。支持添加、复制、删除、排序、编辑旁白、时长和画面 JSON，并可逐场景重新生成语音。
- 新建讲解视频时可选择普通或 HTML 场景生成方式：普通方式沿用现有画面生成；HTML 方式用 HTML 绘制各类场景，但场景仍保留标题、文本、要点、对比、图表/图示、代码、时间线、公式或表格等语义类型。HTML 是画面实现方式，不是新的场景类型；对比场景必须呈现真实的双方内容，其他内容按其语义类型呈现。
- HTML 场景使用全画幅画布，并将讲解内容布置在画面上部；按场景类型组织信息，避免把整段讲稿塞进单一文本卡片。需要让已有分镜应用这些规则时，可重新生成对应场景。
- 故事板可实时预览。支持 Minimal Tech、Clean Light、Academic、Social Short 和 Whiteboard 风格；可从内置或自建模板插入场景，保存当前场景为可复用模板。
- 点击故事板场景会将预览视频定位到该场景起点；旁白和画面 JSON 均可在弹窗中编辑，分镜修改支持撤销。
- 场景支持自动、纵向、并排和紧凑版式；可批量选择场景并调整时长或应用样式。长文本、密集内容和竖屏布局会自动适配，并显示可跳转到问题场景的排版提示。

### 代码讲解场景（Code Scene）

- Markdown fenced code 在抽取阶段保留为结构化代码块：语言标识与源码原文不被改写，正文只保留讲解文字；没有代码块的 Markdown 行为不变，旧版「代码示例/代码：」文本标记仍可识别。
- 分镜生成时由模型判断代码是否重要：重要时可生成 `code` 场景并输出讲解 beats（聚焦行范围、简短 label、用于时间对齐的 narrationText）；代码只是附带示例时仍生成 text/bullets/chart 等类型。
- 源码保真：`visual.code` 必须逐字来自输入代码块，模型改写、补全或臆造的代码会被拒绝并回退到安全分镜；旁白复述整段源码同样会被拦截。
- Code Scene 渲染为 IDE 风格代码窗口：顶部显示 filename/language，行号与源码行对应，当前 beat 行完整高亮、其余行弱化（opacity 0.38），原始代码不自动换行。
- beats 时间轴由旁白词级时间轴、字幕 cue 自动推导（缺失时按顺序均匀分配），不写死秒数；修改语速或重新生成音频后自动重算，无需重新生成分镜 beats。
- 长代码可读字号保护：50+ 行代码不会被整体缩小，改为 viewport 自动滚动（横屏 12–16 行、竖屏 7–11 行，8–15 帧平滑过渡）；相邻 beat 位于同一 viewport 时不滚动，首尾行正确 clamp。
- 横竖屏专用布局：16:9 代码区至少 68%、当前 beat 说明卡在右列；9:16 使用上下布局，说明卡放在代码下方并避让字幕安全区；超长 filename/language/title 自动省略。
- Standard 与 HTML 两种生成模式共用同一份结构化 code visual；HTML 模式同样输出代码窗口、行号与 beat 高亮。
- 代码场景支持四种讲解模式：`focus`（默认，聚焦现有代码）、`build`（按语义步骤逐步构建最终源码）、`diff`（由真实 before/after 计算 unified 差异，展示增删改）、`trace`（代码行与执行状态/输出同步切换）。模式由模型按资料语义选择，只有资料明确支持时才使用高级模式，条件不足自动回退 `focus`；任何非法结构化数据都会被安全降级，不会输出不可渲染场景。
- build 模式按步骤逐段显示：第一步只出现已构建代码，后续步骤新增行整行出现（不做逐字符打字机），已出现旧行保持稳定、当前步骤聚焦行高亮、其余已出现行弱化；步骤时间由旁白词级时间轴/字幕 cue 推导，缺失时按顺序均匀分配，并保证每步最小展示时长。
- diff 模式优先保存真实 `beforeCode`/`afterCode` 并由系统计算 diff（模型不生成 `+/-` 文本）：unified 行区分 add/remove/context，旧/新行号成对显示，当前讲解 hunk 保持权重、其余弱化；颜色跟随主题（5 套 style 与品牌调色板均 ≥3:1 对比度，不写死 GitHub 配色）。只有最终代码、无法追溯修改前版本时不会臆造 diff。
- trace 模式在代码行焦点之外同步展示可验证的执行状态：Variables 名称/值与 Output 随 step 切换，`changed` 变量有克制的强调（主题色 + `←` 标记），未变化变量保持稳定；横屏状态卡在右侧、竖屏在代码下方整行排列，不做过窄左右分栏，长代码仍复用 viewport 自动滚动。

### 旁白、节奏与字幕

- 可建立项目声音档案，上传参考音频并填写对应转录；本地 F5-TTS 根据声音参考生成语音。没有项目专属声音时可使用通用声音。
- 全项目语音按每批最多 3 个场景依次生成，并显示当前批次、已完成场景数和正在处理的场景；也可逐场试听或重生成。
- 支持调整全项目生成语速和单场景语速、句间停顿、场景结束后的间隔；编辑后只重新生成受影响场景，也可单独重生成或强制重生成全部场景。支持场景试听和单句/片段试听。
- 逐词字幕由本地对齐模型生成时间轴。可选择简洁、底板或醒目预设，并设置字幕开关、位置、字号、文字颜色、底板颜色及透明度；支持导出 SRT、VTT 和 ASS。缺少对齐数据时会按场景时长估算时间。
- 提供场景、项目及全局中文读音纠正规则；规则变化会使包含受影响词语的场景语音失效，供重新生成。

### 图片与项目素材

- 项目素材库保存图片、参考音频和背景音乐，可预览、替换、删除并查看来源、许可与署名信息。图片场景支持完整显示或裁切填充、缩放及水平/垂直焦点调整。
- 可导入本地图片，或主动搜索 Wikimedia Commons。选用 Commons 图片前会展示许可、署名和注意事项供确认；素材及其来源信息随项目保存，并可在成片中显示署名。

### 预览、渲染与导出

- Remotion 实时预览和导出 16:9（1920×1080）或 9:16（1080×1920）、30 FPS H.264 MP4；支持 540p 草稿导出，以较低分辨率快速审片。
- 可添加本地背景音乐，调整音量、淡入和淡出。渲染记录显示排队、资源准备、画面渲染、编码等阶段进度及失败原因；运行中的任务可以取消。
- 每次新导出保存为独立视频并在项目历史记录中提供下载。V1.0 多次导出共用的 `final.mp4` 被覆盖后无法还原，对应记录会标记为不可用且不提供错误下载。

### 项目管理、备份与环境诊断

- 项目、故事板、素材、音频、任务和导出记录保存在本地 SQLite/项目目录。故事板自动保存，并提供保存状态、错误和版本冲突提示；生成或导出前也会先保存。
- 可复制项目、创建并下载完整 `.m2v` 项目包、手动创建快照、锁定重要快照，以及从快照或项目包恢复为新项目。自动快照每项目每 5 分钟最多创建一次，保留最近 10 份未锁定版本；锁定版本不参与轮转。
- 项目包包含源文件、项目素材、参考音频、场景旁白及仍存在的独立历史视频，不包含模型权重。恢复会保留可用导出及其记录；已被覆盖且不存在的旧视频无法从备份恢复。
- 首页环境自检检查 Python 服务、Ollama 服务及所需模型、FFmpeg/ffprobe、F5-TTS 模型与依赖、OCR 和渲染 Worker，并给出诊断及修复提示；不会自动下载模型或安装系统依赖。
- 长文生成和渲染任务会保留状态、进度、错误或检查点；可在项目列表或项目页面查看并继续/重试适用的任务。

### 品牌套件与项目快照

- Brand Kit 通过本地 JSON 存储和 settings API 管理，支持创建、更新、重命名、复制、设为默认和删除，最多保存 30 个；Logo 上传支持 PNG、JPG/JPEG 和 WebP（最大 5 MiB），会校验实际图片格式与尺寸。
- 故事板保存 `brandKitId` 来源记录和独立的 Brand Snapshot。渲染只使用项目快照中的基础风格、品牌颜色、字体和 Logo，不依赖当前品牌库内容。
- 受管理的 Logo 会复制到项目自己的素材目录；项目快照与 `.m2v` 项目包携带被引用的 Logo，恢复后重映射到项目副本。因此品牌套件被修改或删除后，已保存项目仍可复现。
- 「设置 → 品牌套件」提供完整管理界面：列表、新建、编辑、复制、设为默认、删除、Logo 上传/替换与确定性静态实时预览；保存中防重复提交，删除确认会说明已应用项目的品牌快照不受影响。品牌只影响颜色、字体与 Logo，不包含声音、字幕、BGM 或导出设置。
- 新建项目时可独立选择视觉风格和品牌套件（默认品牌自动预选，也可选「无品牌」）；项目编辑器可更换、重新应用或移除品牌，切换前逐项说明影响范围，且只更新品牌快照，不重新生成旁白、不重跑 TTS、不改字幕时间与场景时长。
- 导出前检查新增品牌 Logo 交付检查：启用但文件缺失、与同侧字幕安全区冲突、竖屏 Logo 宽度超过设计画布 30% 时给出项目级 warning，并提供「打开品牌套件」修复入口；无品牌项目行为不变。

### V1.2–V1.9.3 版本摘要

- **V1.2–V1.5：** 可控性、恢复、质检交付、稳定性、制作效率与成片精修，详见下方各版本记录。
- **V1.6 — 长项目渲染可靠性：** 增加渲染前估算、片段缓存与增量渲染、阶段日志、中断恢复和任务中心集中查看。
- **V1.6.5 — 品牌套件与可复现快照：** 增加 Brand Kit Schema、本地存储和 CRUD/Logo API；故事板保存品牌快照，项目渲染与备份恢复使用项目自己的 Logo 副本。
- **V1.6.6 — 品牌主题补齐、全局 Logo 与项目应用 API：** SceneView 完整使用品牌颜色/字体（含 serif/sans fallback），HTML 场景外层采用品牌主题；新增视频根层 Logo Overlay（四角/大小/透明度/边距/字幕安全区），Logo 文件缺失时由服务端 preflight 给出 warning；新增项目级应用、重新应用、移除 Brand Kit API，只更新品牌快照，不触碰场景与音频；测试包含 1080p 全尺寸关键像素基线。
- **V1.6.7 — 品牌设置页、项目品牌选择与交付检查：** 新增设置页品牌套件管理界面（列表/新建/编辑/复制/默认/删除、Logo 上传/替换、六色与字体、静态实时预览）；新建视频独立选择品牌（默认品牌预选、可选无品牌），项目编辑器可更换/重新应用/移除品牌，pending 品牌在首次 storyboard 生成时注入独立快照；品牌切换只影响视觉，不触发 Ollama/TTS。服务端 preflight 新增 Logo 缺失、与同侧字幕安全区冲突和竖屏超大尺寸检查，品牌渲染几何抽到 `@m2v/schema` 由渲染器与检查共用。
- **V1.6.8 — 代码讲解场景：** Markdown fenced code 保留为结构化 codeBlocks（语言/源码原样，正文不混入源码）；Ollama 可为含关键代码的章节生成 `code` 场景与聚焦 beats，逐字来源校验拒绝幻觉代码，旁白复述源码自动回退；新增纯函数 beat 时间轴（wordTimings → subtitleCues → 均匀分配）与 viewport/滚动计算；Standard 模式新增 IDE 风格 CodeScene 渲染器（行号、beat 高亮、非重点行 0.38 弱化、5 套风格）；横屏 12–16 行 / 竖屏 7–11 行专用布局，beat 说明卡避让字幕；Standard 与 HTML 模式共用同一份结构化 visual。
- **V1.6.9 — HTML 动态代码场景、受控代码样式与主题化语法高亮：** HTML 生成模式的 `code` 场景改为按 frame 动态渲染 active beat、viewport/滚动与真实源码，与 Standard 共用同一份 `CodeVisual`/时间轴/布局；`sanitizeSceneHtml` 增加代码布局所需受控样式与逐属性校验（拒 `url()`/`expression()` 等），长代码分块 sanitize 不截断；新增离线 tokenizer 与 5 套主题 token 调色板（≥3:1 对比度、缓存复用），Standard/HTML 共用 token 数据，支持关闭高亮且不影响行焦点/viewport。
- **V1.7.0 — 代码讲解四模式：** 为 `code` 场景补齐 `focus/build/diff/trace` 模式选择策略与结构化数据（`buildSteps`/`beforeCode`+`afterCode`+`diffBeats`/`traceSteps`）：模型默认 `focus`，只有资料明确支持时才选择高级模式，结构非法或不完整时稳定回退 `focus`；build 按语义步骤逐段显示最终源码并与旁白/字幕时间轴对齐，diff 由系统对真实 before/after 做确定性 LCS 计算 unified 差异（add/remove/context 双行号、hunk 高亮、主题色），trace 同步展示代码行与可验证的变量/输出状态（`changed` 强调、横竖屏专用布局）；Standard 与 HTML 两种渲染器共享同一份模式数据、步骤顺序与状态，长代码统一复用 viewport 自动滚动。
- **V1.8.0 — Windows 桌面发行版：** 新增可分发独立运行目录与 `Zhiying.exe` 桌面启动器（受管子进程/健康检查/端口冲突与重复启动防护/退出清理，不杀用户已有 Ollama/Node/Python，默认仅绑定 127.0.0.1）；新增 **Inno Setup 6 标准安装程序** `Zhiying-Setup.exe`（中文图形安装向导、标准卸载器与「应用和功能」入口，默认 per-user 可写目录、路径/权限/空间校验、快捷方式与卸载入口、安装完成“立即下载/稍后下载 AI 模型”）；所有知影管理的模型统一到 `<InstallRoot>\models`（Ollama/Qwen、F5-TTS、Vocos、字幕对齐模型、HF 缓存与临时下载），通过子进程环境注入而不改系统环境变量；新增版本化模型清单与下载管理器（真实进度、暂停/恢复/取消/重试、完整性校验、断点状态恢复、Ollama/HF 源适配、管理器 UI 与“设置 → 模型”入口）；新增首次启动诊断、模型修复、软件升级与安全卸载的数据保留策略；构建脚本产出带版本、SHA-256 的运行目录/安装包与运行时/许可清单。
- **V1.9.1 — 统一 LLM 接入层：** 把原先散在分镜生成里的 Ollama 调用收敛为统一 `LlmGateway`（Provider/Model/Capability/Task 契约 + Ollama adapter），分镜生成、单场景重生成与 PPT 保留旁白三处全部改走 Gateway；旧的 `OLLAMA_BASE_URL` / `OLLAMA_MODEL` 自动映射为内置 `ollama-local`，无需迁移；配置拒绝明文 API Key（只允许 `credentialRef`），capability 必须显式声明、不按模型名猜测。本版本不接在线 Provider、不新增出网请求、不改 UI；默认本地 Ollama 的使用体验与错误提示保持不变。
- **V1.9.2 — 语音内存优化、阶段桌面通知与读音自动纠正：** 场景语音生成改为逐段写盘 + ffmpeg 拼接并在合成后主动释放内存（5 场景峰值 −19.5%、长文本 −20.9%、结束 RSS −20~31%，音频与旧版逐字节一致），字幕对齐模型支持空闲自动卸载（`M2V_ALIGN_IDLE_SECONDS`）；故事板/语音/渲染任务完成后发送系统桌面通知「知影 · {阶段名称}已完成」，按 jobId 去重、Web Locks 跨 tab 防重复、权限仅点击时请求；中文读音全自动纠正：确定性语境规则（数一数 shu3、动词称 cheng1 等）、F5 词表 token 校验、高风险多音字同音替字（仅合成文本，字幕自动映射回原文）、缓存键 v3、保守 F0 声调检测（不确定一律 unknown）与每场景最多 1 次自动兜底重合成，12 样本 23 目标字真人盲听全部正确。
- **V1.9.3 — MCP Server、异步任务管理、断点续跑与 Headless 服务化：** 新增 `apps/mcp`（官方 MCP SDK、stdio 传输），以 82 个工具全量映射 76 条页面 API 路由，AI 客户端无需操作页面即可走完「创建项目→分镜→语音→渲染→交付包」全流程；启动必填 token + 恒定时间校验，删除/恢复等破坏性操作必须 `confirm:true`（拒绝时返回影响面预览），二进制产物一律返回可下载 URL 不经 MCP 内联；任务管理新增统一状态机与 `pause/resume`（渲染段边界、语音批/场景边界协作式暂停，非法转换 409 明确拒绝，任务中心显示暂停态）；断点续跑补齐统一重试策略（`M2V_RETRY_MAX` 指数退避）、损坏产物节点级失效重做、章节级重试 API 与恢复幂等（重复调用不产生副作用）；新增 `scripts/headless.mjs` 无界面一键起停三服务（健康聚合 `GET /api/health`、日志/pid/优雅停止、与页面模式共存 attach），详见 `HEADLESS.md` 与 `apps/mcp/TOOLS.md`。

### V1.2 可控性与恢复

- 字幕时间轴上可直接编辑每条字幕的文本与起止时间，修改后立即在预览生效；SRT、VTT、ASS 导出与画面字幕共用同一份时间轴。旁白、语速或停顿变化后手动时间轴自动失效，回到自动切分。
- 抽取复核按页显示 OCR 状态与识别质量，可只重跑选定页面；表格、列表和页序各有独立复核视图（表格检查列数与空单元格、列表检查编号与层级、页序检查重复/缺页/乱序），均可定位到对应页面；故事板场景卡片显示来源页（如“第 2 页”），点击后打开该页只读正文并可前后翻页，方便回查和修改。旧版记录没有逐页状态时会按页数补齐「需复核」行，重跑一页不会让其它页面从列表中消失。
- 「任务中心」集中列出长文生成、语音生成与渲染的进度、失败原因和可执行的重试方式；长文任务标出已完成与待处理章节，重试不会重复入队。失败渲染的「重新渲染」会先跑导出前检查，发现问题时列出具体场景并要求确认风险后才入队，同时按当前分镜重新渲染。
- 导出前检查缺失图片、无音频场景、字幕溢出与时长不足，可跳转到对应场景；面板同时显示预计时长、分辨率和导出档位，存在错误时需显式确认才能入队。
- 片头、片尾与场景转场为可选设置，字幕偏移与预计时长与其自动对齐。
- 素材库新增占用统计与“未被场景引用的素材”清单，删除前会再校验引用关系（仍被引用则拒绝），只清理 `projects/<id>/assets` 下的文件；快照支持逐文件校验并报告缺失或损坏项。
- 项目列表支持按名称或正文搜索、按状态筛选，以及按更新时间、创建时间或名称排序。

### V1.3 成片质检与交付

- 项目页新增「质检交付」标签页，集中完成成片质检、成片文件校验、打包交付与导出预设四件事。
- 字幕质检检查过长、停留时间不足、时间重叠、超出场景时长与空字幕；每条问题标明场景和「第几条字幕」，可一键定位回分镜的字幕精修面板；修正保存后重新检查即可确认清零。
- 语音质检逐场景用 FFmpeg 测量旁白，报告缺失、静音、异常偏短以及时长与场景差异过大的问题，可试听或直接重新生成该场景语音；本机没有 FFmpeg 时只跳过语音测量并说明原因，字幕检查照常可用。
- 成片文件校验读取导出文件的分辨率、时长与音视频轨道：无法读取、空文件、缺少视频轨道为阻断问题，分辨率与时长偏差、缺少音频轨道只作提醒。导出记录会显示「成片校验：通过 / 文件不可用 / N 项提醒」及分辨率、时长与音频轨道，并提供「校验成片文件 / 重新校验成片」；文件不可用时在「质检交付」里给出原因与「重新渲染成片」入口。
- 交付包一键把成片 MP4、SRT/VTT/ASS 字幕、封面图、项目备份（`.m2v`）与交付说明打成 ZIP，文件名带项目名与时间戳；字幕取自该次渲染的分镜快照，与成片使用同一时间轴。存在阻断问题时拒绝打包并提示先处理或重新渲染；质检结论为阻断时「生成交付包 ZIP」按钮直接置灰并说明还差几项，服务端也会拒绝打包。封面优先从成片截帧，缺少 FFmpeg 时回退到项目图片。
- 导出预设保存画幅、字幕样式与片头片尾设置，可保存、复用与删除；应用预设只修改这三类设置，不改动分镜、旁白与素材。

### V1.4 稳定性与交付体验

- 质检结论改为四态（待检查 / 通过 / 提醒 / 阻断）并写入 `data/projects/<id>/qc-report.json`；分镜修改后自动回到「待检查」但保留上次摘要，不再把过期结论当成通过。
- 补齐质检边界：关闭字幕显示时只统计条目、背景音乐缺失/静音/无音轨、场景低于最短播放时长、最近一次渲染失败（带失败原因与「前往渲染导出」入口）；没有 FFmpeg 时只跳过音频测量并说明原因。
- 语音质检区分「没写台词」与「写了台词却没有音频」：前者是刻意的静音场景（纯图注页、纯图表页），计入 `AudioQc.silent` 且不报任何问题，面板写明「另有 N 个场景没有写台词，按有意静音处理」；后者才报 `audio_missing` 阻断。所以本该无声的场景清空台词即可通过门禁，不必为了消除阻断去合成一段没有意义的旁白。
- 校验失败后可直接重新渲染；导出记录用 `videoState` 区分「本次成片 / 已被后续导出覆盖 / 文件缺失」，最新一次的失败不会把更早的成功标成最新，历史记录的旧结论仍可查看。
- 交付包生成结果落到 `data/projects/<id>/delivery/<jobId>.json`：记录状态、文件名、体积、文件数与重试次数，失败时按「成片渲染 / 成片校验 / 视频文件 / 字幕时间轴 / 封面图 / 项目备份 / 打包 ZIP」列出缺失环节；导出记录可再次下载或重新生成，ZIP 被清理后明确提示需重新生成。
- 备份恢复加固：损坏包、缺媒体、重复名称与中断恢复都有明确报错与清理，恢复永远新建项目（`（恢复）`、`（恢复 2）`…），失败时原项目保持不变。
- 导出预设支持重命名、复制与设为默认；应用前先列出「会修改哪些导出设置」的前后对照，取消则完全不写入。
- 任务中心给出可操作的失败原因（渲染失败 / 语音失败 / 内容生成取消 / 渲染取消 / 疑似中断），并按任务类型提供「从中断处继续」「从头执行」「重新渲染」「重新生成语音」等动作。
- 人工验收清单见 `doc/V1.4_manual_acceptance.md`。

### V1.5 制作效率与成片精修

- 导出前检查改成可操作清单：缺失的图片、语音、字幕与素材文件按「文件」归并，一行就能看清影响到几个场景，每个场景都能直接跳到分镜处理；检查结果的分类计数与列表一致，可只筛选某一类。
- 面板会说清“这次修好了几项、又新增了几项”，两个版本之间用 `preflightDelta` 对比，不用自己数。
- 导出拆成「检查 → 渲染 → 校验 → 打包」四步，`resumeFrom` 永远指向第一个没通过的步骤；已通过的步骤不会重做，分镜改动后检查自动作废并说明原因。
- 「成片精修」标签页在真实 MP4 上对照字幕时间：点轨道上的字幕块跳到那一刻复看，改起止时间或文本后播放器立刻按新时间显示，并可一键跳回所属场景；成片接口支持 `Range` 与 `HEAD`，拖动进度条返回 206 而不是重下整段。
- 字幕改动只影响时间与文本，保存后 SRT / VTT / ASS 与交付包同步更新；已经烧进画面的字幕才需要重新导出，面板把这条差别写在提示里。
- 「批量选择与调整」先给影响范围再动手：影响表逐行列出「场景 / 字段 / 现在 / 之后」，可批量改字幕样式、语速、句间停顿、场景时长、场景间隔与版式；改语速会明确提示语音需要重新生成，并支持撤销上一次批量修改。
- 素材管理分区显示被引用、未使用、缺失、重复与归档；重复项按内容 sha256 判定，缺失项直接指出引用它的场景。
- 「替换素材」只改勾选的场景，未勾选的保持原样、旧素材不会被归档；全部替换完才归档，归档区可恢复或彻底删除（删除需二次确认，仍被引用时服务端拒绝）。
- 「制作方案」把声音、语速与停顿、场景间隔、画幅、字幕样式、片头片尾、转场、背景音乐音量与导出画质组成一份可复用方案，可保存、重命名、复制、设为默认，上限 30 份；旁白、分镜内容、素材与发音规则不会被修改。
- 应用方案前先看前后对照（区分项目级与场景级），一致项不再报改动；语速或停顿有变化的场景会清掉旧语音与旧字幕时间，返回里列出受影响场景数。

应用以本地服务为主，不提供云端生成或复杂协作。公开网页抽取和 Commons 搜索/下载仅在用户主动操作时访问互联网。

### V1.6 长项目渲染可靠性与恢复

- 「渲染前估算」在开始前给出预计耗时、画面渲染时间、需要空间与可用空间，标出能复用几个片段，并注明估算可信度（高/中/低）与当前编码器。没有历史样本时明确说“按默认速度估算”，不假装精确。
- 磁盘不够或预计超过 45 分钟时会拦下导出并列出原因，确认后才会入队；Worker 没运行时只提示“任务会停在队列里”而不拦——队列是持久的，Worker 回来就会继续。
- 渲染拆成五个阶段：准备渲染资源 → 渲染画面 → 拼接片段 → 视频编码 → 校验成片。任一阶段失败都会记下失败阶段与原因码，任务卡片直接显示“视频渲染失败 · 渲染画面”并给出可续跑的建议。
- 每个场景单独渲染成一个片段并按指纹缓存；中断后「从已完成片段继续」会跳过已完成的部分，只补没渲染完的片段。「忽略缓存重新渲染」才重做全部画面，两种情况在入队时就区分开。
- 只改一个场景的文案或语音，就只重渲染那一个片段；改回去（撤销修改）缓存会重新命中，不需要再渲染。改字幕样式、转场、BGM 或画质属于全局改动，会重渲染全部片段，面板会说明原因。
- 任务中心按整体进度显示长任务（不会在进入下一阶段时掉回 0%），每个任务都能展开「任务日志」看阶段的推进与逐片段的“待渲染 / 复用 / 完成”决策，日志只读尾部，长日志也不拖垮页面。
- 中断留下的未完成视频不会被当成成片，重新渲染成功后会一并清理；失败的任务不会进入交付记录。

### V1.6.1 分镜表达与语音进度

- Markdown 表格按结构化数据进入故事板，避免将表格语法当作普通正文朗读或直接显示；代码片段转为讲解内容，不把源码原文放进画面。
- 新增文本场景和两层要点；图表与图示在界面中合并为一个类型，可根据画面数据展示数值图、节点流程或二维表格。
- 故事板选择场景时，预览播放器跳到对应场景的起始位置；旁白及画面 JSON 支持弹窗编辑，分镜修改支持撤销。
- 语音生成按每批最多 3 个场景处理，页面显示批次、总进度、已完成数量和当前场景；导出前的问题可定位到对应场景及字幕行。

### V1.6.2 HTML 场景画面

- 新建讲解视频时可选择普通或 HTML 画面生成方式；HTML 方式改变场景的绘制方式，不会把所有场景都变成“HTML”类型。
- HTML 画面按标题、文本、要点、对比、图表/图示、代码、时间线、公式和表格等场景类型生成，并使用结构化内容组织画面。对比场景展示双方及其细节；不适合对比的内容使用相应的语义类型。
- HTML 场景按全画幅输出，主要内容靠上排布；旧场景可重新生成以应用新的场景结构和画面布局。

### V1.6.3 分镜生成可靠性与 Ollama 效率

- 批量分镜返回不完整或无效 JSON 时，系统会尝试逐章恢复；已成功生成的章节会保留，只有单章重试失败时才使用本地回退分镜。恢复完成后再保存检查点，避免任务续跑时重复或遗漏章节。
- 新生成的场景会记录来源章节索引、章节内容哈希和可用页码。重新生成单场景时优先定位原始章节或 PDF/PPT 页面；来源变化或无法定位时会说明采用的回退上下文，并让重试继续使用同一份资料。
- Ollama 分镜和场景重生成使用 JSON Schema 约束输出；模型只生成旁白及场景所需的视觉内容，场景 ID、标题和时长由本地生成。按批次规模设置输出上限，降低冗余输出和截断风险。
- Markdown 表格的完整数据由本地解析并写入画面，模型只生成旁白；旁白会校验来源数值，避免模型改写表格数据或引入无依据的数字。
- Ollama 请求记录首 token 延迟、提示词及缓存 token 数、生成 token 数、加载和推理耗时、吞吐率，以及逐章重试和回退场景数，便于诊断长文生成表现。

### V1.6.4 本地 CPU 推理与 PPT 保留画面

- PPTX 选择“保留原页画面”时，无论使用普通还是 HTML 生成方式，模型都只生成每页旁白；演讲者备注优先作为旁白依据，画面由系统本地沿用对应幻灯片图片。旁白无效时只回退该页，任务续跑会复用已完成页。
- Web 与 Python 服务共用本地 Ollama 配置和跨进程推理并发槽位。可设置 `OLLAMA_KEEP_ALIVE`、`OLLAMA_NUM_CTX`、`OLLAMA_STREAM` 和 `LLM_MAX_CONCURRENCY`；默认值分别为 `30m`、`4096`、`true` 和 `1`，并发可设为 1–4。配置会校验并在无效时回退默认值，避免多个请求同时争抢 CPU 推理资源。
- 多音字预测使用每批 32 个目标、`num_predict=384` 的实测配置；保留结构化读音校验、词典和人工纠音优先级。单批模型请求失败时该批使用词典读音，并继续处理后续批次。
- HTML 画面保留正文中的手动换行；新生成的 HTML 文本将换行显式渲染，已保存的 HTML 场景也会保留换行。
- 完成 `qwen3:4b` 与 `qwen3:4b-instruct-2507-q4_K_M` 的本机 CPU 对比。当前默认继续使用 `qwen3:4b`，Instruct 可通过 `OLLAMA_MODEL` 选用；单机测试结果和质量限制见 [Qwen3 4B CPU 基准](docs/benchmarks/qwen3-4b-cpu.md)。

### V1.6.5 品牌套件与可复现项目快照

- 新增 Brand Kit 与 Brand Snapshot Schema，并提供本地 JSON 存储和设置 API，支持创建、更新、重命名、复制、设为默认和删除，最多保存 30 个品牌套件。
- 支持 PNG、JPG/JPEG 和 WebP Logo 上传，文件上限 5 MiB、图片上限 40 MP；上传时校验 MIME、扩展名与实际解码格式。
- 故事板保存 brandKitId 来源记录和独立品牌快照。渲染从快照解析基础风格、颜色、字体和 Logo，品牌库后续变更不会影响已保存项目。
- 受管理的 Logo 会复制到项目素材目录，并随项目快照和 .m2v 项目包备份；恢复时映射到项目自己的副本。旧故事板继续兼容；当前尚无选择/应用界面（项目级应用、重新应用、移除 API 见 V1.6.6）。

### V1.6.6 品牌主题、全局 Logo 与项目应用 API

- SceneView 完整消费品牌主题：颜色（bg/fg/muted/accent/card/secondary）、标题/正文字体，以及和 `sceneStyle` 组合后的设计语言；字体按基础风格提供 serif/sans fallback，不下载远程字体。
- HTML 场景在项目有品牌时使用品牌背景/前景/正文 fallback 字体，无品牌保持原有行为；full-bleed PPT/media 仍以原页图片为完整画面，不被品牌背景覆盖。
- 新增视频根层 `BrandLogoOverlay`：支持四角定位、width/opacity/margin/enabled，按画布缩放并直接应用透明度；Logo 在全部场景与转场之外绘制一次，full-bleed 场景同样显示；与上下字幕同边时按 2 行字幕安全区自动抬高。实际 Logo 文件缺失时由服务端 preflight 给出 warning，不阻断导出。
- 新增项目动作 API：`POST /api/projects/:id/brand-kit` 把 Brand Kit 当前值复制成项目独立 Brand Snapshot（再次 POST 即刷新），`DELETE /api/projects/:id/brand-kit` 移除项目品牌。两者只改 `brandKitId/brand`，不改 `styleId`、scene、旁白、音频、字幕时间或制作方案，也不触发 Ollama/TTS；沿用项目锁与 revision/if-match 语义。
- 验证：`pnpm test:v16` 116 项、`pnpm test:v16:integration`、`pnpm test:v16:render` 22 帧（含 1080p 全尺寸关键像素基线）全部通过。项目选择/应用 UI 仍不在 V1.6.6 范围内。

### V1.6.7 品牌套件设置页、项目品牌选择与 preflight 品牌检查

- 设置页新增「品牌套件」区域：列表卡片显示 Logo 缩略图、名称、六色简化色板、基础 Style 与默认标记；支持新建/编辑/复制/设为默认/删除、Logo 上传替换、六色 color+hex 双输入（非法值即时提示且不提交）、标题/正文字体、Logo enabled/四角/宽度/透明度/边距，以及确定性静态实时预览。保存中禁用重复提交，上传失败不丢失其它未改字段，删除确认明确说明已应用项目的品牌快照继续保留；上限 30 个。该页面不包含声音、字幕、BGM 或导出设置。
- 新建视频时新增独立「品牌套件」下拉：有默认品牌时自动选中，可选择「无品牌」，与 Style 选择互不影响。项目还没有 Storyboard 时，品牌选择写入项目目录的 `import-settings.json`，首次生成 storyboard 时复制成项目独立 Brand Snapshot 并把 Logo 复制为项目自有文件；来源套件已被删除时跳过注入，不影响项目生成。
- 项目编辑器新增项目级品牌栏：显示当前品牌，提供「更换 / 重新应用 / 移除」；选择器列出 Logo、名称、简化色板、base Style 和默认标记，确认框逐项列出「将更新：品牌颜色、标题/正文字体、Logo」与「不会修改：旁白、分镜内容、配音、语速/停顿、字幕时间、场景时长、制作方案」。切换/重新应用/移除只改品牌快照，不触发 Ollama/TTS、不创建任务；来源套件删除后显示「来源套件已删除」，项目仍可预览/导出；项目锁定或忙碌时按钮禁用并显示错误。
- 品牌渲染几何（`rendererScale`、`captionSafeArea`、`brandLogoPlacement` 与字幕安全区常量）迁到 `@m2v/schema`，渲染器改为兼容 re-export，preflight 复用同一纯函数。新增项目级检查：启用但 Logo 文件缺失（warning，不阻断导出，修复入口「打开品牌套件」）、Logo 与同侧字幕安全区冲突（仅当某场景字幕实际超过预留下的 2 行，或按保守高度估计被抬高后超出画面时提示）、竖屏 Logo 宽度超过设计画布 30%。同侧但布局安全不误报，多场景只报一次，无 Brand 项目行为不变。
- 验证：`pnpm typecheck`、`pnpm test:v16`（133 项）、`pnpm test:v16:integration`、`pnpm test:v15`、`pnpm test:v12`、`pnpm test:v17`（42 项 + 2 段静态渲染）、`pnpm test:v17:integration`（5/5）、`pnpm test:v16:render`（22 帧，含 1080p 像素基线）全部通过。

### V1.9.3 MCP Server、异步任务管理、断点续跑与 Headless 服务化

- MCP Server（#337）：新包 `apps/mcp`（`@m2v/mcp`，Node ≥20，stdio，唯一新增依赖官方 MCP SDK）作为现有 Web API 的薄适配层——不直连数据库、不复制业务逻辑，保证 MCP 与页面行为一致。**82 个工具**由注册表生成全量映射 76 条 API 路由（`apps/mcp/TOOLS.md` 含「页面功能→API→工具→参数」对照与生成脚本，测试双向校验防抽样）。安全：启动必须提供非空 `ZHIYING_MCP_TOKEN`（缺失即退出），每次调用对启动快照恒定时间比对；删除项目/恢复备份/从头重跑等破坏性操作未带 `confirm:true` 一律拒绝并返回影响面预览；成片 MP4、字幕 SRT、备份包等二进制端点一律返回可下载 URL，MCP 永不内联资源体。长耗时调用（语音合成、渲染触发、OCR、备份 IO 等 9 个工具）默认超时 600s，支持 `timeoutMs` 入参（上限 2h）；`examples/minimal-client.mjs` 提供真实客户端示例。
- 异步任务管理（#339）：`task-state.ts` 为任务状态唯一事实源（`queued/running/pausing/paused/cancelling/cancelled/completed/failed` + 显式转换表）；新 REST `POST /api/jobs/[id]/pause|resume`，暂停为协作式——渲染在片段/阶段边界、语音在批/场景边界落 `paused`（含进度快照），恢复分别复用渲染段缓存与 audioKey 场景缓存跳过已完成部分；非法转换/不支持类型返回 409（`invalid_transition`/`pause_not_supported`），`/api/tasks` 增加 `canPause/canResume/canCancel`，任务中心显示暂停态；`pausing` 之后工作已全部完成时按 `pausing→completed` 自然收口，不会卡死。
- 断点续跑（#340）：统一重试策略（`M2V_RETRY_MAX` 默认 3、指数退避封顶 30s、网络/5xx/锁冲突可重试、4xx 业务拒绝不重试）；恢复入口校验产物有效性——损坏 checkpoint 自动删除重做、缺失/0 字节音频或成片不复用、坏产物从首个失效节点截断；新 API `POST /api/projects/[id]/chapters/[index]/retry` 章节级失效重跑，其余章节产物保留；重复恢复/并发重试幂等（double-call == single-call）。
- Headless（#346）：`node scripts/headless.mjs`（`--daemon`/`--stop`）一键拉起并守护 Python/Web/Worker，不开浏览器即可跑完整业务；`GET /api/health` 聚合三服务健康与版本（探测超时降级不报错）；端口冲突报占用者、已有健康实例 attach、按 pid 文件停进程树、重复 stop 幂等、超时启动自动清理；自动探测 FFmpeg 4–8 full-shared 置顶；与 `start.ps1`/`pnpm dev` 共存。详见 `HEADLESS.md`。
- 验证：`pnpm -r typecheck` exit 0；MCP 单测 44/44、task-state 13/13、checkpoint-recovery 12/12、headless 8/8；QA 双轨真实客户端（官方 SDK + 裸 JSON-RPC）+ 无页面全链 E2E（创建→复核门→分镜→章节重试→语音暂停恢复→渲染→交付包 7 文件→confirm 删除）+ 净化环境 headless；回归 p0/p1/v12/p2/v192 与 Python 5 套件全绿。逐项记录见 issue #337/#339/#340/#346。

### V1.9.2 语音内存优化、阶段桌面通知与读音自动纠正

- 内存（#334）：F5 合成从整段 `AudioSegment` 常驻内存改为逐段临时 WAV + ffmpeg concat（时长偏差 >50ms 自动回退 pydub 拼接）；每次合成结束主动释放并 `gc`/XPU 清缓存；字幕对齐模型按 `M2V_ALIGN_IDLE_SECONDS`（默认 600 秒，`0` 关闭）空闲卸载、按需重载；`/health`、`/synthesize` 新增内存观测字段。同机实测：5 场景峰值 RSS 7276→5859MB（−19.5%）、长文本 7802→6169MB（−20.9%）、任务结束 RSS −20~31%、连续生成斜率 ≤7.5MB/场景，音频与旧版逐字节一致（仅 WAV 头 +34B），单场景耗时 +2.9%。单场景首次峰值由模型加载主导，维持不变。
- 桌面通知（#335）：故事板生成、场景语音生成、视频渲染任务成功完成后发送系统桌面通知，标题「知影」、正文「{阶段名称}已完成」；按 jobId 去重（localStorage + Web Locks 跨 tab 串行化，无 Web Locks 时 claim key 降级），页面首次加载只建基线不补发历史，重新执行成功可再次通知；失败/取消/执行中不通知；权限仅由任务中心「开启桌面通知」按钮请求一次，拒绝或不支持时给出引导且不影响任务。通知实际展示位置与勿扰行为由操作系统控制。
- 读音自动纠正（#336）：语音生成前自动完成多音字分析（词典 + 确定性语境规则 + 本地模型），新增「数一数 shu3」「称重/重新称/称一称 cheng1」等语境规则；F5 token 注入校验，词表不支持的读音显式报错、不静默；高风险多音字自动同音替字兜底（仅作用于合成文本，等长映射，字幕/导出保持原文）；`/align` 新增 F0 声调检测（1–4 声轮廓，低置信度一律 `unknown`，绝不虚报成功）与每场景最多 1 次自动兜底重合成；音频缓存键升级 v3（策略版本/合成文本/替字/读音参与哈希），纠音策略变化后旧音频自动失效；未确认项按场景汇总提示、不阻断其他场景。12 样本 23 目标字真人盲听全部正确。已知限制：F0 检测无法区分声母/韵母，真实样本存在假阳性，后续版本拟引入声学检测模型。
- 验证：Python 单测 memory 8 / pronunciation_auto 38 / pronunciation 20 / p1_pronunciation 2 / imports 17，Web stage-notifications 23 / voice-pronunciation 8，`typecheck`、`test:p0/p1/v12/p2` 全绿；QA 独立探针 + Edge CDP 真浏览器 28/28；#334 QA 9/9、#336 自动项 9/9 + 人工盲听 12/12。逐项记录见 issue #334/#335/#336。

### V1.9.1 统一 LLM Gateway（Provider/Model/Capability 契约 + Ollama adapter）

- 新增 `apps/web/src/lib/llm/`：`types.ts`（Provider / Model / Capability / Task 与 Gateway 类型）、`config.ts`（统一配置读取与校验）、`gateway.ts`、`ollama-adapter.ts`、`ollama-transport.ts`。
- 旧配置零迁移：未设置 `LLM_PROVIDERS` 时，`OLLAMA_BASE_URL / OLLAMA_MODEL / OLLAMA_KEEP_ALIVE / OLLAMA_NUM_CTX / OLLAMA_STREAM` 映射为内置 `ollama-local` Provider；非法值继续走原有回退与 warning。
- 配置安全：`LLM_PROVIDERS` 中任意层级的明文凭据字段（apiKey/token/secret/password/authorization 等）直接报错，只允许 `credentialRef`；capability 未声明即 `[]`，不从模型名推断。
- 请求收敛：`pipeline.ts` 不再拼 `/api/chat`，分镜生成、PPT 保留旁白、单场景重生成统一调用 `llm.generate({ task, model, messages, schema, maxOutputTokens, ... })`；结构化输出映射为 `format`，`done_reason` 映射为统一 `finishReason`，Ollama metrics 映射为统一 `usage`。
- 行为保持：错误文案、超时、跨进程 `LLM_MAX_CONCURRENCY` 限流、逐章重试/fallback、regenerate 两次尝试语义不变；旧导出符号保留以兼容既有测试与 benchmark。
- 范围边界：不连接任何在线 Provider，不新增出网请求，不改 UI/文案，不修改 Python 发音链路。
- 验证：`pnpm typecheck` exit 0；新增 schema/gateway 测试 14/14；`pnpm test:p0` 9/9、`pnpm test:p1` 22/22、`pipeline-p0/p1` 39/39；前端回归 `pnpm test:p2` 28/28、`pnpm test:v12` 66/66；v19 重生成集成 PASS。QA 逐项 #63 6/6、#64 7/7，issue #63/#64 已验收关闭。

### V1.8.0 Windows 桌面发行版（独立运行目录 / Setup.exe / 统一模型目录 / 模型下载 / 维护）

- 运行与启动器：新增 `apps/desktop`（`@m2v/desktop`）与薄壳 `Zhiying.exe`，从 `config/install.json` 解析安装根，顺序启动受管的 Python/Web/Worker/受管 Ollama/模型管理器并做健康检查；重复启动返回 `already_running`，端口被外部程序占用时失败并给出占用者与恢复路径且**不会结束其它进程**；退出只停止本实例的进程树，日志/状态/临时数据全部位于安装根内；默认仅监听 `127.0.0.1`。
- 安装器：`scripts/build-installer.mjs` 由 **Inno Setup 6（ISCC）** 编译安装数据，再嵌入 `Zhiying-Setup.exe` GUI 启动壳。启动壳优先在 `%LOCALAPPDATA%\Zhiying\InstallerStaging` 创建并验证随机目录；若该位置 ACL 拒绝写入，则探测并回退到可写的 `TEMP/TMP` 或用户配置目录。它只为 Inno 子进程设置 `TEMP/TMP`，绕过临时目录 ACL 问题，不修改系统/用户环境变量。其余仍使用 Inno 标准中文向导、标准卸载器 `unins000.exe`、「应用和功能」注册与 SHA-256/release-info；安装后由 `setup-cli --post-install` 写 `install.json`。向导支持 per-user 默认目录或自选可写路径（中文/空格/D 盘/长路径），校验受保护目录、路径穿越、可写性与磁盘空间，staging 原子替换、失败回滚、升级保留 `models/data/logs/config`，创建 KnownFolder 桌面快捷方式与 Windows 标准卸载入口；完成页提供“立即下载 / 稍后下载 AI 模型”。
- 统一模型目录：`ModelDirectoryResolver` 保证 `<InstallRoot>\models` 为唯一模型根（`ollama/`、`f5-tts/`、`huggingface/`、`.downloads/`）；`buildManagedServiceEnv` 仅向受管子进程注入 `OLLAMA_MODELS`、`HF_HOME/HF_HUB_CACHE`、`F5TTS_MODEL_DIR/F5TTS_VOCODER_DIR`、`M2V_DATA_DIR` 等，不修改系统环境变量；Python 服务新增 `M2V_MODELS_ROOT` 兼容与 `/health` 模型路径字段，开发模式 `start.ps1` 行为不变。
- 模型下载：版本化 manifest（HF API 生成真实 size/SHA-256 与固定 revision，F5-TTS 标注 CC BY-NC 4.0）驱动下载管理器——按真实字节计算单模型/总体进度（无 Content-Length 不伪造百分比）、Range/If-Range 断点续传、暂停/恢复/取消/重试（429/5xx 受限退避）、磁盘预算、SHA-256/大小校验后原子提交、`state.json` 崩溃恢复、Ollama NDJSON 与 HF cache 结构落盘；另提供 127.0.0.1 上的管理器 HTTP+SSE 服务、自包含 UI 与 web“设置 → 模型”入口。
- 维护：`maintenance-cli` 提供首次启动诊断（运行时/服务/模型/磁盘/未完成下载）、修复计划与按需模型修复、原地升级（备份 `install.json`/SQLite 后替换程序、保留模型与用户数据、失败回滚）与安全卸载（默认仅移除程序并保留 models/data/logs/config；清理需显式 `--purge-*` 与确认，拒绝删除安装根外或链接目标）。
- 验证：原 R4 发行版的验证记录见 `doc/V1.8.0_test_report.md` 与 `doc/V1.8.0_acceptance_report.md`。为修复临时目录权限问题，当前构建输出已改为上述 GUI 启动壳；当前 `Zhiying-Setup.exe` SHA-256 为 `a2a42935a660557297f1c07fad47516a4ce590a7e85bee6345eceb38be768538`（24,923,136 B）。本次仅重建了安装包，尚未重跑安装端到端验证。

### V1.7.0 代码讲解四模式（build / diff / trace）与模式选择策略

- Schema：`CodeVisual` 新增 `buildSteps`（`revealLines`/`focusLines`/`label`/`narrationText`，≤12 步且 reveal 覆盖全部源码行）、`beforeCode`/`afterCode`（diff 双版本，`code` 必须等于 `afterCode`）与 `diffBeats`（`hunkIds` 选择要讲解的 hunk）、`traceSteps`（代码行、`state`、`output`、`callDepth`）；`codeVisualOf` 在高级数据非法时安全恢复为 focus 形状，`resolveCodeSceneMode`/`normalizeCodeVisualInput` 保证非法/不完整的高级模式稳定回退 `focus`。
- 分镜生成：prompt 增加 mode 选择策略（默认 `focus`，仅当资料明确描述逐步构建、同时提供修改前后代码、或明确包含执行步骤与状态变化时才使用 build/diff/trace；禁止为视觉效果臆造数据，`beforeCode`/`afterCode` 必须逐字来自输入 codeBlocks，trace `state` 只能来自资料）；`modelVisualSchema('code')` 同步新增结构化字段；pipeline 在生成期归一化 visual，并对 diff 的 `beforeCode` 做来源追溯校验，不可验证时降级 `focus` 且保留旁白与源码。
- build 渲染：按步骤控制可见行（未出现行 `visibility:hidden` 占位保持行号/布局稳定），当前步骤聚焦行高亮、已出现非聚焦行 opacity 0.38 弱化，不做逐字符打字机；步骤时间复用 wordTimings → subtitleCues → 均匀分配与最小 0.6s，长代码复用 viewport 滚动。
- diff 渲染：`@m2v/schema` 新增确定性行级 LCS diff 与 hunk 分组（32 项 FIFO 缓存），`@m2v/styles` 新增主题化 diff 调色板（add←accent/remove←secondary/context←fg，与代码窗口背景 ≥3:1、三者可区分）；Standard/HTML 输出统一的 unified 行、旧/新行号、marker 与 token span，当前 hunk 高亮、其余弱化，长 diff 自动滚动，9:16 保持单列可读。
- trace 渲染：Standard/HTML 使用同一 `activeTraceStep` 解析，代码行高亮与 Variables/Output 状态卡同步切换；`changed` 变量使用主题色加粗并带 `←` 标记（无持续闪烁），未变化变量保持稳定；16:9 面板宽 28–34% 在右侧，9:16 面板在代码下方整行排列，面板底边避让字幕安全区。
- 验证：`pnpm typecheck` exit 0、`pnpm test:v20`（107 个用例覆盖 40 项测试要求）、`pnpm test:v19`（68）、`pnpm test:v18`（61）、pipeline-p0/p1/fallback-chapter（41）、`pnpm test:v12`（66 项 + 2 段静态渲染）、`pnpm test:v16`（109+18+6）、`pnpm test:v17`（24+18）全部通过；31 项验收标准全部通过。逐项结果见 `doc/V1.7.0_test_report.md` 与 `doc/V1.7.0_acceptance_report.md`。

### V1.6.9 HTML 动态代码场景、受控代码样式与主题化语法高亮

- HTML 模式代码场景：新增 `CodeHtmlScene` / `CodeHtmlSceneView` / `renderCodeHtmlScene`，按 Remotion frame 动态解析 active beat、viewport 与滚动，逐行渲染源码、行号、高亮/弱化和 beat 说明卡；`scene.type` 仍为 `code`，与 Standard 共用 `CodeVisual`、beat 时间轴、横竖屏布局和字幕安全区。静态 `visual.html` 仅作为 HTML 生成模式标记，不再覆盖代码内容；Standard 与 legacy 路径保持原行为。
- 样式白名单：`sanitizeSceneHtml` 新增 `overflow-x`、`overflow-y`、`transform`、`transform-origin` 及 CodeScene 布局所需的 `min-height`/`margin-left`，并为 `font-family`、`transform`、`transform-origin`、`overflow*`、`opacity`、`white-space` 增加逐属性校验；全局拒绝 `url()`、`expression()`、`data:`/`javascript:`、反斜杠转义与事件属性。长代码按完整片段分块 sanitize，单次 20000 字符上限不变且不会截断源码行。
- 语法高亮：新增确定性 tokenizer（TS/JS/TSX/JSX、Python、JSON；未知语言回退纯文本；跨行注释/模板字符串/三引号安全；64 项 FIFO 缓存）与主题化调色板（5 套 style 均保证与代码窗口背景 ≥3:1 对比度，支持 brand 调色板）。Standard 与 HTML 两种 renderer 复用同一 token 数据与颜色，function 加粗；`syntaxHighlight=false` 或分词失败时按纯文本渲染，行焦点、viewport 与行号不受影响。
- 验证：`pnpm typecheck`、`pnpm test:v19`（68 个用例覆盖 27 项测试要求）、`pnpm test:v18`（61）、pipeline-p0/p1/fallback-chapter（41）、`pnpm test:v12`（66 项 + 2 段静态渲染）、`pnpm test:v16`（109+18+6）、`pnpm test:v17`（24+18+2 段静态渲染）全部 exit 0；17 项验收标准全部通过。逐项结果见 `doc/V1.6.9_test_report.md` 与 `doc/V1.6.9_acceptance_report.md`。

### V1.6.8 代码讲解场景、结构化代码块与横竖屏布局

- 资料阶段：Markdown 归一化不再把 fenced code 压成「代码示例/代码：」正文行，而是原样保留 fence；章节切分把代码块写入 `Chapter.codeBlocks`（支持 ``` 与 ~~~、保留 language、同一章节多个代码块），普通正文清洗行为不变，legacy「代码示例（ts）：」/「代码：」文本仍可识别。
- Schema：新增 `CodeVisualSchema` / `CodeBeatSchema`，`SceneSchema` 对 `type=code` 校验 `visual.code`（非空、≤8000 字符）、language/filename 长度、最多 10 个 beats，并要求 `beats[].lines` 为 1 起始、不重复且不超出代码总行数；`codeLines` / `codeVisualOf` 为纯函数，旧的非 code 场景不受影响。
- 分镜：prompt 允许选择 code 场景并要求 `visual.code` 逐字来自输入 codeBlocks；`codeTraceableToSource` 校验来源，非法 code、越界/重复 beats、旁白复述源码都会明确回退并给出 validationError；章节含 codeBlocks 时 `fallbackChapter` 回退为 code 场景（旁白不含源码）。Standard 与 HTML 模式共用同一份 visual，HTML 生成结构化代码窗口。
- 时间轴：新增纯函数 `resolveCodeBeatTimeline`，优先级 wordTimings → subtitleCues → 按顺序均匀分配，相邻 beat 至少 0.6s，末 beat 覆盖到场景结束，且不修改 `visual.beats`；修改语速或重新生成音频后重新计算即可。
- 渲染：新增 `CodeSceneView`（无 Remotion hook 的确定性视图）与 `CodeScene`（hook 包装）：IDE 风格代码窗口、等宽字体、行号、当前 beat 高亮、非重点行 opacity 0.38、filename/language 头部、无 beats 时静态回退；`SceneView` 的 code 分支绕过通用 `FitContent`，避免几十行代码被整体缩小。
- 布局与滚动：`resolveCodeVisibleLineCount` / `resolveCodeViewport` / `resolveCodeScrollKeyframes` 保护最小可读字号；横屏 12–16 行、竖屏 7–11 行，viewport 变化使用 8–15 帧平滑过渡且滚动在 beat 切换前完成，同一区域连续 beat 不滚动，首尾 clamp；16:9 代码区 ≥68% 且说明卡在右列，9:16 上下布局，说明卡按真实 `captionSafeArea` 避让字幕。

### V1.6.8 验证记录

2026-11-08 自动化验收通过：`pnpm typecheck`、`pnpm test:v18`（61 个用例覆盖 60 项测试要求）、pipeline-p0/p1/fallback-chapter 回归（40 项）、`pnpm test:v12`（66 项 + 2 段静态渲染）、`pnpm test:v16`、`pnpm test:v17` 全部 exit 0；40 项验收标准全部通过。逐项测试与验收结果见 `doc/V1.6.8_test_report.md` 与 `doc/V1.6.8_acceptance_report.md`。

应用以本地服务为主，不提供云端生成或复杂协作。公开网页抽取和 Commons 搜索/下载仅在用户主动操作时访问互联网。

## 安装知影（Windows 桌面版，V1.8.0）

V1.8.0 起提供普通用户可直接使用的 Windows 桌面发行版：安装版自带运行环境，**无需预装 Node.js / pnpm / Python / uv / Git，也不需要命令行操作**。开发模式（下文「初始化项目」）仍可继续使用，安装版规则不会破坏开发环境。

> **仅供验证的构建：** 仓库中冻结的 `dist/Zhiying-Setup.exe` 使用 **lite** profile 构建，只会启动 fixture 服务和占位 Web 页面，用于验证安装、启动、模型下载与卸载流程；它**不是**完整的工作室，下载模型后也无法完成从 PDF 到视频的正常流程。完整运行时安装包需要用 `node scripts/build-installer.mjs --profile full` 构建（需要 Web standalone、Python、FFmpeg、Ollama 产物）。在完整安装包发布前，请使用开发模式制作视频。

### 系统要求

| 项目 | 要求 |
| --- | --- |
| 操作系统 | Windows 10 / Windows 11，x64 |
| 账户权限 | 安装到当前用户可写目录（默认 `%LOCALAPPDATA%\Programs\Zhiying`），**不需要管理员权限** |
| 磁盘空间 | 程序与运行时约 0.1–1 GB；模型约 5.3 GB；建议预留 ≥ 10 GB |
| 网络 | 安装本身不需要联网；下载模型需要联网（支持暂停/续传/重试），下载完成后可离线运行 |
| 依赖 | 无需预装 Node.js / pnpm / Python / uv / Git；安装版自带运行时 |
| 可选工具 | FFmpeg 8 full-shared（发行包内置）、Tesseract（PDF OCR 可选）、Ollama（发行包内置受管版本） |

### 安装步骤

1. 双击 `Zhiying-Setup.exe`（单文件 GUI 启动壳；它会先切换到应用专用的可写临时目录，再启动安装向导）。
2. 在欢迎页确认产品名称、版本 1.8.0、发行者与安装说明，点击「下一步」。
3. 在安装目录页选择目录：默认 `%LOCALAPPDATA%\Programs\Zhiying`，可点击「浏览…」或直接输入 `D:\Zhiying`、含中文/空格的当前用户可写路径；`Program Files`、`Windows`、`System32`、盘符根等受保护位置会被拒绝并提示改用可写目录。
4. 在安装选项页选择：是否创建桌面快捷方式（默认创建）、是否创建卸载注册表项（默认创建），以及安装完成后「立即下载 AI 模型 / 稍后下载」（默认稍后下载）。
5. 点击「安装」后，向导显示解压与安装进度、安装日志；点击「取消」会安全退出且不留下半安装。
6. 完成页可选择 **立即下载 AI 模型**（打开浏览器模型管理器）、**启动知影** 或 **完成**；之后也可双击 `Zhiying.exe`（或桌面快捷方式）启动，服务健康检查通过后自动打开 `http://127.0.0.1:3000`。

安装向导页面示例：

![知影安装向导：选择安装目录](docs/screenshots/v1.8.0-setup-directory.png)
![知影安装向导：模型下载选择](docs/screenshots/v1.8.0-setup-model-download.png)
![知影安装向导：附加任务（桌面快捷方式）](docs/screenshots/v1.8.0-setup-tasks.png)
静默安装（自动化/企业部署，标准 Inno Setup 参数）：

```powershell
# /VERYSILENT 无界面；/DIR 指定目录；/TASKS="" 不创建桌面快捷方式；/MODELDOWNLOAD=later 稍后下载模型
.\Zhiying-Setup.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR="D:\Zhiying" /TASKS="" /MODELDOWNLOAD=later /LOG="%TEMP%\zhiying-setup.log"

# 立即下载模型（完成页会保留“立即下载 AI 模型”入口）
.\Zhiying-Setup.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR="D:\Zhiying" /MODELDOWNLOAD=now /LOG="%TEMP%\zhiying-setup.log"
```

退出码沿用 Inno 语义：`0` 成功、`1` 初始化失败、`2` 安装前取消、`3` 准备阶段致命错误、`4` 安装阶段致命错误、`5` 安装中取消、`6` 被终止。Inno `/LOG` 记录安装过程；知影收尾日志在 `<InstallRoot>\logs\setup-<时间戳>.log`。

标准卸载：Windows「应用和功能」中的“知影 Zhiying”，或 `<InstallRoot>\unins000.exe`。默认**保留** `models`、`data`、`logs`、`config`；显式清理需 `/PURGEDATA` 或安装目录内维护 CLI（见下文）。

### 安装后的目录与模型位置

所有知影管理的模型统一位于 `<InstallRoot>\models`（Ollama/Qwen 在 `models\ollama`，F5-TTS/Vocos 在 `models\f5-tts`，字幕对齐模型在 `models\huggingface`，下载临时文件在 `models\.downloads`）；用户项目与 SQLite 在 `<InstallRoot>\data`；配置与日志分别在 `config\`、`logs\`。升级/重装/卸载默认保留 `models`、`data`、`logs`、`config`。

### 启动与停止

- 双击 `Zhiying.exe`：按顺序启动受管组件（Python → 受管 Ollama → Web → Worker → 模型管理器），全部通过健康检查后才打开浏览器；重复双击会复用已运行实例，不会启动第二套服务。
- 端口被其他程序占用时给出可读冲突信息（含进程 PID/名称）与恢复路径，**不会结束外部进程**；用户自己运行的 Ollama/Node/Python 不受影响。
- 关闭启动器窗口或执行 `Zhiying.exe --stop` 只结束本次知影启动的进程树；日志在 `<InstallRoot>\logs\<服务>-<时间戳>.out/.err.log`。
- 常用命令：`Zhiying.exe --status --json`、`Zhiying.exe --stop --json`、`Zhiying.exe --no-browser`。

### 模型下载与管理

- 入口：安装完成页「立即下载」、知影界面 **设置 → 模型**，或模型管理器 `http://127.0.0.1:8790`（仅本机回环）。
- 进度：按真实字节显示单模型与总进度、速度、预计剩余时间；源站不返回 `Content-Length` 时显示不确定进度，不伪造百分比。
- 暂停/恢复/取消/重试：HTTP 下载使用 `Range`/`If-Range` 断点续传，Ollama 使用官方 `ollama pull` 流式状态与可复用层；429/5xx/超时按受限退避自动重试（最多 3 次），403/404/许可错误直接给出可读错误。
- 完整性：所有文件校验（SHA-256/大小）通过后才原子写入 `models`；校验失败标记 `corrupted`、保留临时文件且不覆盖已通过校验的旧模型；下载状态持久化，关闭/崩溃后重开可恢复。
- 默认模型（版本/哈希/许可以安装目录内清单为准）：Qwen3 4B（Ollama `qwen3:4b`，Apache-2.0）、F5-TTS v1 Base（1.35 GB，**CC BY-NC 4.0 非商业**）、Vocos Mel 24kHz（54 MB，MIT）、中文字幕对齐 Wav2Vec2 XLSR-53（1.28 GB，Apache-2.0）。

> **许可提示**：F5-TTS 权重按上游模型卡标注为 CC BY-NC 4.0（非商业）。商用前请自行核实并取得授权；知影不代为授予任何模型许可。

### 诊断、修复、升级与卸载

- 首次启动会在 `<InstallRoot>\logs\first-run-<时间戳>.log` 记录安装来源、版本、安装目录、模型根目录与未完成下载任务数（不阻塞启动）。
- 诊断/修复：`maintenance-cli.mjs --install-root "<InstallRoot>" --diagnostics`，修复加 `--repair --yes`（只重下缺失/损坏模型，保留已校验模型）。
- 升级/重装：运行新版本 `Zhiying-Setup.exe` 并选择同一目录即进入升级模式，替换程序与运行时，保留模型与用户数据；升级前自动备份 `config\install.json` 与 `data\m2v.db`，失败回滚；服务运行中会拒绝升级并提示先停止。
- 卸载：Windows「应用和功能」中的“知影 Zhiying”，或 `maintenance-cli.mjs --uninstall`。默认**只移除程序**，保留模型/数据/日志/配置；仅在显式指定 `--purge-models`/`--purge-data` 且 `--yes` 二次确认时才删除对应数据，且拒绝删除安装目录外或链接目标。

### 离线与网络限制

- 安装过程不联网、不执行 `pnpm install`/`uv sync`/`git clone`，也不从非可信源下载开发工具。
- 模型下载是唯一需要联网的环节；下载完成后本地模型与已安装应用可离线运行（本版本不联网检查更新）。
- 断网/中断后再次打开模型管理器可继续（HTTP Range 续传或 Ollama 官方层复用）。

### 常见问题

| 现象 | 处理 |
| --- | --- |
| 双击 `Zhiying.exe` 无反应/立即退出 | 查看 `<InstallRoot>\logs` 下启动器与对应服务日志，运行维护 CLI `--diagnostics` |
| 端口 3000/8000/11434 被占用 | 启动器会给出占用进程且不结束外部进程；关闭占用程序，或修改 `config\install.json` 中 `ports` 后重启 |
| 模型下载失败/中断 | 在「设置 → 模型」或模型管理器继续/重试；`models\.downloads` 中临时片段会保留 |
| 磁盘空间不足 | 清理磁盘或更换安装目录；下载前会显示所需与可用空间 |
| 安装目录不可写 | 改用 `%LOCALAPPDATA%\Programs\Zhiying` 或 D 盘自建目录，不要使用 Program Files |
| 想彻底清理 | `maintenance-cli.mjs --uninstall --purge-models --purge-data --yes`（列出路径与占用后确认） |
| 开发模式 | 继续使用仓库 `start.ps1` + `pnpm dev`；安装版规则不影响开发环境 |

> 完整安装/维护说明、BLOCKED-ENV 与发布校验命令见 `doc/V1.8.0_install.md`；版本测试与验收记录见 `doc/V1.8.0_test_report.md`、`doc/V1.8.0_acceptance_report.md`。

## 基本使用流程

1. 新建项目，导入资料或粘贴文本，检查并编辑抽取结果；选择画幅、视觉风格、品牌套件（可选）及 PPTX 处理方式。
2. 检查并编辑故事板，调整场景内容、版式、顺序和时长；Markdown 代码块可按需生成带聚焦 beats 的代码讲解场景；按需使用模板、批量调整或添加本地/Commons 图片。
3. 配置声音参考音频和转录，生成并试听旁白；设置语速、停顿和场景间隔，检查字幕及中文读音规则。
4. 在实时预览中检查画面和排版，设置可选的本地 BGM；改完后点「保存分镜」，等保存状态显示成功再继续——预览用的是页面上的分镜，导出渲染的是已保存的分镜，未保存的 BGM 等改动不会进入成片。需要时先导出 540p 草稿审片。也可在项目编辑器更换、重新应用或移除品牌——只更新视觉快照，不重新生成旁白。
5. 确认分镜已保存后导出 MP4，查看阶段进度或取消任务；完成后从导出记录下载视频，并按需创建项目快照或备份。
6. 交付前在「质检交付」检查字幕与语音问题、校验成片文件，再生成交付包 ZIP；常用的画幅、字幕样式和片头片尾可保存为导出预设复用。

## 系统与硬件要求

下表是本地开发和生成视频的建议配置，不是应用的硬性检测门槛。CPU 推理可以运行，但语音生成会明显变慢。

| 项目 | 最低/建议 |
| --- | --- |
| 操作系统 | Windows 10 22H2 或 Windows 11，64 位 |
| CPU | 现代 4 核处理器；生成时 CPU 核心越多越好 |
| 内存 | 16 GB 起步；同时运行 Ollama 和 F5-TTS 建议 32 GB |
| 磁盘空间 | 为依赖、模型和缓存预留至少 25 GB；导出视频另占空间 |
| 图形设备 | 可选。Intel Arc/XPU 可加速 F5-TTS；建议有 8 GB 或更多显存/共享显存。无可用 XPU 时会回退 CPU |
| 视频编码 | Intel Quick Sync 可选；没有可用硬件编码器时由 FFmpeg 使用 libx264 |

当前 Python 依赖锁定 PyTorch XPU 版本，语音加速路径针对 Intel XPU。NVIDIA 或 AMD 显卡不会启用此 XPU 路径，语音服务会按 CPU 路径运行。Windows full 安装包内置的 Ollama 目前只使用 CPU 推理。自行安装的 Ollama 能否使用 GPU 取决于其版本和驱动。

## 所需软件

> 下表为**开发模式**（从源码运行）的要求；使用 V1.8.0 桌面安装版的普通用户无需预装这些工具，安装版自带运行时。

| 软件 | 版本/用途 |
| --- | --- |
| Git 与 Git LFS | 克隆仓库和获取 Git LFS 中的大模型权重 |
| Node.js | 20.19 或更高版本；运行 Next.js 和 Remotion Worker |
| Corepack 与 pnpm | 仓库固定使用 pnpm 11.25.0 |
| Python | **3.13.x**；Python 文档解析和语音服务 |
| uv | 创建 Python 虚拟环境并按锁文件安装依赖；TTS extra 使用 F5-TTS 1.1.22、PyTorch/TorchAudio 2.10.0+xpu 和 TorchCodec 0.10.x |
| Ollama for Windows | 本地大语言模型服务，默认 API 地址 `http://localhost:11434` |
| FFmpeg | **8.x full-shared**，需包含 `ffmpeg.exe`、`ffprobe.exe` 和共享 DLL |
| Chromium/Chrome | Remotion 会优先使用本机 Chrome；找不到时会下载渲染所需浏览器 |
| PowerPoint 或 LibreOffice | 可选；用于 PPTX“保留原页画面”导出。未安装时仍可使用内容重建模式 |
| Intel Graphics Driver | 使用 Intel Arc/XPU 或 Quick Sync 时需要；建议安装设备厂商提供的当前稳定驱动 |

Remotion 渲染及 F5-TTS 音频处理都需要 FFmpeg。Python 服务必须能通过 `PATH` 找到 `ffmpeg` 和 `ffprobe`。TorchCodec 0.10 与 FFmpeg 4–8 兼容，因此此项目建议使用 FFmpeg 8 full-shared；不建议使用 FFmpeg 9。

## 使用的本地模型

| 用途 | 模型 ID/文件 | 放置位置 |
| --- | --- | --- |
| 分析资料、生成讲稿和分镜 | Ollama `qwen3:4b` | Ollama 管理；用 `ollama pull qwen3:4b` 下载 |
| F5-TTS 声音克隆 | [`SWivid/F5-TTS`](https://huggingface.co/SWivid/F5-TTS)：`F5TTS_v1_Base/model_1250000.safetensors`、`F5TTS_v1_Base/vocab.txt` | `<仓库>\data\models\f5-tts\F5TTS_v1_Base\` |
| F5-TTS 声码器 | [`charactr/vocos-mel-24khz`](https://huggingface.co/charactr/vocos-mel-24khz)：`config.yaml`、`pytorch_model.bin` | `<仓库>\data\models\f5-tts\vocos-mel-24khz\` |
| 可选 Qwen GGUF 副本 | `data/models/qwen3-4b/qwen3-4b.gguf` | 仓库提供 Git LFS 分片；运行 `scripts\restore-qwen-model.ps1` 还原 |

F5-TTS 基础模型权重约 1.35 GB，Vocos 权重约 55 MB；首次 Ollama 模型下载还需要额外空间。F5-TTS 模型仓库标注为 CC BY-NC 4.0，使用前请查看模型卡中的许可条件。

目录示例：

```text
M2V/
└─ data/
   └─ models/
      └─ f5-tts/
         ├─ F5TTS_v1_Base/
         │  ├─ model_1250000.safetensors
         │  └─ vocab.txt
         └─ vocos-mel-24khz/
            ├─ config.yaml
            └─ pytorch_model.bin
```

F5-TTS、Vocos 和可选 Qwen GGUF 权重随仓库通过 Git LFS 提交，合计约 4 GB；Hugging Face 下载缓存、用户素材和生成媒体不会提交。首次克隆前安装 Git LFS，克隆后执行 `git lfs pull` 获取权重。Qwen GGUF 被拆为两个 LFS 文件以满足 GitHub 单文件大小限制；如需完整 GGUF，运行 `scripts\restore-qwen-model.ps1`。模型权重许可仍适用，F5-TTS 模型仓库标注为 CC BY-NC 4.0，请勿将其用于违反许可的场景。

## Windows 环境变量

克隆项目并进入仓库根目录后，把模型、缓存和项目数据放到 D 盘或其他有足够空间的磁盘。下面以 FFmpeg 安装在 `D:\Tools\ffmpeg-8.1.2-full-shared\bin` 为例。用普通 PowerShell 执行：

```powershell
# 将兼容 TorchCodec 的 FFmpeg 8 放在当前 Windows 用户 PATH 最前面
$ffmpegBin = 'D:\Tools\ffmpeg-8.1.2-full-shared\bin'
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$pathEntries = @($userPath -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ne $ffmpegBin.TrimEnd('\') })
[Environment]::SetEnvironmentVariable('Path', (@($ffmpegBin) + $pathEntries -join ';'), 'User')

# 把大型模型与 Hugging Face 缓存放到 D 盘
[Environment]::SetEnvironmentVariable('OLLAMA_MODELS', 'D:\AI\Ollama\models', 'User')
[Environment]::SetEnvironmentVariable('HF_HOME', 'D:\AI\huggingface', 'User')

# 明确将 Python 服务数据放在当前仓库的 data 目录（可选）
$repoRoot = (Get-Location).Path
[Environment]::SetEnvironmentVariable('M2V_DATA_DIR', (Join-Path $repoRoot 'data'), 'User')
```

执行后退出并重新打开终端。若 Ollama 已在系统托盘运行，还要从托盘退出并重新启动 Ollama，之后再下载模型。`OLLAMA_MODELS` 是 Ollama 模型目录；`HF_HOME` 是 Hugging Face 下载缓存；`M2V_DATA_DIR` 是 Python 服务的媒体、项目数据和模型根目录。若仓库移动到其他位置，请更新 `M2V_DATA_DIR`。不设置 `M2V_DATA_DIR` 时，Python 服务会使用默认的仓库 `data` 目录。

确认 FFmpeg 已生效：

```powershell
where.exe ffmpeg
where.exe ffprobe
ffmpeg -version
ffprobe -version
```

若输出为空或找不到命令，请确认 `PATH` 指向包含这两个 exe 的 `bin` 目录，并重新启动服务终端。启动 Python 服务后可查看 [`http://localhost:8000/health`](http://localhost:8000/health)；应确认 `ffmpeg`、`ffprobe` 和所需的 `tts` 状态为 `true`。

## 初始化项目

### 1. 安装 Node.js、Corepack 和 pnpm

安装 Git、Git LFS 和 Node.js 20.19+ 后，在 PowerShell 执行：

```powershell
git clone https://github.com/MiaoShuYo/zhiying.git
cd zhiying
git lfs install
git lfs pull
corepack enable
corepack prepare pnpm@11.25.0 --activate
node --version
pnpm --version
```

如果 `npm` 命令异常，仓库仍可通过 Corepack 调用 pnpm；不要用 `npm install` 安装项目依赖。

### 2. 安装 Ollama 和分析模型

安装并启动 Ollama for Windows，然后执行：

```powershell
ollama pull qwen3:4b
ollama list
```

Ollama 默认监听 `http://localhost:11434`。如需调整模型 ID 或服务地址，在 `apps/web/.env` 中修改 `OLLAMA_MODEL` 或 `OLLAMA_BASE_URL`。

### 3. 安装 Web 和 Worker 依赖

在仓库根目录执行：

```powershell
Copy-Item apps\web\.env.example apps\web\.env
pnpm install
pnpm db:generate
pnpm db:push
```

`apps/web/.env` 默认连接仓库 `data` 目录里的 SQLite 数据库，并配置 Ollama 和 Python 服务地址。仅在使用不同端口或服务主机时才需要编辑它。

### 4. 安装 Python 3.13 语音服务

安装 Python 3.13.x 和 uv。可用 WinGet 安装 uv：

```powershell
winget install --id=astral-sh.uv -e
```

然后在仓库根目录执行：

```powershell
cd services\python
uv sync --python 3.13 --extra tts
```

`--extra tts` 会在 Python 文档服务依赖外安装锁定版本的 F5-TTS、PyTorch XPU、TorchAudio 和 TorchCodec。若只需要 PDF 解析、不需要语音克隆，可以省略 `--extra tts`。

逐词字幕对齐复用 `tts` extra 中的 PyTorch/TorchAudio/Transformers 依赖。首次使用时会从 Hugging Face 下载中文或英文 wav2vec2 对齐模型；模型随后缓存在本机。PPT 保留原页模式需要安装 PowerPoint 或 LibreOffice。网页抽取和 Commons 图片搜索会在用户主动导入/搜索时访问互联网。

### 一键启动和停止

完成上述依赖安装并配置 `apps\web\.env` 后，在仓库根目录运行：

```powershell
.\start.ps1
```

脚本会使用 FFmpeg 8 full-shared，同时启动 Python 服务、Next.js 界面和渲染 Worker，并将日志写入 `logs`。网页地址为 [`http://127.0.0.1:3000`](http://127.0.0.1:3000)。如果 FFmpeg 8 安装在其他位置，运行 `.\start.ps1 -FFmpegBin 'D:\你的路径\bin'`。脚本不会自动启动 Ollama；生成分镜前仍需确保 Ollama 正在运行。停止这些服务时运行 `.\stop.ps1`。

如果 PowerShell 禁止执行脚本，可使用 `pwsh -ExecutionPolicy Bypass -File .\start.ps1`。下面的命令也可用于分别启动服务。

在 `services\python` 目录单独启动 Python 服务：

```powershell
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload --reload-dir app
```

`--reload-dir app` 限定热重载监视应用源码，避免虚拟环境里的模型库文件变化反复触发服务重启。打开 `http://localhost:8000/health` 查看服务状态。

### 5. 单独启动 Web 和渲染 Worker

在仓库根目录的另一个 PowerShell 窗口执行：

```powershell
pnpm dev
```

此命令会同时启动 Next.js 界面和本地渲染 Worker。打开 [`http://localhost:3000`](http://localhost:3000)。导出 MP4 时请保持 Ollama、Python 服务和 Worker 终端运行。

## 环境变量参考

Web 配置位于 `apps/web/.env`；可复制 `apps/web/.env.example` 后修改：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | `file:../../../data/m2v.db` | Prisma SQLite 数据库地址 |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Ollama 本地 API |
| `OLLAMA_MODEL` | `qwen3:4b` | 资料分析和分镜模型 |
| `OLLAMA_KEEP_ALIVE` | `30m` | 模型在请求后保留时间；设为 `0` 可关闭保活 |
| `OLLAMA_NUM_CTX` | `4096` | 每次本地推理的上下文上限（允许 512–32768） |
| `OLLAMA_STREAM` | `true` | Ollama 是否以流式响应；应用会完整读取后再校验 JSON |
| `LLM_MAX_CONCURRENCY` | `1` | Web 和 Python 共享的本机 Ollama generation 槽位数（允许 1–4） |
| `PYTHON_SERVICE_URL` | `http://127.0.0.1:8000` | PDF 解析和 TTS 服务 |

### 纯 CPU 推理建议

Qwen3 4B 的 Q4_K_M 量化适合本地 CPU 使用；32 GB 内存通常能为模型及项目本身留出合理空间。普通分镜建议从 `OLLAMA_NUM_CTX=4096` 开始，不要默认开超长上下文。保持 `LLM_MAX_CONCURRENCY=1`，避免多次 generation 同时争抢 CPU 缓存和内存带宽；文件读写、数据库和 FFmpeg 工作仍可并行。`OLLAMA_KEEP_ALIVE=30m` 可减少连续任务间的重复加载，内存较紧时可缩短或设为 `0`。流式与非流式均可配置，应在目标机器上用应用日志中的 load、prompt、decode 与 wall-time 指标进行对比，不假设 stream 会提升 tok/s。Windows 笔记本进行基准测量时建议接入电源并使用合适的性能模式；实际速度取决于设备和系统负载，不设单一 CPU 的速度门槛。

如需在本机试用 Instruct 版本，可先运行 `ollama pull qwen3:4b-instruct-2507-q4_K_M`，再将 `apps/web/.env` 中的 `OLLAMA_MODEL` 改为 `qwen3:4b-instruct-2507-q4_K_M`。当前默认仍为 `qwen3:4b`。在单台 Intel Core Ultra 5 125H CPU、Ollama 0.40.13 的 A/B 基准中，Instruct 的普通分镜、HTML、重生成和 PPT Preserve warm wall P50 分别快 13.2%、22.3%、29.5% 和 27.7%；HTML 结构 fallback 为 0/60（原模型 7/60）。多音字正确率为 79.69%（原模型 80.73%），warm wall P50 为 241.9 秒（原模型 159.9 秒），所以此结果支持将其作为可选项，不足以替换默认模型。详细条件、模型 digest、质量复核和原始数据见 [Qwen3 4B CPU 基准](docs/benchmarks/qwen3-4b-cpu.md)。

Python 服务可使用 Windows 用户环境变量：

| 变量 | 默认/示例 | 说明 |
| --- | --- | --- |
| `M2V_DATA_DIR` | `<仓库>\data` | SQLite 以外的项目媒体、模型和音频数据根目录 |
| `HF_HOME` | `D:\AI\huggingface` | Hugging Face 模型缓存目录 |
| `F5TTS_MODEL_DIR` | `$M2V_DATA_DIR\models\f5-tts\F5TTS_v1_Base` | 可选，覆盖 F5-TTS 模型目录 |
| `F5TTS_VOCODER_DIR` | `$M2V_DATA_DIR\models\f5-tts\vocos-mel-24khz` | 可选，覆盖 Vocos 声码器目录 |
| `OLLAMA_MODELS` | `D:\AI\Ollama\models` | 可选，将 Ollama 模型存储到其他磁盘 |
| `Path` | 加入 FFmpeg 的 `bin` 目录 | 让 Python 和 Worker 都能找到 `ffmpeg.exe` / `ffprobe.exe` |
| `M2V_ALIGN_IDLE_SECONDS` | `600` | 字幕对齐模型空闲卸载秒数；最小 `60`，`0` 表示不按空闲卸载（#334） |

设置 Windows 用户环境变量后需重启相关终端；修改 `OLLAMA_MODELS` 后需完全退出并重启 Ollama。Python 服务默认从启动目录推导仓库 `data`，所以通常不必单独设置 `M2V_DATA_DIR`。

## 常用命令

```powershell
pnpm dev          # 启动 Web 和 Worker
.\start.ps1       # 同时启动 Python、Web 和 Worker
.\stop.ps1        # 停止 start.ps1 启动的服务
pnpm build        # 构建所有 TypeScript 工作区
pnpm typecheck    # 类型检查
pnpm test         # 共享 Schema 测试
pnpm test:v13     # V1.3 质检与交付测试（含面板渲染检查）
pnpm test:v13:integration  # V1.3 集成测试（真实 MP4 与 ZIP 需 FFmpeg）
pnpm test:v14     # V1.4 稳定性测试（四态质检、交付包记录、导出记录渲染）
pnpm test:v14:integration  # V1.4 全链路集成测试（含真实 MP4 与 ZIP，需 FFmpeg）
pnpm test:v15     # V1.5 制作效率与成片精修测试（导出检查归并、导出流程、批量、制作方案、Range 解析）
pnpm test:v15:integration  # V1.5 集成测试（真实路由与数据库，无需 FFmpeg）
pnpm test:v16     # V1.6/V1.6.5/V1.6.6 单元、API 与面板测试
pnpm test:v16:integration  # V1.6/V1.6.5/V1.6.6 集成测试（含品牌套件、项目快照、项目应用 API 及备份恢复）
pnpm test:v16:render  # V1.6.5/V1.6.6 Remotion 实际渲染验证（品牌快照样式、Logo、主题、安全区、1080p 像素基线）
pnpm test:v17     # V1.6.7 品牌设置页、项目品牌选择与 preflight 品牌检查测试
pnpm test:v17:integration  # V1.6.7 集成测试（品牌库 CRUD/Logo、pending 品牌注入、项目切换/移除、preflight 接线）
pnpm test:v18     # V1.6.8 代码讲解场景测试（codeBlocks、CodeVisual 校验、beat 时间轴、viewport 滚动、CodeScene 渲染与横竖屏布局）
pnpm test:v19     # V1.6.9 HTML 动态代码场景、sanitizer 受控样式与语法高亮测试
pnpm test:v20     # V1.7.0 代码讲解四模式（mode 选择、build 逐步构建、diff 前后差异、trace 执行状态）测试
pnpm db:migrate:v16  # 只补 V1.6 新增的可空列，旧库可平滑升级
pnpm db:generate  # 生成 Prisma Client
pnpm db:push      # 同步 SQLite 数据库结构
```

> 改过 schema 或跑过迁移后**必须重启 web 与 worker**（`.\stop.ps1` → `.\start.ps1`）。运行中的进程持有旧 Prisma Client，热重载不会重新加载 `node_modules`；此时访问新列的接口会 500 且响应体为空，浏览器显示 `Unexpected end of JSON input`。

## 本地数据与 Git

项目数据库、上传素材、参考音频、生成旁白、渲染视频、模型缓存和日志均保存在本机。`.gitignore` 会排除这些内容，以及 `.env`、虚拟环境和构建缓存；只提交 `.env.example` 作为无密钥的配置模板。交付包 ZIP 保存在 `data/projects/<id>/delivery/`（每个项目保留最近 5 个），导出预设保存在 `data/settings/export-presets.json`，二者同样不纳入 Git。请勿把私人参考录音、转录文本或生成视频手动加入 Git。

## 支持范围与限制

当前支持 PDF/PPTX/Markdown/公开文章 URL/粘贴文本输入，16:9 与 9:16 输出，title/text/bullets/diagram/comparison/chart/code/timeline/math/table/media/html 场景（code 场景支持结构化源码窗口、聚焦 beats、行号/高亮/自动滚动与横竖屏专用布局），Minimal Tech、Clean Light、Academic、Social Short 和 Whiteboard 五种风格，PPTX 双模式，场景编辑与重试，声音克隆、逐词字幕与字幕时间轴精修、Commons 图片、本地 BGM、实时预览、导出前检查、片头片尾与转场、任务中心恢复入口、素材占用与快照校验、项目搜索筛选排序、成片质检（字幕与语音）、成片文件校验、交付包 ZIP、导出预设、MP4 导出，以及 Brand Kit 本地 API、项目级品牌快照、项目应用/移除 API、品牌套件设置页、新建项目与项目编辑器的品牌选择/切换，以及品牌 Logo 的导出前检查。旧项目默认保持 16:9；云端模型 Provider 暂不支持。

- **PDF**：优先读取可选择的文本；扫描页使用本地 Tesseract OCR，需要 chi_sim 与 eng 语言包及 TESSDATA_PREFIX。环境自检会显示缺失项；也可粘贴已识别的文字。
- **网页**：仅支持无需登录的公开文章；本机、内网或非公开网络地址会被拒绝。页面抽取失败时可粘贴正文。
- **PPTX**：内容重建不依赖演示软件；保留原页画面依赖本机 PowerPoint 或 LibreOffice。两者都不可用时，该模式会被禁用并显示提示。
- **网络与模型**：分镜及语音在本机处理。网页导入、Commons 搜索和素材下载需要网络；首次逐词对齐会下载对应语言的模型并缓存到本机。
- **音乐与图片许可**：不附带 BGM 曲库，需自行导入音频。Commons 图片由用户主动搜索和选择；使用时请检查素材许可及其署名信息。
- **生成结果**：AI 分镜和语音需要人工检查。读音纠正规则可覆盖中文多音字的自动判断；修改规则后需重新生成受影响场景的语音，并重新导出视频。
- **PPTX 抽取的旁白需人工清理**：从 PPTX 导入时，页面上的版面文字、页码（如 `1 / 2`）和图片署名会一并写进场景旁白。质检只判断“有没有音频”，不判断台词是否适合朗读，所以这类场景直接生成语音会把页码念出来。导出前应改写或清空这些台词——清空后该场景按有意静音处理，不再报缺失旁白。


### 中文多音字与人工纠音

生成语音前，系统使用现有的本机 Ollama 模型（`OLLAMA_BASE_URL`、`OLLAMA_MODEL`）结合完整旁白选择多音字读音，并校验输出只能采用该字的候选读音。随后把确定的逐字拼音直接接入 F5-TTS 的分段合成，避免内部再次分词猜音。该适配针对项目锁定的 F5-TTS 1.1.22。参考音频与旁白分别处理；字幕仍显示原文。

在故事板的旁白下方展开“中文读音纠正”，填写汉字和带声调数字的拼音，例如 `几行代码` / `ji3 hang2 dai4 ma3`。可以先在旁白中选中文字，只标注该处，也可保存为场景、项目或所有项目的词组规则。`v` 表示 ü，5 表示轻声。位置标注优先，其次为场景、项目、通用规则，最后才由模型和词典判断。修改旁白会清除位置标注，避免错位。

场景和项目规则随故事板保存；通用词典保存在 `data/settings/pronunciation.json`。添加或删除规则后，保存分镜并重新生成受影响场景的语音。全局规则对其他项目的已有音频不会自动重写，需要在对应项目重新生成。新音频使用独立文件名避免浏览器复用旧缓存；重新导出才能更新已有视频。

自动判断无法保证所有语境都正确。本机模型连接失败、超时或返回无效结果时，保留人工规则并回退词典，界面会显示具体回退提示。不会为读音判断调用云端服务或自动下载模型。更新后需要重启 Python 服务；生产模式的 Web 需要重新构建和启动。

### Windows 上重新生成 Prisma Client

若 `prisma generate` 报 `EPERM ... rename ... query_engine-windows.dll.node`，说明运行中的 Web 或 Worker 正占用引擎 DLL。等待当前任务结束后，在项目根目录执行：

```powershell
.\stop.ps1
pnpm db:generate
.\start.ps1
```

只有 Client 生成成功后再检查 Web 类型。不要通过删除类型或添加 `any` 来绕过缺失的 Prisma Client。长文分镜现在按批保存到项目目录的 `storyboard-checkpoint.json`；选择“从失败步骤重试”会在输入和配置未改变时继续已完成的批次。旧版本失败任务没有该文件，需要重新生成。

### 开发模式下 `UnhandledSchemeError` 与端口占用

`next dev` 会无条件额外创建 edge 编译器并重新编译 `src/instrumentation.ts`，即使本项目没有任何 edge 代码。该编译器的 `externalsPresets.node` 是关闭的，所以 instrumentation 里 `@/lib/backups` 引入的 `node:crypto`、`node:fs` 等内置模块会报 `UnhandledSchemeError: Reading from "node:crypto" is not handled by plugins`。这个错误会让所有路由（包括首页）返回 500，`next build` 却不会复现，因为生产构建会跳过空的 edge instrumentation 入口。`apps/web/next.config.ts` 为 edge 编译器打开 `externalsPresets.node`，让这段永远不会执行的 instrumentation 能编译通过；修改该文件后需要重启 `pnpm dev` 或 `.\start.ps1` 才生效。

上一条报错会连带表现为 `.\start.ps1` 卡住：脚本等的是 `http://127.0.0.1:3000` 返回 2xx–4xx，500 会让它一直等到 120 秒超时。现在超时信息会说明是「已监听但返回 HTTP 500」，并指出该看哪个日志文件，而不再只报“等待服务启动超时”。真正的端口冲突也会直接列出端口和占用进程，例如 `端口已被其他进程占用：3000（占用进程：node (PID 1234)）`；`.\stop.ps1` 结束后若仍有非脚本启动的监听者，也会给出同样的提示。就绪探测用 `System.Net.Http.HttpClient` 取状态码，而不是 `Invoke-WebRequest`：`-SkipHttpErrorCheck` 只有 PowerShell 6+ 才有，Windows PowerShell 5.1 遇到非 2xx 会直接抛异常，于是健康检查会被误判成超时。`start.ps1` 与 `stop.ps1` 在 5.1 和 7 上都能运行。

`next dev` 运行时不要执行 `pnpm build`（或 `apps/web` 的 `pnpm build`）：两者共用 `apps/web/.next`，生产构建会覆盖开发服务器正在使用的 server chunk，之后项目页会返回 500 并报 `Cannot find module './vendor-chunks/zod@<version>.js'`。遇到该报错先 `.\stop.ps1` 停掉服务，删除 `apps/web/.next`，再用 `.\start.ps1` 启动即可；需要生产构建时先停服务、构建完再重启开发服务。

## V1.6.8：代码讲解场景、结构化代码块与横竖屏布局

V1.6.8 补齐「代码讲解」链路：从 Markdown fenced code 的结构化保留，到 Ollama 生成 code 场景与聚焦 beats，再到 Remotion 渲染、时间轴对齐与横竖屏布局。此前的 `type=code` 场景只展示 explanation/steps，且分镜 prompt 在检测到代码示例时禁止选择 `code`；现在代码块作为一等资料进入链路，同时保留「不把整段源码塞进旁白」的约束。

资料与 Schema：`normalizeMarkdown` 保留 ```/~~~ fence 原文，`splitIntoChapters` 把代码块写入 `Chapter.codeBlocks`（language 可缺省、同章多块、内部缩进不改写），无代码块 Markdown 的行为逐字节不变。`@m2v/schema` 新增 `CodeVisualSchema` / `CodeBeatSchema`，对 `type=code` 校验 code 长度、language/filename、beats 数量与行号范围（1 起始、去重、不越界）；`SceneSchema` 外层的 `visual` 仍是通用 record，旧场景保持兼容。

分镜与保真：storyboard prompt 允许「代码对理解核心内容重要」时选择 `code`，要求 `visual.code` 逐字取自输入 codeBlocks、beats 只选择行并给简短 label，narration 不复述源码；`codeTraceableToSource` 做逐字来源校验，幻觉代码、越界 beats、旁白复述源码都会回退并记录 `validationError`。HTML 与 Standard 模式消费同一份 `visual`，HTML 模式由 `structuredSceneHtml` 直接输出代码窗口（`<pre>` + 行号 + 高亮/弱化）。

时间轴与渲染：`resolveCodeBeatTimeline` 把语义 beats 映射到帧，优先 wordTimings、其次 subtitleCues、最后均匀分配，最小 0.6s、末段覆盖场景结束且不写回 `visual.beats`。`CodeSceneView` 用确定性视图渲染 IDE 风格代码窗口（等宽字体、行号、当前 beat 高亮、非重点行 0.38 弱化、filename/language、无 beats 静态回退）；`CodeScene` 读取 Remotion 帧并交给它。`SceneView` 对含 `visual.code` 的 code 场景提前返回、绕过 `FitContent`，避免长代码被整体缩小。

布局与滚动：`resolveCodeVisibleLineCount` / `resolveCodeViewport` / `resolveCodeScrollKeyframes` 以固定可读字号计算可见行数（横屏 12–16、竖屏 7–11），当前 beat 居中、同 viewport 不滚动、首尾 clamp，viewport 变化用 8–15 帧过渡且在 `beat.startFrame` 前完成。横屏代码区 ≥68%、说明卡在右列；竖屏上下布局、说明卡在代码下方，并按真实 `captionSafeArea(...).total` 避让字幕。

### V1.6.8 验证记录

2026-11-08 自动化验收通过：`pnpm typecheck`、`pnpm test:v18`（61 个用例覆盖 60 项测试要求）、pipeline-p0/p1/fallback-chapter 回归（40 项）、`pnpm test:v12`（66 项 + 2 段静态渲染）、`pnpm test:v16`、`pnpm test:v17` 全部 exit 0；40 项验收标准全部通过。逐项测试与验收结果见 `doc/V1.6.8_test_report.md` 与 `doc/V1.6.8_acceptance_report.md`。

## V1.6.7：品牌套件设置页、项目品牌选择与交付检查

V1.6.5/V1.6.6 已提供品牌 Schema、本地存储/CRUD/Logo API、快照渲染与项目应用 API；V1.6.7 补齐用户可操作闭环和交付前检查。

设置页新增「品牌套件」区域：列表卡片显示 Logo 缩略图、名称、六色简化色板、基础 Style 和默认标记；支持新建、编辑、复制、设为默认、删除、Logo 上传/替换，以及确定性静态实时预览。表单直接编辑六个 renderer palette 字段（color input + 十六进制文本输入，非法值即时提示且不提交）、标题/正文字体、Logo enabled/四角/width/opacity/margin。保存中禁用重复提交；API 错误显示在当前表单；上传 Logo 失败不丢失其它未改字段；删除需要确认并说明「已应用到项目的品牌快照会继续保留；删除只会移除品牌库中的套件」；达到 30 个上限时禁止继续创建并显示原因。该页面不包含声音、字幕、BGM 或导出设置。

新建视频弹窗新增独立「品牌套件」字段：有默认品牌时自动选中，可选择「无品牌」，且不影响 Style 选择。项目尚未生成 Storyboard 时，品牌选择写入项目目录的 `import-settings.json`，首次生成 storyboard 时复制成项目独立 Brand Snapshot，并把 Logo 复制为项目自有文件；来源套件已被删除时跳过注入。项目编辑器显示当前品牌，提供「更换 / 重新应用 / 移除」，更换选择器列出 Logo、名称、简化色板、base Style 与默认标记；切换前确认框明确列出「将更新：品牌颜色、标题/正文字体、Logo」与「不会修改：旁白、分镜内容、配音、语速/停顿、字幕时间、场景时长、制作方案」。切换只更新品牌快照，不调用 Ollama/TTS、不创建任务；来源套件被删除后显示「来源套件已删除」，项目仍可预览/导出；项目锁定或忙碌时按钮禁用并显示错误。

导出前检查（preflight）复用渲染器几何：把 `rendererScale`、`captionSafeArea`、`brandLogoPlacement` 与字幕安全区常量迁到 `@m2v/schema`，渲染器改为兼容 re-export。新增项目级检查：启用但 Logo 文件不存在（warning，不阻断导出，修复入口为「打开品牌套件」）、Logo 与同侧字幕安全区冲突（仅当某场景字幕实际超过预留下的 2 行，或按保守高度估计被抬高后超出画面时提示）、竖屏 Logo 宽度超过设计画布 30%（按设计画布 1080 px 计算，不写死输出分辨率）。同侧但布局安全不误报，多场景只报一次，无 Brand 项目的 preflight 结果不变。

模板/制作方案仍是独立的制作参数体系：Brand Kit 只负责颜色、字体与 Logo，不会成为新的 StyleId，也不包含声音/BGM/字幕/导出设置。

### V1.6.7 验证记录

2026-11-08 自动化验收通过：`pnpm typecheck`、`pnpm test:v16`（133 项）、`pnpm test:v16:integration`、`pnpm test:v15`、`pnpm test:v12`、`pnpm test:v17`（42 项 + 2 段静态渲染）、`pnpm test:v17:integration`（5/5）和 `pnpm test:v16:render`（22 帧真实 Remotion 渲染，含 1080p 全尺寸关键像素基线）。逐项测试与验收结果见 `doc/V1.6.7_test_report.md` 与 `doc/V1.6.7_acceptance_report.md`。

## V1.6.6：品牌主题、全局 Logo 与项目应用 API

`SceneView` 现在完整消费品牌主题：颜色（bg/fg/muted/accent/card/secondary）、标题/正文字体，以及与 `sceneStyle` 组合后的设计语言；字体按基础风格提供 serif/sans fallback，不下载远程字体。HTML 场景在项目有品牌时使用品牌背景/前景/正文 fallback 字体，无品牌保持原有 `#0b1020` 行为；full-bleed PPT/media 仍以原页图片为完整画面，不被品牌背景覆盖。

新增视频根层 `BrandLogoOverlay`：支持四角定位、width/opacity/margin/enabled，按画布缩放并直接应用透明度；Logo 在全部场景与转场之外绘制一次，因此位置稳定、不参与 entrance/transition；full-bleed 场景同样显示。Logo 与上下字幕同边时，按共享的 2 行字幕安全区自动抬高，不做复杂碰撞检测；未配置/disabled/空路径直接跳过。Logo 文件实际缺失时，服务端 preflight 会给出 warning（不阻断导出）。

新增项目动作 API：

- `POST /api/projects/:id/brand-kit`：`{ brandKitId }`，把 Brand Kit 当前值复制成项目独立 Brand Snapshot；同一 kit 再次 POST 表示刷新快照。
- `DELETE /api/projects/:id/brand-kit`：移除项目品牌，回到项目自身 `styleId`。

两者只改 `storyboard.brandKitId` / `storyboard.brand`，不修改 `styleId`、scene 内容、旁白、音频、字幕时间或制作方案，也不触发 Ollama/TTS；沿用项目锁与 `saveStoryboard` 的 revision/if-match 语义。项目选择/应用 UI 仍不在本版本范围内。

### V1.6.6 验证记录

2026-11-07 自动化验收通过：`pnpm typecheck`、`pnpm test:v16`（116 项）、`pnpm test:v16:integration`（含新增项目品牌 API 集成测试）和 `pnpm test:v16:render`（22 帧真实 Remotion 渲染，含 1080p 全尺寸关键像素基线）。逐项测试与验收结果见 `doc/V1.6.6_test_report.md` 与 `doc/V1.6.6_acceptance_report.md`。

后续补齐：

- 渲染测试增加 1080p 全尺寸品牌背景、full-bleed 原图与 Logo 像素断言；
- 面板测试直接覆盖 header 的「渲染前估算 / 成片 / 540p 草稿」文案；
- Logo 缺失由服务端 preflight 给出 warning；
- 三个集成测试的临时目录清理改为 best-effort，避免 Windows EBUSY 把已通过的测试误报为失败。

详见 `doc/V1.6.6_followups_report.md`。

## V1.6.5：Brand Kit 与项目品牌快照

`@m2v/schema` 定义并导出 Brand Kit 与 Brand Snapshot Schema；基础 `StyleIdSchema` 保持兼容。Brand Kit 存储在 `data/settings/brand-kits.json`，上限 30 个，并通过 `/api/settings/brand-kits` 提供 CRUD、复制与默认项管理。Logo 上传接口支持 PNG、JPG/JPEG、WebP，限制为 5 MiB 和 40 MP，拒绝 SVG、损坏图片及格式不匹配文件。

故事板可保存可选的 `brandKitId` 和独立品牌快照。渲染按场景/故事板风格解析品牌主题，只从快照读取颜色、字体和 Logo；品牌库后续修改或删除不会影响既有项目。保存时受管理的 Logo 会复制并内容寻址到项目素材目录；快照和被引用 Logo 随项目快照及 `.m2v` 备份恢复，恢复不会覆盖全局 Brand Kit。`brandKitId` 仅保留来源信息，不参与渲染缓存指纹。未带品牌字段的旧 Storyboard 和旧格式项目包继续兼容。当前没有选择/应用 Brand Kit 的 UI。

### V1.6.5 验证记录

2026-11-06 自动化验收通过：`pnpm typecheck`、`pnpm test:v16`、`pnpm test:v16:integration` 和 `pnpm test:v16:render`。验证覆盖品牌 Schema、文件存储和 CRUD/Logo API、Logo 安全校验与清理、快照及备份路径重映射，并通过 Remotion 实际渲染确认品牌快照样式和 Logo 可用。

## V1.6：长项目渲染可靠性与恢复

V1.6 的目标不是加新页面，而是让长项目“渲染前知道要花多久、中断后知道停在哪、改一处就只重渲一处、全程能在一个地方看清”。渲染入口仍在「渲染导出」，长任务的集中视图仍是任务中心；片段缓存放在项目输出目录里，不进 Git。

**分段渲染**由 `packages/schema/src/render-plan.ts` 支撑。每个片段（片头 / 每个场景 / 片尾）有一条指纹 `fingerprintOf(global:content:audio)`：`content` 是该场景的完整 JSON，`audio` 是音频的 `src`、时长、缓存键与文件签名（字节数 + mtime），`global` 覆盖渲染版本、画质、帧率、样式、画幅、字幕设置、转场与 BGM 参数。`segmentPlan` 把分镜与时间轴换算成片段列表（含 `frames`、`startFrame`、`fingerprint`、`reuse`），`planReasons` 按 `内容有改动 / 语音有改动 / 字幕/样式/BGM/画质有改动 / 新增片段` 归类，`planCoversTimeline` 断言片段连续铺满时间轴且无空洞。缓存路径为 `data/projects/<id>/output/segments/<full|draft>/<片段键>-<指纹>.mp4`，同名 `.json` 记录字节数、帧数与预设；两种预设各存一份，草稿片段不会被当成成片片段复用。

**Worker** 只在计划里 `reuse` 为假时才调用 Remotion 渲染该片段，其余直接读缓存文件；全部片段就绪后用 `-f concat -safe 0 -c copy -movflags +faststart` 拼接，再用与 V1.5 相同的编码器输出成片（QSV 失败自动回落到 `libx264`）。`noCache`（重启）与缓存齐全时都会生成与实际执行一致的 `RenderPlan` 并存进 `Job.renderPlanJson`，所以任务卡片上“复用几个 / 渲染几个”不是估的。渲染成功后按“当前计划的指纹 + 最近 2 次已完成任务的计划”保留片段，2 GB 上限按 LRU 清理，失败或取消的渲染从不删片段。

**估算**在 `packages/schema/src/estimate.ts`：`totalDurationSeconds = renderedSeconds × realtimeFactor + totalSeconds × encodeFactor + (20 + 片段数 × 1.5)`，`realtimeFactor` / `encodeFactor` 取本机同预设历史渲染的中位数，样本不足时用 QSV 0.55 / x264 0.95 与 0.22 / 0.65 兜底；`diskNeedBytes` 按“片段 + 成片”的放大系数计算。`findings` 分三档：`danger` 的磁盘不足与超长任务（>45 分钟）必须确认，`warning` 的磁盘接近、20–45 分钟任务、片段过多、Worker 忙碌只提示，`info` 的队列长度与缺历史样本不阻断。`blockingFindings` 故意排除 `worker_offline`——队列是持久的，Worker 回来任务就会继续。估算接口 `GET /api/projects/<id>/render-estimate?preset=full|draft` 返回 `{ plan, estimate, reasons, worker, cache, samples }`，渲染接口在发现阻断项时返回 422（`code: 'render_estimate'`）并带上 `findings`，前端据此弹出“确认风险并继续渲染”，只有 `confirmRisks: true` 才会入队。

**阶段与失败**：`Job` 新增 `startedAt`、`failedStage`、`failureCode`、`renderPlanJson`、`logPath`（全部可空，`pnpm db:push` 与 `pnpm db:migrate:v16` 都能升级旧库）。Worker 每个阶段开始时更新 `stage` 并写一行“阶段：X”到日志，同时每 15 秒刷新一次 `updatedAt` 心跳（中断判定阈值为 5 分钟），失败时抛出的 `RenderFailure` 带上阶段与原因码（`render_failed` / `concat_failed` / `encode_failed` / `validate_failed` / `asset_missing`）。`render-recovery.ts` 判定中断时保留当时的阶段，写入 `failureCode: 'worker_lost'` 与“阶段 X：渲染进程已中断…然后从已完成片段继续”的错误文案，因此续跑提示能说清停在哪一步而不是笼统的“渲染失败”。重试走 `POST /api/jobs/<id>` 的 `mode: 'resume' | 'restart'`：`resume` 复用缓存，`restart` 额外写 `noCache: true` 强制全量；两者都会重新过一遍估算门禁。`attempt` 只在任务创建时写一次（首次渲染为 1，重试为上一个任务 +1），Worker 认领时不再自增，所以一次重试只算一次尝试。

**任务中心**的 `GET /api/tasks` 增加 `stage`、`stageLabel`、`failedStageLabel`、`failureCode`、`failureCodeHint`、`overallPercent`、`logUrl`、`plan`、`cachedSegments`、`recovery`、`orphanOutput`、`failure`。阶段内百分比（`bundling` / `rendering` / `concatenating` / `encoding` / `validating`）由 `renderPercent` 映射成整体进度，长任务不会在切换阶段时倒退。`GET /api/tasks` 会先跑一次渲染中断收尾（`recoverInterruptedRenderJobs`），所以被杀掉的渲染在超过 5 分钟阈值后直接以「失败 · 所在阶段」出现，不需要先点按钮。日志由 Worker 写进 `data/projects/<id>/output/<jobId>.log`（2 MB 上限，超限后记一行“日志已达到大小上限”后停止写入，渲染不受影响），接口 `GET /api/jobs/<id>/logs?tail=N` 只读文件末尾 512 KB、默认 200 行、上限 1000 行，返回 `{ jobId, status, stage, failedStage, failureCode, file, exists, bytes, windowed, lines }`。

**集中恢复**：`POST /api/tasks/recover` 返回 `{ resumed, released, projects, pending }`。被收尾的渲染任务计入 `resumed`（收尾前这里会漏掉渲染任务，导致明明处理了中断却报“已恢复 0 个任务”）；`pending` 是仍在 5 分钟宽限期内、有心跳的渲染任务数，任务中心用它把“0 个”解释成“另有 N 个渲染任务最近 5 分钟内仍有心跳，暂不判定为中断”，而不是给一个没有说明的 0；三者都为 0 时提示“没有发现需要恢复的任务”。

### V1.6 验证命令

~~~powershell
pnpm typecheck
pnpm db:migrate:v16
pnpm test:v16
pnpm test:v16:integration
pnpm test:v11
pnpm test:v12
pnpm test:v13
pnpm test:v13:integration
pnpm test:v14
pnpm test:v14:integration
pnpm test:v15
pnpm test:v15:integration
~~~

`pnpm test:v16` 是 V1.6 的单元与渲染测试（48 项）：`render-plan` 覆盖指纹稳定性（字段顺序无关、内容/语音/全局三类改动各自改指纹）、片段帧区间与 `frames` 汇总、时间轴铺满校验、复用判定与原因归因、`segmentLabel`；`estimate` 覆盖新旧样本对 `confidence` 的影响、草稿与成片的耗时差、磁盘不足与接近的分档、超长任务与片段过多、Worker 离线不阻断、`estimateSummary` 的两种文案、`hasDanger` 与 `blockingFindings`；`render-estimate` 覆盖面板文案与原因列表、`render-estimate-render.tsx` 把面板整块渲染出来断言统计项与风险样式；`job-logs` 覆盖 ID 形状校验、路径逃逸拒绝、尾部截取与半行丢弃；`task-center-v16` 覆盖阶段标签、`overallPercent`、继续方式与失败标题。

`pnpm test:v16:integration` 在临时数据库里跑通八个环节：估算给出复用数与可信度 → 磁盘不足时渲染被 422 拦下、确认后才能入队 → 改一个场景只重渲染一个片段、改回去复用恢复、旁白改动连带作废该场景配音 → `resume` 复用片段而 `restart` 全部重渲染 → 任务中心把阶段、复用、继续方式与失败标题集中呈现 → 日志接口只回尾部并带阶段与原因码 → 估算接口的预设与 400 分支 → 集中恢复只收尾超过 5 分钟的渲染任务、把它计入 `resumed`、把宽限期内的任务只计入 `pending` 且不会被误杀、重复调用不重复计数。

2026-10-24 自动化验证结果：`pnpm typecheck` 五个工作区通过；`pnpm test:v16` 48 项全部通过；`pnpm test:v16:integration` 输出一行“V1.6 集成测试通过”；`pnpm test:v11` / `test:v12` / `test:v13` / `test:v14` / `test:v15` 及其集成测试作为回归一并通过。人工验收清单见 `doc/V1.6_manual_acceptance.md`，界面上的实际点击仍需人工逐项确认。

2026-10-24 中断与恢复实测（项目 `复验-竖屏-20261013`，3 个场景 17.2 秒）：先在草稿预设下真实渲染，等日志出现“片段完成：场景 1”后杀掉 Worker。宽限期内 `POST /api/tasks/recover` 返回 `{"resumed":0,"pending":1}`（不再是一个没有说明的 0，任务仍是 `running`，没有被误判）；超过 5 分钟后同接口返回 `{"resumed":1,"released":0,"projects":1,"pending":0}`，任务中心随即显示 `failed` / `failedStage=rendering` / 「视频渲染失败 · 渲染画面」/ `recovery.kind=resume`（「从已完成片段继续」）/ `overallPercent=56` / `cachedSegments=1`，且不需要先点“检查中断任务”就已可见。以 `{"mode":"resume"}` 重试返回 202 且 `attempt=2`（一次重试只加一次），渲染计划为 `reused:1 / rendered:2`，日志依次出现“待渲染：场景 2”“待渲染：场景 3”“复用 1 个已缓存片段”，1 秒内拼接三片段并完成校验（issues 0），证明只重渲染未完成的片段而不是整片重来。同一项目的估算、任务中心与日志接口均返回 200 与完整 JSON（`render-estimate` 1759 字节、`/api/tasks` 27 KB / 30 条、`/api/jobs/<id>/logs` 按 tail 返回）。

V1.6 的三条取舍：BGM 在 Remotion 合成内出声，改 BGM/音量/淡入淡出会改变所有片段的字节，因此全量重渲染（面板文案已说明）；片段以 `crf 16` 生成中间文件、成片再编码一次，与 V1.5 的双编成本一致；增量粒度是片段，场景内部的帧区间不做增量，也不做多 Worker 并行。

## V1.5：制作效率与成片精修

V1.5 的目标不是加新页面，而是把“改多个场景 → 修正字幕与成片同步 → 处理素材缺失 → 重新导出 → 交付包与最新成片一致”这条路径补顺，全程让用户看清修改范围和失败原因。五个标签页的位置不变：导出前检查与导出步骤在「渲染导出」，字幕对照在「成片精修」，批量调整在「故事板」，素材与制作方案分别在「故事板」素材区和「质检交付」。

导出前检查由 `packages/schema/src/preflight.ts` 的 `preflightGroups` 与 `preflightDelta` 支撑。`PreflightIssue` 现在带上 `sceneTitle`、`assetPath` 与 `assetKind`，`preflightGaps` 用 `path:`（按文件）或 `kind:sceneId`（按场景）做去重键，于是“三个场景引用同一张丢失的图”合成一行、写成 `scenes[]` 而不是三行；`PreflightGapKind` 把问题归到「缺失语音 / 缺失图片 / 字幕 / 素材文件 / 旁白 / 导出设置」，面板的分类计数直接来自分组结果。`preflightDelta(previous, current)` 用同一套键比较前后两次检查，返回 `{ fixed, added, remaining }`，所以面板能说“已修好 3 项、新增 0 项”，而不是只说还剩几项。缺失素材的修复动作也分成两种：文件根本没上传给 `upload_asset`（补充素材），上传了但没登记或不在项目目录给 `open_assets`（打开素材）。

导出流程是 `packages/schema/src/export-flow.ts` 的四步状态机：`preflight` / `render` / `validate` / `package`。每一步由输入推导 `state`（`passed` / `pending` / `running` / `failed` / `blocked`）与一句可操作的话，`resumeFrom` 取第一个非 `passed` 的步骤，`passed[]` 列出已通过的步骤供界面承诺“不会重做”，`invalidated` 在中间某步未通过时把后面的 `passed` 降级。检查通过的时间与 `revision` 存在 `data/projects/<id>/preflight.json`（`preflight-state.ts`），所以“分镜改了就要重新检查”是拿 `revision` 比出来的，不需要重跑检查。路由 `GET /api/projects/<id>/export-flow` 通过 `projectExportFlow` 汇总最近一次渲染任务、成片状态与交付记录，**返回扁平结构**（`{ projectId, headline, canExport, resumeFrom, passed, steps, revision, jobId, checkedAt }`），不再把结果藏在 `flow` 字段里。

成片精修要能在播放器里拖动，所以 `apps/web/src/lib/video-range.ts` 的 `parseByteRange` 负责解析 `Range`，`videoStreamResponse` 负责 206 / 416 / 200 与 `accept-ranges`；`output` 路由的 GET 支持 `Range`、HEAD 只回头不回体，`dispositionFor(found, inline)` 区分下载与内联播放。字幕时间轴从视频包搬到 `packages/schema/src/captions.ts`（视频包保留再导出的 shim），除原有的切分与校验外新增 `subtitleCues`（给每条 cue 标上 `sceneIndex` 与 `cueIndex`）、`cueAt`（按成片绝对时间取当前 cue）、`cueSceneIndex`（同一时刻属于哪个场景）、`sceneStartTimes`（各场景在成片里的起始时间），所以点一条字幕既能跳到那一刻，也能跳回它所属的场景。

批量精修拆成“先算、再写”两步：`batchImpact(board, selection, changes)` 只返回会变的行（`{ sceneIndex, sceneTitle, field, label, current, next }`），`applyBatch` 才真正改，界面因此可以先展示影响范围。字幕类改动是项目级的（一行 `全部场景`），语速、句间停顿、场景时长与场景间隔是场景级的；语速、停顿变化会清掉 `audioSrc`、`audioDuration`、`wordTimings` 与手动 `subtitleCues`，并在影响表里单独提示“语音需要重新生成”。`sentencePause` 的默认值统一为 `0.12`（此前 `batch.ts` 用了 `0`，导致“没改停顿也报改动”，已修）。

素材清单由 `apps/web/src/lib/asset-usage.ts` 的 `scanAssetUsage` 生成：`assetDirs` 同时看 `data/projects/<id>/assets`、其下的 `archive` 与 `public/projects/<id>/assets`，`storyboardReferences` 收集每个文件的引用场景（`{ index, title }`）与背景音乐标记，重复项按内容 sha256（缓存键为 `size+mtimeMs`）分组，结果归为 `referenced` / `unused` / `archived` / `missing` / `duplicates`。`POST /api/projects/<id>/assets` 支持 `replace` + `scenes`（JSON 数组）：只替换调用方勾选的场景，`parseScenes` 反序列化并去重，没有图片的场景进入 `skipped` 不会被凭空补上引用；只有换了之后没有场景再引用时才归档——归档是把文件挪到 `assets/archive/` 并从 `public` 删掉，渲染 Worker 会跳过这些文件，但记录与字节都保留，可以 `restore` 或 `purge`（`purge` 要 `confirm === true`，仍被引用返回 409）。

制作方案在 `packages/schema/src/production-template.ts`：`templateFromProject` 取当前项目的众数（声音、语速、停顿、间隔）与项目级设置，`templateChanges` 生成 11 行前后对照并标注 `scope` 是项目级还是场景级，`templateSummary` 给列表一行摘要。存盘在 `data/settings/production-templates.json`（`production-templates.ts`，最多 30 份），接口为 `GET/POST /api/settings/production-templates` 与 `PATCH/DELETE`（`rename` / `duplicate` / `default`）；应用到项目走 `POST /api/projects/<id>/production-template`，按 `applyVoice` / `applyScenes` / `applyExport` 三组开关写入，语速或停顿真的变化时清空 `audioSrc`、`audioKey`、`audioDuration`、`wordTimings`、`subtitleCues`，并把受影响的场景与 `renderPreset` 一起返回，前端据此更新默认画质与提示重新生成语音。

### V1.5 验证命令

~~~powershell
pnpm typecheck
pnpm test:v15
pnpm test:v15:integration
pnpm test:v11
pnpm test:v12
pnpm test:v13
pnpm test:v13:integration
pnpm test:v14
pnpm test:v14:integration
~~~

`pnpm test:v15` 是 V1.5 的单元测试（39 项）：`preflight-gaps` 覆盖归并键（同文件合并、语音按场景、分类映射、`delta` 的修好/新增/剩余）、`export-flow` 覆盖四步状态机（阻断、未检查、改动作废、渲染中、失败带原因、覆盖/缺失、`resumeFrom`、`passed`、全部通过）、`batch` 覆盖影响表（字幕项目级行、语速与停顿的场景级行、默认 `0.12` 不误报、版式与时长、撤销）、`production-template` 覆盖保存与应用的往返（一致时不报改动、混合语速只报受影响场景、只改字幕时不清语音）、`video-range` 覆盖 `parseByteRange` 的越界与后缀边界。字幕时间轴警告（`caption_overflow` / `caption_overtime`）不计入“缺失文件”，由 `preflightGapCounts()` 单独统计，最后一项测试锁定该计数口径。`apps/web/test/preflight-panel-render.tsx` 再把面板本身渲染出来，断言“没有缺失素材时「缺失文件」为 0、字幕问题单独显示 1、缺图时两路各自计数、干净项目不显示字幕分组”，并对“点选素材替换当前场景画面”“缺失素材关联已有素材”“质检页等到最新成片”三处修复做了源码级防回归断言。

`pnpm test:v15:integration` 在临时数据库里跑通 V1.5 的关键路径：同一个缺失文件在两个场景引用时只出现一行并给出两个场景、修好后 `delta` 报告全部已修且无新增、检查通过后 `resumeFrom` 为渲染、分镜改一次后检查作废回到 `pending`、渲染完成后从校验继续；手动字幕改时间后成片上的显示时刻立刻改变且仍能定位到所属场景；缺失素材的两条修复路径都走一遍——登记过但文件丢了的素材报 `missing_file`（`fix: upload_asset`，`replace + scenes` 就地换字节并把原记录归档），引用了却没登记的素材报 `missing_image`（`fix: open_assets`，补齐上传后把场景指向新素材），两条都修好后导出检查不再出现任何缺图条目、只剩待配音；批量精修先 `batchImpact` 预览（只列选中场景、字幕样式单列为项目级、语速变化标出要重配音）再 `applyBatch` 落盘，落盘后只改选中场景的版式/语速/间隔，字幕样式对全项目生效，被改场景的旧配音、旧词时间与旧手动字幕时间一并作废，未选中的场景音频与字幕时间原样保留，旁白与时长不受影响；素材上传后分清未使用与重复、`replace + scenes` 只改勾选场景并跳过无图场景、仍被引用时拒绝归档、归档保留字节、恢复回两份目录、`purge` 缺确认返回 400 且仍被引用返回 409；制作方案能保存、应用、再次应用时报“没有变化”、只换声音时不清语音、重命名/复制/默认/删除；成片接口的 206 / 416 与 HEAD 200，以及未渲染时的 404。

2026-10-21 验收记录：`pnpm typecheck` 五个工作区通过；`pnpm test:v15` 38 项全部通过；`pnpm test:v15:integration` 通过并打印一行 `PASS:` 摘要；`pnpm test:v11` / `test:v12` / `test:v13` / `test:v14` 及其集成测试作为回归一并通过。人工验收清单见 `doc/V1.5_manual_acceptance.md`。

2026-10-21 缺陷修复：`GET /api/projects/<id>/export-flow` 之前把 `projectExportFlow` 的结果整块塞进 `data.flow` 再返回，而前端按扁平字段读取，于是「导出步骤」一直拿不到 `steps`、只显示“无法读取导出步骤”。现在路由直接把 `flow` 的字段摊平到响应顶层，前端与集成测试都按扁平结构断言。

2026-10-21 缺陷修复：`batch.ts` 的 `batchImpact` 用 `0` 作为 `sentencePause` 的默认比较值，而全仓（`voice/generate`、`voice/preview`、编辑器、制作方案）都用 `0.12`，结果“只改字幕样式”也会多出一行“句间停顿 0 秒 → 0.12 秒”的假改动。现在统一引用同一个 `0.12` 默认值，并补了断言防回归。

2026-10-23 启动修复：此前用 `.\start.ps1` 打开应用时所有页面都是 500，脚本等不到可用的 Web 服务而超时，V1.5 的界面流程因此无法验收。根因是 `next dev` 额外创建的 edge 编译器会重新编译 `src/instrumentation.ts`，其 `node:` 内置模块在该编译器下没有处理器（`UnhandledSchemeError`）；`next build` 不建这个入口，所以生产构建一直是绿的。`apps/web/next.config.ts` 为 edge 编译器打开 `externalsPresets.node` 后，`.\start.ps1` 能正常启动并打印服务地址。`start.ps1` 同时补了诊断：端口冲突会列出端口与占用进程，超时会区分“端口没起来”和“已监听但返回 HTTP 500”。随后又修了脚本自身的一个 bug：就绪探测原先用 `Invoke-WebRequest -SkipHttpErrorCheck`，该参数只在 PowerShell 6+ 存在，Windows PowerShell 5.1 每轮都抛“找不到与参数名称匹配的参数”，被 `catch` 吞掉后等满 90 秒再误报 Python 超时并杀掉健康服务；现改用 `System.Net.Http.HttpClient` 取状态码，两个版本行为一致，并已在 5.1 下实测正常启动、重跑提示“服务已运行”、`.\stop.ps1` 干净退出。

2026-10-23 启动后的实测（不是人工验收结论）：`.\start.ps1` 启动后 `http://127.0.0.1:3000` 首页、`/settings`、`/project/<id>` 与 `http://127.0.0.1:8000/health` 均返回 200；V1.5 的五个页签（故事板 / 声音设置 / 渲染导出 / 成片精修 / 质检交付）与「批量精修」「预览影响范围」都出现在项目页；`preflight` 返回带 `sceneIndex`、`sceneId`、`fix` 的可定位问题；`export-flow` 在成片已渲染、交付包未生成时给出 `resumeFrom: 'package'` 与“不会重做已通过步骤”的说明；`assets/usage` 同时列出 `referenced` / `unused` / `duplicates`；`output` 的 `Range: bytes=0-1023` 返回 206 + `video/mp4` + `bytes 0-1023/1682834`，成片预览的拖动依赖这条。仍需按 `doc/V1.5_manual_acceptance.md` 由人工逐项操作确认。

2026-10-23 试用反馈的四处修正：

1. 导出前检查把“字幕过长/超时”也算进了「缺失文件」。字幕警告本来就要留在清单里（它带 `fix: 'open_captions'` 可以直接跳去改字幕），但它不是缺文件，所以 `packages/schema/src/preflight.ts` 新增 `preflightGapCounts()` 把清单拆成“文件类”和“字幕类”两路计数，面板顶部显示「缺失文件」与「字幕问题」两个数字，清单也分成「缺失语音、图片与素材文件」和「字幕时间轴问题」两组。没有缺失素材时「缺失文件」为 0。
2. 故事板素材区里点选项目图片会新建一个场景。现在点选图片是“用作当前场景的画面”：当前场景是 `media` 时原地替换 `visual`（保留 fit/zoom 等其余字段），不新增场景；当前场景放不下图片（漫画/对比/图表/时间轴/公式）时才追加一个画面场景并在提示里说明原因。两个图片入口的标题也写明“点选后用作场景 N 的画面”，避免再被理解成追加。新增场景仍由「＋ 添加场景」负责。
3. 缺失素材的「补充并关联」入口只有上传，浏览器里不好判断文件选择框是否可用。缺失行现在同时给两条路：`上传补齐`（已登记素材，只换字节）或 `上传并关联`（新文件登记后改引用），并列出一个「关联到已有素材」下拉，选中后点「关联」把引用从缺失路径改到已有素材，保留原素材条目与字节，提示里说明改了几处引用（含 BGM）。
4. 刚渲染完进「质检交付」会先看到“还没有渲染完成的成片”，点「开始检查」后才认出最新成片。原因是成片列表只在挂载时读一次，而 `QualityDelivery` 只在切到该页签时才挂载；现在挂载读取失败会重试一次并给出错误提示（不再静默吞掉），只要有未结束的渲染任务就每 4 秒轮询一次 `exports`，`开始检查` 拿到质检结果后也会重新读一次成片列表。

以上均为代码级修复与自动化验证（`pnpm typecheck`、`pnpm test:v15` 39 项、`pnpm test:v14` 45 项含质检面板渲染、`apps/web` 构建、V1.5 集成测试全部通过）；界面上的实际点击仍需按清单人工确认。

2026-10-23 第五处修正：批量精修不会作废旧字幕时间。`saveStoryboard` 在一句旁白的语速/停顿/纠音变化时只清 `audioSrc`、`wordTimings` 等，没有清 `subtitleCues`；单场景编辑里 `updateScene` 自己补了这一步，因此从编辑器改语速没问题，而「批量精修」走的是 `applyBatch` → 保存，不经过那段前端逻辑。结果是语音被作废、重新配音后，旧的手动字幕时间仍然生效（`caption-editor` 只要 `subtitleCues` 非空就按手动时间走），成片里字幕会和新的配音错位。现在把清 `subtitleCues` 并入 `saveStoryboard` 的作废规则，所有保存路径行为一致；未改语速的场景（含批量里没选中的场景）字幕时间照旧保留。

2026-10-23 交付包一致性实测：对现成项目 `POST /api/projects/<id>/delivery` 生成交付包，记录为 7 个文件、5,110,773 字节、`attempts: 1`，`?probe=1` 预检返回 200 且不给 `stale`；用 `System.IO.Compression.ZipFile` 解开后，包内 `-成片-20261023-2259.mp4`（1,682,834 字节）与该项目 `output/<job>.mp4` 的 SHA256 完全相同（`d9aaf87b56ca0e3a880ce1fd875ee199eaf116781664322cd37f500f60b70d8c`），包内同时有 SRT/VTT/ASS 字幕、封面、`.m2v` 项目备份与交付说明，即“交付包与最新成片一致”成立。之后改动项目会让旧记录变成 `project-changed` 并拒绝下载，重新生成即可（不重渲染，重新打包同一条最新成片）。

2026-10-23 补的自动化断言：`test:v14:integration` 增加“解开 ZIP 后包内成片与渲染输出逐字节一致、同时带项目备份与交付说明”，以及“项目改动 → `project-changed` 拒绝下载 → 重新生成 → 版本号跟上、恢复可下载、包内仍是同一条最新成片”；`test:v15:integration` 增加缺失素材的两条修复路径（文件丢失走 `replace + scenes`、未登记走补齐上传再改引用，修好后导出检查不再拦缺图）与批量精修的应用落盘（只改选中场景、字幕样式对全项目生效、旧配音与旧字幕一并作废、未选中场景不受影响）。ZIP 目录解析抽到 `apps/web/test/zip-reader.ts`，与 `zip.test.ts` 共用。

2026-10-23 本轮自动化验证结果：`pnpm typecheck` 五个工作区通过；单元测试 `pnpm test:v11` 6 项、`pnpm test:v12` 47 项、`pnpm test:v13` 38 项、`pnpm test:v14` 45 项、`pnpm test:v15` 39 项全部通过；`pnpm test:v11:integration` / `test:v12:integration` / `test:v13:integration` / `test:v14:integration` / `test:v15:integration` 全部 PASS（各自打印一行 `PASS:` 摘要）。当时尚待浏览器人工确认的操作，见下方 2026-10-23 复验记录。人工验收清单见 `doc/V1.5_manual_acceptance.md`。

2026-10-23 浏览器人工复验：在本机项目 `复验-竖屏-20261013` 实际操作「成片精修」字幕定位、播放与时间微调，随后撤销测试时间改动；通过浏览器原生文件选择框上传测试图片，验证缺失素材补齐并关联成功，然后恢复原素材引用并删除测试素材；在实际 MP4 上修改两条字幕文本、将场景 2 延长至 3.2 秒并重新渲染。最终成片质检为通过（错误 0、提醒 0），MP4 校验通过（1080×1920、10.2 秒、含音轨），交付包生成 7 个文件，包内 MP4 与最新成片 SHA256 一致。批量精修的影响范围预览在浏览器中实际打开并取消，确认取消不写入；批量应用及制作方案保存/复制/跨项目应用由 V1.5 集成测试覆盖，尚未作为浏览器点击用例验收。测试上传文件已清理。

2026-10-24 补齐两项浏览器人工验收：批量精修选择 2 个场景，将版式从「自动」改为「紧凑」，预览表准确列出 2 个场景的前后值；实际应用后页面报告“已修改 2 个场景 · 2 处变化”，再使用“撤销上一次批量修改”还原为「自动」。制作方案在 `复验-竖屏-20261013` 保存成功并复制成功；在另一项目 `验收-Markdown-01` 打开方案预览，确认只有画幅 16:9 → 9:16 一项变化，确认应用后项目显示 9:16。随后用该项目原有的 16:9 导出预设恢复画幅并保存。批量验收结束后重新运行成片质检（通过、错误 0、提醒 0）并重新生成交付包（7 个文件），避免测试改动令原交付包保持过期。两项浏览器实测完成；经用户确认，已从全局制作方案库删除「竖屏字幕制作基准方案」及其副本，未改动现有导出预设。

## V1.4：稳定性与交付体验

V1.4 不新增功能页，而是把 V1.3 已有的质检、校验、打包、备份、预设与任务中心补成“异常时有明确说法、不会留下误导性成功状态”的形态。因为项目没有 Prisma 迁移工具，新增的运行时状态全部用 JSON 记录，而不是改表结构：质检结论在 `data/projects/<id>/qc-report.json`，交付包记录在 `data/projects/<id>/delivery/<jobId>.json`，恢复中断标记在 `data/projects/.restore-<id>.json`。

质检状态由 `packages/schema/src/qc.ts` 的 `qcStatusFor` 统一推导：从未检查或没有摘要为 `pending`，有错误为 `blocking`，只有提醒为 `warning`，其余为 `passed`。报告与项目 `revision` 绑定，`GET /api/projects/<id>/qc?cached=1` 只读缓存视图（未检查 / 分镜已修改 / 结论有效三种返回），`refresh=1` 才强制重测音频与背景音乐。引擎层补齐了 `scene_too_short`（低于渲染器最短播放时长时只作提醒，且不再重复判停留时间）、`bgm_missing`（引用存在但文件缺失/静音/无音轨）与 `render_failed`（最近一次渲染失败，`fix: 'open_render'`），前端把这三类问题分别定位到分镜或导出页。语音质检还区分“没写台词”和“写了台词却没音频”：前者是刻意的静音场景（如纯图注页），计入 `AudioQc.silent` 且不产生任何问题，面板写明“另有 N 个场景没有写台词，按有意静音处理”；后者才报 `audio_missing` 阻断。所以场景本该无声时，清空台词即可让质检通过，不需要为了消除阻断去合成一段没有意义的旁白。

校验恢复的关键是导出记录不再用“最后一条 completed”代表最新状态：接口按 `createdAt desc` 返回全部记录，`videoState` 说明某条记录的成片文件是否仍属于它（`current` / `superseded` / `missing`），`ensureExportValidation` 在重新渲染后重算。因此最新的失败不会被更早的成功掩盖，旧记录的历史结论也不会被新结论覆盖。

交付包 `buildDelivery` 先生成项目备份再打包 ZIP，任一步失败都返回结构化 `missing: { step, message }[]`（步骤固定为 `render`、`validation`、`qc`、`video`、`subtitles`、`cover`、`backup`、`package`），并在 `delivery/<jobId>.json` 记一条 `failed` 记录；`nextDeliveryRecord` 累加 `attempts` 并保留首次生成时间。质检是打包前置条件：当前 `revision` 的质检结论为 `blocking` 时停在 `qc` 这一步并列出前 5 条阻断原因，从未检查过或分镜已改动（结论过期）则不拦截，避免把“还没测”当成失败。UI 用 `deliveryState` 归为五态（未生成 / 生成失败 / 已生成 / 文件已过期 / 包已过期），`GET /api/projects/<id>/delivery/<jobId>` 在文件被清理时返回 410 并要求重新生成。

成功记录会写下生成时的来源：`revision`（打包时的项目版本）与 `qc`（当时的质检结论与计数）。`deliveryStaleReason` 拿它们与项目当前状态比对，`deliveryRecordView` 把结果作为 `stale` 返回，所以“包是不是还能代表现在的项目”由服务端判断，而不是看记录里那条 `status: 'ready'`：当前质检为 `blocking` 时标为 `qc-blocking`，项目 `revision` 变了标为 `project-changed`，下载接口据此返回 409 并写明原因。旧版记录没有这两个字段，只能靠质检门禁判断，不会因为缺少来源信息就误报过期。

打包接口改为只返回结果（`{ ok, jobId, name, bytes, files, record }`），ZIP 由 `delivery/<jobId>` 单独下载：这样“打包成功但下载连接断了”不会再被显示成“打包失败”。前端在 POST 抛错时会重新读一次导出记录，如果记录已是 `ready` 且未过期就提示「已生成，点『再次下载』获取」，否则才报连接中断；自动下载失败也只是降级提示，不否定已生成的包。下载本身先请求 `delivery/<jobId>?probe=1` 拿到可用性与文件名，再用 `<a download>` 交给浏览器原生下载，14 MB 级的 ZIP 不经过 `fetch` + `blob()` 的页面内存。

备份恢复把失败点收敛为 `RestoreError(step, message, missing?)`，步骤为 `read`、`validate`、`files`、`database`；恢复前先 `cleanupInterruptedRestores` 清掉 60 秒前的 `.restore-*.json` 标记及其派生目录，恢复过程按派生路径排除 `project/output` 与校验缓存，逐文件比对 sha256，媒体缺失按 `missing` 汇总，数据库写入放在单个事务里。恢复永远新建项目，重名自动加后缀，源项目全程只读。

预设增加了 `isDefault` 与 `PATCH /api/settings/export-presets`（`rename` / `duplicate` / `default`）。复制名为 `<名称> 副本`、`<名称> 副本 2`…，重命名不区分大小写唯一（冲突返回 409）。应用前由 `presetChanges` 生成「画面比例 / 字幕样式 / 片头 / 片尾 / 转场 / 渲染质量」六行的前后对照，`changedPresetCount` 给出会修改的项数，取消则完全不写入。

任务恢复由 `task-actions.ts` 的 `failureInfo` 与放宽后的 `retryModeFor` 驱动：失败的渲染 / 语音 / 分镜分别给出 `render` / `voice` / `step`（仅在项目为 `failed` 时才允许 `restart`），取消的任务同样可重试，超过 15 分钟没有进度的任务提示 `recover`；`/api/tasks` 直接返回 `failure` 供任务中心渲染。

### V1.4 验证命令

~~~powershell
pnpm typecheck
pnpm test
pnpm test:v13
pnpm test:v13:integration
pnpm test:v14
pnpm test:v14:integration
~~~

`packages/video/test/qc.test.ts` 同时属于 `test:v13` 与 `test:v14`，改质检引擎时两套都要跑。

`pnpm test:v14` 覆盖质检四态推导与计数文案、质检引擎的新增边界（背景音乐四种状态、背景音乐缺失、场景过短不重复判停留、空字幕、渲染失败转阻断问题、空台词场景计入有意静音且不报缺失）、字幕时间轴校验（合法、重叠、超出显式时长、偏移按时间轴而非场景起点、三份导出共用同一 cue 列表）、交付包记录（`attempts` 累加、保留首次时间、`fileExists` 视图、不安全 ID 不越界、`revision`/`qc` 来源随记录写入、旧记录缺字段仍可读取、`deliveryStaleReason` 对阻断结论与版本变化的判定），以及「质检交付」面板与导出记录交付包五态（未生成 / 生成失败 / 已生成 / 文件已过期 / 包已过期）的服务端渲染文案，还覆盖任务恢复文案与重试路由（失败/取消/疑似中断三类任务的动作、每个动作都有对应接口、失败的分镜任务在项目未失败时只解释不提供按钮）。`pnpm test:v14:integration` 在临时数据库里跑全链路：四态在“未检查 → 阻断 → 修改后回到待检查”之间切换、渲染失败定位与恢复、最新失败不掩盖旧成功、交付包失败列出缺失步骤且重试累加、质检为阻断时拒绝打包（缺失步骤为 `qc` 并记 `failed`）、没写台词的场景按有意静音计为通过（不产生 `audio_missing`）、质检结论过期（分镜改动后）不拦截打包、真实 ZIP 再次下载（打包接口返回记录、ZIP 由下载接口提供并校验长度一致，`?probe=1` 预检返回与记录一致的文件名与体积、不搬运 ZIP；解开 ZIP 后包内成片与渲染出来的 MP4 逐字节一致，且同时带项目备份与交付说明）、ZIP 被清理后提示重新生成（预检同样 410）、质检重新变为阻断后旧包标为 `qc-blocking` 且拒绝下载（预检同样 409）、项目修改后旧包标为 `project-changed` 且拒绝下载、改完后重新生成交付包又恢复可下载且包内仍是同一条最新成片、成片丢失时指出缺少视频文件、备份恢复重名自动加后缀与损坏/缺媒体/中断三种失败及原项目不变、恢复后仍可编辑，最后覆盖预设的重命名/复制/默认/应用前预览。缺少 FFmpeg 时媒体段跳过并打印 SKIP。

2026-10-18 验收记录：V1.4 单元与渲染测试 44 项全部通过（`pnpm test:v14`），全链路集成测试通过（`pnpm test:v14:integration`）；`pnpm typecheck` 五个工作区通过；V1.3 的 37 项单元测试与渲染检查、V1.3 集成测试作为回归一并通过；V1.2 的 47 项单元测试与渲染检查作为回归一并通过。

2026-10-18 缺陷修复：集成测试发现重复恢复会产出同名项目。`nextRestoredName` 用 `startsWith('名称（恢复）')` 查重，而编号形式是 `名称（恢复 2）`，不以该前缀开头，因此第三次恢复仍返回「（恢复 2）」。现在改为按 `名称（恢复` 前缀查重，恢复依次得到「（恢复）」「（恢复 2）」「（恢复 3）」，并新增导入后的名称断言防回归。

2026-10-18 缺陷修复：验收时发现质检已判定 5 项阻断、面板也写着「修复后才能打包交付」，但「生成交付包 ZIP」按钮仍可点击并真的产出了 ZIP。原因是前端的可点状态只由成片校验结论推导，`buildDelivery` 也只检查了成片校验，质检结论根本没有参与打包判断——提示文案与实现不一致。现在前端由 `qcStatusFor` 推导 `qcBlocked`，为真时按钮置灰、`title` 与服务端均说明还差几项并禁止发起请求；服务端在 `buildDelivery` 的项目读取之后、分镜读取之前增加 `qc` 拦截，返回 409 且 `missing` 只列前 5 条阻断原因。拦截只认与当前 `revision` 匹配的报告，从未检查或分镜已改动时照常放行。集成测试补充了两条断言：阻断时打包被拒且记录为 `failed`，把 `qc-report.json` 的 `revision` 改旧后同样的项目可以打包。

2026-10-18 缺陷修复（旧包与下载报错）：上一轮门禁只拦住了新发起的打包，验收又发现两个问题。其一是门禁生效前生成的 ZIP 在质检变成阻断后仍显示「已生成」且「再次下载」可用，页面没有说明它是在阻断状态下生成的，也没有标为过期——交付记录里只有 `status`/`file`，既没有生成时的质检结论也没有版本，`deliveryState` 无从判断。其二是无阻断时反复重新打包，浏览器只报 `Failed to fetch`，而 `data/projects/<id>/delivery/` 里每次都多出一个 14 MB 的 ZIP、记录也已写成 `ready`：打包接口把 ZIP 塞在响应体里，连接中断时前端只能看到请求失败，于是把已经生成好的包报成失败。

改法是让记录带上来源、让下载与打包分离。`DeliveryRecord` 增加 `revision`（打包时的项目版本）与 `qc`（`{ status, errors, warnings }`），`nextDeliveryRecord` 原样保留，`isRecord` 对两个新字段只做“有则校验”以兼容旧记录；`deliveryStaleReason(record, { revision, qcStatus })` 返回 `null` / `'qc-blocking'` / `'project-changed'`，`deliveryRecordView` 把结果作为 `stale` 输出，`/exports` 与 `/delivery/<jobId>` 都用项目当前的 `revision` 与 `cachedQcView` 计算，后者对过期包返回 409 并说明原因。前端 `deliveryState` 因此多出第五态 `stale`：「质检交付」面板与导出记录都显示「交付包已过期」，写明是“生成时质检未通过”还是“生成之后项目又有修改”，并且不再提供「再次下载」。打包接口改为返回 JSON 记录，ZIP 统一走 `delivery/<jobId>` 下载；POST 抛错时前端重读导出记录，记录为 `ready` 且未过期就提示「已生成，点『再次下载』获取」，自动下载失败也降级为提示而不是错误。

另需注意环境：端口 3000 上同时跑着两个 Next dev server 共用同一个 `.next` 目录会让长请求更容易中断，排查 `Failed to fetch` 时应先只保留一个实例。

2026-10-18 缺陷修复（下载仍报 `Failed to fetch`）：打包与下载分离后又验了一次，页面提示「自动下载未启动」、点「再次下载」仍报 `Failed to fetch`，但服务端其实完全正常——同一份 ZIP 用 curl 和 Node `fetch`（undici，与浏览器同栈）都是 200、`content-length: 14137973`、字节完整，交付记录是 `ready`，目录里 5 个 ZIP 一个不少。真正的原因是前端把 14 MB 响应体先读进 `fetch` 的 `response.blob()` 再交给 `<a download>`，浏览器在缓冲这个体积时会放弃请求，于是已经生成好的包被报成网络失败。

改法是不让页面碰 ZIP 本体。`GET /api/projects/<id>/delivery/<jobId>?probe=1` 只做记录、文件与过期三项检查，返回 `{ ok, name, bytes, file }`，失败时复用原有的 404/409/410 与 `error`/`missing`，前端据此显示「文件已不存在」「质检阻断之后已过期」这类准确原因；探针通过后，前端用 `startDownload(url, name)` 生成一个带 `download` 属性的 `<a>` 元素并 `click()`，把传输完全交给浏览器原生下载栈（可流式、可续传、不占页面内存），因此大包失败也不会再变成 `Failed to fetch`。「质检交付」与导出记录两处都换成了这套流程，探针请求本身失败时仍按原样发起下载，不因为预检异常否掉可用的包。

2026-10-18 补充定位：上一轮把 `Failed to fetch` 归因于前端缓冲响应体，但继续用 curl 复现时 `curl` 反复以 `exit=23`（写盘失败）中止、只收到 3 MB 或 0 字节，查 `Win32_LogicalDisk` 才发现测试机 `C:` 可用空间为 0，浏览器与 curl 都无法把 14 MB 落盘。清理临时文件与崩溃转储后同一请求连续三次都是 `14137973` 字节、`exit=0`。也就是说服务端与下载流程一直是好的，真实瓶颈是宿主磁盘写满；`<a download>` 那套改动仍然保留，因为它本来就更省内存，只是它并不是这次报错的根因。验收时也确认了：质检报出的 5 项阻断确为场景真的没有旁白（不是误报），但当时没有“这个场景本来就要静音”的表达方式，只能去合成语音。

2026-10-20 验收记录：`pnpm typecheck` 五个工作区通过，`pnpm test:v13` 38 项、`pnpm test:v14` 45 项、`pnpm test:v13:integration` 与 `pnpm test:v14:integration` 全部通过。针对上一条提到的“只能说缺旁白、不能说有意静音”，`AudioQc` 增加 `silent` 计数，`checkAudio` 把空台词场景单独归类；单元测试补了两个空白台词场景加一个写了台词却没有音频的场景（`silent=2`、`measurable=0`、只有后者报 `audio_missing`），集成测试补了整项目全为有意静音的用例（`silent=2`、`errors=0`、`status='passed'`），面板渲染测试断言文案里出现“有意静音”。同时用真实项目复核：对 `复验-PPT-4x3-20261013（恢复）（恢复）` 走 `GET /api/projects/<id>/qc?refresh=1` 仍是 `blocking` / 5 条 `audio_missing` / `measurable=0` / `silent=0`，说明 5 项阻断属于“写了台词却没音频”，不会被静音规则放过。

## V1.3：成片质检与交付

项目页新增「质检交付」标签页，把交付前的检查与交付后的打包放在同一处：上方是成片质检（字幕与语音分两组问题），中间是最近一次成片的文件校验结论，然后是交付包清单与「生成交付包 ZIP」，最后是导出预设。

字幕质检按当前分镜的字幕时间轴检查过长、停留时间不足、时间重叠、超出所属场景时长和空字幕，每条问题都带场景标题、第几条字幕和建议处理方式；点「定位」会切回分镜的字幕精修面板并选中对应字幕，改完保存后再点「重新检查」，已修复的问题从列表消失。语音质检逐场景用 FFmpeg 测量旁白，报告缺失、静音、异常偏短以及音频时长与场景差异过大；报告标出问题场景，可试听或直接用「重新生成语音」重跑该场景。本机没有 FFmpeg/ffprobe 时报告会说明语音测量不可用，字幕质检不受影响。

成片文件校验在导出记录上执行：读取文件的分辨率、时长、视频轨道与音频轨道。无法读取、空文件、缺少视频轨道视为阻断，交付包会被拒绝生成；分辨率偏差（超过 2 像素）、时长偏差（超过 `max(1.5 秒, 2%)`）和缺少音频轨道只作提醒。校验结论写入 `Job.validationJson`，因此刷新后仍显示在导出记录与「质检交付」中。

交付包把成片 MP4、SRT/VTT/ASS 字幕、封面图、项目备份（`.m2v`）和交付说明一起打成单个 ZIP，文件名形如 `项目名-交付包-20261018-1530.zip`，条目名带时间戳。字幕使用该次渲染时的分镜快照生成，与成片共用一条时间轴；交付说明写明成片、字幕、封面、备份的来源与质检结果。封面优先从成片截帧，缺少 FFmpeg 时回退到项目首张图片。每个项目保留最近 5 个交付包，单包最多 100 个文件、4 GiB。

导出预设只保存画幅、字幕样式和片头片尾（含转场），可保存、复用和删除，最多 30 个、名称不区分大小写唯一，存放于 `data/settings/export-presets.json`。应用预设只覆盖这五类设置（`aspectRatio`、`subtitles`、`intro`、`outro`、`transition`），分镜内容、旁白和素材不受影响；预览面板会先显示「将保存：画幅 16:9 · 字幕底板 · 无片头 / 无片尾 · 转场 直切」这类摘要。

### V1.3 验证命令

~~~powershell
pnpm typecheck
pnpm test
pnpm test:v13
pnpm test:v13:integration
~~~

`pnpm test:v13` 覆盖字幕与语音质检引擎的阈值与定位（含字幕关闭时仍统计条目）、`evaluateRender` 的分辨率与时长容差和阻断规则、导出预设的默认值与非法输入、`presetBoardPatch` 只返回五类设置且不触碰分镜，以及 ZIP 写入器的结构校验（EOCD/中央目录/CRC32/UTF-8 标志/非法文件名/重复关闭/中止）和「质检交付」面板的服务端渲染文案。`pnpm test:v13:integration` 沿用 V1.1 的临时数据库方式，覆盖字幕四类问题的定位字段、空字幕、语音缺失与「修好后重新检查」、成片校验与导出记录联动、交付包在有阻断问题时被拒绝，然后用 FFmpeg 生成真实 MP4 走完校验与真实 ZIP 打包（校验条目、内容与交付说明），最后覆盖导出预设的增删查与重名/非法输入拒绝。缺少 FFmpeg 时媒体段会跳过并打印 SKIP。

2026-10-18 验收记录：V1.3 自动化测试 28/28 通过，渲染检查通过；集成验收通过，包含真实 MP4 的成片校验与真实 ZIP 交付包内容核对；Schema、Styles、Video、Web、Worker 五个工作区的 TypeScript 检查通过；共享 Schema 测试 30/30、V1.2 的 47 项单元测试与集成测试作为回归一并通过。

2026-10-18 缺陷修复：人工验收 SUB-10 发现关闭字幕显示后质检报告的字幕条数为 0。`checkSubtitles` 原在字幕关闭时整体短路，现在仍按 `resolveCaptionCues` 统计实际条目，只在关闭状态跳过逐条问题检查，因此报告会显示「字幕 N 条（当前已关闭显示）」。已补单元与接口两级回归（关闭字幕时条数与开启时一致且 `issues` 为空）。

## V1.2：可控性与任务恢复

故事板上方新增「任务中心」，集中展示长文生成、语音生成与渲染的进度、失败原因和可用重试方式，长文任务列出已完成与待处理章节。恢复接口复用既有重试路由，重试不会重复入队；失败渲染的重新渲染与项目页的导出按钮走同一套导出前检查，有错误时先返回问题清单，确认风险后才入队，并且按当前分镜重渲染而不是复用失败时的旧快照。

字幕与节奏页提供时间轴精修：可直接编辑每条字幕文本与起止时间并立即预览；旁白音频、语速或停顿变化后手动时间轴失效并回到自动切分。SRT、VTT、ASS 导出与画面字幕共用同一份时间轴，片头、片尾与场景转场也计入偏移。

抽取复核页按页显示 OCR 状态与识别质量，可只重跑选定页面；表格、列表与页序有独立复核视图，分镜场景卡片显示来源页并可打开该页只读正文回查。

导出前检查会列出缺失图片、无音频场景、字幕溢出和时长不足，并可跳转到对应场景；面板显示预计时长、分辨率与导出档位，存在错误时需勾选确认才会入队。素材库新增占用统计与未引用素材清单（删除前再次校验引用，只清理项目 assets 目录），快照支持逐文件校验。项目列表支持按名称/正文搜索、按状态筛选并按更新时间、创建时间或名称排序。

### V1.2 验证命令

~~~powershell
pnpm typecheck
pnpm test
pnpm test:v12
pnpm test:v12:integration
~~~

`pnpm test:v12:integration` 使用与 V1.1 相同的临时数据库方式，额外覆盖手动字幕落库与三种格式导出一致性、来源页与单页重跑、任务聚合与重试去重、导出前检查与 `allowIssues` 确认（含任务中心重新渲染的同一套拦截与当前分镜重渲染）、未引用素材清理与引用拒绝、快照校验以及项目列表搜索/筛选/排序。`pnpm test:v12` 里的 `structure.test.ts` 校验表格/列表/页序的检查规则（列数不一致、编号跳号、重复页码、缺页、乱序），`structure-render.tsx` 再按三种视图各渲染一次，确认复核结果确实出现在界面上。`extraction.test.ts` 覆盖场景来源页定位（含页码已不存在与无分页标记的来源），`source-peek-render.tsx` 确认来源页面板打开在场景对应的页码上。

2026-10-17 验收记录：V1.2 自动化测试 47/47 通过，集成验收通过，表格/列表/页序复核视图及场景来源页面板的渲染检查通过；Schema、Video、Styles、Web、Worker 五个工作区的 TypeScript 检查通过。回归覆盖旧版 PDF 逐页状态补齐、选定页重跑后保留其它页面，以及任务中心渲染重试必须先通过导出前检查或明确确认风险。

## V1.1：成片质量与制作效率

故事板上方新增“分镜精修 / 字幕与节奏 / 素材库 / 备份与恢复”。支持模板、复制场景、批量时长与风格、自动排版、字幕预设和 SRT/VTT/ASS 导出、场景语速与停顿、片段试听，以及图片裁切/缩放/焦点。Commons 图片需先确认许可与署名。

编辑停止约 1.2 秒后自动保存；保存失败或版本冲突会显示在页首，未保存时离开页面会提示。导出和语音生成前会保存当前分镜。音频按场景缓存，更新语音只重生成受影响的场景。

导出页支持 540p 草稿、阶段进度、取消渲染与历史下载。新成片使用独立文件；旧版本已被覆盖的 final.mp4 无法恢复，这类记录标记为“历史记录（视频不可用）”、不提供下载，并说明原因及重新导出入口。准备资源期间取消会在该阶段结束后停止，画面渲染和 FFmpeg 编码使用取消信号中止。

项目包使用 .m2v 格式，包含项目源文件、声音参考、图片、旁白及所有仍存在的独立历史导出视频，不包含模型权重。恢复会保留独立视频和对应导出记录；V1.0 被后续导出覆盖、已经不存在的视频无法从备份恢复，其记录会保留为不可下载的历史状态。首页“恢复项目包”会新建项目，保留原项目。自动快照在保存后创建，每五分钟最多一次，保留最近十份未锁定快照；锁定快照长期保留。备份会占用与项目媒体相应的磁盘空间。

浏览器验收已确认：新导出的草稿与旧版仍存在的最新成片可分别下载，下载文件与项目包中的独立文件校验值一致；从项目包恢复后，草稿仍可下载且内容校验值不变。被覆盖的旧版记录在刷新后仍明确标记为不可用，且不显示下载按钮。旧版已丢失的视频不在可恢复范围内。

首页“环境自检”检查 Python、Ollama 模型、FFmpeg/ffprobe、TTS 模型、TorchCodec、OCR 和 Worker。OCR 需自行安装 Tesseract 与中文简体/英文语言包；设置 TESSDATA_PREFIX 指向含 chi_sim.traineddata 和 eng.traineddata 的目录后重启 Python 服务。自检不会自动下载或安装。

### 升级现有数据库

先停止旧版 Web/Worker，再执行：

~~~powershell
pnpm db:generate
pnpm db:migrate:v11
~~~

迁移脚本在 data/database-backups 下保存升级前 SQLite 副本，再为旧表增量添加字段；可重复执行。start.ps1 会检查并执行该迁移。新安装仍先使用 pnpm db:push 初始化。

### V1.1 验证命令

~~~powershell
pnpm typecheck
pnpm test
pnpm test:v11
pnpm test:v11:integration
pnpm test:v11:render
cd services/python
.venv/Scripts/python.exe -m unittest discover -s tests -v
~~~

隔离集成测试使用 Node.js 22.13+ 的 node:sqlite 创建临时数据库，测试备份恢复、快照轮转、保存冲突、取消状态及导入预览；不修改真实项目。渲染冒烟测试位于 apps/worker/test/render-v11.ts，需要本机 Chromium/Edge 与 FFmpeg，可通过 REMOTION_BROWSER_EXECUTABLE 指定浏览器。

竖屏字幕预览受视口高度限制，整幅 1080 × 1920 画面只能缩到约 0.37 倍显示，密集正文在屏幕上仅约 8px。预览工具栏的「1:1 原始尺寸」按钮会按画布原始像素显示并可滚动，字号与成片一致，便于判断阅读效果。






