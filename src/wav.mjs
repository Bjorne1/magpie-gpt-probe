/**
 * Precomputed 0.5s mono 16kHz 16-bit PCM WAV containing a 440Hz -> 880Hz two-tone beep.
 * Matches codex-probe's built-in audio signal and is generated once per process.
 */
function buildTwoToneWavBuffer({
  sampleRate = 16000,
  durationSec = 0.5,
  freq1 = 440,
  freq2 = 880,
  amplitude = 0.4,
} = {}) {
  const numSamples = Math.floor(sampleRate * durationSec);
  const split = Math.floor(numSamples / 2);
  const dataBytes = numSamples * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);

  // RIFF header
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");

  // fmt chunk
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample

  // data chunk
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  const scale = amplitude * 32767;
  const twoPiOverSr = (2 * Math.PI) / sampleRate;
  for (let i = 0; i < numSamples; i++) {
    const freq = i < split ? freq1 : freq2;
    const sample = Math.round(scale * Math.sin(twoPiOverSr * freq * i));
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

export const PROBE_WAV_BUFFER = buildTwoToneWavBuffer();
export const PROBE_WAV_BASE64 = PROBE_WAV_BUFFER.toString("base64");
export const PROBE_WAV_DATA_URI = `data:audio/wav;base64,${PROBE_WAV_BASE64}`;
export const PROBE_WAV_BYTES = PROBE_WAV_BUFFER.length;
