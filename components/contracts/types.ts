export type Container = 'MPEG-PS' | 'MP4/MOV' | 'MPEG-TS';
export type DecodeMode = 'auto' | 'software';
export interface KeyPoint {
  time: number;
  pos: number;
}
export interface MediaInfo {
  kind: number;
  container: Container;
  offset: number;
  codec: string;
  audio: string;
  audioOffset: number | null;
  profile?: number;
  level?: number;
  width: number;
  height: number;
  fps: number;
  duration: number;
  origin: number;
  timeBase: number;
  wall: number | null;
}
export interface Recording {
  id: string;
  file: File;
  relativePath?: string;
  camera?: string;
  info?: MediaInfo;
  keys?: KeyPoint[];
  times?: Float64Array;
  progress: number;
  error?: string;
}
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export type NightEnhanceMode = 'auto' | 'on' | 'off';
export type RecallMode = 'high_recall' | 'balanced';
export type RoiDetectionMode = 'standard' | 'micro_jitter';
export type DeviceDomain = 'gpu' | 'cpu';
export type AnalysisMode = 'hybrid' | 'gpu_preferred' | 'cpu_preferred' | 'gpu' | 'cpu';

export interface RoiParams {
  detectionMode?: RoiDetectionMode;
  minimum?: number;
  sensitivity?: number;
  confidence?: number;
  nightEnhance?: NightEnhanceMode;
  recallMode?: RecallMode;
  jitterThresholdPx?: number;
  impactThresholdPx?: number;
  minChangedPixelPercent?: number;
  /** Only materialized snapshots include the automatic percentage and its origin. */
  autoChangedPixelPercent?: boolean;
  nonFeatureWeight?: number;
  occlusionGuard?: boolean;
  haloMarginRatio?: number;
}

export interface Region extends Rect {
  id: string;
  number: number;
  name: string;
  enabled: boolean;
  targetTypes?: string[];
  targetColors?: string[];
  params?: RoiParams;
  /** Counts of local peaks by contrast, never the image or a position mask. */
  jitterFeatures?: {pixels: number; peaks: number[]};
}
export type GpuPowerTier = 'high-performance' | 'default' | 'low-power';
export type GpuSelection = 'all' | 'strongest' | string[];
export interface GpuAdapterRequest {
  powerPreference?: 'high-performance' | 'low-power';
  featureLevel?: 'compatibility';
}
export interface GpuAdapterOption {
  id: string;
  label: string;
  vendor?: string;
  architecture?: string;
  device?: string;
  description?: string;
  software: boolean;
  requestOptions: GpuAdapterRequest;
  tier: GpuPowerTier;
  hasF16: boolean;
  score?: number;
  rank: number;
}
export interface Params {
  interval: number;
  minimum: number;
  sensitivity: number;
  confidence: number;
  maxCpuCores: number;
  prioritySpeedRatio: number;
  maxMemoryMiB: number;
  accelerator: AnalysisMode;
  disableLiteRt?: boolean;
  gpuSelection?: GpuSelection;
  nightEnhance?: NightEnhanceMode;
  recallMode?: RecallMode;
}

export type TargetSource =
  | 'detector'
  | 'detector-lowconf'
  | 'night-light-motion'
  | 'dark-motion'
  | 'pixel-jitter'
  | 'pixel-impact';

export type InferenceSource =
  | 'detector'
  | 'night-light-motion'
  | 'dark-motion'
  | 'pixel-jitter'
  | 'pixel-impact'
  | 'pure-motion';

export interface JitterAttempt {
  stageMs?: Record<string, number>;
  uploadedBytes?: number;
  textureBytes?: number;
  verifiedFrames: number;
  grayMismatchFrames?: number;
  firstGrayMismatchSample?: number;
  inputCheckMs: number;
  readbackBytes: number;
  peakVramBytes: number;
}
export interface JitterRoute extends JitterAttempt {
  gpuAttempt?: JitterAttempt;
  version: string;
  backend: 'cpu' | 'webgpu';
  decoder?: 'ffmpeg-wasm' | 'webcodecs-hardware-preferred' | 'webcodecs-browser-selected';
  fallback?: string;
}
export interface JitterMetrics {
  kind: 'jitter' | 'impact';
  peakShiftPx: number;
  residualShiftPx: number;
  oscillationCount: number;
  haloGuarded: boolean;
  contactDetected?: boolean;
}

export interface JitterSample {
  n: number;
  time: number;
  dx: number;
  dy: number;
  shiftPx: number;
  phaseResponse: number;
  lkShiftPx: number;
  lkP90Px: number;
  lkInlierRatio: number;
  refShiftPx: number;
  refZncc: number;
  alignedZncc: number;
  innerActiveRatio: number;
  haloActiveRatio: number;
  connectedToHaloRatio: number;
  innerLumaDelta: number;
  haloLumaDelta: number;
}

export interface RoiFrameObservation {
  weatherOnly?: boolean;
  n: number;
  time: number;
  meanLuma: number;
  p25Luma: number;
  darkRatio: number;
  brightRatio: number;
  whiteBrightRatio: number;
  meanSat: number;
  quadLuma: [number, number, number, number];
  rawMotionRatio: number;
  darkFgRatio: number;
  blobs?: Rect[];
  lowTargets?: Target[];
  lowMetrics?: ({n?: number; zp: number; zr: number; cohFlow: number | null} | undefined)[];
}

export interface Target extends Rect {
  colors?: {name: string; share: number}[];
  label: string;
  confidence: number;
  time: number;
  trackId?: string;
  source?: TargetSource;
  colorUncertain?: boolean;
}

export interface MotionEvent {
  id: string;
  fileId: string;
  fileName: string;
  roiId: string;
  roiName: string;
  number: number;
  start: number;
  end: number;
  targets: Target[];
  thumbnail?: Blob;
  evidenceTime?: number;
  truncatedStart?: boolean;
  truncatedEnd?: boolean;
  recognitionIncomplete?: boolean;
  trackId?: string;
  inferenceSource?: InferenceSource;
  evidenceReasons?: string[];
  jitterMetrics?: JitterMetrics;
  fileBytes?: number;
  relativePath?: string;
  camera?: string;
}
export type Profile =
  'nanodet' | 'yolo-class' | 'yolo-objectness' | 'nms' | 'split' | 'yolox' | 'rtdetr';
export type ModelQuantization = 'fp32' | 'fp16' | 'int8';
export type ModelSortMode = 'recommended' | 'accuracy' | 'size' | 'cpu_fast' | 'gpu_fast';
export interface LiteRtPair {
  filename: string;
  digest: string;
  byteLength: number;
  onnxDigest: string;
  source?: string;
}
export interface ModelSpec {
  liteRt?: LiteRtPair;
  liteBytes?: Blob;
  liteValidated?: string;
  id: string;
  name: string;
  profile: Profile;
  size: number;
  labels: string[];
  byteLength?: number;
  filename?: string;
  digest: string;
  source: string;
  license: string;
  bytes?: Blob;
  extras?: {path: string; data: Blob; digest: string}[];
  color?: 'rgb' | 'bgr';
  layout?: 'nchw' | 'nhwc';
  normalizedBoxes?: boolean;
  boxOrder?: 'xyxy' | 'yxyx';
  scale?: number;
  mean?: number[];
  std?: number[];
  url?: string;
  group?: string;
  groupName?: string;
  quantization?: ModelQuantization;
  family?: string;
  paramsM?: number;
  gflops?: number;
  map50_95?: number;
  cpuLatencyMs?: number;
  gpuLatencyMs?: number;
  webgpuSupported?: boolean;
  ioDtype?: 'float32' | 'float16';
  labelSpace?: 'coco80' | 'coco91';
  resize?: 'letterbox' | 'stretch';
}
export interface ModelGroup {
  group: string;
  name: string;
  family: string;
  license: string;
  size: number;
  paramsM: number;
  gflops: number;
  map50_95: number;
  variants: ModelSpec[];
  defaultVariantId: string;
}
export interface FrameThumbnail {
  n: number;
  time: number;
  image: Blob;
}
export interface Span extends MotionEvent {
  first: number;
  last: number;
  shardFrom?: number;
  shardTo?: number;
  closedByNegative?: boolean;
  motionMetrics?: ({n?: number; zp: number; zr: number; cohFlow: number | null} | undefined)[];
  observations?: RoiFrameObservation[];
  thumbnails?: FrameThumbnail[];
}
export type SpanRange = Pick<Span, 'fileId' | 'roiId' | 'first' | 'last' | 'start' | 'end'>;
export interface Snapshot {
  inputs: {
    id: string;
    name: string;
    bytes: number;
    relativePath?: string;
    camera?: string;
    info?: MediaInfo;
    error?: string;
  }[];
  id: string;
  created: string;
  files: string[];
  regions: Region[];
  params: Params;
  model: Omit<ModelSpec, 'bytes' | 'extras' | 'liteBytes'> & {externalHashes?: string[]};
  mode: DecodeMode;
}
export interface PreparedFile {
  id: string;
  file: File;
  info: MediaInfo;
  keys: KeyPoint[];
}
export interface GpuIslandPlan {
  initialVideoRate?: number;
  gpuId: string;
  label: string;
  rank: number;
  weight: number;
  lanes: number;
  score?: number;
}
export interface GpuIslandStat extends GpuIslandPlan {
  completedShards: number;
  videoSeconds: number;
  wallSeconds: number;
  throughputX: number;
  tailCutoffs: number;
}
export type GpuReasonCode =
  | 'ready'
  | 'software_adapter'
  | 'disabled_by_user'
  | 'device_affinity_cpu'
  | 'insecure_context'
  | 'api_unsupported'
  | 'no_adapter'
  | 'budget_exceeded'
  | 'operator_fallback'
  | 'device_lost'
  | 'init_failed';
export interface GpuDiagnostic {
  liteRtReason?: string;
  runtime?: 'LiteRT' | 'ORT Web';
  code: GpuReasonCode;
  adapter?: string;
  vendor?: string;
  architecture?: string;
  webglRenderer?: string;
  webglHardware?: boolean;
  requiredMiB?: number;
  limitMiB?: number;
  detail?: string;
}
export interface GpuEnvironmentReport {
  webgpu: GpuDiagnostic;
  adapters: GpuAdapterOption[];
  webcodecsHwDecode: 'supported' | 'software_only' | 'unsupported';
  isLinux: boolean;
  isWindows: boolean;
  browserHint: 'edge' | 'chromium' | 'firefox' | 'safari' | 'other';
  checkedAt: number;
}

export type LogLevel = 'action' | 'state' | 'warn' | 'error';
export type LogCategory =
  'runtime' | 'task' | 'model' | 'playback' | 'files' | 'roi' | 'params' | 'ui';

export type RuntimeDomain = 'inference' | 'motion' | 'decoder' | 'opencv' | 'storage';

export type RuntimeTransitionKind =
  | 'runtime_switch'
  | 'gpu_to_cpu'
  | 'runtime_and_gpu'
  | 'decoder_fallback'
  | 'opencv_fallback'
  | 'software_gpu'
  | 'storage_fallback';

export interface RuntimeTransition {
  id: string;
  domain: RuntimeDomain;
  kind: RuntimeTransitionKind;
  phase: 'preflight' | 'init' | 'runtime' | 'validation';
  fromRuntime: string;
  toRuntime: string;
  fromDevice?: 'gpu' | 'cpu';
  toDevice?: 'gpu' | 'cpu';
  reasonCode: string;
  reasonDetail?: string;
  adapter?: string;
  durationMs?: number;
  taskId?: string;
  fileId?: string;
  shardId?: string;
  modelName?: string;
  warningZh: string;
  warningEn: string;
  guidanceZh?: string;
  guidanceEn?: string;
  timestamp: number;
}

export type LogMetaValue = string | number | boolean | null | undefined;

export interface LogEntry {
  id: string;
  seq: number;
  sessionId: string;
  timestamp: number;
  isoTime: string;
  sinceSessionMs: number;
  level: LogLevel;
  category: LogCategory;
  event: string;
  messageZh: string;
  messageEn: string;
  warningZh?: string;
  warningEn?: string;
  guidanceZh?: string;
  guidanceEn?: string;
  durationMs?: number;
  fromState?: string;
  toState?: string;
  taskId?: string;
  fileId?: string;
  shardId?: string;
  roiId?: string;
  modelId?: string;
  meta?: Record<string, LogMetaValue>;
}
