import { canonicalizeModelStem, isAstra63 } from './model-profile.mjs';
import { estimateOfficialCostUsd } from './tokenizer.mjs';

function version(stem) {
  const match = stem.match(/^gpt-(\d+)(?:\.(\d+))?(?:-|$)/);
  return match ? Number(match[1]) * 1000 + Number(match[2] || 0) : null;
}

function tier(stem) {
  if (/(?:^|-)(?:mini|nano|lite)(?:$|-)|^gpt-3\.5/.test(stem)) return 0;
  const name = stem.match(/(?:^|-)(luna|terra|sol|astra|pro)(?:$|-)/)?.[1];
  return { luna: 1, terra: 2, sol: 3, astra: 4, pro: 4 }[name] ?? null;
}

export function checkModelEchoMatch(requestedModel, responseModel) {
  const req = canonicalizeModelStem(requestedModel);
  const res = canonicalizeModelStem(responseModel);
  if (!res || !req) return { matched: false, downgraded: false };
  if (req === res) return { matched: true, downgraded: false };
  const from = version(req);
  const to = version(res);
  const downgraded = (from !== null && to !== null && to < from) ||
    (tier(res) === 0 && tier(req) !== 0) ||
    (tier(req) !== null && tier(res) !== null && tier(res) < tier(req)) ||
    (/(?:^|-)pro(?:$|-)/.test(req) && !/(?:^|-)pro(?:$|-)/.test(res));
  // A bare "gpt-6.3" or an unknown suffix is insufficient evidence for Astra.
  const matched = !downgraded && !isAstra63(req) &&
    (res.startsWith(`${req}-`) || req.startsWith(`${res}-`));
  return { matched, downgraded };
}

const isCount = value => Number.isSafeInteger(value) && value >= 0;
export function readUsage(usage) {
  const input = usage?.prompt_tokens ?? usage?.input_tokens;
  const output = usage?.completion_tokens ?? usage?.output_tokens;
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens;
  const writes = usage?.prompt_tokens_details?.cache_write_tokens ?? usage?.input_tokens_details?.cache_write_tokens;
  const validInput = isCount(input) && input > 0;
  const validDetails = validInput && isCount(cached ?? 0) && isCount(writes ?? 0) &&
    (cached ?? 0) + (writes ?? 0) <= input;
  return {
    billable: validInput && isCount(output) && validDetails,
    hasCacheSample: validInput && isCount(cached) && validDetails,
    promptTokens: validInput ? input : 0,
    completionTokens: isCount(output) ? output : 0,
    cachedTokens: validInput && validDetails ? (cached ?? 0) : 0,
    cacheWriteTokens: validInput && validDetails ? (writes ?? 0) : 0,
  };
}

// Measure before the Chat compatibility layer synthesizes any fields. Count every
// successful model call, including concurrent lanes and retries, independently of
// which text samples have a local tokenizer baseline. Never retain request bodies.
export function createInspectionTracker(model) {
  const totals = {
    totalRequests: 0, requestsWithUsage: 0, totalPromptTokensReported: 0,
    totalCompletionTokensReported: 0, totalCachedTokensReported: 0,
    totalCacheWriteTokensReported: 0, estimatedOfficialUsd: 0,
  };
  const observations = new Map();
  const tierByUsage = new WeakMap();
  function observe({ url, method, body }, response) {
    if (method !== 'POST' || !body?.model || !response.ok || typeof body.stream !== 'boolean') return;
    const protocol = url.endsWith('/responses') ? 'Responses' : 'Chat';
    const tier = response.serviceTier || response.json?.service_tier;
    const serviceTier = typeof tier === 'string' ? tier.slice(0, 32) : '';
    const usage = response.usage ?? response.json?.usage;
    totals.totalRequests++;
    if (usage && typeof usage === 'object') {
      tierByUsage.set(usage, serviceTier);
      const stats = readUsage(usage);
      if (stats.billable) {
        totals.requestsWithUsage++;
        totals.totalPromptTokensReported += stats.promptTokens;
        totals.totalCompletionTokensReported += stats.completionTokens;
        totals.totalCachedTokensReported += stats.cachedTokens;
        totals.totalCacheWriteTokensReported += stats.cacheWriteTokens;
        totals.estimatedOfficialUsd += estimateOfficialCostUsd({ modelName: model, serviceTier, ...stats }).totalUsd;
      }
    }
    // Check all reported snapshots, not just the last SSE frame.
    const echoes = new Set([response.responseModel, response.json?.model, ...(response.frames || []).map(f => f.responseModel)]
      .filter(id => typeof id === 'string' && id.trim()).map(id => id.trim().slice(0, 180)));
    if (!echoes.size) echoes.add('');
    for (const id of echoes) {
      const key = JSON.stringify([protocol, id, serviceTier]);
      const item = observations.get(key) || {
        protocol, model: id, serviceTier, count: 0, ...checkModelEchoMatch(model, id),
      };
      item.count++;
      observations.set(key, item);
    }
  }

  function summary() {
    const samples = Array.from(observations.values());
    const downgraded = samples.some(item => item.downgraded);
    const incompatibleTiers = samples.filter(item => isAstra63(model) && /^(ultrafast|flex)$/i.test(item.serviceTier));
    const matched = samples.length > 0 && samples.every(item => item.matched);
    return {
      requested: model, samples, downgraded, matched,
      unsupportedTier: incompatibleTiers.length > 0,
      status: downgraded ? 'fail' : matched && !incompatibleTiers.length ? 'pass' : 'warn',
    };
  }
  return { observe, summary, totals, tierFor: usage => tierByUsage.get(usage) || '' };
}
