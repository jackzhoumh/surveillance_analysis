import {FrameReader} from '../../media/playback/reader';
let reader: FrameReader | undefined,
  latest: any = null,
  running = false,
  revision = 0;
let canvas: OffscreenCanvas;
let transferFrames = true;
let pendingKeys: FrameReader['keyframes'] | undefined;
async function present() {
  if (running || !reader) return;
  running = true;
  try {
    while (latest) {
      const req = latest;
      latest = null;
      const obsolete = () => req.revision !== revision;
      const frame = await reader.at(req.time, req.seek, obsolete);
      const transitions = reader.consumeTransitions();
      if (transitions?.length) self.postMessage({type: 'runtime_event', transitions});
      if (!frame) {
        self.postMessage({type: 'idle', id: req.id});
        continue;
      }
      try {
        if (!obsolete()) {
          const message = {
            type: 'frame',
            id: req.id,
            time: frame.time,
            path: reader.path,
            queuePeak: reader.queuePeak,
          };
          if (transferFrames && frame.frame) {
            try {
              self.postMessage({...message, videoFrame: frame.frame}, {transfer: [frame.frame]});
              continue;
            } catch {
              transferFrames = false;
            }
          }
          frame.draw(canvas.getContext('2d')!, canvas.width, canvas.height);
          const bitmap = canvas.transferToImageBitmap();
          self.postMessage({...message, bitmap}, {transfer: [bitmap]});
        } else self.postMessage({type: 'idle', id: req.id});
      } finally {
        frame.close();
      }
    }
  } catch (e) {
    self.postMessage({type: 'error', message: String((e as Error).message)});
  } finally {
    running = false;
    if (latest) void present();
  }
}
self.onmessage = async ({data}) => {
  try {
    if (data.type === 'open') {
      reader = await FrameReader.open(data.file, data.info, data.keys ?? [], data.mode);
      if (pendingKeys) reader.updateKeys(pendingKeys);
      canvas = new OffscreenCanvas(data.info.width, data.info.height);
      self.postMessage({
        type: 'ready',
        path: reader.path,
        openDurationMs: reader.openDurationMs,
        transitions: reader.consumeTransitions(),
      });
      return;
    }
    if (data.type === 'keys') {
      pendingKeys = data.keys;
      reader?.updateKeys(data.keys);
      return;
    }
    if (data.type === 'bitmapOnly') {
      transferFrames = false;
      return;
    }
    if (data.type === 'position') {
      if (latest) self.postMessage({type: 'idle', id: latest.id});
      if (data.seek || data.cancel) revision++;
      latest = {...data, revision};
      void present();
    }
  } catch (e) {
    self.postMessage({type: 'error', message: String((e as Error).message)});
  }
};
