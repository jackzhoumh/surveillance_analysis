# 构建、发布与 Pages 部署说明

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

30 个推荐型号的 60 份 ONNX 权重位于 `components/analysis/detection/models/`，合计 3,093,915,239 字节。10 份已验证的可选 TFLite 配对共 250,705,512 字节。HTML 内嵌最小的 NanoDet INT8 ONNX。单文件超过 `90,000,000` 字节的权重由模块级 `.gitignore` 自动排除在 Git 之外：

```sh
npm run models:prepare   # 按登记来源和转换摘要恢复并校验推荐权重
npm run models:verify    # 核对字节数、SHA-256 摘要与 Git 忽略规则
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
