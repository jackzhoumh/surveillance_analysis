# 第三方来源与离线制品

`npm.json` 将每个 npm 包映射到独立的 `<库名>/source.json`。作用域包以双下划线连接作用域和包名。来源记录包含版本、发布归档地址、上游许可标识与 npm 完整性摘要。`package-lock.json` 固定安装图，`tools/dependencies.py --check` 比较锁文件与上游稳定发布渠道。

本机和 Pages Runner 都从 `third_party/<库目录>/distfiles/<归档名>.tgz` 安装 npm 包。`npm run deps:prepare` 按来源登记核对锁文件、复用 SHA-512 匹配的归档，并从锁定地址恢复缺件。归档由 Git 忽略。已经备齐归档时可执行 `npm run deps:prepare -- --offline` 验证，再用 `npm ci --offline --include=dev --include=optional` 安装。更新依赖后先同步来源登记与 npm 锁定版本，再运行 `python3 -B tools/npm_archives.py --rewrite-lock` 将对应的上游 URL 映射回相对路径。

`@libmedia` 属于可选的本地开发依赖。相关缓存仅放在 `distfiles/` 或 `node_modules/`，不进入 Git。Pages 独立构建跳过这些包，公开成品检查模块清单和解封装器标识。

`ffmpeg/`、`opencv/` 与 `onnxruntime/` 分别登记源归档摘要、许可证、重建命令及实际出包的 JS/WASM 摘要。ORT 的 C++ 依赖另见 `onnxruntime/native.json`，精确 SDK 归档见 `buildtools/emscripten.json`。构建采用项目内的源码修正以兼容新版 libc++、编译器及量化模板实例化，禁用未使用的 FileStorage gzip 依赖以精简 OpenCV，并用锁定的 FlatBuffers 编译器重新生成对应 schema 头文件。

浏览器使用随包运行时。生成发布物时，`build/notices.mjs` 汇集 npm 发布包及原生依赖的许可说明，在构建暂存目录汇总软件与模型声明并将其随 HTML 内嵌，可从帮助面板查看许可。内置 NanoDet INT8 的来源、文件摘要与原始许可位于 `components/analysis/detection/models/`。60 份推荐 ONNX 以及 10 份配套 TFLite 均有清单记录，用户可从原始发布地址直接取得 ONNX，受限权重不随项目提供，各自的许可、版本、字节数及摘要可在目录中核对；仅清单标明 Apache-2.0 且不超过 90 MB 的权重允许进入 Git。

LiteRT.js 的 `@litertjs/core`、`@litertjs/wasm-utils` 固定为 2.6.0（Apache-2.0）。锁文件通过工程内 SHA-512 校验的 npm 归档恢复。单文件发布仅打包 WebGPU 使用的单线程加载器、对应 WASM 与独立 API 段。构建适配器使用同一个已登记 GPU 设备，拒绝部分 GPU 委派。正预算在实例化前收紧 WASM 最大页数。模型转换使用的 onnx2tf 属于准备工具，推理时直接读取已登记配对。

小框抖动采用 `kissfft/` 中登记的 Q31 版 KissFFT。天气补偿与余振判定的算法参考和许可记录在 `scipy-reference/`。[九项选型](../docs/SELECTION.md#小框抖动算法选型)
