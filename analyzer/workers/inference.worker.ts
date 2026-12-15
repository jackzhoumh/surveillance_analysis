import {Engine} from '../../components/analysis/detection/engine';

interface PendingRequest {
  id: number;
  bitmap?: ImageBitmap;
  rgba?: ArrayBuffer;
  width?: number;
  height?: number;
  threshold: number;
  enhanceGamma?: number;
  replyPort: MessagePort;
}

let engine: Engine | undefined;
let selfBusy = false;
let lastTelemetry = 0;
let nextReqId = 1;
const queue: PendingRequest[] = [];

function reportTelemetry(force = false) {
  if (!engine) return;
  const now = performance.now();
  if (!force && now - lastTelemetry < 260) return;
  lastTelemetry = now;
  self.postMessage({type: 'telemetry', ...engine.consumeMetrics()});
}

function reportTransitions() {
  const transitions = engine?.consumeTransitions();
  if (transitions?.length) self.postMessage({type: 'runtime_event', transitions});
}

/**
 * Isolated per-GPU / per-CPU inference worker.
 * Serves ONLY its bound analysis lanes with zero cross-GPU forwarding so frames never hop GPUs.
 */
async function runLocal(req: PendingRequest) {
  try {
    const targets = req.bitmap
      ? await engine!.infer(req.bitmap, req.threshold, req.enhanceGamma ?? 1)
      : await engine!.inferRgba(
          new Uint8ClampedArray(req.rgba!),
          req.width!,
          req.height!,
          req.threshold,
        );
    reportTransitions();
    try {
      req.replyPort.postMessage({
        targets,
        backend: engine!.backend,
        diagnostic: engine!.diagnostic,
      });
    } catch {
      /* Shard port closed on cancellation. */
    }
    reportTelemetry();
  } catch (e) {
    reportTransitions();
    try {
      req.replyPort.postMessage({error: String((e as Error).message ?? e)});
    } catch {}
  } finally {
    try {
      req.bitmap?.close();
    } catch {}
    selfBusy = false;
    pump();
  }
}

function pump() {
  if (selfBusy || !queue.length) return;
  const req = queue.shift()!;
  selfBusy = true;
  void runLocal(req);
}

self.onmessage = async ({data}) => {
  try {
    if (data.type === 'init') {
      engine = await Engine.open(data.model, data.options);
      reportTelemetry(true);
      self.postMessage({
        type: 'ready',
        backend: engine.backend,
        validatedPair: engine.validatedPair,
        diagnostic: engine.diagnostic,
        initDurationMs: engine.initDurationMs,
        transitions: engine.consumeTransitions(),
        gpuAdapter: engine.gpuAdapter,
      });
    } else if (data.type === 'attach') {
      const port: MessagePort = data.port;
      port.onmessage = ({data: req}) => {
        if (req.close) {
          for (let i = queue.length - 1; i >= 0; i--) {
            if (queue[i].replyPort === port) {
              try {
                queue[i].bitmap?.close();
              } catch {}
              queue.splice(i, 1);
            }
          }
          port.close();
          return;
        }
        queue.push({
          id: nextReqId++,
          bitmap: req.bitmap,
          rgba: req.rgba,
          width: req.width,
          height: req.height,
          threshold: req.threshold,
          enhanceGamma: req.enhanceGamma,
          replyPort: port,
        });
        pump();
      };
      port.start();
    } else if (data.type === 'close') {
      for (const req of queue.splice(0, queue.length)) {
        try {
          req.bitmap?.close();
        } catch {}
      }
      reportTelemetry(true);
      await engine?.close();
      self.close();
    }
  } catch (e) {
    self.postMessage({type: 'error', message: String((e as Error).message ?? e)});
  }
};
