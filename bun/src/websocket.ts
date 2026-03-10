export const WS_TOPIC = "tts-audio";
export const WS_PACKET_STREAM_CHUNK = 2;
export const WS_PACKET_STREAM_END = 3;
export function voiceTopic(voice: string): string {
  return `${WS_TOPIC}:${voice.toLowerCase()}`;
}
export function streamTopic(topic: string): string {
  return `${topic}:stream`;
}

export class AudioBroadcaster {
  constructor(private readonly server: any) {}

  broadcast(audio: Uint8Array, topic: string = WS_TOPIC): number {
    return this.server.publish(topic, audio, true);
  }
}

export function encodeStreamChunkPacket(chunkWav: Uint8Array): Uint8Array {
  const packet = new Uint8Array(1 + chunkWav.length);
  packet[0] = WS_PACKET_STREAM_CHUNK;
  packet.set(chunkWav, 1);
  return packet;
}

export function encodeStreamEndPacket(): Uint8Array {
  return Uint8Array.of(WS_PACKET_STREAM_END);
}

export function pcm16ToWavChunk(
  pcmBytes: Uint8Array,
  sampleRate: number,
  channels: number = 1,
  bitsPerSample: number = 16,
): Uint8Array {
  const header = createPcmWavHeader(pcmBytes.length, sampleRate, channels, bitsPerSample);
  const chunk = new Uint8Array(header.length + pcmBytes.length);
  chunk.set(header, 0);
  chunk.set(pcmBytes, header.length);
  return chunk;
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 2).getUint16(0, true);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true);
}

function writeU16LE(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value, true);
}

function writeU32LE(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value, true);
}

function createPcmWavHeader(
  dataLength: number,
  sampleRate: number,
  channels: number,
  bitsPerSample: number,
): Uint8Array {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);

  header.set([82, 73, 70, 70], 0); // RIFF
  writeU32LE(view, 4, 36 + dataLength);
  header.set([87, 65, 86, 69], 8); // WAVE
  header.set([102, 109, 116, 32], 12); // fmt
  writeU32LE(view, 16, 16); // fmt chunk size
  writeU16LE(view, 20, 1); // PCM
  writeU16LE(view, 22, channels);
  writeU32LE(view, 24, sampleRate);
  writeU32LE(view, 28, byteRate);
  writeU16LE(view, 32, blockAlign);
  writeU16LE(view, 34, bitsPerSample);
  header.set([100, 97, 116, 97], 36); // data
  writeU32LE(view, 40, dataLength);
  return header;
}

function findDataChunk(bytes: Uint8Array): { start: number; length: number } | null {
  if (bytes.length < 44) {
    return null;
  }

  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const isData =
      bytes[offset] === 100 &&
      bytes[offset + 1] === 97 &&
      bytes[offset + 2] === 116 &&
      bytes[offset + 3] === 97;
    const chunkLen = readU32LE(bytes, offset + 4);
    const chunkDataStart = offset + 8;

    if (isData) {
      if (chunkDataStart + chunkLen > bytes.length) {
        return null;
      }
      return { start: chunkDataStart, length: chunkLen };
    }

    offset = chunkDataStart + chunkLen;
    if (offset % 2 === 1) {
      offset += 1;
    }
  }

  return null;
}

export function splitWavIntoChunks(wavBytes: Uint8Array, chunkMs: number): Uint8Array[] {
  if (
    wavBytes.length < 44 ||
    !(wavBytes[0] === 82 && wavBytes[1] === 73 && wavBytes[2] === 70 && wavBytes[3] === 70) ||
    !(wavBytes[8] === 87 && wavBytes[9] === 65 && wavBytes[10] === 86 && wavBytes[11] === 69)
  ) {
    return [wavBytes];
  }

  const channels = readU16LE(wavBytes, 22);
  const sampleRate = readU32LE(wavBytes, 24);
  const bitsPerSample = readU16LE(wavBytes, 34);
  const blockAlign = readU16LE(wavBytes, 32);
  const bytesPerSecond = sampleRate * blockAlign;
  if (!channels || !sampleRate || !bitsPerSample || !blockAlign || !bytesPerSecond) {
    return [wavBytes];
  }

  const data = findDataChunk(wavBytes);
  if (!data) {
    return [wavBytes];
  }

  const rawChunkBytes = Math.max(
    blockAlign,
    Math.floor((bytesPerSecond * Math.max(100, chunkMs)) / 1000 / blockAlign) * blockAlign,
  );

  const chunks: Uint8Array[] = [];
  let pos = data.start;
  const end = data.start + data.length;
  while (pos < end) {
    const remaining = end - pos;
    const take = Math.min(rawChunkBytes, remaining - (remaining % blockAlign || 0));
    const size = take > 0 ? take : remaining;
    const pcm = wavBytes.subarray(pos, pos + size);
    const header = createPcmWavHeader(pcm.length, sampleRate, channels, bitsPerSample);
    const chunk = new Uint8Array(header.length + pcm.length);
    chunk.set(header, 0);
    chunk.set(pcm, header.length);
    chunks.push(chunk);
    pos += size;
  }

  return chunks.length > 0 ? chunks : [wavBytes];
}
