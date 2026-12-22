# 单文件成品验收

`index.html`、`dist/index.html`、`dist/surveillance_analysis.html` 为同次构建的同一份加密单文件。当前字节数及整文件 SHA-256、SHA-512 见发布清单。登记时在临时目录从锁文件离线安装依赖并独立重建，逐项核对启动模板与全部加密资源，本次成品共 24 段。已有的 Ubuntu 24.04.5、Core i7-14650HX 性能测量按对应成品摘要保存在基线中。[当前发布清单](../deploy/pages/manifest.json) · [工作台性能基线](validation/workbench.json) · [受保护版本基线](validation/protection.json) · [早期 gzip 基线](validation/measurements.json)

实录只在本地使用。公开基线保留媒体格式、量级、性能指标、事件总数和结果一致性，不保留原片精确大小、起止时间戳、逐条事件明细或事件摘要。合成夹具保留精确输入和预期区间，便于重现。

## 公开版与本地版的解封装验证

- 公开版使用 FFmpeg 9.1 解封装。独立构建从安装清单中移除六个 `@libmedia` 包，实际输出包含 0 个 libmedia 模块。本地 `npm run build:local-libmedia` 包含 231 个此类模块。断网打开帮助并导出许可，只有本地可选版带有相应包的版本和许可文本。下文含 libmedia 的性能数据来自原有版本。
- [浏览器回归](../analyzer/test/browser/playback_compat.py) 使用合成 H.264 片段。Chromium 和 Firefox 的 FFmpeg WASM 软解均可读取 MP4、MOV、TS、缺少节目流映射表的 MPEG-PS，并跳至 4.1 秒。另用带映射表的合成 PS 测试末帧，定位至 7.9 秒。Chromium 中还验证了公开版 `FFmpeg / WebCodecs` 和本地版 `libmedia / WebCodecs` 路径。这里记录解码接口，未测量物理硬件占用。
- 原配置无法识别两份缺少节目流映射表的 PS 样片。启用 H.264 探测后两份都能识别、播放和跳转。干净编译与旧配置缓存重新编译得到相同的 `codec.mjs` 和 `codec.wasm`。配置仍为 LGPL 2.1 或后续版本，未启用 GPL 或 nonfree。详见[构建记录](../third_party/ffmpeg/build.json)。

## 推荐模型下载、许可与回退

本地核对 60 份 ONNX 的上游固定修订、长度和摘要。真实浏览器通过模型页取得 NanoDet FP32、YOLOX-S FP32、YOLO11n FP32 和 YOLOv10n INT8，切换后断网另存，验证 4 份 ONNX 和 2 份本项目 TFLite 转换件的 SHA-256。其余 8 份 TFLite 仅保留本地文件配对。远端元数据核验不代表全部文件均已做联网推理测试。

- [受控下载测试](../analyzer/test/browser/model_downloads.py) 覆盖配对成功、缺失、内容损坏、ONNX 摘要不符及取消。失败的配对不会替换本地文件，ONNX 校验失败不得启用。
- [目录与存储测试](../analyzer/test/browser/workbench_storage.py) 以受控响应验证分段、保存、刷新恢复与权限失效。[导入测试](../analyzer/test/browser/import_sources.py) 覆盖离线导入、失效副本与重新选择。
- [来源规则](../testing/model-download.test.ts) 验证固定修订和精度关系，[Git 规则](../testing/git_rules.py) 检查未登记、超限、内容不符及不应入库的权重。构建只内置 NanoDet INT8。

## HTML 事件报告与回放

[离线浏览器测试](../analyzer/test/browser/event_reports.py) 使用 Chromium 159 和 Firefox 159 双向导出、预览、导入并再次导出。除导出时间外，完整字段和缩略图字节均一致。未发出外部请求。20 条同批事件按区域筛选为 18 条，在第二页导出筛选得到 18 条，导出全部仍为 20 条。筛选无匹配时只禁用筛选导出。清空、分析中和零检出时两个入口均禁用。连续触发两次只下载一份，导出时清空未出现迟到下载或残留文件 Worker。

在 320、390、1024 和 1440 像素宽度下检查「清空事件」和「导出事件」的顺序与同排显示。三条同刻事件验证了无区域、未选中、已停用及选中且已启用四种状态，覆盖暂停、播放、事件跳转及手动关闭识别框。单独打开报告检查图片放大、键盘关闭、英文界面、异常文件名转义和禁用脚本提示。旧 JSON、CSV 导入及视频动态匹配通过。

### 同批事件的大小和耗时

Chromium 在本机断网运行。实录使用本地 1080p、10 fps、约 91 秒 MPEG-PS 片段，标准模式单个居中区域，逐帧分析。旧 JSON 按原字段和重复附图方式还原，CSV 使用原编码器重算。HTML 为实际下载字节数，包含预览程序和全部原始缩略图。原生 Gzip 耗时是在同一份去重后数据上预热一次、再测五次的中位数。下载耗时从触发点击到浏览器开始下载，预览耗时从导航到表格及第一张缩略图就绪，两者均为单次观察。

| 样本 | 事件 / 不同缩略图 | 旧 JSON（字节） | 旧 CSV（字节） | HTML（字节） | Gzip（ms） | 下载（ms） | 预览（ms） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 8 秒测试录像，确认时长 0 秒 | 7 / 6 | 76,934 | 7,974 | 58,627 | 1.3 | 59.69 | 52.90 |
| 实录，确认时长 0.5 秒 | 11 / 9 | 307,498 | 30,586 | 226,389 | 3.0 | 74.58 | 43.84 |
| 实录，确认时长 0 秒 | 40 / 23 | 1,101,215 | 70,126 | 595,744 | 9.8 | 88.66 | 68.49 |

两组实录的 HTML 分别比旧 JSON 小 26.38% 和 45.90%。旧 CSV 不含缩略图，HTML 分别是其 7.40 和 8.50 倍。实录导出前、下载开始后、另开预览页后三次采样的浏览器进程 RSS 合计分别为 1533 / 1538 / 1701 MiB 和 1526 / 1530 / 1704 MiB。采样包含浏览器及工作台内存，共享页可能重复统计，不能据此推断单次压缩的内存峰值。

## 分析模式、任务进度和手动停止

类型检查和 97 项单元测试通过。使用独立 HTML 离线验证，测试入口为 [任务生命周期](../analyzer/test/browser/task_lifecycle.py)、[任务面板](../analyzer/test/browser/task_panel.py) 和 [实录取消](../analyzer/test/browser/cancellation.py)。

| 输入与操作 | 观测结果 |
| --- | --- |
| 旧版 CPU 优先配置，筛选倍率 1.3 | 启动时迁移到混合运行，重新打开仍为混合运行，倍率保持 1.3。中文及英文下拉框都只列出混合运行、仅 GPU、仅 CPU。 |
| 8 秒普通运动夹具，记录每次进度文字和读屏值 | 数值一致，汇总时最高 99.9%，收到终态后才显示 100%。Chromium 与 Firefox 均通过折叠、展开、取消、部分失败及加载失败验证。 |
| 检测到 35% 时停止，分别模拟延迟 14 秒和丢失停止回执 | 两次等待期间均保持 35%。前者正常结束，后者在连续 15 秒无进展后显示文件和超时故障。两次均以取消状态显示 100%，保留 2 条可回放事件，JSON 与 CSV 数量一致，重新运行正常。 |
| 普通与抖动区域混合，内存上限 200 MiB | 普通区域报告预算不足，抖动区域保留 1 条事件及其实际覆盖区间。 |
| 本地 1080p MPEG-PS/H.264 实录 | 中途停止后只剩播放 Worker，未出现迟到写入。另测全部 33 档倍速，按 600 秒间隔与短片和损坏文件混批，汇总 5 条事件和 1 个文件错误，终态显示部分文件未完成及 100%。 |

显卡失效和重试使用 SwiftShader 与模拟适配器验证。本组结果不用于比较物理显卡性能。

## 自动占比、加权检测与设置响应

本轮抖动检测版本为 `q31-lk-weighted-peaks-4`，类型检查和 94 项单元测试通过。自动阈值按框选时的特征像素占比计算，最低 1%。导入旧报告时保留其中的阈值，恢复自动模式的区域草稿时按特征统计重新计算。

| 输入与操作 | 观测结果 |
| --- | --- |
| 同一段 1080p 实录首帧，同一居中区域 | 特征占比显示为 2.9%，自动阈值从原来的 1.5% 变为 2.9%。手动输入 2.7% 后清空，恢复为 2.9%。 |
| 100 个像素，10 个特征，非特征权重 0.5 | 自动值 10.0%。3 个特征和 4 个非特征变化只达到 5.0%，不通过。8 个特征和 4 个非特征变化恰好达标，手动调到 10.1% 不通过。另测了权重 0、1、自动下限、非整十分比、旧快照恢复。 |
| 五种尺寸的确定性输入，CPU/WASM 与 SwiftShader WebGPU | 178 帧、16,911,278 个整数一致，包含特征响应、加权掩码、行列计数与状态，内核事件一致。常亮度异色纹理录像 60 帧，两个后端各检出 1 条抖动，手动 100% 的对照框无报警。 |
| 本地 1080p MPEG-PS/H.264 实录，约 96 × 96 像素小框，间隔 300 秒 | 112 个采样点。仅 CPU 和 GPU 优先均实际使用 CPU，各输出 1 条事件。常规混批另测了全部 33 档倍速、取消、损坏文件隔离及 JSON/CSV 导出。 |
| 实录节选与普通运动夹具共约 99 秒 | CPU 配额 1、2、4 时均输出 14 条事件，逐条比较归属、起止时间、类别、时刻与置信度后摘要一致。模拟 100、50、49.99 吞吐时保留前两者，6 个通道分为 4 和 2。 |
| 独立 HTML 高级配置，Chromium 159，1440 × 900 和 390 × 660 | 设置打开与键盘取消各测 10 次，反馈 P95 分别为 32.2 ms 和 25.1 ms。验证了单次提交、窄屏错误定位、下拉框退出期间 Esc、播放与分析并行时反复编辑、旧倍率迁移和三级存储恢复。 |
| 模拟适配器无回执、GPU 队列无回执和设备丢失 | 关闭设置释放测速设备，超时后可以重新检测。灰度诊断夹具中 17 帧有 3 帧差异，GPU 继续检测。设备丢失用例提供已测吞吐夹具触发 GPU 路径，受影响录像在 CPU 上重算。 |

本轮没有可用物理 GPU。上表的软件 WebGPU 对照用于验证计算结果和错误处理，物理多卡吞吐及驱动差异仍需实机复核。未稳定复现整页无响应，已覆盖能复现的探测悬挂、重复提交缓存、键盘和表单反馈问题。

相关入口为 [设置与小框离线回归](../analyzer/test/browser/weighted_settings.py)、[内核对照](../analyzer/test/browser/jitter_parity.py)、[灰度与设备故障](../analyzer/test/browser/jitter_gray_diagnostics.py) 和 [并发一致性](../analyzer/test/browser/shards.py)。

## 历史五种分析模式与前台响应

以下记录保留原始验收版本和模式名称。新任务可选混合运行、仅 GPU 和仅 CPU。

性能验收通过独立 HTML 的用户入口运行。常规运动使用相同的采样时刻、解码颜色、区域、确认时长和内置模型，逐一核对五种模式的事件来源与区间。抖动分别使用原始整片的稀疏采样和原码连续 180 帧，记录冷启动以及预热后的五对交替测量。点击和按键计时截止于可见反馈，播放速度按同一显示器、同一录像及同一倍率下实际显示的新 PTS 计数。[输入、阶段与复现命令](features/analysis-performance.md) · [成品验收数据](validation/analysis-performance.json)

此前的性能基线版本通过 TypeScript 类型检查、87 项单元测试和 15 组专项验收。Chromium 149 与 Firefox 159 在空目录中分别断网打开三个独立 HTML，每次均完成检测、导出 3 个事件，额外文件或 HTTP 请求和页面异常均为 0。两种浏览器也完成了 MP4、MOV、TS 及原始实录的软解定位。显卡候选重试、取消、逐帧灰度诊断、发布中断恢复和本地 Pages 复用均通过回归。

## GitHub Pages 与 GitLab Pages

当前[登记首页](../deploy/pages/manifest.json)为 22,582,230 字节。Node.js 22.23.1 和 Python 3.12 在临时 Git 仓库及独立克隆中验证了两平台共用的发布流程。重新登记时，独立构建的启动模板和全部 24 段解密资源与原首页一致，保留原始 HTML。根首页、两个 dist 副本和本机 Pages 首页逐字节相同。本组记录只覆盖本地验收，远端发布状态以各平台的部署记录为准。[部署说明](BUILD.md#github-pages-与-gitlab-pages)

| 本机验收场景 | 实际结果 |
| --- | --- |
| 干净检出与 LiteRT | 修复前，检出根目录无 `node_modules` 时，临时构建成功，随后校验在根目录读取 `litert_wasm_internal.wasm` 报 `ENOENT`。同一用例修复后通过，校验使用临时构建资源，根目录仍无依赖安装。另验证了原工程的私有录像文件名和时间戳检查仍然生效。 |
| 归档与离线重建 | 未安装项目依赖、无归档且代理不可用时可直接复用。缺少一个 LiteRT 辅助包时，离线检查拒绝，联网补回该包并校验全部 354 个归档。空 npm 缓存离线安装 310 个包。缺首页、缺清单、首页损坏和设置密码均能重建。 |
| 变更与异常恢复 | 仅修改部署文档及流水线可复用，修改离线帮助或运行时触发重建。模拟归档损坏且无法联网，上一份站点首页逐字节保留。发布目录含额外文件时拒绝发布。 |
| 根路径与项目子路径 | Chromium 159 分别打开复用版、干净重建版和设密版的 `/`、`/surveillance_analysis/`。六次 HTTP 下载均与本次待发布文件字节相同。载入后断网，导入 8 秒合成录像、添加 ROI、完成检测，每次均导出包含 3 个事件的 HTML 报告，额外 HTTP 请求与页面异常均为 0。设密版验证了密码错误提示与正确密码解锁。 |
| 本机实录 | 通过根路径打开首页后断网，导入约 1 GB 的 1080p MPEG-PS 实录，首帧和索引就绪，跳转至 60 秒时显示帧为 59.967 秒。额外 HTTP 请求与页面异常均为 0。 |
| 工作流与分支 | GitHub 工作流通过 actionlint 1.7.12。两份 YAML 和 7 段 Shell 语法检查通过。核对了默认分支推送自动发布和手动运行条件。用本地 Git 引用模拟 GitHub 查询并实测 GitLab 分支检查，两者均仅放行默认分支最新提交，拦截过期提交和非默认分支。 |

备齐依赖归档后，运行 `node --test testing/pages_checkout.mjs` 验证无首页、无根目录依赖的生产重建。运行 `npm run pages:prepare` 后，用 `python3 analyzer/test/browser/pages.py out/pages/index.html` 核对两个路径。设密版附加 `--password-stdin`，从标准输入读取测试口令。[干净检出回归](../testing/pages_checkout.mjs) · [浏览器验收](../analyzer/test/browser/pages.py) · [成品与归档回归](../testing/pages.test.ts)

早期版本的验收记录包括从空目录下载 351 个归档、离线安装 307 个包、比对 18 段解密资源和每次导出 2 个事件。当前版本的依赖、资源与事件数量见上表。

## 目录、拼接、条件检测与配置

| 测试入口 | 实际结果 |
| --- | --- |
| 录像多选与混合拖放 | Chromium 的独立 HTML 从同一次系统文件拖放收到一个文件和两个文件夹。四份可读录像完成索引，一份损坏录像单独报错，无关文档跳过。中文、空格、百分号、井号及嵌套同名文件的相对路径均保留。约 1 GB 的 MPEG-PS 实录直接拖入后显示首帧并完成索引。Firefox 验证了目录选择、多文件拖入和 390 像素宽度下的操作。 |
| 推荐模型本地启用 | 单选和多选 ONNX、只读子目录及授权目录均能匹配推荐清单。改名副本按摘要识别，等长但内容不同的副本显示校验提示。文件移除、校验后内容改变、清除目录与撤销权限均有回归覆盖。独立页面中的匹配、启用、切换及另存未产生外联请求。[导入与推荐卡片回归](../analyzer/test/browser/import_sources.py) · [目录与权限回归](../analyzer/test/browser/workbench_storage.py) |
| 推荐模型与 Git | 十个本地模型共 605,629,251 字节，全部通过 SHA-256。七份可入库，三个超过 90,000,000 字节的权重保留在本地。临时 Git 仓验证了恰好等于门槛、超过 1 字节、两个各自不足门槛的分片，以及强制暂存大文件时的检查。模拟全局忽略 HTML 后，根首页仍可暂存，两个 dist 产物命中工程级忽略规则。 |
| 自适应模型目录 | 1440 × 1080 窗口显示一页十项，950 × 770 分为 8 项和 2 项，390 × 660 分五页、每页两项。三种尺寸均可访问全部十个不同模型。 |
| 文件夹与拼接 | 递归读取混合文件夹，识别改后缀的录像并单独报告损坏文件。跨午夜的同摄像头录像经过空档跳过、重叠裁剪后形成 20 秒播放轴。跨片逐帧、关键帧、相对时刻和录制时刻跳转通过；点击被覆盖原片中的事件命中其原始文件与 PTS。拖入目录也走相同的索引入口。 |
| ROI 类型与颜色 | 8 秒红蓝运动录像使用确定性检测框和五个 ROI。组合条件匹配、仅匹配颜色和纯运动的区域共生成 6 个事件，类型或颜色不符的区域均无事件。JSON 和 CSV 的事件标识及区域条件一致，检测开始后改动的颜色仅在下一次运行生效。单元用例另验证运动仅在框外和取消时识别尚未完成的情况。 |
| 模型目录存放 | 验证未选目录时在内存启用、事后直接另存、已选目录时下载并加载、二次使用零重复下载、重开后校验恢复，以及权限失效后的内置回退。在本地重放模型下载时，97,740,954 字节的 YOLOv10l 通过 12 次范围请求写入目录，实际文件 SHA-256 与登记值一致。写入以真实文件系统句柄验明摘要；自动化用独立测试目录代替操作系统的选择框。 |
| 设置初始化 | 验证系统明暗跟随和旧主题迁移，IndexedDB、标签页缓存、页面内存三种模式分别报告正确的持久性。跨标签修改不同字段可合并；初始化后回放旧版标签页快照不会恢复已清空设置。初始化清空录像、ROI、任务、事件与目录记录，磁盘中的权重仍可读取。 |

三个发布路径分别单独复制到空目录，在 Chromium 和 Firefox 运行后再验证解码、侦测与 JSON 导出。开发和预览服务器各六个地址返回相同原始字节。审计可识别副本缺失、内容改变及目录额外产物；模拟发布写入中断后，原件字节得到恢复。[功能浏览器回归](../analyzer/test/browser/workbench_features.py) · [设置与目录回归](../analyzer/test/browser/workbench_storage.py) · [Git 规则](../testing/git_rules.py) · [发布副本](../testing/release_copies.py)

## 密码与启动完整性

- 在 Chromium 和 Firefox 实际执行设密、错误密码重试、跨浏览器打开、改密、移除密码和另存。旧密码无法打开改密后的副本，原件仍可用旧密码打开。另存文件在新会话中没有当前视频、事件和已选外部模型。覆盖用真实文件写入流测试了版本不符、选择器取消、保存期间取消和写入中断，各次均核对原件字节摘要。飞书和金山预览中的另存副本也能作为原始 HTML 在另一浏览器打开。[密码与文件验收](../analyzer/test/browser/protection.py)
- 对 `full`、`feishu`、`kdocs` 的七种非空组合，在两个浏览器逐一重放每种宿主结构，得到 42 个预期放行或拒绝结果。14 种文档、脚本、CSP、摘要槽、密文和宿主结构的改动均在解锁前拦截。另有两例重新计算公共外层摘要后保留错误的 AES-GCM 标签，分别验证了首页与按需模型在对应阶段拒绝加载。校验前展开帮助及禁用脚本时的静态帮助均通过。本次飞书和金山测试采用本地宿主结构回放。[完整性矩阵](../analyzer/test/browser/protection_matrix.py)
- 本地开发与预览服务器的 `/`、`/index.html`、`/surveillance_analysis.html` 返回发布 HTML 原始字节。构建用无回显终端和标准输入分别验证，正式校验文件可由标准摘要工具读取。[发布和核对说明](PROTECTION.md)

## 成品压缩对照

下表为上一受保护版本选定压缩方式时的基线。三种构建均设启动密码，按轮次交错启动全新的 Chromium 进程，各运行 7 次。表内时间为中位数，每轮原始值和 P95 见测量记录。首帧使用 8 秒本地夹具，从选择文件开始计时。首次推理时间从点击检测开始，到真实模型完成首次试算并报告就绪为止。密码输入的人为停顿排除在测量之外。

| 压缩 | 完整 HTML（MB） | 导航到密码框 | 提交密码到可操作 | 选择录像到首帧 | 开始检测到首次推理 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 全 gzip | 27.29 | 479.4 ms | 397.3 ms | 152.3 ms | 618.4 ms |
| 混合，正式默认 | 17.92 | 424.5 ms | 397.3 ms | 158.9 ms | 822.5 ms |
| 全 XZ | 17.11 | 409.7 ms | 827.5 ms | 288.3 ms | 865.8 ms |

混合方案比同等保护的全 gzip 少 9.37 MB。全 XZ 进一步减少约 0.81 MB，提交密码到工作台可操作的中位时间增加约 430 ms。[压缩基准入口](../analyzer/test/browser/protection_performance.py)

## 首次断网打开与真实录像

分别将唯一的 HTML 复制到空目录，在全新的 Chromium 159.0.8154.6 与 Firefox 159.0 浏览器会话中先断网，再通过 `file://` 打开。两种浏览器都能读出首帧，完成 ROI 侦测并导出两条夹具事件。监听页面请求，外部 HTTP 请求、同目录其他文件请求和页面异常均为 **0**。[双浏览器验收脚本](../analyzer/test/browser/portable.py)

使用约 1 GB、时长超过 9 小时的 MPEG-PS 实录。视频为 H.264 Main Annex-B、1920 × 1080、10 fps，时基 1/90,000。视频起始 PTS 非零，G.711 μ-law 音轨晚约 3 小时开始。工作台以视频首帧为相对零点，并提示该音轨静音。两种浏览器均强制使用内嵌 FFmpeg WASM，验证了实录首帧和末帧，以及标准 MP4、MOV、TS 的 4.1 秒帧。[跨容器回归](../analyzer/test/browser/playback_compat.py)

| Chromium 159 上的实录测试 | 实测 |
| --- | --- |
| `libmedia / WebCodecs` 首帧、全片索引完成 | 340.0 ms、2,632.4 ms，自选择文件起算 |
| 精确跳转至中段、末尾、开头及离散目标，共 23 次 | 中位 97.9 ms，P95 为 161.3 ms，判定以新显示帧的 PTS 为准 |
| 0.5× 和 1× 至 32× 每一整数档 | 33 档均持续出帧。32× 档的播放时钟推进 31.88×，画面 PTS 推进 32.37×，观测出帧 59.1 次/秒，最大间隔 29.4 ms，解码队列峰值 8 |
| 全片批量分析，另加 8 秒夹具与一份损坏输入 | 805.17 秒，约 41.37 倍实时速度。实录 404 个事件，短片 2 个，损坏输入单独报错，两个有效输入均完成。JSON 和 CSV 的事件行数一致 |
| 浏览器进程组 RSS 汇总，约每秒取样 | 开始前 1,682.4 MiB，观测峰值 2,184.2 MiB，结束后 1,744.2 MiB。批量分析结束后只剩播放 Worker |

整片分析采用内置 NanoDet-Plus 416 INT8、4 个并发分片、线程与内存上限 0、一个中心 ROI。其归一化矩形为 `(0.32, 0.32, 0.36, 0.36)`，采样间隔 0.5 秒、最小确认时长 1 秒、灵敏度 55、识别置信度 0.35。本轮全片使用 CPU 运动检测及 WASM 推理。外部请求和页面异常均为 0。最终分发文件另按 30 秒采样覆盖整段实录，并在运行前后核对同一整文件 SHA-512。该配置的整批用时 46.32 秒。报告中的事件数是应用的检测输出，实录没有逐帧人工真值。[实录验收脚本](../analyzer/test/browser/recording.py)

## 物理 GPU 与十个模型

在 NVIDIA GeForce RTX 5060 Laptop GPU、Chromium 159.0.8154.6 的 Linux Vulkan 配置上，适配器实际执行了计算着色器，浏览器报告 `nvidia / blackwell`、`software=false`。以本地人物图生成 3 秒运动片段，逐一启动真实模型并在断网状态推理。在仅 CPU 及物理 GPU 自动模式中，十个推荐模型均从已准备的工程目录加载，全部检出 `person`。两轮测试的模型 HTTP 请求均为零。[十模型测试](../analyzer/test/browser/catalog.py) · [硬件与数值对照](../analyzer/test/browser/hardware.py)

| 模型 | 权重字节 | 单个文件可由 Git 收录 | 物理 GPU 环境的实测识别后端 |
| --- | ---: | --- | --- |
| NanoDet-Plus 416 INT8，HTML 内置 | 1,031,424 | 是 | WebGPU |
| NanoDet-Plus 416 | 3,800,954 | 是 | WebGPU |
| YOLOv10n | 9,386,116 | 是 | WebGPU |
| YOLOv10s | 29,187,904 | 是 | WebGPU |
| YOLOX-S | 35,858,002 | 是 | WebGPU |
| YOLOv10m | 61,659,339 | 是 | WebGPU |
| YOLOv10b | 76,490,731 | 是 | WebGPU |
| YOLOv10l | 97,740,954 | 否 | WebGPU |
| YOLOv10x | 118,168,162 | 否 | WebGPU |
| RT-DETRv2 R50vd | 172,305,665 | 否 | CPU / WASM 自动回退，运动检测仍使用 WebGPU |

在同一实录节选上，整帧 ROI、最小确认时长 0、灵敏度 100 的配置检出了相同的 10 个事件区间和同一组类别。GPU 用时 23.977 秒，CPU 用时 20.156 秒。3 秒人物片中两者均检出 0.5～2.5 秒的运动。适配器、模型算子和每次传输的像素量都会影响耗时。

三档灵敏度的 CPU 与 GPU 运动掩码逐像素相同。内置 INT8 模型在数值夹具上的全部输出张量完全相同，4 对检测框的交并比均为 1。普通 NanoDet 的 3 对命中框交并比至少为 0.9999995。YOLOv10n 阈值后的匹配框交并比为 0.99999994、置信度差为 0，原始候选张量存在行差异。测试还主动释放了实际 GPU 设备，验证同一采样回退 CPU。[数值结果](validation/workbench.json)

## 资源上限、取消与结果联动

下表记录旧版线程与并发选项的历史基线。当前版本按共享 CPU 配额调度。该次基线将请求并发设为 6，全新设置的默认并发为 4。“批量线程”包含分片与推理工作线程。带预算的任务在新分配前检查 WASM 堆、帧、模型、显存缓冲和事件证据，浏览器自身和驱动分配的内存可另用进程指标观测。

| 线程上限 | 内存预算 | 实测并发分片峰值 | 实测批量线程峰值 | 结果 |
| ---: | ---: | ---: | ---: | --- |
| 0 | 0 | 6 | 7 | 6 个分片共享 1 个推理 Worker |
| 1 | 384 MiB | 1 | 1 | 解码、运动检测和推理在同一线程执行 |
| 2 | 512 MiB | 1 | 2 | 一个分片与一个推理 Worker |
| 0 | 384 MiB | 2 | 3 | 内存预算自动降低并发，事件与无上限测试一致 |
| 1 | 1 MiB | 0 | 0 | 派发前提示预算不足，播放器仍可用 |

- 跨源隔离测试还验证了 3 线程 WASM 推理。直接双击 HTML 时，各独立 Worker 可以并行，具体可用的共享内存能力由浏览器决定。[资源与降级测试](../analyzer/test/browser/resources.py)
- 实录进度超过 0 后编辑草稿并取消。在一次实测中，界面 83 ms 进入取消终态，浏览器调试接口在 601 ms 时观察到 5 个任务 Worker 全部退出，仅保留播放 Worker。终态后的消息未改变结果，新任务使用新快照。[取消与快照](../analyzer/test/browser/cancellation.py)
- 切换模型触发取消的测试保留了 1 个达到阈值、尚在持续的事件，并带有截断标记，同时导出 4 段实际覆盖区间与原模型摘要。单元测试覆盖阈值等号、不足阈值、识别待完成和跨分片空洞。单独保存权重期间，在途检测继续运行。[资源与部分结果](../analyzer/test/browser/resources.py)
- 同一组实录节选和测试短片共约 99 秒，按 1、2、4 个并发分片分别处理，用时 13.902、12.064、12.196 秒。三组输出的 7 个事件起止、类别与对应结果摘要均一致。筛选导出后点击事件，页面能切换到对应文件和时刻；连续快速拖动后显示最后目标。[分片和回放联动](../analyzer/test/browser/shards.py)

## 界面、模型保存与发布检查

- Chromium 和 Firefox 断网打开独立 HTML，首次进入“区域与参数”可见 4 个常用类型和 12 种颜色，无区域时均不可勾选。新增、切换、刷新恢复历史区域（含旧版无选中记录缓存迁移）及删后仍有剩余区域时，均保持有效选中且复选框直接回显并可勾选；删空或清空区域后恢复禁用态。具体类别经搜索、收起和刷新后可恢复。更换模型后可取消原先勾选、当前模型不支持的类型。[区域筛选回归](../analyzer/test/browser/workbench_features.py)
- 通过五个 ROI 的鼠标创建上限、拖动、缩放及全屏坐标回归。既有图表独立基准用 5 轨时间轴展示 50,000 个合成事件，在 28 次缩放中测得操作到绘制 P95 为 38.4 ms，并正确命中目标轨。悬停/长按验证了 999 和 1,000 ms 时仍隐藏、超过阈值后显示，以及短按、移动取消、键盘操作和帮助关闭后的焦点恢复。[界面流程](../analyzer/test/browser/workflows.py) · [时间轴基准](../analyzer/test/browser/chart.py) · [提示回归](../analyzer/test/browser/hints.py)
- 验证首次跟随系统、旧日间设置迁移和系统切换，主题改变后播放仍停在目标 PTS。目录保存用真实文件系统句柄验证写入内容与 SHA-256、一致性及同名文件保护，另存路径验证浏览器实际下载的字节。自动化以独立测试目录句柄接替系统原生目录选择框。[外观与存储回归](../analyzer/test/browser/appearance_storage.py)
- 本地文件、附带外置权重的 ONNX、未知长度流、摘要错误、跨域失败和取消后重试均已覆盖。超过 90 MB 的主文件与外置权重可另存；自定义模型文件合计恰好达到 1,000,000,000 字节时，在推理前拒绝。十个模型在目录中都可校验，只有最小模型进入 HTML。[模型目录与摘要](../components/analysis/detection/models/catalog.json)
- 类型检查与 22 项单元测试通过。拖放用例覆盖事件内捕获句柄、目录占位文件、逐项失败、多批枚举回退与取消。依赖基线已核对 351 个 npm 依赖登记及 17 项原生依赖与工具版本。发布扫描覆盖维护源码、文档、十份工程权重以及 HTML 实际解密、解压出的 18 份资源，包括 JS、WASM 与声明，对私有路径、录像标识与凭据规则的命中为 0。[拖放单元测试](../testing/import-files.test.ts) · [发布检查](../tools/check_release.py) · [第三方来源](../third_party/README.md)

### 检测结束后的任务面板

在 1440 × 900 视口中，Chromium 用 8 秒合成录像完成检测，向下拖动顶边后事件列表增加约 316 像素可视高度。Firefox 用 6 秒 1080p 本地实录片段复核，增加约 319 像素。两次均从独立 HTML 断网启动，并验证了正常完成、取消、部分文件失败和模拟分析线程启动失败后的收起与展开。[任务面板回归](../analyzer/test/browser/task_panel.py)

390 像素宽的 Chromium 触屏模拟覆盖上下拖动、短按、长按查看说明和手势取消。键盘回车与空格可切换状态，收起时仍可查看警示日志和开始下一轮检测。[警示日志回归](../analyzer/test/browser/runtime_logs.py)

## 复现

浏览器测试使用 Python Playwright 和本地测试夹具。新环境先安装 Python 包 `playwright==1.66.1`，设置 `PLAYWRIGHT_BROWSERS_PATH="$PWD/out/browsers"` 并执行 `python3 -m playwright install chromium firefox`。将这三个环境变量导出到测试进程，其中 `SURVEILLANCE_TEST_VIDEO` 指向用户选择的实录，`TEST_PERSON_IMAGE` 指向本地有行人的测试图像。`ffprobe` 与 `ffmpeg` 用于验收对照和制作测试输入。终端命令从工程根目录执行。

```sh
npm run typecheck
npm test
npm run models:prepare
npm run models:verify
python3 testing/git_rules.py
python3 testing/release_copies.py
npm run package
npm run audit:privacy
python3 analyzer/test/browser/protection.py
python3 analyzer/test/browser/protection_matrix.py
python3 analyzer/test/browser/protection_performance.py
python3 analyzer/test/browser/portable.py
python3 analyzer/test/browser/import_sources.py
python3 analyzer/test/browser/workbench_features.py
python3 analyzer/test/browser/workbench_features.py --browser firefox
python3 analyzer/test/browser/workbench_storage.py
python3 analyzer/test/browser/task_panel.py
python3 analyzer/test/browser/task_panel.py --browser firefox
python3 analyzer/test/browser/recording.py --recording "$SURVEILLANCE_TEST_VIDEO" --interval .5 --minimum 1 --cpu-limit 4
python3 analyzer/test/browser/playback_compat.py
python3 analyzer/test/browser/cancellation.py
python3 analyzer/test/browser/resources.py
python3 analyzer/test/browser/workflows.py
python3 analyzer/test/browser/appearance_storage.py
python3 analyzer/test/browser/hints.py
python3 analyzer/test/browser/shards.py
python3 analyzer/test/browser/chart.py
python3 analyzer/test/browser/catalog.py "$TEST_PERSON_IMAGE"
python3 analyzer/test/browser/hardware.py --catalog --image "$TEST_PERSON_IMAGE"
python3 analyzer/test/browser/hardware.py --image "$TEST_PERSON_IMAGE"
python3 analyzer/test/browser/hardware.py --clip out/verification/reference_excerpt.mp4
```

验收范围包括上述浏览器中的 H.264 录像，识别阳性测试检验了端到端链路与模型输出。其他操作系统、浏览器驱动、照明条件以及摄像机视角的性能和识别准确率需按实际输入测量。上版多文件发布的参数与默认模型不同，其历史数据单列于[静态版基线](validation/static-baseline.json)。

## LiteRT WebGPU 逐权重对照

在 NVIDIA RTX 5060 Laptop GPU、Chrome for Testing 159.0.8154.6 上，对 9 个系列、30 个型号的 60 份 ONNX 权重逐份转换并评估。各型号的适用精度和回退原因见[60 项模型兼容性表](validation/litert-models.md)。参照为 ORT Web 1.32.0 的 CPU/WASM 检测输出。以同一段 400 × 400 的本地人物运动夹具，在 0.6、1.6、2.3 秒取帧，采用 0.35 置信度阈值，核对原始类别、检测框数和每一对框的位置及分数。

| 验证结果 | 份数 | 网页行为 |
| --- | ---: | --- |
| WebGPU 整图推理和检测对照通过 | 10 | 提供相应 TFLite 配对时优先 LiteRT。覆盖 NanoDet-Plus 416 和 YOLOX-S 的 FP32，以及 YOLO11n/s/m 和 YOLO12n 的 FP32、FP16 |
| 已转换，WebGPU 图或执行条件未通过 | 42 | 使用对应 ONNX 的 ORT 路径，包括内置 NanoDet INT8 |
| 转换器未能生成可验证图 | 8 | RF-DETR 系列继续使用 ORT |

通过型号中，三帧最小匹配 IoU 为 0.996332，最大置信度绝对差为 0.000466。每个型号的首次推理、后续推理耗时和 GPU 队列实际提交数见[逐项记录](validation/litert.json)。这些数值来自本地受控夹具，端到端批量耗时另外从独立网页入口测量。

### LiteRT 工作台端到端路径

将独立 HTML 复制到空目录，断网从模型面板启用 NanoDet-Plus 416 FP32 配对。输入为 3 秒本地运动片段，使用整帧 ROI、原生帧间隔、灵敏度 100、最小确认时长 0 秒。耗时从点击开始算至页面显示分析完成，每行是一次整段观测。

| 配置 | 实际识别后端 | 整段耗时 | 批量线程峰值 |
| --- | --- | ---: | ---: |
| 自动，无用户资源上限 | WebGPU / LiteRT | 3.347 秒 | 5 |
| 强制 ORT，无用户资源上限 | WebGPU / ORT | 3.350 秒 | 5 |
| 自动，线程上限 1，预算 512 MiB | WebGPU / LiteRT | 2.349 秒 | 1 |
| 仅 CPU，线程上限 1，预算 384 MiB | CPU / WASM | 2.351 秒 | 1 |

四个配置均得到 0.125～2.625 秒和 2.875 秒两个事件，检出 `person` 和 `tie`。运行中勾选禁用后，当前快照继续记录 LiteRT，下一任务记录 ORT，刷新后禁用选项仍生效。软件适配器测试实际使用软件 WebGPU / ORT。上述数值只代表此片段和配置。

真实设备丢失测试对同一帧重算，前后匹配 3 个框，后续采样保持 CPU/WASM。目录写入与浏览器另存的两份模型均核对 SHA-256，授权目录刷新后恢复。另覆盖自定义配对、缺少 ONNX 和损坏 TFLite。相关检查通过正式页面及同一推理 Worker 执行。[网页选路](../analyzer/test/browser/litert_workflow.py) · [配对导入与恢复](../analyzer/test/browser/litert_model_io.py) · [数值与设备丢失](../analyzer/test/browser/litert-reference.ts)

## 小框抖动 CPU 与 WebGPU 验收

- 在 RTX 5060 Laptop GPU 和 CPU/WASM 上对五种尺寸的 178 帧相同输入逐值对照。共比较 10,472,018 个值，涵盖灰度、参考帧、遮挡掩码、21 项测量字段与事件状态，差异为 0。另验证设备销毁后拒绝读取旧队列。[逐帧验收入口](../analyzer/test/browser/jitter_parity.py)
- 单元用例验证确认时长等号、0 秒单帧、PTS 低字进位、光照渐变与外物掠过、遮挡后的真实碰撞、残余位移与双轴余振。长序列的峰谷计数与 SciPy 1.18.1 对照。重新计算时只替换发生回退的文件，旧检查点不能写入结果。[定点内核用例](../testing/jitter-kernel.test.ts) · [任务路由用例](../testing/jitter-routing.test.ts)
- 用正式 HTML 在空目录完成 Chromium 和 Firefox 首次断网打开与导出。验证了 1440 × 900 浅色和 390 × 660 夜间模式，窄屏使用 125% 根字号。可通过键盘启动抖动侦测及展开执行详情。窗口校验记录的外部请求、其他本地资源请求与页面异常均为 0。[副本验收入口](../analyzer/test/browser/portable.py)
- 碰撞和外物掠过夹具验证了两种 ROI 混合、逐区域确认时长、夜间车辆召回、导出和导入联动。结果记录实际执行域、解码来源、校验帧数、回读与显存分配。两端在测量内核中执行相同的确认与峰谷分类。[侦测与导入验收入口](../analyzer/test/browser/tracking_jitter_import.py)

### 灰度差异诊断

- 在 SwiftShader 上用正式离线页分析两个 ROI、17 帧的合成录像。第 0、3、16 帧出现灰度差异，其余 14 帧一致。WebGPU 提交全部 17 帧，末尾不足一批时仍正确统计。同帧多个 ROI 的差异在任务详情和完成日志中只计一帧。[灰度差异验收入口](../analyzer/test/browser/jitter_gray_diagnostics.py)
- 模拟同批两份录像中的一个 GPU 通道在第 9 帧开始前失效。受影响录像重算一次，最终覆盖 17 帧，导出保留 GPU 尝试的 6 帧灰度一致和 2 帧差异。另一份录像继续由 WebGPU 完成。
- 本地 1080p 彩色实录的 180 帧片段用单个约 96 × 96 像素 ROI 复测。WebGPU 提交全部 180 帧，62 帧灰度一致、118 帧存在差异，首个差异采样序号为 0。将 24 帧片段按 15 个文件名导入后，WebGPU 提交全部 360 帧，105 帧存在差异，CPU 回退次数为 0。原片段离线验收的外部请求与页面异常均为 0。[实录验收入口](../analyzer/test/browser/jitter_workflow.py)
- 在 WebGPU 检出事件后取消，结果保留 2 个已确认事件和 80 帧已提交采样。随后重新导出的事件标识保持一致。[取消验收入口](../analyzer/test/browser/jitter_workflow.py)

### 原灰度差异回退策略的耗时与资源基线

在灰度差异仍会触发回退的版本上，用同一台 i7-14650HX、RTX 5060 Laptop GPU 的 Linux 主机和 Edge 158 打开正式离线页。计时从点击开始到显示分析完成，包括设备准备、解码、FFmpeg 输入校验和事件确认。彩色片段和合成夹具预热后各跑三次，表中取中位数。限幅 H.264 灰度重编码片保留 180 帧，两种设置各跑一次。

| 素材 | ROI 数量和约尺寸（像素） | CPU 秒（帧/秒） | 自动模式秒（帧/秒） | 自动模式实际后端 | GPU 回读 KiB | 抖动显存分配 MiB |
| --- | --- | ---: | ---: | --- | ---: | ---: |
| 合成碰撞 60 帧 | 1 个 28 × 28 | 0.107（560.7） | 0.691（86.8） | WebGPU | 3.133 | 0.31 |
| 1080p 彩色实录 180 帧 | 1 个 96 × 96 | 1.202（149.8） | 1.898（94.9） | CPU 回退 | 0.004 | 3.52 |
| 1080p 彩色实录 180 帧 | 5 个 96 × 96 | 5.553（32.4） | 6.404（28.1） | CPU 回退 | 0.020 | 18.89 |
| 1080p 彩色实录 180 帧 | 5 个 160 × 160 | 14.921（12.1） | 15.755（11.4） | CPU 回退 | 0.020 | 53.31 |
| 1080p 灰度派生片 180 帧 | 1 个 96 × 96 | 2.428（74.2） | 11.171（16.1） | WebGPU | 9.281 | 3.52 |
| 1080p 灰度派生片 180 帧 | 5 个 96 × 96 | 7.406（24.3） | 16.004（11.2） | WebGPU | 46.426 | 18.89 |
| 1080p 灰度派生片 180 帧 | 5 个 160 × 160 | 16.132（11.2） | 19.296（9.3） | WebGPU | 46.406 | 53.31 |

混合 ROI 由 WebGPU 完成 60 帧的抖动检测。双文件同时运行完成 120 帧并匹配 2 个事件。物理 GPU 取消保留 7 个已确认事件，导出记录了 215 帧已通过校验。完整彩色实录按 300 秒间隔覆盖 112 个采样点，两种设置均得到 2 个相同事件。仅 CPU 耗时 15.27 秒，自动模式含像素校验和 CPU 回退耗时 18.24 秒。

彩色原片在首批逐像素检查时发生灰度差异，按文件回退 CPU。灰度派生片的 180 帧全部通过校验。5 个约 160 × 160 像素 ROI 的 WebGPU 运行用时 19.30 秒，其中输入校验耗时 7.28 秒。表中的回读与显存分配来自抖动管线及其校验，回退行记录 GPU 尝试阶段的分配。

单文件大小为 22,250,945 字节。三个分发路径与本地 Pages 成品逐字节一致。类型检查、74 项单元测试、Git 忽略规则、发布副本检查和隐私审计通过。[端到端验收入口](../analyzer/test/browser/jitter_workflow.py)

### 彩色空间筛选与往返确认

- CPU/WASM 分别与 RTX 5060 Laptop GPU 和 SwiftShader 对照五种尺寸的 178 帧相同输入。每次比较 13,406,202 个值，包含亮度、色度、参考帧、空间分布掩码和事件状态，差异为 0。单元测试还覆盖单点往返、框中心集中变化、比例和分布阈值等号、细边缘、单向小位移、原地色彩变化和 PTS 进位。[数值对照](../analyzer/test/browser/jitter_parity.py) · [定点回归](../testing/jitter-kernel.test.ts)
- 将独立 HTML 复制到空目录并断网，分析 60 帧亮度恒定、色度纹理往返的合成录像。CPU、物理 WebGPU 与软件 WebGPU 均在 10% 区域检出 1 条抖动，在 100% 区域均未报警。物理 GPU 的测试中，CPU 与 WebGPU 耗时分别为 0.61 秒与 1.78 秒，任务峰值 RAM 分别为 16.1 MiB 与 32.1 MiB。导出的 JSON 可在 390 像素视口恢复两区配置。物理 GPU 运行中取消时保留了 1 条已确认事件，灰度对照已提交 35 帧。[彩色录像与取消验收](../analyzer/test/browser/jitter_workflow.py)
- 本地 1080p MPEG-PS/H.264 实录使用单个约 96 × 96 像素 ROI，按 300 秒间隔覆盖全片 112 个采样点。CPU 与物理 WebGPU 均输出 1 条事件，耗时分别为 25.87 秒与 34.25 秒，峰值 RAM 分别为 28.6 MiB 与 35.8 MiB。WebGPU 的逐文件诊断记录 111 帧灰度差异。该实录未逐帧标注，事件数用于记录程序输出。[实录验收入口](../analyzer/test/browser/jitter_workflow.py)
- 类型检查、79 项单元测试、发布副本检查和隐私审计通过。三份独立 HTML 与本地 Pages 成品的 22,262,733 字节逐字节一致，各独立副本在 Chromium 和 Firefox 的空目录离线测试通过。浏览器限制在 6 个可用逻辑核后执行空目录测试，24 核环境的默认 21 分片在新旧版本均复现视频解码错误。Pages 的两个本地入口分别通过彩色抖动用例，外部请求和页面异常均为 0。原 Pages 脚本中普通运动结果的固定条数断言未通过。[副本验收](../analyzer/test/browser/portable.py) · [Pages 路由脚本](../analyzer/test/browser/pages.py)
