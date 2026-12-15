import workerpool from 'workerpool';
import type {PreparedFile, Region} from '../../components/contracts/types';
import {CODEC_ASSETS, packedAssets, scope} from '../../base/assets';
import {jitterContextBounds} from '../../components/analysis/motion/jitter';
import {keysForRange} from '../../media/indexing/samples';

/** A bounded lookahead of independent GOP decodes feeds a single ordered ROI history. */
export function streamReference(
  file: PreparedFile,
  regions: Region[],
  samples: Float64Array,
  cores: number,
  attach: (id: string) => {port: MessagePort; close(): void},
  cpuTime: (ms: number) => void,
  dense: boolean,
) {
  const bounds = regions.map((r) =>
    jitterContextBounds(file.info.width, file.info.height, r, r.params?.haloMarginRatio ?? 0.5),
  );
  const stride = bounds.reduce((n, b) => n + 4 * Math.ceil((b.ctxW * b.ctxH) / 4), 0);
  const chunk = Math.max(1, Math.min(8, Math.floor(4194304 / stride)));
  const ahead = Math.min(cores - 1, Math.ceil(samples.length / chunk), 4);
  const channel = new MessageChannel();
  const stream=dense?new MessageChannel():undefined;
  let next = 0,
    closed = false,
    pool: ReturnType<typeof workerpool.pool>;
  const pending = new Map<number, () => void>();
  const memory = new Map<number, number>();
  async function fill() {
    while (!closed && pool && pending.size < ahead && next < samples.length) {
      const first = next;
      const times = samples.slice(next, next + chunk);
      next += times.length;
      const permit = attach('reference/' + file.id + '/' + first);
      pending.set(first, permit.close);
      const subset = {...file, keys: keysForRange(file.keys, times[0], times[times.length - 1])};
      void pool
        .exec(
          'grayReference',
          [{file: subset, times, bounds, assets: packedAssets(CODEC_ASSETS), permit: permit.port}],
          {
            transfer: [times.buffer, permit.port],
            on: ({bytes}) => {
              if (!closed) memory.set(first, bytes);
            },
          },
        )
        .then(
          (result) => {
            if (!closed) {
              memory.set(first, result.data.byteLength);
              cpuTime(result.decodeMs);
              channel.port1.postMessage({first, ...result}, [result.data.buffer]);
            }
          },
          (error) => {
            if (!closed) channel.port1.postMessage({error: String(error)});
          },
        )
        .finally(permit.close);
    }
  }
  channel.port1.onmessage = ({data}) => {
    if(stream) {memory.delete(data.consumed);stream.port1.postMessage(data);return;}
    pending.delete(data.consumed);
    memory.delete(data.consumed);
    void fill();
  };
  void scope.__deskWorkerSource!('analysis')
    .then((src) => {
      if (closed) return;
      pool = workerpool.pool(src, {
        maxWorkers: dense ? 1 : ahead,
        workerType: 'web',
        workerOpts: {type: 'classic'},
      });
      if(!stream)return fill();
      const permit=attach('reference/'+file.id+'/sequential');
      pending.set(-1,permit.close);
      stream.port1.onmessage=({data:result})=>{
        if(closed)return;
        memory.set(result.first,result.data.byteLength);
        cpuTime(result.decodeMs);
        channel.port1.postMessage(result,[result.data.buffer]);
      };
      const times=samples.slice();
      return pool.exec('grayReference',[{file,times,bounds,assets:packedAssets(CODEC_ASSETS),
        permit:permit.port,stream:stream.port2,chunk}],{transfer:[times.buffer,permit.port,stream.port2],
        on:({bytes})=>{if(!closed)memory.set(-1,bytes);}}).finally(()=>{memory.delete(-1);permit.close();});
    })
    .catch((e) => {
      if (!closed) channel.port1.postMessage({error: String(e)});
    });
  return {
    port: channel.port2,
    workers: () => pool?.stats().totalWorkers ?? 0,
    bytes: () => [...memory.values()].reduce((a, b) => a + b, 0),
    async close() {
      closed = true;
      stream?.port1.close();
      channel.port1.close();
      for (const release of pending.values()) release();
      pending.clear();
      await pool?.terminate(true).catch(() => {});
    },
  };
}
