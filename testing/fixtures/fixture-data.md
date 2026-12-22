# 验证夹具

`motion_20010203175531.mp4` 由 FFmpeg 的 testsrc2 与 sine 测试信号生成。画面为 320 × 180、10 fps、8 秒，含 H.264 B 帧与 AAC 音轨。文件名用于校验墙上时间。

`box.onnx`、`external.onnx` 和 `boxes.data` 由同目录的 Python 脚本生成。它们输出固定框，用于验证用户模型的加载、外置权重、坐标回投、事件过滤与导出。模型识别能力由独立的真实权重测试验证。
