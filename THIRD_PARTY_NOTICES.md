# 监控视频分析工具的第三方许可与源码

自研代码采用 Apache-2.0。第三方保留各自的许可及作者署名。离线网页的帮助面板内含软件和模型声明。源码与构建脚本见 [项目仓库](https://github.com/jackzhoumh/surveillance_analysis)，请使用与所获 HTML 对应的版本。

## 随网页提供的软件

| 组件 | 许可、来源与改动 |
| --- | --- |
| React、Ant Design、AntV、workerpool、XZ 解码器等 | 主要为 MIT 或 ISC。完整版本和来源按 [锁文件](package-lock.json) 与 [npm 索引](third_party/npm.json) 追溯。页面保留各上游声明，含构建工具的补充信息。@antv/g-lite 2.7.3 的包声明 MIT，补充文本取自同项目 AntV 版权声明。 |
| [FFmpeg](https://ffmpeg.org/legal.html) 9.1 | LGPL-2.1-or-later。启用 MPEG-PS、MOV、MPEG-TS 解封装及 H.264 裸流探测，未启用 GPL 或 nonfree。项目桥接层与静态库链接为 codec.wasm。配置改变后应重新核实许可。 |
| [OpenCV](https://github.com/opencv/opencv) 5.1.0、[LiteRT.js](https://ai.google.dev/edge/litert) 2.6.0 | Apache-2.0。项目使用精简的 OpenCV 构建，调整编译兼容性、运行时加载与 GPU 设备绑定，见 build/ 及 third_party/opencv/。 |
| [ONNX Runtime](https://github.com/microsoft/onnxruntime) 1.32.0 | MIT，Microsoft Corporation。按网页执行后端裁剪并调整原生编译，嵌套依赖及更改见 third_party/onnxruntime/ 和 build/inference.py。 |
| KissFFT 131.2.0、SciPy 1.18.1 | BSD-3-Clause。前者按 Q31 构建，后者用于算法参考。原作者信息与所用源码见 third_party/kissfft/ 和 third_party/scipy-reference/。 |

### 本地可选的 libmedia

公开网页使用 FFmpeg 解封装，配合浏览器提供的 WebCodecs 解码或 FFmpeg WASM 软解。公开构建不打包 libmedia，Pages 的独立安装排除全部 `@libmedia` 包。仓库不提供它们的源码归档、发行模块或编译成品。

仅限有权使用该库的开发者自行选择 `npm run build:local-libmedia`。本地版使用 [libmedia](https://github.com/zhaohappy/libmedia) 1.4.0，保留 FFmpeg 回退。四个音视频包的 package.json 与 README 标为 LGPL-3.0-or-later，随包附 COPYING.LGPLv3，但部分源文件头写作 3.1，尚未获得作者澄清。可核对同一修订的[包声明](https://github.com/zhaohappy/libmedia/blob/b0f4c88bc48070e92c322704dd02a3436541dca8/packages/avformat/package.json)、[许可文件](https://github.com/zhaohappy/libmedia/blob/b0f4c88bc48070e92c322704dd02a3436541dca8/COPYING.LGPLv3)和[源码示例](https://github.com/zhaohappy/libmedia/blob/b0f4c88bc48070e92c322704dd02a3436541dca8/packages/avformat/src/config.ts#L10-L15)。版权所有 © 2024 起 Gaoxing Zhao。common 和 cheap 按原包许可。构建裁剪未用代码并适配浏览器运行环境。

avprotocol、cheap、common 中注明来源的解析、内存管理与事件等实现另有 [MIT 和 Apache 声明](LICENSES/libmedia-notices.txt)。这些声明随本地可选版提供。许可范围未确认前请勿分发该本地版。

## 模型的提供方式

默认 HTML 只带 [OpenCV NanoDet-Plus 416 INT8](https://huggingface.co/opencv/object_detection_nanodet)，其许可为 Apache-2.0。可分发的可选权重涉及 NanoDet、YOLOX、RT-DETRv2、D-FINE 和 RF-DETR，按版本核对 [ONNX 来源](components/analysis/detection/models/catalog.json)。D-FINE 的转换卡未单列许可，依据其链接的 USTC 基础模型和 [D-FINE 项目](https://github.com/Peterande/D-FINE) 的 Apache-2.0 声明。TFLite 是通过 tools/convert_litert.py 进行图边界、精度和存储转换的版本，[配对记录](components/analysis/detection/models/litert.json) 保留源摘要和转换版本。

模型页列出每个精度的原始下载链接。用户点击“下载并使用”或主动保存未持有的模型，浏览器才直接向发布方获取文件。NanoDet FP32 和 YOLOX-S FP32 的配套 TFLite 由本项目转换并以 Apache-2.0 提供，沿用本仓库 main 上的固定文件路径。网页按登记的文件长度、SHA-256 和 ONNX 配对摘要校验后才启用。其余配对文件仅供本地选择。

YOLOv10、YOLO11、YOLO12、YOLO26 依各自上游许可使用，项目按 AGPL-3.0 标示。项目不托管、代理或随网页提供这些权重。模型文件不适用分析器的 Apache-2.0。YOLO26 转换版本缺少独立许可证明。使用者应核对实际来源与适用授权，参考 [Ultralytics 说明](https://www.ultralytics.com/license)。保留上游 [AGPL 文本](components/analysis/detection/models/YOLO-LICENSE.txt)。用户自行导入文件不改变其授权。

## 重新构建和替换库

保留 LGPL 2.1、LGPL 3 和 GPL 3 全文，见 LICENSES/。允许用户为自己修改库、重新组合和链接，并为调试此类修改进行逆向工程。以下过程使用完整源码生成新的独立 HTML，不需要原发布口令。

1. 从同一版本源码按 docs/BUILD.md 安装构建工具，运行 `npm run deps:prepare` 和 `npm ci --offline --include=dev --include=optional`。本地可选版需要的 libmedia 开发依赖从 npm 取得，位于各自的 distfiles 缓存中。各包的 source.json 保存版本、来源和完整性信息。可将修改版模块放入 node_modules/@libmedia/ 对应目录，运行 `npm run build:local-libmedia` 验证替换结果。
2. FFmpeg 原始源码位于 third_party/ffmpeg/ffmpeg-9.1.tar.xz。用 `mkdir -p out/src` 和 `tar -xJf third_party/ffmpeg/ffmpeg-9.1.tar.xz -C out/src` 在干净工作区解包。在 out/src/ffmpeg-9.1 应用修改，运行 `python3 build/codecs.py`。脚本用锁定的 Emscripten 配置库并链接 media/decoders/bridge.c。更换配置时使用新的构建目录。
3. 运行 `npm run build`，以修改后的模块、WASM 和当前源码重新生成 HTML 与完整性数据。用本地样片检查解封装、播放、检测和导出。再次分发修改版时标明修改、更新实际摘要，附上对应源码、工具说明和许可。
