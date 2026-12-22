import type {
  DecodeMode,
  DeviceDomain,
  GpuAdapterOption,
  GpuDiagnostic,
  ModelSpec,
  MotionEvent,
  Params,
  PreparedFile,
  Region,
  RoiFrameObservation,
  RuntimeTransition,
  Target,
} from '../../components/contracts/types';
import type {JitterRoute} from '../../components/contracts/types';
import type {MotionEvidence} from '../../components/analysis/motion/stability';
import type {Resources, WorkerMetricDelta} from './resources';
import type {AssetMap} from '../../base/assets';
import type {InferenceOptions} from '../../components/analysis/detection/engine';

export interface InferenceReady {
  backend: string;
  validatedPair?: string;
  diagnostic?: GpuDiagnostic;
  initDurationMs?: number;
  transitions?: RuntimeTransition[];
  gpuAdapter?: GpuAdapterOption;
}

export interface LocalInferenceRequest {
  taskId: string;
  model: ModelSpec;
  options: InferenceOptions;
  assets: AssetMap;
}

export interface Segment {
  file: PreparedFile;
  from: number;
  to: number;
  leadFrom?: number;
  maxTo?: number;
  lookback?: number;
  sampleTimes: Float64Array;
  begin: number;
  end: number;
  regions: Region[];
  params: Params;
  taskId: string;
  shardId: string;
  mode: DecodeMode;
  port?: MessagePort;
  control: MessagePort;
  cpuPermit?: MessagePort;
  gpuPermit?: MessagePort;
  referencePort?: MessagePort;
  profileGpu?: boolean;
  assets: AssetMap;
  resources: Resources;
  model?: ModelSpec;
  liteRtSkip?: string;
  gpuAdapter?: GpuAdapterOption;
  deviceDomain?: DeviceDomain;
  inferenceDomain?: DeviceDomain;
}

export type Evidence =
  | {
      type: 'motion';
      n: number;
      time: number;
      positive: string[];
      pending?: string[];
      extended?: boolean;
      activeRois?: string[];
      thumbnail?: Blob;
      observations?: Record<string, RoiFrameObservation>;
      backend: string;
      diagnostic?: GpuDiagnostic;
      inferenceDiagnostic?: GpuDiagnostic;
    }
  | {type: 'jitter_event'; event: MotionEvent; closed: boolean}
  | {type: 'jitter_route'; route: JitterRoute}
  | {type: 'thumbnail'; n: number; time?: number; roiIds: string[]; image: Blob}
  | {
      type: 'classified';
      n: number;
      roiId: string;
      targets: Target[];
      motionMetrics?: MotionEvidence[];
      lowTargets?: Target[];
      lowMetrics?: MotionEvidence[];
      extended?: boolean;
      backend: string;
      diagnostic?: GpuDiagnostic;
    }
  | {type: 'stopped'}
  | {type: 'done'};

export type Checkpoint = Evidence & {taskId: string; shardId: string; sequence: number};

export interface CheckpointBatchMessage {
  type: 'batch';
  taskId: string;
  shardId: string;
  items: Checkpoint[];
}

export interface TelemetryMessage extends WorkerMetricDelta {
  type: 'telemetry';
  taskId: string;
  shardId: string;
  closed?: boolean;
}

export interface RuntimeEventMessage {
  type: 'runtime_event';
  taskId: string;
  shardId: string;
  transitions: RuntimeTransition[];
}

export type ControlMessage =
  Checkpoint | CheckpointBatchMessage | TelemetryMessage | RuntimeEventMessage;
