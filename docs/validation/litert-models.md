# LiteRT 与 ORT Web 模型兼容性表

每行对应一份 ONNX 权重及其精度。LiteRT 行已在物理 WebGPU 上完成整图推理，并在三个正样本帧上与 ORT 对照。ORT 行在当前构建中直接使用原 ONNX。摘要、首次及后续推理耗时见[逐项数值记录](litert.json)。

| 模型 | 权重精度 | 自动模式的识别引擎 | 结果与配套文件 |
| --- | --- | --- | --- |
| NanoDet-Plus 416 | INT8 | CPU 使用 ORT Web，物理 GPU 使用 WGSL | 原始 ONNX 在 ORT WebGPU 中有 CPU 算子。内置 WGSL 实现使用相同量化权重，6 个输出与 ORT/WASM 逐元素对照。见[阶段验收](../features/analysis-performance.md)。 |
| NanoDet-Plus 416 | FP32 | LiteRT / WebGPU | [nanodet.tflite](../../components/analysis/detection/models/nanodet.tflite)，最小 IoU 0.999999，最大置信度差 0.000001 |
| YOLOX-S · 640 | FP32 | LiteRT / WebGPU | [yolox-s.tflite](../../components/analysis/detection/models/yolox-s.tflite)，最小 IoU 0.999999，最大置信度差 0.000000 |
| YOLOX-S · 640 | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10n · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10n · 640 | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10s · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10s · 640 | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10m · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10m · 640 | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10b · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10b · 640 | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10l · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10l · 640 | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10x · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLOv10x · 640 | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLO11n · 640 | FP32 | LiteRT / WebGPU | [yolo11n.tflite](../../components/analysis/detection/models/yolo11n.tflite)，最小 IoU 0.999999，最大置信度差 0.000000 |
| YOLO11n · 640 | FP16 | LiteRT / WebGPU | [yolo11n-fp16.tflite](../../components/analysis/detection/models/yolo11n-fp16.tflite)，最小 IoU 0.997762，最大置信度差 0.000446 |
| YOLO11s · 640 | FP32 | LiteRT / WebGPU | [yolo11s.tflite](../../components/analysis/detection/models/yolo11s.tflite)，最小 IoU 0.999999，最大置信度差 0.000001 |
| YOLO11s · 640 | FP16 | LiteRT / WebGPU | [yolo11s-fp16.tflite](../../components/analysis/detection/models/yolo11s-fp16.tflite)，最小 IoU 0.997896，最大置信度差 0.000465 |
| YOLO11m · 640 | FP32 | LiteRT / WebGPU | [yolo11m.tflite](../../components/analysis/detection/models/yolo11m.tflite)，最小 IoU 1.000000，最大置信度差 0.000001 |
| YOLO11m · 640 | FP16 | LiteRT / WebGPU | [yolo11m-fp16.tflite](../../components/analysis/detection/models/yolo11m-fp16.tflite)，最小 IoU 0.999708，最大置信度差 0.000247 |
| YOLO12n · 640 | FP32 | LiteRT / WebGPU | [yolo12n.tflite](../../components/analysis/detection/models/yolo12n.tflite)，最小 IoU 0.999999，最大置信度差 0.000000 |
| YOLO12n · 640 | FP16 | LiteRT / WebGPU | [yolo12n-fp16.tflite](../../components/analysis/detection/models/yolo12n-fp16.tflite)，最小 IoU 0.996332，最大置信度差 0.000241 |
| YOLO26n · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLO26n · 640 | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLO26s · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLO26s · 640 | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLO26m · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLO26m · 640 | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLO26l · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLO26l · 640 | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLO26x · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| YOLO26x · 640 | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| RT-DETRv2 R18vd | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| RT-DETRv2 R18vd | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| RT-DETRv2 R34vd | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| RT-DETRv2 R34vd | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| RT-DETRv2 R50vd | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| RT-DETRv2 R50vd | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| RT-DETRv2 R101vd | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| RT-DETRv2 R101vd | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| D-FINE-N · 640 | FP32 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| D-FINE-N · 640 | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| D-FINE-S · 640 | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| D-FINE-S · 640 | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| D-FINE-M · 640 | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| D-FINE-M · 640 | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| D-FINE-L · 640 | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| D-FINE-L · 640 | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| D-FINE-X · 640 | FP16 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| D-FINE-X · 640 | INT8 | ORT Web | 该导出图在本机 WebGPU 委派阶段失败 |
| RF-DETR-Nano · 384 | FP16 | ORT Web | 转换器需要静态输入通道和高宽才能转换三次插值 |
| RF-DETR-Nano · 384 | INT8 | ORT Web | 转换器需要静态输入通道和高宽才能转换三次插值 |
| RF-DETR-Small · 512 | FP16 | ORT Web | 转换器需要静态输入通道和高宽才能转换三次插值 |
| RF-DETR-Small · 512 | INT8 | ORT Web | 转换器需要静态输入通道和高宽才能转换三次插值 |
| RF-DETR-Medium · 576 | FP16 | ORT Web | 转换器需要静态输入通道和高宽才能转换三次插值 |
| RF-DETR-Medium · 576 | INT8 | ORT Web | 转换器需要静态输入通道和高宽才能转换三次插值 |
| RF-DETR-Large · 560 | FP16 | ORT Web | 转换器需要静态输出高宽才能转换三次插值 |
| RF-DETR-Large · 560 | INT8 | ORT Web | 转换器需要静态输出高宽才能转换三次插值 |
