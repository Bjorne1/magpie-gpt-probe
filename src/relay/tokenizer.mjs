/**
 * 精确 BPE 分词与 OpenAI 官方基准计费对账引擎
 * - GPT-4o / GPT-4.1 / o1 / o3 / o4 / GPT-5 / codex 系列使用 o200k_base
 * - GPT-4-turbo / GPT-3.5 等旧模型使用 cl100k_base
 */
import { ASTRA_PRICING, canonicalizeModelStem, isAstra63 } from './model-profile.mjs';
import { getEncoding } from 'js-tiktoken';

let encO200k = null;
let encCl100k = null;
let idleReleaseTimer = null;
const TOKENIZER_IDLE_MS = 5 * 60 * 1000;

export function releaseTokenizers() {
  encO200k = null;
  encCl100k = null;
  if (idleReleaseTimer) {
    clearTimeout(idleReleaseTimer);
    idleReleaseTimer = null;
  }
}

function scheduleIdleRelease() {
  if (idleReleaseTimer) clearTimeout(idleReleaseTimer);
  idleReleaseTimer = setTimeout(() => {
    encO200k = null;
    encCl100k = null;
    idleReleaseTimer = null;
  }, TOKENIZER_IDLE_MS);
  idleReleaseTimer.unref?.();
}

function resolveEncoder(modelName = '') {
  const m = String(modelName || '').toLowerCase();
  const isLegacy =
    m.includes('gpt-3.5') ||
    (m.includes('gpt-4') && !m.includes('gpt-4o') && !m.includes('gpt-4.1') && !m.includes('gpt-4.5'));

  scheduleIdleRelease();
  if (isLegacy) {
    if (!encCl100k) encCl100k = getEncoding('cl100k_base');
    return { encodingName: 'cl100k_base', enc: encCl100k };
  }
  if (!encO200k) encO200k = getEncoding('o200k_base');
  return { encodingName: 'o200k_base', enc: encO200k };
}

export function countTextTokens(text, modelName = 'gpt-4o') {
  if (!text) return 0;
  const { enc } = resolveEncoder(modelName);
  return enc.encode(String(text)).length;
}

/**
 * 精确计算标准 Chat Completions 输入 messages 的预期 Token 数（含 ChatML 消息封装固定开销）
 */
export function countChatMessagesTokens(messages = [], modelName = 'gpt-4o') {
  const { encodingName, enc } = resolveEncoder(modelName);
  const tokensPerMessage = 3;
  const tokensPerName = 1;
  let total = 3; // <|start|>assistant<|message|> 回复引导开销

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    total += tokensPerMessage;
    total += enc.encode(String(msg.role || 'user')).length;
    if (msg.name) {
      total += tokensPerName + enc.encode(String(msg.name)).length;
    }
    if (typeof msg.content === 'string') {
      total += enc.encode(msg.content).length;
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type === 'text' && part.text) {
          total += enc.encode(String(part.text)).length;
        } else if (part?.type === 'image_url') {
          // 低分辨率 / 小尺寸内联 PNG tile 基准估算约 85 tokens
          total += 85;
        }
      }
    }
  }

  return { tokens: total, encodingName };
}

/**
 * OpenAI 公开参考单价表（USD / 1M tokens），用于对账中转站实际扣费倍率
 * [inputPer1M, cachedInputPer1M, outputPer1M]
 */
const OFFICIAL_PRICING_USD_PER_1M = [
  { match: /^gpt-6\.2.*astra/i, label: 'GPT-6.2 Astra', input: 8.0, cached: 0.4, output: 40.0 },
  { match: /^gpt-6\.2.*sol/i, label: 'GPT-6.2 Sol', input: 2.0, cached: 0.1, output: 10.0 },
  { match: /^gpt-6\.2(\.|-|$)/i, label: 'GPT-6.2 Flagship', input: 2.0, cached: 0.1, output: 10.0 },
  { match: /^gpt-6(?:\.\d+)?.*astra/i, label: 'GPT-6 Astra', input: 10.0, cached: 1.0, output: 50.0 },
  { match: /^gpt-6\.1.*terra|^gpt-6.*terra/i, label: 'GPT-6.1 Terra', input: 1.0, cached: 0.05, output: 5.0 },
  { match: /^gpt-6\.1.*sol/i, label: 'GPT-6.1 Sol', input: 2.0, cached: 0.1, output: 10.0 },
  { match: /^gpt-6(?:\.\d+)?.*luna/i, label: 'GPT-6 Luna', input: 0.25, cached: 0.025, output: 2.0 },
  { match: /^gpt-6(\.|-|$)/i, label: 'GPT-6 Flagship', input: 2.0, cached: 0.2, output: 10.0 },
  { match: /^gpt-5(\.|-|$)(?!mini|nano)/i, label: 'GPT-5 Flagship', input: 1.25, cached: 0.125, output: 10.0 },
  { match: /gpt-5.*mini/i, label: 'GPT-5 mini', input: 0.25, cached: 0.025, output: 2.0 },
  { match: /gpt-5.*nano/i, label: 'GPT-5 nano', input: 0.05, cached: 0.005, output: 0.4 },
  { match: /codex-mini/i, label: 'codex-mini', input: 1.5, cached: 0.375, output: 6.0 },
  { match: /^gpt-4\.1-nano/i, label: 'GPT-4.1 nano', input: 0.1, cached: 0.025, output: 0.4 },
  { match: /^gpt-4\.1-mini/i, label: 'GPT-4.1 mini', input: 0.4, cached: 0.1, output: 1.6 },
  { match: /^gpt-4\.1/i, label: 'GPT-4.1', input: 2.0, cached: 0.5, output: 8.0 },
  { match: /^gpt-4o-mini/i, label: 'GPT-4o mini', input: 0.15, cached: 0.075, output: 0.6 },
  { match: /^gpt-4o/i, label: 'GPT-4o', input: 2.5, cached: 1.25, output: 10.0 },
  { match: /^o4-mini/i, label: 'o4-mini', input: 1.1, cached: 0.275, output: 4.4 },
  { match: /^o3-mini/i, label: 'o3-mini', input: 1.1, cached: 0.55, output: 4.4 },
  { match: /^o3(\b|-)/i, label: 'o3', input: 2.0, cached: 0.5, output: 8.0 },
  { match: /^o1(\b|-)/i, label: 'o1', input: 15.0, cached: 7.5, output: 60.0 },
];

export function lookupOfficialPricing(modelName = '') {
  const m = canonicalizeModelStem(modelName);
  if (isAstra63(m)) return { matched: true, label: 'GPT-6.3 Astra', ...ASTRA_PRICING };
  // Unknown 6.3 variants must not inherit a price from an older Astra or Sol.
  if (/^gpt-6\.3(?:-|$)/.test(m)) return { matched: false, label: 'GPT-6.3 参考价（型号未收录）', ...ASTRA_PRICING };
  for (const row of OFFICIAL_PRICING_USD_PER_1M) {
    if (row.match.test(m)) {
      return { matched: true, ...row };
    }
  }
  // 未命中具体新型号时按主流旗舰参考价回退并显式标记
  return {
    matched: false,
    label: '标准旗舰参考档 (Fallback)',
    input: 2.0,
    cached: 0.5,
    output: 8.0,
  };
}

export function estimateOfficialCostUsd({
  modelName,
  promptTokens = 0,
  cachedTokens = 0,
  completionTokens = 0,
  cacheWriteTokens = 0,
  serviceTier = '',
  retention = '30m',
}) {
  const pricing = lookupOfficialPricing(modelName);
  const astra = isAstra63(modelName);
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra
  // The long-context threshold applies to the whole request. Cache writes replace ordinary input.
  const rates = astra && promptTokens > 272000
    ? { input: 16, cached: 0.8, write: 20, output: 60 }
    : pricing;
  const factor = astra && /^(fast|priority)$/i.test(serviceTier) ? 2 : 1;
  const ratesPer1M = {
    input: rates.input * factor,
    cached: rates.cached * factor,
    output: rates.output * factor,
    ...(astra ? { write: rates.write * factor * (retention === '12h' ? 2 : 1) } : {}),
  };
  const safeCached = Math.max(0, Math.min(promptTokens, cachedTokens));
  const safeWrite = astra ? Math.max(0, Math.min(promptTokens - safeCached, cacheWriteTokens)) : 0;
  const uncachedPrompt = Math.max(0, promptTokens - safeCached - safeWrite);
  const inputUsd = (uncachedPrompt / 1_000_000) * ratesPer1M.input;
  const cachedUsd = (safeCached / 1_000_000) * ratesPer1M.cached;
  const writeUsd = (safeWrite / 1_000_000) * (ratesPer1M.write ?? 0);
  const outputUsd = (Math.max(0, completionTokens) / 1_000_000) * ratesPer1M.output;
  return {
    pricingLabel: pricing.label,
    exactModelMatched: pricing.matched,
    ratesPer1M,
    writeUsd,
    inputUsd,
    cachedUsd,
    outputUsd,
    totalUsd: inputUsd + cachedUsd + writeUsd + outputUsd,
  };
}
