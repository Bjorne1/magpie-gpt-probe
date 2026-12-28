import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_L12_EFFORT,
  DEFAULT_L3_EFFORT,
  DEFAULT_L3_PROMPT,
  DEFAULT_MODEL,
} from "./config.mjs";

const MAX_STORED_HTML_BYTES = 180_000;
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9_-]+$/;

function ensureDir(dir) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, filePath);
}

function normalizeModelKey(model) {
  return String(model || "")
    .trim()
    .toLowerCase()
    .replace(/^[^/]+\//, "");
}

function isSafeRunId(runId) {
  return typeof runId === "string" && SAFE_RUN_ID_RE.test(runId);
}

function compactRunForDisk(run) {
  return {
    ...run,
    items: (run.items || []).map((item) => {
      const clone = { ...item };
      if (clone.l3 && typeof clone.l3.html === "string" && clone.l3.html.length > MAX_STORED_HTML_BYTES) {
        clone.l3 = {
          ...clone.l3,
          html: clone.l3.html.slice(0, MAX_STORED_HTML_BYTES),
          htmlTruncatedForStorage: true,
        };
      }
      return clone;
    }),
  };
}

function isExecuted(result) {
  return !!result?.status && !["disabled", "skipped", "queued", "running", "cancelled"].includes(result.status);
}

function historyMetrics(result, layer) {
  if (layer === "l1") {
    return {
      textStatus: result.text?.ok == null ? undefined : result.text.ok ? "ok" : "error",
      topPStatus: result.topPStatus,
      audioStatus: result.audioStatus,
      firstByteMs: result.text?.firstByteMs,
    };
  }
  if (layer === "l2") {
    const top = result.topCandidates?.[0];
    return {
      prediction: result.predictionName || result.prediction || top?.displayName || top?.model,
      family: result.familyPrediction || top?.family,
      score: top?.score,
    };
  }
  return { hasSvg: result.stats?.hasSvg, hasAnimation: result.stats?.hasAnimation };
}

function buildLayerIndexSummary(layerObj, layer) {
  if (!layerObj || typeof layerObj !== "object") return null;
  const base = {
    status: layerObj.status || "error",
    metrics: isExecuted(layerObj) ? historyMetrics(layerObj, layer) : undefined,
    protocol: layerObj.protocol || null,
    elapsedMs: Number(layerObj.elapsedMs || 0),
    usage: layerObj.usage || null,
  };
  if (layer === "l2") {
    base.rounds = layerObj.rounds ?? null;
    base.validSamples = layerObj.validSamples ?? null;
    if (Array.isArray(layerObj.samples)) {
      base.samples = layerObj.samples.map((s) => ({
        usage: s?.usage || null,
      }));
    }
  }
  return base;
}

export function buildRunIndexEntry(run) {
  const cfg = run?.config || {};
  return {
    id: run.id,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt || null,
    status: run.status || "done",
    config: {
      model: cfg.model || "",
      protocol: cfg.protocol || "responses",
      l12Effort: cfg.l12Effort || DEFAULT_L12_EFFORT,
      l3Effort: cfg.l3Effort || DEFAULT_L3_EFFORT,
      l2Rounds: cfg.l2Rounds ?? 3,
      shortCircuitOnL1Fail: cfg.shortCircuitOnL1Fail !== false,
      layers: {
        l1: Boolean(cfg.layers?.l1),
        l2: Boolean(cfg.layers?.l2),
        l3: Boolean(cfg.layers?.l3),
      },
    },
    items: (run.items || []).map((item) => ({
      pin: item.pin,
      provider: item.provider,
      providerName: item.providerName || item.provider,
      label: item.label || item.pin,
      official: Boolean(item.official),
      kind: item.kind || "key",
      status: item.status || "done",
      verdict: item.verdict || null,
      verdictLabel: item.verdictLabel || "",
      shortCircuited: Boolean(item.shortCircuited),
      usage: item.usage || null,
      elapsedMs: Number(item.elapsedMs || 0),
      l1: buildLayerIndexSummary(item.l1, "l1"),
      l2: buildLayerIndexSummary(item.l2, "l2"),
      l3: buildLayerIndexSummary(item.l3, "l3"),
    })),
  };
}

export function createStorage(dataDir) {
  ensureDir(dataDir);
  const settingsPath = join(dataDir, "settings.json");
  const legacyHistoryPath = join(dataDir, "history.json");
  const historyIndexPath = join(dataDir, "history-index.json");
  const runsDir = join(dataDir, "runs");
  const auditIndexPath = join(dataDir, "relay-audit-index.json");
  const auditsDir = join(dataDir, "relay-audits");

  const defaultSettings = {
    model: DEFAULT_MODEL,
    favoriteModels: [DEFAULT_MODEL],
    protocol: "responses",
    l12Effort: DEFAULT_L12_EFFORT,
    l3Effort: DEFAULT_L3_EFFORT,
    l2Rounds: 3,
    shortCircuitOnL1Fail: true,
    concurrency: 3,
    l3Prompt: DEFAULT_L3_PROMPT,
  };

  let settingsCache = null;
  let historyIndexCache = null;
  let auditIndexCache = null;

  function runFilePath(runId) {
    return join(runsDir, `${runId}.json`);
  }

  function auditFilePath(runId) {
    return join(auditsDir, `${runId}.json`);
  }

  function buildAuditIndexEntry(run) {
    return {
      id: run.id,
      kind: "relay_audit",
      createdAt: run.createdAt,
      finishedAt: run.finishedAt || null,
      status: run.status || "done",
      config: {
        model: run.config?.model || "",
        preset: run.config?.preset || "standard",
        modules: run.config?.modules || [],
        includeAudio: Boolean(run.config?.includeAudio),
      },
      items: (run.items || []).map((it) => ({
        pin: it.pin,
        provider: it.provider,
        providerName: it.providerName || it.provider,
        label: it.label || it.pin,
        official: Boolean(it.official),
        status: it.status || "done",
        score: it.score ?? null,
        grade: it.grade ?? null,
        authenticityLabel: it.report?.verdictDetail?.authenticityLabel || "",
        channelLabel: it.report?.verdictDetail?.channelLabel || "",
        totalRequests: it.report?.ledger?.totalRequests || 0,
        totalPromptTokens: it.report?.ledger?.totalPromptTokensReported || 0,
        totalCompletionTokens: it.report?.ledger?.totalCompletionTokensReported || 0,
        overallTokenRatio: it.report?.ledger?.overallTokenRatio ?? null,
        elapsedMs: Number(it.elapsedMs || 0),
        error: it.error || null,
      })),
    };
  }

  function getAuditIndex() {
    if (!auditIndexCache) {
      const list = readJsonSafe(auditIndexPath, []);
      auditIndexCache = Array.isArray(list) ? list : [];
    }
    return auditIndexCache;
  }

  function listAuditHistory({ limit = 30 } = {}) {
    const all = getAuditIndex();
    return all.slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
  }

  function getAuditRunById(runId) {
    if (!isSafeRunId(runId)) return null;
    const fp = auditFilePath(runId);
    const full = readJsonSafe(fp, null);
    if (full) return full;
    return getAuditIndex().find((r) => r.id === runId) || null;
  }

  function getAuditContextByModel(model, { limit = 30 } = {}) {
    const key = normalizeModelKey(model);
    if (!key) return [];
    const matched = getAuditIndex()
      .filter((r) => normalizeModelKey(r.config?.model) === key)
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
    const runs = [];
    for (const summary of matched) {
      const full = getAuditRunById(summary.id);
      if (full) runs.push(full);
    }
    return runs;
  }

  function appendAuditRun(run) {
    if (!run || !isSafeRunId(run.id)) {
      throw new Error("Invalid audit run id");
    }
    const list = getAuditIndex();
    const summary = buildAuditIndexEntry(run);
    ensureDir(dataDir);
    ensureDir(auditsDir);
    writeJsonAtomic(auditFilePath(run.id), run);

    const idx = list.findIndex((r) => r.id === summary.id);
    if (idx >= 0) list[idx] = summary;
    else list.unshift(summary);
    auditIndexCache = list;
    writeJsonAtomic(auditIndexPath, list);
  }

  function deleteAuditRun(runId) {
    if (!isSafeRunId(runId)) return false;
    const list = getAuditIndex();
    const idx = list.findIndex((r) => r.id === runId);
    let removed = false;
    if (idx >= 0) {
      list.splice(idx, 1);
      auditIndexCache = list;
      ensureDir(dataDir);
      writeJsonAtomic(auditIndexPath, list);
      removed = true;
    }
    const fp = auditFilePath(runId);
    if (existsSync(fp)) {
      try {
        unlinkSync(fp);
        removed = true;
      } catch {}
    }
    return removed;
  }

  function clearAuditHistory() {
    auditIndexCache = [];
    ensureDir(dataDir);
    writeJsonAtomic(auditIndexPath, []);
    if (existsSync(auditsDir)) {
      for (const name of readdirSync(auditsDir)) {
        if (name.endsWith(".json")) {
          try {
            unlinkSync(join(auditsDir, name));
          } catch {}
        }
      }
    }
  }

  function migrateLegacyHistoryIfNeeded() {
    if (existsSync(historyIndexPath)) return;
    if (!existsSync(legacyHistoryPath)) return;
    const legacy = readJsonSafe(legacyHistoryPath, []);
    if (!Array.isArray(legacy) || legacy.length === 0) {
      writeJsonAtomic(historyIndexPath, []);
      return;
    }
    ensureDir(runsDir);
    const index = [];
    for (const rawRun of legacy) {
      if (!rawRun || !isSafeRunId(rawRun.id)) continue;
      const compact = compactRunForDisk(rawRun);
      writeJsonAtomic(runFilePath(compact.id), compact);
      index.push(buildRunIndexEntry(compact));
    }
    index.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    writeJsonAtomic(historyIndexPath, index);
  }

  // The first favorite is the startup model, independent of the last probe.
  function normalizeFavorites(values) {
    const models = Array.isArray(values)
      ? values.filter((m) => typeof m === "string").map((m) => m.trim()).filter(Boolean)
      : [];
    return models.length ? [...new Set(models)] : [DEFAULT_MODEL];
  }

  function getSettings() {
    if (!settingsCache) {
      const saved = readJsonSafe(settingsPath, {});
      settingsCache = {
        ...defaultSettings,
        ...(saved && typeof saved === "object" ? saved : {}),
      };
      settingsCache.favoriteModels = normalizeFavorites(settingsCache.favoriteModels);
      if (typeof settingsCache.l3Prompt !== "string" || !settingsCache.l3Prompt.trim()) {
        settingsCache.l3Prompt = DEFAULT_L3_PROMPT;
      }
    }
    return { ...settingsCache };
  }

  function saveSettings(patch) {
    const current = getSettings();
    const next = { ...current };
    if (Array.isArray(patch.favoriteModels)) next.favoriteModels = normalizeFavorites(patch.favoriteModels);
    if (typeof patch.model === "string" && patch.model.trim()) next.model = patch.model.trim();
    if (["responses", "chat", "auto"].includes(patch.protocol)) next.protocol = patch.protocol;
    if (typeof patch.l12Effort === "string" && patch.l12Effort) next.l12Effort = patch.l12Effort;
    if (typeof patch.l3Effort === "string" && patch.l3Effort) next.l3Effort = patch.l3Effort;
    if (patch.l2Rounds === 1 || patch.l2Rounds === 3) next.l2Rounds = patch.l2Rounds;
    if (typeof patch.shortCircuitOnL1Fail === "boolean") {
      next.shortCircuitOnL1Fail = patch.shortCircuitOnL1Fail;
    }
    if (Number.isInteger(patch.concurrency) && patch.concurrency >= 1 && patch.concurrency <= 6) {
      next.concurrency = patch.concurrency;
    }
    if (typeof patch.l3Prompt === "string") {
      next.l3Prompt = patch.l3Prompt.trim() || DEFAULT_L3_PROMPT;
    }
    settingsCache = next;
    ensureDir(dataDir);
    writeJsonAtomic(settingsPath, next);
    return { ...next };
  }

  function getHistoryIndex() {
    if (!historyIndexCache) {
      migrateLegacyHistoryIfNeeded();
      const list = readJsonSafe(historyIndexPath, []);
      historyIndexCache = Array.isArray(list) ? list : [];
    }
    return historyIndexCache;
  }

  function getHistory() {
    return getHistoryIndex();
  }

  function getRunById(runId) {
    if (!isSafeRunId(runId)) return null;
    const fp = runFilePath(runId);
    const full = readJsonSafe(fp, null);
    if (full) return full;
    return getHistoryIndex().find((r) => r.id === runId) || null;
  }

  function getHistoryContextByModel(model) {
    const key = normalizeModelKey(model);
    if (!key) return [];
    return getHistoryIndex().filter((r) => normalizeModelKey(r.config?.model) === key);
  }

  function listHistory({
    page = 1, pageSize = 20, query = "", model = "", layer = "",
    view = "", provider = "", pin = "",
  } = {}) {
    const all = getHistoryIndex();
    const q = String(query || "").trim().toLowerCase();
    const modelFilter = String(model || "").trim().toLowerCase();
    const layerFilter = ["l1", "l2", "l3"].includes(String(layer || "").toLowerCase())
      ? String(layer).toLowerCase()
      : "";

    const detail = ["l1", "l2", "l3"].includes(view);
    const modelSet = new Set();
    const providers = new Map();
    const accounts = new Map();
    const filtered = [];
    let totalAll = 0;
    for (const run of all) {
      const name = run.config?.model || "";
      if (name) modelSet.add(name);
      const matchesRun = (!modelFilter || name.toLowerCase() === modelFilter)
        && (detail || !layerFilter || run.config?.layers?.[layerFilter]);
      const matchesQuery = !q || `${name} ${run.id}`.toLowerCase().includes(q);
      let batchMatch = !provider && !pin && matchesQuery;
      for (const item of run.items || []) {
        if (item.provider && !providers.has(item.provider)) {
          const label = item.providerName && item.providerName !== item.provider
            ? `${item.providerName} (${item.provider})` : item.provider;
          providers.set(item.provider, label);
        }
        if ((!provider || item.provider === provider) && item.pin && !accounts.has(item.pin)) {
          accounts.set(item.pin, `${item.provider} / ${item.label || item.pin}`);
        }
        if (detail) {
          if (!isExecuted(item[view])) continue;
          totalAll++;
        }
        if (!matchesRun || (provider && item.provider !== provider) || (pin && item.pin !== pin)) continue;
        if (!matchesQuery && ![item.provider, item.providerName, item.label, item.pin, item.verdictLabel]
          .some(value => value?.toLowerCase().includes(q))) continue;
        if (detail) filtered.push({ run, item });
        else batchMatch = true;
      }
      if (!detail && matchesRun && batchMatch) filtered.push(run);
    }
    const models = [...modelSet].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    const options = map => Array.from(map, ([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label, "zh"));

    const safePageSize = Math.max(1, Math.min(100, Number.parseInt(pageSize, 10) || 20));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / safePageSize));
    const safePage = Math.max(1, Math.min(totalPages, Number.parseInt(page, 10) || 1));
    const start = (safePage - 1) * safePageSize;
    const rows = filtered.slice(start, start + safePageSize);
    // Older indexes lack metrics. Read each visible batch once, keeping raw replies off the wire.
    let cachedRun;
    const items = !detail ? rows : rows.map(({ run, item }) => {
      const result = item[view];
      let metrics = result.metrics;
      if (!metrics) {
        if (cachedRun?.id !== run.id) cachedRun = getRunById(run.id);
        const full = cachedRun?.items?.find(entry => entry.pin === item.pin)?.[view];
        metrics = historyMetrics(full || result, view);
      }
      return {
        id: run.id, createdAt: run.createdAt, model: run.config?.model,
        provider: item.provider, label: item.label, pin: item.pin,
        status: result.status, elapsedMs: result.elapsedMs, metrics,
      };
    });

    return {
      items,
      total,
      view: detail ? view : "",
      providers: options(providers),
      accounts: options(accounts),
      batchCount: all.length,
      totalAll: detail ? totalAll : all.length,
      page: safePage,
      pageSize: safePageSize,
      totalPages,
      models,
    };
  }

  function appendRun(run) {
    if (!run || !isSafeRunId(run.id)) {
      throw new Error("Invalid run id");
    }
    const list = getHistoryIndex();
    const compact = compactRunForDisk(run);
    const summary = buildRunIndexEntry(compact);

    ensureDir(dataDir);
    ensureDir(runsDir);
    writeJsonAtomic(runFilePath(compact.id), compact);

    const idx = list.findIndex((r) => r.id === summary.id);
    if (idx >= 0) {
      list[idx] = summary;
    } else {
      list.unshift(summary);
    }
    historyIndexCache = list;
    writeJsonAtomic(historyIndexPath, list);
  }

  function deleteRun(runId) {
    if (!isSafeRunId(runId)) return false;
    const list = getHistoryIndex();
    const idx = list.findIndex((r) => r.id === runId);
    let removed = false;
    if (idx >= 0) {
      list.splice(idx, 1);
      historyIndexCache = list;
      ensureDir(dataDir);
      writeJsonAtomic(historyIndexPath, list);
      removed = true;
    }
    const fp = runFilePath(runId);
    if (existsSync(fp)) {
      try {
        unlinkSync(fp);
        removed = true;
      } catch {}
    }
    return removed;
  }

  function clearHistory() {
    historyIndexCache = [];
    ensureDir(dataDir);
    writeJsonAtomic(historyIndexPath, []);
    if (existsSync(runsDir)) {
      for (const name of readdirSync(runsDir)) {
        if (name.endsWith(".json")) {
          try {
            unlinkSync(join(runsDir, name));
          } catch {}
        }
      }
    }
  }

  return {
    dataDir,
    defaultSettings,
    getSettings,
    saveSettings,
    getHistory,
    getHistoryIndex,
    getRunById,
    getHistoryContextByModel,
    listHistory,
    appendRun,
    deleteRun,
    clearHistory,
    listAuditHistory,
    getAuditRunById,
    getAuditContextByModel,
    appendAuditRun,
    deleteAuditRun,
    clearAuditHistory,
  };
}
