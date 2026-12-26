/**
 * Lightweight Magpie local gateway client and high-speed SSE stream parser.
 */

const OFFICIAL_PROVIDERS = new Set(["codex", "openai", "chatgpt"]);
const GPT_MODEL_RE = /^(gpt-\d[\w.-]*|o[134](?:-[\w.-]+)?|codex(?:-[\w.-]+)?)$/i;

export function isStandardGptModel(modelId) {
  const m = String(modelId || "").trim().replace(/^[^/]+\//, "");
  if (!m || /-(cc|claude)-format$/i.test(m)) return false;
  return GPT_MODEL_RE.test(m);
}

export function buildGatewayHeaders({ apiKey = "", pin = "", acceptSse = false } = {}) {
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": "magpie-gpt-probe/0.2.0",
  };
  if (acceptSse) headers["Accept"] = "text/event-stream";
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  if (pin) headers["X-Magpie-Account"] = encodeHeaderValue(pin);
  return headers;
}

function encodeHeaderValue(val) {
  const s = String(val);
  // Keep ASCII pin values untouched; percent-encode non-ASCII per Magpie spec
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) return encodeURIComponent(s);
  }
  return s;
}

export function qualifyModel(provider, model) {
  const m = String(model || "").trim();
  if (!m) return "";
  if (m.includes("/")) return m;
  return provider ? `${provider}/${m}` : m;
}

export function isOfficialAccount(account) {
  if (!account) return false;
  const p = String(account.provider || "").toLowerCase();
  return OFFICIAL_PROVIDERS.has(p) && account.kind === "account";
}

export function isGptRelatedAccount(account) {
  const models = Array.isArray(account?.models) ? account.models : [];
  return models.some(isStandardGptModel);
}

export async function fetchMagpieAccounts({ gatewayUrl, apiKey = "", signal } = {}) {
  const url = `${gatewayUrl}/v1/magpie/accounts?models=1`;
  const headers = {};
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

  const res = await fetch(url, { method: "GET", headers, signal });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Magpie gateway returned HTTP ${res.status}: ${text.slice(0, 240)}`);
  }
  const json = await res.json();
  const rows = Array.isArray(json?.data) ? json.data : [];

  return rows.map((row) => {
    const models = Array.isArray(row.models) ? row.models : [];
    const gptModels = models.filter(isStandardGptModel);
    return {
      provider: String(row.provider || ""),
      providerName: String(row.providerName || row.provider || ""),
      id: String(row.id || ""),
      pin: String(row.pin || `${row.provider}/${row.id}`),
      kind: String(row.kind || "key"),
      label: String(row.label || row.id || ""),
      on: Boolean(row.on),
      official: isOfficialAccount(row),
      gptRelated: gptModels.length > 0,
      models,
      gptModels,
    };
  });
}

/**
 * Creates an AbortController with both an idle (inactivity) timeout that resets
 * whenever stream activity occurs and a hard upper bound timeout.
 */
export function createStreamTimeoutController({
  idleTimeoutMs = 90_000,
  maxTimeoutMs = 600_000,
  signal,
} = {}) {
  const ctrl = new AbortController();
  let idleTimer = null;
  let maxTimer = null;

  const clearTimers = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (maxTimer) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
  };

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleTimeoutMs > 0 && !ctrl.signal.aborted) {
      idleTimer = setTimeout(() => {
        ctrl.abort(new Error(`Stream idle timeout after ${idleTimeoutMs}ms`));
      }, idleTimeoutMs);
    }
  };

  const onOuterAbort = () => {
    clearTimers();
    ctrl.abort(signal.reason || new Error("Cancelled"));
  };

  if (signal) {
    if (signal.aborted) {
      ctrl.abort(signal.reason || new Error("Cancelled"));
    } else {
      signal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }

  if (!ctrl.signal.aborted) {
    armIdle();
    if (maxTimeoutMs > 0) {
      maxTimer = setTimeout(() => {
        ctrl.abort(new Error(`Timeout after ${maxTimeoutMs}ms`));
      }, maxTimeoutMs);
    }
  }

  return {
    signal: ctrl.signal,
    touch: armIdle,
    getAbortError(fallbackErr) {
      if (ctrl.signal.aborted && ctrl.signal.reason) {
        return ctrl.signal.reason;
      }
      return fallbackErr;
    },
    cleanup() {
      clearTimers();
      if (signal) signal.removeEventListener("abort", onOuterAbort);
    },
  };
}

/**
 * Fast incremental SSE line parser over a ReadableStream<Uint8Array>.
 * Supports immediate abort via onData returning `false` and an optional
 * `onActivity` callback invoked whenever raw stream bytes arrive.
 */
export async function consumeSseStream(response, onData, signal, onActivity) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return;
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        onActivity?.();
      }
      buffer += decoder.decode(value, { stream: true });

      let nlIdx;
      while ((nlIdx = buffer.indexOf("\n")) !== -1) {
        let line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") {
          if (payload === "[DONE]") {
            await reader.cancel().catch(() => {});
            return;
          }
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }
        const keepGoing = onData(parsed);
        if (keepGoing === false) {
          await reader.cancel().catch(() => {});
          return;
        }
      }
    }

    buffer += decoder.decode();
    if (buffer.startsWith("data:")) {
      const payload = buffer.slice(5).trim();
      if (payload && payload !== "[DONE]") {
        try {
          onData(JSON.parse(payload));
        } catch {}
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function extractUsageSummary(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
  const output = Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
  const cached =
    Number(
      usage.input_tokens_details?.cached_tokens ??
        usage.prompt_tokens_details?.cached_tokens ??
        0
    ) || 0;
  const reasoning =
    Number(
      usage.output_tokens_details?.reasoning_tokens ??
        usage.completion_tokens_details?.reasoning_tokens ??
        0
    ) || 0;
  const total = Number(usage.total_tokens ?? input + output) || input + output;
  return {
    inputTokens: input,
    outputTokens: output,
    cachedTokens: cached,
    uncachedInputTokens: Math.max(0, input - cached),
    reasoningTokens: reasoning,
    totalTokens: total,
  };
}

export function mergeUsage(...usages) {
  const out = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    uncachedInputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
  for (const u of usages) {
    if (!u) continue;
    out.inputTokens += u.inputTokens || 0;
    out.outputTokens += u.outputTokens || 0;
    out.cachedTokens += u.cachedTokens || 0;
    out.uncachedInputTokens += u.uncachedInputTokens || 0;
    out.reasoningTokens += u.reasoningTokens || 0;
    out.totalTokens += u.totalTokens || 0;
  }
  return out;
}

export async function readErrorBody(res) {
  const text = await res.text().catch(() => "");
  try {
    const json = JSON.parse(text);
    const msg = json?.error?.message || json?.message || json?.detail || text;
    return String(msg).slice(0, 500);
  } catch {
    return text.slice(0, 500);
  }
}
