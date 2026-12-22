# 镜序 · 本地监控录像分析

在浏览器中纯本地打开并分析监控录像，支持网页内嵌解码、多倍速与单帧回放、多区域运动侦测、本地物体识别与结果导出。所有录像、模型和结果均在本机处理。

## 工程部署

- **本地使用**　下载仓库根目录的 `index.html`（或构建产物 `dist/surveillance_analysis.html`，两者逐字节一致），直接用桌面 Chrome / Edge / Firefox 双击即可离线使用，无需后端服务或外部联网。默认版本免密，可在「设置 → 启动密码」中另存或授权覆盖设密副本。[离线网页](index.html) · [密码与完整性校验](docs/PROTECTION.md)
- **GitHub Pages**　在仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。将提交推送到默认分支后自动部署，从 `github-pages` 环境访问站点。[GitHub 工作流](.github/workflows/pages.yml)
- **GitLab Pages**　在 GitLab.com 或 GitLab 17.10+ 项目中启用 Pages，配置接受无标签任务的 Linux x86-64 容器 Runner。将提交推送到默认分支后自动部署，从 **Deploy → Pages** 访问站点。[GitLab 流水线](.gitlab-ci.yml)
- **发布内容**　两平台均优先复用已登记的 `index.html`，缺失或校验不符时自动重建，只发布一个 HTML。支持在默认分支手动重跑。[首次启用、设密与故障排查](docs/BUILD.md#github-pages-与-gitlab-pages)
- **从源码构建**　准备 Node.js 22.x 与 Python 3.12，在仓库根目录运行：

```sh
npm run deps:prepare
npm ci --offline --include=dev --include=optional
npm run package
```

构建生成逐字节一致的 `index.html`、`dist/index.html` 与 `dist/surveillance_analysis.html`。离线依赖、Pages 成品登记、流水线口令、推荐模型准备与原生 C/C++/WASM 编译见 [构建与发布说明](docs/BUILD.md)。

## 基本使用

1. **导入录像**：点击顶部「导入录像」多选文件，或点击「选择文件夹」递归导入，也可直接将多个文件与文件夹拖入工作台。支持按内容自动探测 MPEG-PS / MP4 / MOV / MPEG-TS 中的 H.264，并支持同摄像头按录制时间拼接播放。
2. **播控与界面调节**：支持 `0.5×` 及 `1×–32×` 共 33 档倍速；键盘沿用 VLC 习惯（`Space` 播停、`E`/`Shift+E` 单帧前进/后退、`Shift+←/→` 固定时长跳转默认 1 秒可调、`[`/`]`/`=` 调速与复原、`F`/`M` 全屏与音轨），支持无倍率单帧、倍率单帧与固定时长跳转三种模式。标题栏提供「跟随系统 / 浅色 / 夜间」三态主题与「中文 / English」语言一键切换；所有控件均支持鼠标悬停（复用悬停阈值）查看说明。
3. **区域检测与结果导出**：在右侧「区域与参数」中绘制或添加最多 5 个 ROI，按需配置目标类型与颜色筛选；采样间隔默认跟随各视频原生帧间隔。在「高级配置」选择分析模式和 CPU 数上限。点击「开始运动侦测」后实时展示 CPU、RAM、GPU、VRAM 实际资源消耗，完成后可在时间轴与事件列表中筛选、联动回放。点击「导出事件」保存可离线预览的 HTML 报告，点击列表底部「导出当前筛选」保存所有匹配事件。「导入事件」支持该报告和历史 JSON、CSV。

小框像素抖动检测继承运动确认时长（默认 0.5 秒），框选后自动取特征面积占比（最低 1%），可按区域以 0.1 个百分点微调最小变化像素占比和设置非特征像素权重。灰度对照结果、实际后端及回退原因可在任务详情查看。[抖动检测](docs/features/roi-and-detection.md)

目标识别默认在物理 WebGPU 上优先使用已验证的 LiteRT 配对，其他模型自动使用 ORT Web。可在「高级配置」勾选「禁用 LiteRT（强制使用 ORT Web）」。配套 TFLite 从所选模型目录或文件加载。[模型与资源](docs/features/models-and-resources.md)

在网页顶部点击「帮助」可离线检索功能、快捷键与参数说明。详细功能设计、架构、模型与验收记录请参阅：[功能说明索引](docs/features/README.md) · [构建与发布](docs/BUILD.md) · [架构与数据流](docs/ARCHITECTURE.md) · [密码与完整性](docs/PROTECTION.md) · [开源库选型](docs/SELECTION.md) · [验收记录](docs/VALIDATION.md) · [工程规范](docs/AGENTS.md)

默认网页使用 FFmpeg 解封装，保留 WebCodecs 硬件加速和 FFmpeg 软解。需在本地验证 libmedia 时，参阅[可选构建说明](docs/BUILD.md#解封装方式)。

## 许可证

本项目自研代码采用 [Apache License 2.0](LICENSE)。第三方代码、派生文件、字体、模型、SDK 和素材保留其原有版权和许可。具体适用范围、来源与分发说明见[第三方许可声明](THIRD_PARTY_NOTICES.md)。

模型页显示各精度的上游链接和许可。“下载并使用”从上游读取 ONNX，校验长度和 SHA-256 后试运行。NanoDet FP32 和 YOLOX-S FP32 可同时取得标明“本项目转换件”的 TFLite，缺少配对时继续使用 ONNX。选择本地文件或恢复目录不会自动下载。请遵守所选模型的许可，视频和结果留在本机。
