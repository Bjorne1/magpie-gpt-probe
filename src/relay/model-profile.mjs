// Shared by the catalog, pricing engine and probe planner. Keep wire IDs unchanged.
export const DEFAULT_MODEL = 'gpt-6.3-astra';
export const PINNED_MODELS = [DEFAULT_MODEL, 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol'];
export const ASTRA_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const ASTRA_PRICING = { input: 8, cached: 0.4, write: 10, output: 40 };

export function canonicalizeModelStem(rawName = '') {
  let id = String(rawName).trim().toLowerCase().split('/').pop().replace(/^chatgpt-4o/, 'gpt-4o');
  let previous;
  do {
    previous = id;
    id = id.replace(/-(?:\d{4}-\d{2}-\d{2}|latest|preview|online|thinking|low|medium|high|xhigh|x-high|max|ultra|persistent)$/, '');
  } while (previous !== id);
  return id;
}

export function isAstra63(model = '') {
  return canonicalizeModelStem(model) === DEFAULT_MODEL;
}

export function includesAudio(model = '', preset = 'full', modules = ['capabilities']) {
  return isAstra63(model) && preset !== 'quick' && modules.includes('capabilities');
}

export function normalizeReasoningEffortForModel(model = '', rawEffort = '') {
  const effort = String(rawEffort || '').trim().toLowerCase();
  if (!effort) return '';
  if (/^gpt-[6-9]/.test(canonicalizeModelStem(model)) && ['none', 'minimal'].includes(effort)) return 'low';
  // Persistent reasoning is a separate, long-running API mode, never a fixed effort.
  if (isAstra63(model) && !ASTRA_EFFORTS.includes(effort)) {
    throw new RangeError('GPT-6.3 Astra 的固定推理强度仅支持 low、medium、high、xhigh、max，或留空。');
  }
  return effort;
}
