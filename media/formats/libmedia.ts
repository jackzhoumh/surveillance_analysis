import {IOReader} from '@libmedia/common/io';
import {AVPacket, createAVPacket, destroyAVPacket, getAVPacketData} from '@libmedia/avutil';
import {mapStruct} from '@libmedia/cheap';
import {createAVIFormatContext, demux} from '@libmedia/avformat';
import PS from '@libmedia/avformat/IMpegpsFormat';
import MP4 from '@libmedia/avformat/IIsobmffFormat';
import TS from '@libmedia/avformat/IMpegtsFormat';
import type {MediaInfo, KeyPoint} from '../../components/contracts/types';

// The public demux API works on an address. mapStruct exposes its typed fields.
export async function openPackets(file: File, info: MediaInfo) {
  const context = createAVIFormatContext();
  const reader = new IOReader(1 << 20);
  const length = file.size - info.offset;
  const sync = new FileReaderSync();
  let position = 0;
  reader.flags = 1;
  reader.onFlush = (buffer: Uint8Array) => {
    if (position >= length) return -1048576;
    const chunk = new Uint8Array(
      sync.readAsArrayBuffer(
        file.slice(
          info.offset + position,
          info.offset + Math.min(length, position + buffer.length),
        ),
      ),
    );
    buffer.set(chunk);
    position += chunk.length;
    return chunk.length;
  };
  reader.onSeek = (pos: bigint) => {
    position = Number(pos);
    return 0;
  };
  reader.onSize = () => BigInt(length);
  context.ioReader = reader;
  context.iformat = info.kind === 1 ? new PS() : info.kind === 2 ? new MP4() : new TS();
  const address = createAVPacket();
  const packet = mapStruct(address, AVPacket);
  function close() {
    destroyAVPacket(address);
    context.destroy();
  }
  try {
    if (
      (await demux.open(context, {fastOpen: true, maxAnalyzeDuration: 1000})) < 0 ||
      (await demux.analyzeStreams(context)) < 0
    )
      throw new Error('libmedia 解封装失败');
    const stream = context.getStreamByMediaType(0);
    if (!stream) throw new Error('找不到视频轨');
    return {
      close,
      async seek(key: KeyPoint) {
        // The format byte seek operates in the sliced file's coordinate system.
        if (info.kind === 1) {
          for (const cached of context.interval.packetBuffer) destroyAVPacket(cached);
          context.interval.packetBuffer.length = 0;
          const res = await context.iformat.seek(
            context,
            stream,
            BigInt(key.pos - info.offset),
            2 | 4,
          );
          if (res < 0n) throw new Error('PS 索引定位失败');
        } else {
          const ms = BigInt(Math.floor((key.time + info.origin * info.timeBase) * 1000));
          if ((await demux.seek(context, stream.index, ms, 1)) < 0n)
            throw new Error('视频索引定位失败');
        }
      },
      async next() {
        for (;;) {
          const code = await demux.readAVPacket(context, address);
          if (code < 0) {
            if (code === -1048576) return null;
            throw new Error('媒体包读取失败 ' + code);
          }
          if (packet.streamIndex !== stream.index) continue;
          const raw = Number(packet.pts);
          const base = Number(packet.timeBase.num) / Number(packet.timeBase.den);
          return {
            raw: raw * base,
            key: !!(packet.flags & 1),
            data: getAVPacketData(address).slice(),
            duration: Number(packet.duration) * base,
          };
        }
      },
    };
  } catch (e) {
    close();
    throw e;
  }
}
