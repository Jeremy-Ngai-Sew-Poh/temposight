export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
const COMPRESSION_THRESHOLD_BYTES = 1 * 1024 * 1024; // Skip re-encoding for clips <= 1 MB
const TARGET_SAMPLE_RATE = 16000; // Mono 16 kHz preserves piano harmonics up to 8 kHz

export interface AudioCompressionResult {
  dataUrl: string;
  mimeType: string;
  originalBytes: number;
  compressedBytes: number;
  wasCompressed: boolean;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function estimateDataUrlBytes(dataUrl: string): number {
  const marker = ";base64,";
  const base64 = dataUrl.includes(marker) ? dataUrl.split(marker)[1] : dataUrl;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function dataUrlToArrayBuffer(dataUrl: string): ArrayBuffer {
  const marker = ";base64,";
  const base64 = dataUrl.includes(marker) ? dataUrl.split(marker)[1] : dataUrl;
  const binaryStr = atob(base64);
  const len = binaryStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryStr.charCodeAt(i);
  }
  return bytes.buffer;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function writeAscii(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function encodeMonoPcmWav(channelData: Float32Array, sampleRate: number): ArrayBuffer {
  const numSamples = channelData.length;
  const dataSize = numSamples * 2; // 16-bit PCM
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // RIFF header
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, "WAVE");

  // fmt chunk
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample

  // data chunk
  writeAscii(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.max(-1, Math.min(1, channelData[i]));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    offset += 2;
  }

  return buffer;
}

/**
 * Downsamples local audio recordings larger than 1 MB to mono 16 kHz 16-bit PCM WAV
 * using the browser's Web Audio API. Skips remote URLs and keeps the original file if
 * decoding fails or if the re-encoded WAV is not smaller than the source.
 */
export async function compressAudioDataUrl(
  audioUri: string,
  audioMime: string,
  signal?: AbortSignal
): Promise<AudioCompressionResult> {
  if (!audioUri || audioUri.startsWith("http://") || audioUri.startsWith("https://")) {
    return {
      dataUrl: audioUri,
      mimeType: audioMime,
      originalBytes: 0,
      compressedBytes: 0,
      wasCompressed: false,
    };
  }

  const originalBytes = estimateDataUrlBytes(audioUri);
  if (originalBytes <= COMPRESSION_THRESHOLD_BYTES) {
    return {
      dataUrl: audioUri,
      mimeType: audioMime,
      originalBytes,
      compressedBytes: originalBytes,
      wasCompressed: false,
    };
  }

  const AudioContextClass =
    window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const OfflineContextClass =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;

  if (!AudioContextClass || !OfflineContextClass) {
    return {
      dataUrl: audioUri,
      mimeType: audioMime,
      originalBytes,
      compressedBytes: originalBytes,
      wasCompressed: false,
    };
  }

  let audioCtx: AudioContext | null = null;
  try {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    audioCtx = new AudioContextClass();
    const rawBuffer = dataUrlToArrayBuffer(audioUri);
    const decoded = await audioCtx.decodeAudioData(rawBuffer.slice(0));

    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const targetLength = Math.max(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE));
    const offlineCtx = new OfflineContextClass(1, targetLength, TARGET_SAMPLE_RATE);
    const source = offlineCtx.createBufferSource();
    source.buffer = decoded;
    source.connect(offlineCtx.destination);
    source.start(0);

    const rendered = await offlineCtx.startRendering();

    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const wavBuffer = encodeMonoPcmWav(rendered.getChannelData(0), TARGET_SAMPLE_RATE);
    const compressedBytes = wavBuffer.byteLength;

    // Only replace original if the mono 16 kHz WAV is actually smaller
    if (compressedBytes >= originalBytes) {
      return {
        dataUrl: audioUri,
        mimeType: audioMime,
        originalBytes,
        compressedBytes: originalBytes,
        wasCompressed: false,
      };
    }

    const base64 = arrayBufferToBase64(wavBuffer);
    return {
      dataUrl: `data:audio/wav;base64,${base64}`,
      mimeType: "audio/wav",
      originalBytes,
      compressedBytes,
      wasCompressed: true,
    };
  } catch (err: any) {
    if (err?.name === "AbortError") {
      throw err;
    }
    console.warn("Audio compression skipped, using original file:", err);
    return {
      dataUrl: audioUri,
      mimeType: audioMime,
      originalBytes,
      compressedBytes: originalBytes,
      wasCompressed: false,
    };
  } finally {
    if (audioCtx) {
      audioCtx.close().catch(() => {});
    }
  }
}
