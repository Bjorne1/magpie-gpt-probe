import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_L12_EFFORT,
  DEFAULT_L3_EFFORT,
  DEFAULT_L3_PROMPT,
  DEFAULT_MODEL,
} from "./config.mjs";

const MAX_HISTORY_RUNS = 30;
const MAX_STORED_HTML_BYTES = 180_000;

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
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, filePath);
}

export function createStorage(dataDir) {
  ensureDir(dataDir);
  const settingsPath = join(dataDir, "settings.json");
  const historyPath = join(dataDir, "history.json");

  const defaultSettings = {
    model: DEFAULT_MODEL,
    protocol: "responses",
    l12Effort: DEFAULT_L12_EFFORT,
    l3Effort: DEFAULT_L3_EFFORT,
    l2Rounds: 3,
    shortCircuitOnL1Fail: true,
    concurrency: 3,
    l3Prompt: DEFAULT_L3_PROMPT,
  };

  let settingsCache = null;
  let historyCache = null;

  function getSettings() {
    if (!settingsCache) {
      const saved = readJsonSafe(settingsPath, {});
      settingsCache = {
        ...defaultSettings,
        ...(saved && typeof saved === "object" ? saved : {}),
      };
      if (typeof settingsCache.l3Prompt !== "string" || !settingsCache.l3Prompt.trim()) {
        settingsCache.l3Prompt = DEFAULT_L3_PROMPT;
      }
    }
    return { ...settingsCache };
  }

  function saveSettings(patch) {
    const current = getSettings();
    const next = { ...current };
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

  function getHistory() {
    if (!historyCache) {
      const list = readJsonSafe(historyPath, []);
      historyCache = Array.isArray(list) ? list : [];
    }
    return historyCache;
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

  function appendRun(run) {
    const list = getHistory();
    const compact = compactRunForDisk(run);
    const idx = list.findIndex((r) => r.id === compact.id);
    if (idx >= 0) {
      list[idx] = compact;
    } else {
      list.unshift(compact);
    }
    if (list.length > MAX_HISTORY_RUNS) {
      list.length = MAX_HISTORY_RUNS;
    }
    historyCache = list;
    ensureDir(dataDir);
    writeJsonAtomic(historyPath, list);
  }

  function clearHistory() {
    historyCache = [];
    ensureDir(dataDir);
    writeJsonAtomic(historyPath, []);
  }

  return {
    dataDir,
    defaultSettings,
    getSettings,
    saveSettings,
    getHistory,
    appendRun,
    clearHistory,
  };
}
