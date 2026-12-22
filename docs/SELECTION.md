# 核心功能与开源库选型

验收输入是一份以 `.mp4` 命名的 MPEG-PS 录像。它包含 H.264 Main Annex-B 视频与 G.711 μ-law 音频，大小约 1 GB。视频轨和音轨的起点相差约 3 小时。探测、索引和时钟必须以文件内容和视频轨 PTS 为准。标准 MP4、MOV、TS 也纳入回归。

下表按 2026-12-08 核对。标为“发布包”的体积使用 npm `dist.unpackedSize`，包含上游发布的多种入口、类型定义或映射文件。下表媒体方案标为“成品”的体积取单文件 gzip 基线中对应资源的压缩数据，尚未计入 Base64 文本膨胀。受保护版的混合压缩结果见文末发布保护与验收记录。两种口径均使用十进制 MB。每个候选都可以将运行时和相关权重放在本地，应用所采用的组合已在首次打开时断网实测。

| 功能 | 候选、版本与许可证 | 离线集成与体积 | 性能、代价与选择 |
| --- | --- | --- | --- |
| 公开版解封装与硬解 | **FFmpeg 9.1 + WebCodecs** | 应用内嵌的 FFmpeg 库提供包读取和定位，WebCodecs 由浏览器提供 | 复用现有 PS、TS、MP4 处理与 WASM 回退。公开构建排除 libmedia 的程序和源归档，避免分发存在许可版本差异的文件。 |
| 本地可选解封装 | **libmedia `@libmedia/avformat` 1.4.0**，LGPL-3.0-or-later，配合浏览器 WebCodecs | JS 随 Worker 内嵌，浏览器提供 WebCodecs。avformat 发布包 4.99 MB | 同一分块读取器处理 PS、MP4/MOV、TS。实录首帧 288 ms，23 次跳转 P95 为 144 ms。浏览器支持的编码和硬件解码能力各异，H.264 配置或运行失败时可切换软解。[libmedia](https://github.com/zhaohappy/libmedia) |
| 软件解码与索引 | **FFmpeg 9.1**，本工程裁剪构建采用 LGPL-2.1-or-later | 自定义 AVIO 从所选文件分块读取，浏览器从内存实例化 WASM。成品解码器 1.04 MB | 支持样本的 PS 和非零 PTS，可强制软件解码。优点是同一索引能服务播放、逐帧定位和批量分析；代价是 CPU 解码和维护原生构建。本机 Chromium 与 Firefox 均通过实录末帧跳转。[FFmpeg](https://ffmpeg.org/) |
| 通用 FFmpeg 命令运行时 | `@ffmpeg/ffmpeg` 0.12.15，MIT；`@ffmpeg/core` 0.12.10，标准发行包 GPL-2.0-or-later | 可本地托管；包装层发布包 0.072 MB，core 发布包 64.69 MB | 命令行式多格式处理方便。对单帧请求、持续解码、取消和有界文件读取还要封装长期会话。上游提供转码吞吐测试，未在本实录上测量该候选。[上游性能测试](https://ffmpegwasm.netlify.app/docs/performance/) |
| 倍速与分片索引 | **FFmpeg 9.1 + File.slice / WebCodecs / requestAnimationFrame**（本地可选 libmedia 1.4.0），许可同上 | 浏览器原生时钟与同一组解码资源；成品索引 Worker 0.005 MB，播放 Worker 0.114 MB | 先呈现首帧、后台建立关键帧字节位置和显示时刻表。高倍速优先目标时刻并限制队列。在实录上完成 0.5× 及 1×～32×，32× 档的画面时间推进 32.00×。代价是首次全量索引需要顺序扫描。[文件 API](https://www.w3.org/TR/FileAPI/) |
| MP4 渐进读取与 seek | MP4Box.js `mp4box` 2.6.0，BSD-3-Clause | JS 可内嵌，发布包 2.50 MB | 可向解析器追加缓冲、提取样本，适合标准 MP4。核心输入为 MPEG-PS，采用此项仍须另配 PS 解封装及跨容器时间基处理。[MP4Box.js](https://github.com/gpac/mp4box.js) |
| ROI 交互 | **interact.js 1.10.29**，MIT | 本地 JS 绑定 DOM，发布包 1.41 MB | 支持拖动、缩放和约束，最多五个区域复用原生焦点、文本标签和线型。归一化坐标、键盘与视频留黑换算由应用维护。[interact.js](https://interactjs.io/) |
| ROI 交互 | Konva 10.13.0，MIT | 本地 Canvas 场景图，发布包 1.99 MB | Transformer、碰撞命中和图层适合大量图元。五个矩形采用 DOM 后可直接复用表单语义，省去一套场景图同步与辅助技术映射。[Konva](https://konvajs.org/docs/index.html) |
| 运动侦测、夜间增强与小框微抖动 | **原生 Canvas 2D / WebGPU 显存驻留帧差 + 裁剪自建 OpenCV 5.1.0 WASM（`core` + `imgproc` + `video`，Apache-2.0）+ ByteTrack（MIT）多目标追踪 + 夜间车灯联动状态机**；对照完整预构建 `@techstark/opencv-js` 5.0.0-release.1（Apache-2.0，发布包 14.73 MB） | 裁剪构建 `opencv.wasm`（原始 4.34 MB）与 `opencv.mjs`（28.9 KB）随单文件内嵌离线运行；紧张内存预算下可平滑回退纯 TypeScript 算子 | 集成暗部自适应 8 位整数帧差（CPU/WebGPU 逐像素一致）、OpenCV 双通道 MOG2（去阴影前景 + 低照度暗体保留）、YCrCb `Y` 通道 Gamma+CLAHE 裁剪增强、Farneback 稠密光流、下列小框抖动定点算法，以及 8 维 Kalman + 精确 Kuhn-Munkres 匈牙利分配的 ByteTrack 多目标追踪去重/分离。[OpenCV](https://github.com/opencv/opencv) · [ByteTrack](https://github.com/ifzhang/ByteTrack) |
| 事件报告压缩及文本编码 | [浏览器原生 Gzip](https://compression.spec.whatwg.org/) 和 Base64、[@alttiri/base85 1.8.0](https://github.com/AlttiRi/base85)（MIT） | 浏览器负责流式压缩及解压，无外部请求。Base85 模块约 4.2 kB，按需在报告中保留解码器及许可 | 原生接口只接受格式，由浏览器选择等级。实测 Chromium 和 Firefox 可以互解 Gzip，Brotli 无法在两者间通用。对同一份去重后的数据，选择计入解码器的较小文本封装。Base85 使用不含 HTML 分隔符的字符表。 |
| 结果导入校验与 CSV 编解码 | **`d3-dsv` 3.0.2**（ISC）+ **`zod` 4.6.7**（MIT）；对照 PapaParse 5.x（MIT）与手写解析器 | 两者已随工程离线 npm 归档锁定打包（解包分别约 41 KB 与 1.6 MB，tree-shake 后极小），纯本地断网可用 | `d3-dsv` 严格遵循 RFC-4180 处理含引号、换行、UTF-8 BOM 及嵌入 JSON 列的 CSV 双向编解码；`zod` 对导入的 JSON（`schema: 3`）与 CSV 内嵌字段提供强类型边界校验、坐标范围约束与 data URL 安全白名单校验，消除手写解析与注入隐患。[d3-dsv](https://github.com/d3/d3-dsv) · [Zod](https://zod.dev/) |
| 本地物体识别 | **LiteRT.js 2.6.0**（Apache-2.0）用于已验证的物理 WebGPU 配对。**ONNX Runtime 1.32.0**（MIT）读取原始 ONNX 并提供回退。**NanoDet-Plus 416 INT8**（内置，Apache-2.0）+ **9 大系列 30 个推荐模型（60 份量化权重）** | CPU SIMD、CPU pthreads、WebGPU 三个自建 WASM，成品分别为 4.98、5.04、7.24 MB。内置权重原始 1.031 MB | 同一入口支持本地 ONNX、FP16/FP32 张量 I/O、COCO-80/91 类别映射、外置权重和目录模型；30 个推荐模型（NanoDet-Plus、YOLOX、YOLOv10、YOLO11、YOLO12、YOLO26、RT-DETRv2、D-FINE、RF-DETR）全部原生支持行人、机动车、非机动车与动物识别，并登记架构、大小、COCO mAP、GFLOPs、CPU/GPU 延迟、核心定位、特点与精确 SHA-256。只初始化选中的执行后端；WebGPU 不支持的算子自动回退本机 CPU 并结构化上报原因，ORT legacy WebGL 因整图不支持 INT8 及 opset 13 关键算子维持禁用，保留 WebGPU + CPU/WASM 双路径。[ONNX Runtime](https://github.com/microsoft/onnxruntime) · [模型目录](../components/analysis/detection/models/catalog.json) |
| 本地物体识别 | TensorFlow.js 4.22.0 + `@tensorflow-models/coco-ssd` 2.2.3，均为 Apache-2.0 | 可随包提供 TFJS 与权重清单、分片。两个 JS 发布包分别为 147.47 MB 与 0.27 MB，权重另计 | 可用本地后端和COCO标签快速接入检测。用户提供的 ONNX 及外置权重由 ORT 加载，可选的已验证 TFLite 配对由 LiteRT.js 加载。[TensorFlow.js 模型](https://github.com/tensorflow/tfjs-models) |
| Worker 调度 | **workerpool 10.0.3**，Apache-2.0；候选 Comlink 4.4.2，Apache-2.0 | 两者均可内嵌，发布包分别为 0.62 MB 与 0.25 MB | workerpool 提供队列、并发上限和终止，适合基于分片派发；应用通过独立 MessagePort 收取按序证据。Comlink 简化跨线程 RPC，池大小、排队、终止与部分结果合并仍需自行调度。[workerpool](https://github.com/josdejong/workerpool) · [Comlink](https://github.com/GoogleChromeLabs/comlink) |
| 事件时间轴与统计 | **Ant Design Plots 2.6.8**，MIT；兜底 Apache ECharts 6.1.0，Apache-2.0 | 均可本地打包，发布包分别为 7.50 MB 与 60.30 MB | 所选图表接收按可视区归并的数据，与应用滑轨、时间输入、事件命中共用坐标。5 万个事件、5 轨的缩放绘制 P95 为 38.4 ms。ECharts 提供自定义系列与 dataZoom；当前实现已达到本机交互验证目标。[Ant Design Charts](https://charts.ant.design/) · [Apache ECharts](https://echarts.apache.org/) |

React 19.3.1 与 Ant Design 6.7.3 负责工作台和可访问控件，均为 MIT。构建时锁定 npm 依赖图，分别登记原生依赖和模型摘要。运行时只有用户主动发起的模型下载会访问模型地址，录像及推理输入保留在本地。[版本登记](../third_party/README.md) · [实测步骤与限制](VALIDATION.md)

## LiteRT 与 ORT 的运行时选择

目标识别使用 **LiteRT.js 2.6.0**（Google，Apache-2.0）和现有 **ORT Web 1.32.0**（Microsoft，MIT）。LiteRT 读取 TFLite FlatBuffer，采用单线程 WASM 加载器和物理 WebGPU。程序核对整图加速标志、试运行和实际 GPU 提交。CPU 模式、软件适配器、缺少已验证配对、资源预算或算子不兼容时，进入 ORT 的 WebGPU/WASM 选择流程。高级配置可独立禁用 LiteRT。运动掩码记录自己的执行路径。[官方接口](https://developers.google.com/edge/litert/web/get_started) · [逐权重验证结果](validation/litert.json)

运行时、WASM 与许可随 HTML 加密内嵌。当前通过验证的配套权重由工程模型目录提供。内置 NanoDet INT8 首次离线打开使用 ORT。本地目录或文件选取器按内容和 SHA-256 匹配推荐配对。模型目录、当前活动模型和保存操作沿用同一组权限与生命周期规则。

## 发布保护

| 能力 | 选择与体积 | 实施依据 |
| --- | --- | --- |
| 发布代码与 DOM 混淆 | javascript-obfuscator 5.12.0（BSD-2-Clause，npm 解包 12.30 MB，仅构建期），配合现有 Vite 压缩 | 在自有模块上执行语法树变换，保留外部接口。相较单纯压缩，可对名称及字符串额外变换。构建端为新版 Inversify 的同步方法名称提供兼容映射。[上游](https://github.com/javascript-obfuscator/javascript-obfuscator) |
| 资源压缩 | 浏览器原生 gzip；Python 标准库生成 XZ/LZMA2，浏览器内嵌 xz-decompress 0.2.3（MIT，npm 解包 0.052 MB） | 对同等设密成品测量首开、首帧和首次推理后采用混合方案。[基准脚本](../analyzer/test/browser/protection_performance.py) |
| 加密与摘要 | Node、浏览器内置 Web Crypto，整页摘要可用已登记的 @noble/hashes 2.5.0（MIT） | AES-GCM 提供内容认证加密，PBKDF2、HKDF 和 AES-KW 分担密码派生与密钥包裹。密码框使用浏览器和现有 Ant Design 控件。[发布协议](PROTECTION.md) |

## 条件侦测、文件夹和设置

目标主色复用现有 ROI 运动掩码和 Canvas RGBA，使用有界采样的 HSV 直方图。与引入 OpenCV.js 的整套颜色转换模块相比，该路径可直接把颜色证据关联到同一分类框；明暗、遮挡和框内背景会影响观测。模型目录使用浏览器授权句柄，目录选择器只提供文件时以相对路径导入。设置缓存使用原生 IndexedDB、sessionStorage 和内存，表单与分页使用现有 React、Ant Design。

## 小框抖动算法选型

| 子功能 | 采用的来源和实现方式 |
| --- | --- |
| 亮度、色度与空间分布 | FFmpeg 9.1 提供 CPU 灰度和 RGBA。WebGPU 从纹理提取亮度和 RGB，灰度诊断继续以 FFmpeg 为基准。WASM 与 WGSL 共享 [OpenCV 5.1.0 定点 YCrCb 系数](https://github.com/opencv/opencv/blob/5.1.0/modules/imgproc/src/color_yuv.simd.hpp)和[十字邻域形态学梯度](https://docs.opencv.org/4.x/d9/d61/tutorial_py_morphological_ops.html)。空间分布通过行列滑动条带在同一内核确认。 |
| 自动占比与变化加权 | 复用上述 OpenCV 5.1.0（Apache-2.0）亮度、色度与形态学计算及已有局部极大值筛选方式。逐像素统计全部高对比响应会让相邻边缘重复计数，单用稀疏光流角点又会丢失直线。内框采用去重的 3×3 局部峰值，选框和检测共用内核，选框只返回强度分布。无需额外运行库或模型。 |
| 二维 FFT 与定位 | [KissFFT 131.2.0](https://github.com/mborgerding/kissfft/tree/131.2.0)（BSD-3-Clause）作为 Q31 CPU 基准，WGSL 使用相同的 2/4 基蝶形和逐级缩放。[OpenCV 5.1.0](https://github.com/opencv/opencv/blob/5.1.0/modules/imgproc/src/phasecorr.cpp)（Apache-2.0）的 5×5 加权质心细化峰值。 |
| 稀疏光流与相关性 | 依据 [OpenCV 金字塔 LK](https://github.com/opencv/opencv/blob/5.1.0/modules/video/src/lkpyramid.cpp)计算角点双向光流。复用工程的 ZNCC 定义与低方差处理规则。 |
| 外环连通 | 依据 [OpenCV CUDA BKE](https://github.com/opencv/opencv_contrib/blob/5.1.0/modules/cudaimgproc/src/cuda/connectedcomponents.cu) 实现 2×2 分块、初始父标签与等价合并，统计穿过框边界的八连通分量。 |
| 天气与余振 | 参照 SciPy 1.18.1（BSD-3-Clause）的 [Theil–Sen 联合截距](https://docs.scipy.org/doc/scipy/reference/generated/scipy.stats.theilslopes.html)和 [find_peaks](https://docs.scipy.org/doc/scipy/reference/generated/scipy.signal.find_peaks.html)。浏览器仅运行随包的定点实现。 |

比较过的浏览器 FFT 来源包括 MIT 的 [webgpu-sonar](https://github.com/Arechii/webgpu-sonar)（固定 512×512、回读整张相关图）与 LGPL-3.0-or-later 的 [WebGPUjs](https://github.com/joshbrew/webgpujs/tree/main/example/demos/phase-correlation)（整像素取峰示例）。KissFFT 源码归档约 52 kB，前两者 npm 压缩包分别约 128 kB、203 kB。实际发布增量按受保护单文件测量。

增加或替换其中的开源算法时，先向用户列明版本、源码、许可证、接入方式、离线可行性、体积与性能证据，由用户确认具体子项后实施。
