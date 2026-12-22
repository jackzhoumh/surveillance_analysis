# 可选 TFLite 转换件

这两份 FP32 文件由本项目从 OpenCV Zoo 发布的 ONNX 模型转换，用于本地 LiteRT 推理，保留上游 Apache-2.0 许可。转换包含计算图、张量布局和模型格式适配。它们并非 OpenCV 发布的原始文件。

[模型许可](../components/analysis/detection/models/LICENSE) · [Apache-2.0](../LICENSE)

## NanoDet-Plus 416

- [OpenCV 上游原件](https://huggingface.co/opencv/object_detection_nanodet/resolve/5bfd47077350a726ad440dd7bd1e1e35e8ebcfb2/object_detection_nanodet_2022nov.onnx)
- 原始 ONNX SHA-256 为 `4b82da9944b88577175ee23a459dce2e26e6e4be573def65b1055dc2d9720186`。
- 转换件 [`nanodet.tflite`](../components/analysis/detection/models/nanodet.tflite) 共 3,833,672 字节，使用转换流程 2。
- 转换件 SHA-256 为 `2a0b3d6b6f82989e1ae2863659ab0d244d7529135a86216dae60be5ac931dcf9`。

## YOLOX-S · 640

- [OpenCV 上游原件](https://huggingface.co/opencv/object_detection_yolox/resolve/78c368f74ce73ee28fc7a1be418a598c71b58b52/object_detection_yolox_2022nov.onnx)
- 原始 ONNX SHA-256 为 `c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063`。
- 转换件 [`yolox-s.tflite`](../components/analysis/detection/models/yolox-s.tflite) 共 35,884,976 字节，使用转换流程 2。
- 转换件 SHA-256 为 `fd3063f9df09be65216fe225ee4d4ed14040461b86d95bf31b67e0b37b72f80d`。
