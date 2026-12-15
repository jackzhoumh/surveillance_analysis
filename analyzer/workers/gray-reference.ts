import workerpool from 'workerpool';
import {installAssets, type AssetMap} from '../../base/assets';
import {FrameReader} from '../../media/playback/reader';
import type {PreparedFile} from '../../components/contracts/types';
import {cropGray} from '../../components/analysis/motion/jitter-core/abi';
import type {JitterContextBounds} from '../../components/analysis/motion/jitter';
import {WorkerPermit} from '../common/worker-permit';

export interface ReferenceRange {
  file: PreparedFile;
  times: Float64Array;
  bounds: JitterContextBounds[];
  permit: MessagePort;
  assets: AssetMap;
  stream?:MessagePort;
  chunk?:number;
}
export function patchBytes(b: JitterContextBounds) {
  return 4 * Math.ceil((b.ctxW * b.ctxH) / 4);
}

/** Independent FFmpeg decode, starting at an indexed keyframe. Only cropped luma leaves this worker. */
export async function grayReference(range: ReferenceRange) {
  const grant = new WorkerPermit(range.permit);
  installAssets(range.assets);
  let reader: FrameReader | undefined;
  const stride = range.bounds.reduce((n, b) => n + patchBytes(b), 0);
  const channel=range.stream;
  const size=channel ? range.chunk! : range.times.length;
  let pending=0, wake: (()=>void)|undefined;
  if(channel)channel.onmessage=()=>{pending--;wake?.();};
  try {
    await grant.acquire();
    reader = await FrameReader.open(range.file.file, range.file.info, range.file.keys, 'software', {
      deviceDomain: 'cpu',
    });
    for(let first=0;first<range.times.length;first+=size){
      if(pending>=2) {
        grant.release();
        await new Promise<void>(resolve=>{wake=resolve;});
        wake=undefined;
      }
      const count=Math.min(size,range.times.length-first);
      const data=new Uint8Array(stride*count);
      let decodeMs=0;
      workerpool.workerEmit({bytes:reader.heapBytes+data.byteLength});
      for(let i=0;i<count;i++){
        await grant.acquire();
        const t=performance.now(),number=first+i,ts=range.times[number];
        const pic=await reader.at(ts,number===0);
        try{
          if(!pic?.readGray || Math.round(pic.time/range.file.info.timeBase)!==Math.round(ts/range.file.info.timeBase))
            throw Error('FFmpeg reference PTS mismatch');
          const gray=pic.readGray();let offset=i*stride;
          for (const b of range.bounds) {
            const len=patchBytes(b);
            cropGray(gray,range.file.info.width,range.file.info.height,b,data.subarray(offset,offset+len));
            offset+=len;
          }
        }finally{pic?.close();}
        decodeMs+=performance.now()-t;
        grant.release();
      }
      if (!channel) return new workerpool.Transfer({data,stride,decodeMs},[data.buffer]);
      pending++;channel.postMessage({first,data,stride,decodeMs},[data.buffer]);
    }
    return null;
  } finally {
    channel?.close();
    reader?.close();
    grant.close();
  }
}
