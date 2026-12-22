# 构建、发布与 Pages 部署说明

## 解封装方式

- `npm run build` 和 `npm run package` 生成公开版。FFmpeg 负责 PS、TS 和 MP4 解封装。编译时启用 H.264 探测器，便于识别没有节目流映射表的 MPEG-PS 录像。`python3 build/codecs.py` 会重新配置缺少这项能力的旧缓存。浏览器支持时可用 WebCodecs，其他场景保留 FFmpeg WASM 解码。构建检查最终模块列表，拒绝混入 libmedia。
- `npm run build:local-libmedia` 显式启用本地可选解封装器，输出固定在 `out/local-libmedia/surveillance_analysis.html`，不能指定公开输出路径。这一版本仅供本地验证，使用前请核对[许可差异](../THIRD_PARTY_NOTICES.md)。
- Pages 在独立目录安装依赖时移除六项 `@libmedia` 开发依赖。只有与公开构建复验一致且登记为 `ffmpeg` 的首页可由 Pages 复用。仓库只保留 libmedia 的配置信息、上游引用和本项目适配代码。

## 标准单文件构建

本工程最终交付单一独立文件 `surveillance_analysis.html`。同次构建会原子写出三份逐字节一致的产物：`index.html`、`dist/index.html` 与 `dist/surveillance_analysis.html`。

```sh
npm run deps:prepare
npm ci --offline --include=dev --include=optional
npm run typecheck
npm test
npm run package
npm run audit:privacy
```

- 普通构建直接复用工程内锁定的媒体运行时（FFmpeg WASM / ORT WASM）与内置最小识别模型（NanoDet-Plus 416 INT8）。
- 如需为独立发布文件设置启动密码，运行无回显设密构建：`npm run package -- --prompt-password`；详见 [密码与完整性校验](PROTECTION.md)。
- 构建校验：`python3 testing/release_copies.py` 核对三份副本一致性，`python3 testing/git_rules.py` 核对全仓库 `.gitignore` 边界。

## 推荐模型准备与 Git 规则

30 个推荐型号的 60 份 ONNX 权重位于 `components/analysis/detection/models/`，合计 3,093,915,239 字节。10 份已验证的可选 TFLite 配对共 250,705,512 字节。HTML 内嵌最小的 NanoDet INT8 ONNX。完整目录可以在本地准备。首次构建只需内置模型。浏览器可按用户操作直接下载上游 ONNX，这与构建工具预取权重分开控制。受限权重禁止在构建或 Pages 预取及随包再分发。NanoDet FP32 和 YOLOX-S FP32 的配对文件来自本项目已发布的固定提交。重新登记时，只有源模型、配对摘要、版本及许可均不变的条目才保留下载地址。Git 只放行清单中 Apache-2.0 且不超过 90,000,000 字节的权重，检查暂存对象的 SHA-256，防止改名混入。未知文件默认忽略。

```sh
npm run models:prepare   # 仅恢复许可允许的推荐权重，校验已存在的本地文件
npm run models:verify    # 检查内置和已存在的文件、Git 规则与暂存对象
npm run models:verify -- --require-all  # 可选，开发机核验全部 70 份自备文件
npm run models:git       # 同步模型目录的单文件忽略规则块
```

## GitHub Pages 与 GitLab Pages

**提交推送到默认分支后自动部署。** 合并请求合入默认分支后也会触发。仅在本地执行 `git commit`、推送其他分支或标签均不会发布。首次启用后，若默认分支已经有工作流，可手动运行一次，无需新增提交。每个平台串行部署，发布前会复核该提交仍是远端默认分支的最新提交。

| 平台 | 首次启用 | 手动运行及访问 |
| --- | --- | --- |
| [GitHub 工作流](../.github/workflows/pages.yml) | 启用 Actions，在 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。允许工作流使用官方 Pages Actions。 | **Actions → Deploy surveillance analysis to Pages → Run workflow**，选择默认分支。成功后打开 `github-pages` 环境中的站点链接。 |
| [GitLab 流水线](../.gitlab-ci.yml) | GitLab.com 或 GitLab 17.10+ 自管实例启用 Pages。使用接受无标签任务、支持 `image` 的 Linux x86-64 Runner，例如 Docker 执行器。 | **Build → Pipelines → New pipeline**，选择默认分支。发布目录为 `out/pages`，站点地址见 **Deploy → Pages** 或 `$CI_PAGES_URL`。 |

两平台只上传 `out/pages/index.html` 作为站点内容。首页包含本地运行时、离线帮助与内置模型，支持站点根路径及项目子路径。录像、分析结果和另选的模型留在访问者本机。仓库与站点的访问权限由平台分别管理。

配置参考 [GitHub Pages 发布源](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)、[GitHub 手动运行](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)、[GitLab 发布目录](https://docs.gitlab.com/ci/yaml/#pagespublish)、[GitLab Runner 设置](https://docs.gitlab.com/ci/runners/configure_runners/) 与 [GitLab 手动运行](https://docs.gitlab.com/ci/pipelines/#run-a-pipeline-manually)。

### 本机登记与发布预演

使用 Git、[指定版本的 Node.js](../.node-version) 和 Python 3.12。在工程根目录执行 `npm run pages:prepare` 即可预演两平台共用的发布流程。

- **复用**　根目录 `index.html` 为免密版本，且构建输入指纹、启动校验模式、字节数及 SHA-256、SHA-512 与[清单](../deploy/pages/manifest.json)一致时，直接复制原始字节。无需安装项目依赖。仅改 README、构建说明或流水线可继续复用。
- **重建**　首页或清单缺失、校验失败、离线帮助或运行时变更时，按锁文件恢复 `third_party/<库目录>/distfiles/` 归档。缺失或损坏的归档需联网下载并核对 SHA-512。脚本在临时目录执行离线安装和打包，从该目录校验 LiteRT 等资源，保留原工程的隐私检查。成功后原子替换发布首页，根目录无需预装 `node_modules`。
- **设密**　默认免密。在 GitHub 仓库的 Actions Secrets 或 GitLab 的 CI/CD Variables 中设置单行 `SURVEILLANCE_PAGE_PASSWORD`，每次发布都会重建设密版。GitLab 使用普通变量类型，关闭变量展开，使用受保护变量时须保护默认分支。脚本通过标准输入传递口令。口令为空或任务读不到变量时会发布免密版，首次设密后应核对解锁界面。设密仅作用于托管副本，仓库中的免密首页仍可供有仓库读取权限的人访问。

更新仓库中的免密成品时，先按[标准单文件构建](#标准单文件构建)生成首页，再登记并预演。已有成品与源码一致时可直接登记。

```sh
npm run pages:register
npm run pages:prepare
```

`pages:register` 独立重建并逐段对比解密资源和启动模板，匹配后更新 `deploy/pages/manifest.json`。请将清单、根目录 `index.html` 与源码一并提交。独立构建使用随机加密参数，整文件摘要会变化。核对在线版本时，下载站点原始 HTML，运行 `sha512sum index.html` 与**该次流水线末尾**的 SHA-512 比较。

### 发布故障排查

| 现象 | 处理 |
| --- | --- |
| GitHub 在 `configure-pages` 失败或部署等待审批 | 核对发布源、Actions 权限和 `github-pages` 环境的分支及审批规则。 |
| GitLab 任务一直 Pending 或环境初始化失败 | 核对 Runner 在线且勾选 **Run untagged jobs**，可拉取 Ubuntu 镜像并访问软件源及 Node.js 下载站。 |
| 归档验证失败或登记内容不一致 | 运行 `npm run deps:prepare` 恢复归档，使用 `python3 -B tools/npm_archives.py --offline` 检查。成品过期时重新打包并登记。 |
| 提示默认分支已更新或目录含额外文件 | 查看最新提交的任务。预演时检查 `out/pages/`，将无关文件移出后重试。 |

完整的干净检出回归可在备齐归档后运行 `node --test testing/pages_checkout.mjs`。[本地验收记录](VALIDATION.md#github-pages-与-gitlab-pages)

## 原生 WASM 运行时完整重建

使用 `python3 build/jitter.py` 可单独重建内嵌 Q31 抖动 WASM。WGSL 与 CPU 共享整数核，FFT 在 CPU 端使用登记的 KissFFT 源码。

如需在 Linux x86-64 上从锁定上游源码完整重编 FFmpeg 与 ONNX Runtime WASM 运行时，需准备 Python 3.12、本机 C/C++ 工具链与构建期依赖：

```sh
python3 -m pip install --target out/toolchain/python -r buildtools/requirements.txt
npm run build:native
npm run package
```

依赖清单与版本核验参见 `npm run audit:versions`、`npm run audit:native` 与 [第三方来源](../third_party/README.md)。

## LiteRT 离线运行时与模型准备

`npm run deps:prepare` 恢复 `@litertjs/core`、`@litertjs/wasm-utils` 的 2.6.0 归档。`npm ci --offline --include=dev --include=optional` 使用锁定归档。`npm run package` 将所需加载器、API 和 WASM 随三份独立 HTML 内嵌。可选的 TFLite 权重位于 `components/analysis/detection/models/`，Pages 只发布 HTML。

`npm run models:verify` 核对 60 份 ONNX 及已登记的配套 TFLite。模型目录内的 `litert.json` 将原始 ONNX 摘要、精度对应的转换配方、配套文件大小和 SHA-256 绑定。用户选择文件或目录即可在断网环境启用。

需要从已登记 ONNX 重制配对时，在装有 `onnx2tf==2.6.9` 的独立 Python 环境执行下列命令。`onnx2tf`、NumPy、ONNX 和 LiteRT 原生解释器仅用于模型准备。配方 2 固定单图输入，配方 4 为形状只取决于固定输入和常量的 CNN 固化张量尺寸。配方 6 从原 FP16 权重精确扩展，使用标准 TFLite FLOAT16 常量及反量化节点存储，再核对检测输出。

```sh
python tools/convert_litert.py --out out/litert-repaired
python tools/specialize_litert.py --input out/litert-repaired --out out/litert-fixed yolo11n yolo11s yolo11m yolo12n
python tools/convert_litert.py --out out/litert-fp16 --fp16-storage yolo11n-fp16 yolo11s-fp16 yolo11m-fp16 yolo12n-fp16
python tools/specialize_litert.py --input out/litert-fp16 --out out/litert-storage16 --fp16-weights yolo11n-fp16 yolo11s-fp16 yolo11m-fp16 yolo12n-fp16
npm run models:prepare
npm run models:verify
```

维护推荐清单时，对上述候选目录分别运行 `analyzer/test/browser/litert_catalog.py --clip <本地正样本短片> --candidates <候选目录>`。核对全部原始权重的转换或 GPU 结果后，可用 `python tools/register_litert.py --alternate out/litert-fixed --alternate out/litert-storage16` 登记通过的配对。验收只读取本机影像，仓库保留聚合指标。

## 预览基线与离线回放

发布格式 v4 为原始 HTML、飞书和金山文档分别保留 SHA-512 摘要。原始网页保留 CSP，金山入口要求在对应位置出现已登记的完整替换注释。飞书入口从同一次启动快照核验四个实际节点的完整内容、属性和次序，然后校验带位置标记和宿主指纹的整页。任一校验不通过就停止。预览结构校验不能证明文件来源，分发时请另行核对可信渠道提供的整文件摘要。

正常构建、发布和打开网页均不需要飞书原始脚本。只有回放真实宿主的测试需要将环境变量 `FEISHU_TEST_CAPTURE` 指向仓库外的、获准用于测试的 gzip 样本。测试在使用前核对固定的 SHA-512，缺失或不符时会明确报错。不要把宿主脚本、样本或含样本的测试网页加入仓库。测试记录需要区别本地回放与真实客户端结果。

## 版本核对与原生重建

`npm run audit:versions` 检查 npm 锁文件与上游注册表的稳定版。`npm run audit:native` 检查原生依赖、工具和浏览器测试框架。版本发生变化时同时核对来源、许可与公告。新版本不沿用旧版二进制的摘要。

浏览器回归使用独立的 Python 环境。运行 `python3 -m pip install -r buildtools/browser-requirements.txt`，将 `PLAYWRIGHT_BROWSERS_PATH` 设为当前仓库的 `out/browsers`，再运行 `python3 -m playwright install chromium firefox`。首次构建按 `buildtools/emscripten.json` 的版本与摘要准备 SDK，使用与版本对应的工具缓存。跨版本重建请使用空的原生构建目录。

新 SDK 生成 FFmpeg、OpenCV、KissFFT 和 ONNX Runtime 的浏览器制品。ORT 需要分别构建 WebGPU、单线程 CPU、线程版三组，再运行 `node build/ort-web.mjs --native`。检查 `third_party/onnxruntime/native.json` 的源文件摘要及编译后的 `build.json`，同时更新上游 NOTICE。重建原生文件后必须重新登记网页并复测。
