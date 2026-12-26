import { randomInt } from 'node:crypto';
import { sendWireRequest } from './wire-client.mjs';

// Constant duration and byte length, independent of the answer. No microphone,
// external files or speech synthesis. PCM16 little-endian, mono, 24 kHz.
export function generateToneChallenge() {
  const expected = randomInt(2, 6);
  const rate = 24000;
  const pcmSize = 2 * rate * 3;
  const wav = Buffer.alloc(44 + pcmSize);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + pcmSize, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(2 * rate, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcmSize, 40);
  const frequency = randomInt(610, 931);
  const length = Math.round(rate * 0.25);
  for (let pulse = 0; pulse < expected; pulse++) {
    const center = Math.round((pulse + 0.5) * 3 * rate / expected);
    for (let i = 0; i < length; i++) {
      const fade = Math.min(1, i / 240, (length - i) / 240);
      const sample = Math.sin(2 * Math.PI * i * frequency / rate) * fade * 18000;
      wav.writeInt16LE(Math.round(sample), 44 + (center - length / 2 + i) * 2);
    }
  }
  return { expected, audioUrl: `data:audio/wav;base64,${wav.toString('base64')}` };
}

export async function runAudioProbe({ model, endpoints, apiKey, signal, proxyUrl, clientSessionState }) {
  const { expected, audioUrl } = generateToneChallenge();
  const response = await sendWireRequest({
    url: endpoints.responsesUrl, apiKey, signal, proxyUrl, clientSessionState, stream: true, timeoutMs: 30000,
    body: {
      model, store: false, stream: true, max_output_tokens: 512,
      input: [{ role: 'user', content: [
        { type: 'input_audio', audio_url: audioUrl },
        { type: 'input_text', text: 'How many separate beeps do you hear? Reply with just one digit.' },
      ] }],
    },
  });
  const text = (response.assembledText || '').trim();
  const received = /^\d[.!。]?$/.test(text) ? Number(text[0]) : null;
  const passed = response.ok && received === expected;
  const detail = !response.ok
    ? `音频请求未完成（HTTP ${response.statusCode || 'ERR'}）`
    : `随机短音 ${expected} 声，${received === null ? '未收到单个数字' : `回答 ${received} 声`}`;
  return { passed, expected, received, detail, statusCode: response.statusCode, latencyMs: response.timings?.totalMs };
}
