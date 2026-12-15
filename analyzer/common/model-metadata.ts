import type {Locale} from '../../components/settings/preferences';

export interface ModelGroupCopy {
  architecture: string;
  positioning: string;
  highlights: string;
}

const ZH: Record<string, ModelGroupCopy> = {
  'nanodet-plus-416': {
    architecture: 'ShuffleNetV2 1.5× + GhostPAN + GFL（Anchor-Free CNN）',
    positioning: '零等待内置默认 · 极速低功耗 CPU 筛查',
    highlights:
      '单文件随页内嵌、1.52 GFLOPs 极低开销，INT8/FP32 均支持 WebGPU；远景小目标召回弱于 640px 大模型。',
  },
  'yolox-s': {
    architecture: 'CSPDarknet + PAFPN + 解耦头（Anchor-Free CNN，需 NMS）',
    positioning: '经典商用友好 Apache-2.0 平衡型 CNN',
    highlights:
      '无 AGPL 限制、架构成熟稳定，OpenCV 官方 INT8 仅 9 MB；算力效率略逊于新一代 YOLO26/YOLO11。',
  },
  yolov10n: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA（端到端无 NMS）',
    positioning: '轻量端到端无 NMS 入门级',
    highlights:
      '首个取消 NMS 后处理的 YOLO，密集人车场景延迟平稳、体积小巧，FP32 原生支持 WebGPU。',
  },
  yolov10s: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA（Small，无 NMS）',
    positioning: '端到端轻量平衡档',
    highlights: '较 v10n 精度跃升 +7.8 mAP，WebGPU 与 CPU 表现均衡，适合中低配主机常规监控分析。',
  },
  yolov10m: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA（Medium，无 NMS）',
    positioning: '主流中档通用检测',
    highlights: '跨越 50 mAP 门槛，对行人、非机动车及遮挡车辆检出稳定，WebGPU 吞吐表现优秀。',
  },
  yolov10b: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA（Balanced 增宽，无 NMS）',
    positioning: '中高档精度-延迟折中版',
    highlights: '通过加宽通道提升召回率，延迟显著低于 v10l，兼顾高准确率与高并发分析速度。',
  },
  yolov10l: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA（Large，无 NMS）',
    positioning: '高精度 GPU 监控检测',
    highlights: '复杂光照与远距车辆检测稳健；INT8 将体积压缩至 25 MB 方便纯 CPU 轻量部署。',
  },
  yolov10x: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA（X-Large，无 NMS）',
    positioning: 'YOLOv10 旗舰高精度档',
    highlights: '纯 CNN 算子在浏览器 WebGPU 稳定性极佳，适合注重端到端低抖动的高精复核。',
  },
  yolo11n: {
    architecture: 'C3k2 + SPPF + C2PSA 空间注意力 CNN（需 NMS）',
    positioning: '工业级超快 GPU / 边缘标杆',
    highlights:
      'T4 GPU 延迟仅 1.50 ms 属全场最低档之一，参数效率显著优于 YOLOv8，FP16 体积仅 5.4 MB。',
  },
  yolo11s: {
    architecture: 'C3k2 + SPPF + C2PSA 空间注意力 CNN（Small，需 NMS）',
    positioning: '高性价比通用部署主力',
    highlights: 'C2PSA 注意力增强前景提取，同等算力下精度高于 YOLOv10s，适合主流桌面与笔记本。',
  },
  yolo11m: {
    architecture: 'C3k2 + SPPF + C2PSA 空间注意力 CNN（Medium，需 NMS）',
    positioning: '中高端稳健工业标准',
    highlights: '内存占用平稳、泛化能力强，FP16 约 40 MB 即可在 WebGPU 实现高帧率中档识别。',
  },
  yolo12n: {
    architecture: 'Area Attention 区域注意力 + R-ELAN（需 NMS）',
    positioning: '注意力驱动超轻量检测',
    highlights: '首次将高效区域自注意力引入 YOLO，Nano 级即达 40.6 mAP，遮挡与复杂背景表现突出。',
  },
  yolo26n: {
    architecture: '端到端无 NMS + 去 DFL 简化头 + ProgLoss + STAL',
    positioning: '新一代 CPU / 边缘极速王者',
    highlights: '去除 DFL 与 NMS 使 CPU 提速约 43%，仅 5.4 GFLOPs；STAL 显著改善远景小目标识别。',
  },
  yolo26s: {
    architecture: '端到端无 NMS + 去 DFL 简化头 + STAL（Small）',
    positioning: '新一代全能甜点主力',
    highlights: '不到 21 GFLOPs 达成 48.6 mAP，兼具极速 WebGPU 与优异 CPU 吞吐，推荐作为常规主力。',
  },
  yolo26m: {
    architecture: '端到端无 NMS + 去 DFL 简化头 + STAL（Medium）',
    positioning: '中高精 WebGPU 主力',
    highlights:
      '以 Medium 体积逼近上代 Large 精度（53.1%），端到端无 NMS 输出稳定且原生加速 WebGPU。',
  },
  yolo26l: {
    architecture: '端到端无 NMS + 去 DFL 简化头 + STAL（Large）',
    positioning: '高精高效端到端检测',
    highlights: '仅 86.4 GFLOPs 突破 55.0 mAP，精度全面超越 YOLOv10x 且计算量仅约其一半。',
  },
  yolo26x: {
    architecture: '端到端无 NMS + 去 DFL 简化头 + STAL（X-Large）',
    positioning: 'WebGPU 原生最高精度旗舰 YOLO',
    highlights: '原生支持浏览器 WebGPU 的最高精度 YOLO（57.5% mAP），夜间与密集人车监控优势显著。',
  },
  'rtdetr-v2-r18vd': {
    architecture: 'ResNet-18vd + 混合编码器（AIFI+CCFM）+ 可变形 DETR',
    positioning: '轻量商用友好实时 DETR',
    highlights: 'Apache-2.0 许可、无 NMS、全局上下文建模强；WebGPU 因算子限制通常自动回退 CPU。',
  },
  'rtdetr-v2-r34vd': {
    architecture: 'ResNet-34vd + 混合编码器 + 可变形 DETR',
    positioning: '中档经典实时 DETR',
    highlights: 'ResNet-34vd 骨干特征更丰富，逼近 50 mAP，INT8 仅 32 MB 便于本地 CPU 复核。',
  },
  'rtdetr-v2-r50vd': {
    architecture: 'ResNet-50vd + 混合编码器 + 可变形 DETR',
    positioning: '高精度经典 DETR 基线',
    highlights:
      '经典 Apache-2.0 高精基线（53.4% mAP），INT8 将体积压缩至 44 MB 并明显提升 CPU 速度。',
  },
  'rtdetr-v2-r101vd': {
    architecture: 'ResNet-101vd + 混合编码器 + 可变形 DETR',
    positioning: '深层骨干高精 DETR',
    highlights: '深层 ResNet-101vd 语义表征稳健，适合作为重型经典 DETR 对照，算力开销较高。',
  },
  'dfine-n': {
    architecture: 'HGNetv2 + 细粒度分布精炼（FDR）+ GO-LSD 自蒸馏 DETR',
    positioning: '超轻量 Apache-2.0 实时 DETR',
    highlights: '仅 3.8M 参数与 7.0 GFLOPs 达到 42.8 mAP，边界框定位紧致度显著优于同级 Nano YOLO。',
  },
  'dfine-s': {
    architecture: 'HGNetv2-B0 + FDR + GO-LSD（Obj365→COCO 预训练）',
    positioning: '小体积破 50 mAP 商用首选',
    highlights:
      '仅 25 GFLOPs / INT8 11 MB 即达 50.7 mAP，Apache-2.0 商用友好，小目标定位极为精准。',
  },
  'dfine-m': {
    architecture: 'HGNetv2-B2 + FDR + GO-LSD（Obj365→COCO 预训练）',
    positioning: '中量级 SOTA 精度效率王',
    highlights: '仅 57 GFLOPs 实现 55.1 mAP，以不到 1/4 算力反超 RT-DETRv2 R101vd 与 YOLOv10x。',
  },
  'dfine-l': {
    architecture: 'HGNetv2-B4 + FDR + GO-LSD（Obj365→COCO 预训练）',
    positioning: '准旗舰高精度监控分析',
    highlights: '91 GFLOPs 斩获 57.2 mAP，对监控画面中的远处行人、小尺寸非机动车定位尤为出色。',
  },
  'dfine-x': {
    architecture: 'HGNetv2-B5 + FDR + GO-LSD（Obj365→COCO 预训练）',
    positioning: '全场最高精度 Apache-2.0 旗舰',
    highlights: '59.3% COCO mAP 开放权重天花板，支持 INT8 压缩至 64.5 MB，适合离线精细复核取证。',
  },
  'rfdetr-nano': {
    architecture: 'DINOv2 ViT + 权重共享 NAS + 浅层可变形 DETR（384px）',
    positioning: '强泛化 ViT 轻量实时 DETR',
    highlights: '依托 DINOv2 预训练，在监控视角畸变、雨雾、低照度等跨域场景下鲁棒性极佳。',
  },
  'rfdetr-small': {
    architecture: 'DINOv2 ViT + 权重共享 NAS + 浅层可变形 DETR（512px）',
    positioning: '跨域鲁棒性平衡主力',
    highlights: '512px 下实现 53.0 mAP，Apache-2.0 许可，对罕见姿态行人及复杂天气车辆泛化突出。',
  },
  'rfdetr-medium': {
    architecture: 'DINOv2 ViT + 权重共享 NAS + 浅层可变形 DETR（576px）',
    positioning: '高效 ViT 架构甜点旗舰',
    highlights: '576px 达成 54.7 mAP，参数量仅 33.7M，兼顾高精度与全域监控场景零样本泛化。',
  },
  'rfdetr-large': {
    architecture: 'DINOv2 ViT-Large（128M）+ 可变形 DETR 解码器（560px）',
    positioning: '大容量 ViT 跨域高精旗舰',
    highlights:
      '128M 参数 ViT 骨干，复杂遮挡与弱光语义理解极强；权重体积较大，适合高配离线深度分析。',
  },
};

const EN: Record<string, ModelGroupCopy> = {
  'nanodet-plus-416': {
    architecture: 'ShuffleNetV2 1.5× + GhostPAN + GFL (Anchor-Free CNN)',
    positioning: 'Built-in zero-wait default · ultra-fast low-power CPU screening',
    highlights:
      'Embedded in the standalone HTML at 1.52 GFLOPs with WebGPU support for both INT8/FP32; lower distant small-object recall than 640px models.',
  },
  'yolox-s': {
    architecture: 'CSPDarknet + PAFPN + Decoupled Head (Anchor-Free CNN, NMS)',
    positioning: 'Classic permissive Apache-2.0 balanced CNN',
    highlights:
      'No AGPL obligations, mature stability, and 9 MB official OpenCV INT8; slightly behind YOLO26/YOLO11 in FLOPs efficiency.',
  },
  yolov10n: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA (End-to-End NMS-Free)',
    positioning: 'Lightweight NMS-free entry detector',
    highlights:
      'First NMS-free YOLO with flat latency in crowded pedestrian/traffic scenes; tiny footprint and proven WebGPU stability.',
  },
  yolov10s: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA (Small, NMS-Free)',
    positioning: 'Balanced lightweight end-to-end detector',
    highlights:
      '+7.8 mAP jump over v10n with balanced WebGPU and CPU throughput for everyday surveillance analysis.',
  },
  yolov10m: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA (Medium, NMS-Free)',
    positioning: 'Mainstream mid-tier general detector',
    highlights:
      'Crosses 50 mAP with solid recall on pedestrians, cyclists, and occluded vehicles at strong WebGPU speed.',
  },
  yolov10b: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA (Balanced Width, NMS-Free)',
    positioning: 'Upper-mid accuracy/latency sweet spot',
    highlights:
      'Wider channels boost accuracy well below v10l latency, ideal for high-recall GPU batches.',
  },
  yolov10l: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA (Large, NMS-Free)',
    positioning: 'High-accuracy GPU surveillance detector',
    highlights:
      'Reliable under challenging lighting and long-range traffic; INT8 trims file size to 25 MB for CPU use.',
  },
  yolov10x: {
    architecture: 'CSPNet + SCDown + C2fCIB + PSA (X-Large, NMS-Free)',
    positioning: 'YOLOv10 flagship accuracy tier',
    highlights:
      'Pure CNN operators run rock-solid on browser WebGPU with jitter-free end-to-end detections.',
  },
  yolo11n: {
    architecture: 'C3k2 + SPPF + C2PSA Spatial Attention CNN (NMS)',
    positioning: 'Ultra-fast GPU & edge production benchmark',
    highlights:
      'One of the lowest GPU latencies (1.50 ms T4) with superior accuracy-per-parameter over YOLOv8; FP16 is just 5.4 MB.',
  },
  yolo11s: {
    architecture: 'C3k2 + SPPF + C2PSA Spatial Attention CNN (Small, NMS)',
    positioning: 'High-value general deployment workhorse',
    highlights:
      'C2PSA boosts foreground focus, outperforming YOLOv10s at matching FLOPs on mainstream desktops and laptops.',
  },
  yolo11m: {
    architecture: 'C3k2 + SPPF + C2PSA Spatial Attention CNN (Medium, NMS)',
    positioning: 'Steady upper-mid industrial baseline',
    highlights:
      'Predictable memory footprint and strong generalization; 40 MB FP16 delivers fast WebGPU detection.',
  },
  yolo12n: {
    architecture: 'Area Attention + R-ELAN (Attention-Centric YOLO, NMS)',
    positioning: 'Attention-driven ultra-lightweight detector',
    highlights:
      'Brings Area Attention to YOLO, hitting 40.6 mAP at Nano scale for strong occlusion and clutter handling.',
  },
  yolo26n: {
    architecture: 'End-to-End NMS-Free + DFL-Free Head + ProgLoss + STAL',
    positioning: 'Next-gen CPU & edge speed leader',
    highlights:
      'Drops DFL & NMS for ~43% faster CPU inference at just 5.4 GFLOPs; STAL boosts distant small targets.',
  },
  yolo26s: {
    architecture: 'End-to-End NMS-Free + DFL-Free Head + STAL (Small)',
    positioning: 'Next-gen all-around desktop sweet spot',
    highlights:
      'Hits 48.6 mAP under 21 GFLOPs with fast WebGPU and CPU speeds — recommended everyday workhorse.',
  },
  yolo26m: {
    architecture: 'End-to-End NMS-Free + DFL-Free Head + STAL (Medium)',
    positioning: 'Upper-mid native WebGPU workhorse',
    highlights:
      'Approaches prior-gen Large accuracy (53.1% mAP) in Medium size with native NMS-free WebGPU execution.',
  },
  yolo26l: {
    architecture: 'End-to-End NMS-Free + DFL-Free Head + STAL (Large)',
    positioning: 'High-precision efficient end-to-end detector',
    highlights:
      'Reaches 55.0 mAP at 86.4 GFLOPs, beating YOLOv10x in accuracy at nearly half the compute.',
  },
  yolo26x: {
    architecture: 'End-to-End NMS-Free + DFL-Free Head + STAL (X-Large)',
    positioning: 'Highest-accuracy native WebGPU YOLO flagship',
    highlights:
      'Top-accuracy native WebGPU YOLO (57.5% mAP), excelling in dense traffic and low-light surveillance.',
  },
  'rtdetr-v2-r18vd': {
    architecture: 'ResNet-18vd + Hybrid Encoder (AIFI+CCFM) + Deformable DETR',
    positioning: 'Lightweight permissive real-time DETR',
    highlights:
      'Apache-2.0, NMS-free, strong global context; typically falls back to CPU/WASM under ORT WebGPU.',
  },
  'rtdetr-v2-r34vd': {
    architecture: 'ResNet-34vd + Hybrid Encoder + Deformable DETR',
    positioning: 'Mid-tier classic real-time DETR',
    highlights: 'Deeper ResNet-34vd features near 50 mAP; 32 MB INT8 suits local CPU review.',
  },
  'rtdetr-v2-r50vd': {
    architecture: 'ResNet-50vd + Hybrid Encoder + Deformable DETR',
    positioning: 'Classic high-accuracy DETR baseline',
    highlights:
      'Proven Apache-2.0 baseline (53.4% mAP); INT8 shrinks footprint to 44 MB with faster CPU throughput.',
  },
  'rtdetr-v2-r101vd': {
    architecture: 'ResNet-101vd + Hybrid Encoder + Deformable DETR',
    positioning: 'Deep-backbone high-accuracy DETR',
    highlights:
      'Strong deep ResNet-101vd semantics as a classic reference, though heavier than newer D-FINE models.',
  },
  'dfine-n': {
    architecture: 'HGNetv2 + Fine-Grained Distribution Refinement (FDR) + GO-LSD',
    positioning: 'Ultra-light Apache-2.0 real-time DETR',
    highlights:
      'Achieves 42.8 mAP at 3.8M params / 7.0 GFLOPs with tighter box localization than Nano YOLOs.',
  },
  'dfine-s': {
    architecture: 'HGNetv2-B0 + FDR + GO-LSD (Obj365→COCO Pretrained)',
    positioning: 'Compact >50 mAP permissive top pick',
    highlights:
      '50.7 mAP at 25 GFLOPs / 11 MB INT8 under Apache-2.0; standout localization on small objects.',
  },
  'dfine-m': {
    architecture: 'HGNetv2-B2 + FDR + GO-LSD (Obj365→COCO Pretrained)',
    positioning: 'Mid-size SOTA accuracy-per-FLOP leader',
    highlights:
      '55.1 mAP at just 57 GFLOPs — beating RT-DETRv2 R101vd and YOLOv10x at under a quarter the compute.',
  },
  'dfine-l': {
    architecture: 'HGNetv2-B4 + FDR + GO-LSD (Obj365→COCO Pretrained)',
    positioning: 'Near-flagship precision surveillance analysis',
    highlights:
      '57.2 mAP at 91 GFLOPs with sharp localization for distant pedestrians and two-wheelers.',
  },
  'dfine-x': {
    architecture: 'HGNetv2-B5 + FDR + GO-LSD (Obj365→COCO Pretrained)',
    positioning: 'Highest-accuracy Apache-2.0 flagship overall',
    highlights:
      '59.3% COCO mAP open-weight ceiling with 64.5 MB INT8 option, ideal for thorough offline forensic review.',
  },
  'rfdetr-nano': {
    architecture: 'DINOv2 ViT + Weight-Sharing NAS + Shallow Deformable DETR (384px)',
    positioning: 'Domain-robust lightweight ViT DETR',
    highlights:
      'DINOv2 pretraining yields exceptional resilience to camera distortion, weather, and low-light shifts.',
  },
  'rfdetr-small': {
    architecture: 'DINOv2 ViT + Weight-Sharing NAS + Shallow Deformable DETR (512px)',
    positioning: 'Cross-domain balanced ViT workhorse',
    highlights:
      '53.0 mAP at 512px under Apache-2.0; strong generalization on unusual poses and harsh weather.',
  },
  'rfdetr-medium': {
    architecture: 'DINOv2 ViT + Weight-Sharing NAS + Shallow Deformable DETR (576px)',
    positioning: 'High-efficiency ViT sweet-spot flagship',
    highlights:
      '54.7 mAP at 576px with 33.7M params, pairing strong COCO accuracy with zero-shot domain transfer.',
  },
  'rfdetr-large': {
    architecture: 'DINOv2 ViT-Large (128M) + Deformable DETR Decoder (560px)',
    positioning: 'Large-capacity ViT cross-domain flagship',
    highlights:
      '128M-param ViT backbone excels in heavy occlusion and dim scenes; large weights suited to high-spec offline runs.',
  },
};

export const MODEL_DESCRIPTIONS: Record<Locale, Record<string, ModelGroupCopy>> = {
  'zh-CN': ZH,
  'en-US': EN,
};

export function modelGroupCopy(group: string, locale: Locale): ModelGroupCopy {
  const dict = MODEL_DESCRIPTIONS[locale];
  return (
    dict[group] ?? {
      architecture: locale === 'en-US' ? 'ONNX Object Detector' : 'ONNX 目标检测网络',
      positioning: locale === 'en-US' ? 'General object detection' : '通用目标检测',
      highlights:
        locale === 'en-US'
          ? 'Supports pedestrians, motor vehicles, and non-motor vehicles.'
          : '支持行人、机动车、非机动车等常见监控目标识别。',
    }
  );
}
