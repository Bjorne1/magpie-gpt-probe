import { randomUUID } from "node:crypto";
import { mergeUsage } from "./gateway.mjs";
import { runL1Probe } from "./l1-probe.mjs";
import { runL2Fingerprint } from "./l2-fingerprint.mjs";
import { runL3Visual } from "./l3-visual.mjs";

function sumLayerElapsedMs(item) {
  return (
    Number(item?.l1?.elapsedMs || 0) +
    Number(item?.l2?.elapsedMs || 0) +
    Number(item?.l3?.elapsedMs || 0)
  );
}

const VALID_LAYERS = ["l1", "l2", "l3"];

export function computeOverallVerdict(item) {
  if (item.l1?.status === "degraded") {
    return {
      verdict: "degraded",
      label: item.shortCircuited ? "疑似降智（已短接）" : "疑似降智",
    };
  }
  if (item.l2?.status === "mismatch") {
    return { verdict: "mismatch", label: "疑似换模" };
  }
  if (item.l1?.status === "error" || item.l2?.status === "error" || item.l3?.status === "error") {
    return {
      verdict: "error",
      label: item.shortCircuited ? "请求失败（已短接）" : "请求失败",
    };
  }
  if (item.l2?.status === "inconclusive" || item.l3?.status === "warn") {
    return { verdict: "warn", label: "结果待人工确认" };
  }
  if (item.l1?.status === "ok" || item.l2?.status === "ok" || item.l3?.status === "ok") {
    return { verdict: "ok", label: "正常" };
  }
  return { verdict: "error", label: "未完成" };
}

export function createProbeRunner({
  gatewayUrl,
  apiKey = "",
  storage,
  l1Runner = runL1Probe,
  l2Runner = runL2Fingerprint,
  l3Runner = runL3Visual,
}) {
  const activeRuns = new Map(); // runId -> { run, controller, listeners: Set<fn> }
  const RUN_IDLE_EVICT_MS = 2 * 60 * 1000;

  function scheduleRunEvict(runId) {
    setTimeout(() => {
      const e = activeRuns.get(runId);
      if (e && e.listeners.size === 0 && e.run.status !== "running") {
        activeRuns.delete(runId);
      }
    }, RUN_IDLE_EVICT_MS).unref?.();
  }

  function emit(runId, eventName, payload) {
    const entry = activeRuns.get(runId);
    if (!entry) return;
    for (const fn of entry.listeners) {
      try {
        fn(eventName, payload);
      } catch {}
    }
  }

  function startRun(params) {
    const accounts = Array.isArray(params.accounts) ? params.accounts : [];
    if (accounts.length === 0) {
      throw new Error("请至少选择一个服务商账号");
    }
    const layers = {
      l1: Boolean(params.layers?.l1),
      l2: Boolean(params.layers?.l2),
      l3: Boolean(params.layers?.l3),
    };
    if (!layers.l1 && !layers.l2 && !layers.l3) {
      throw new Error("请至少勾选一项检测层（L1 / L2 / L3）");
    }

    const model = String(params.model || "").trim();
    if (!model) {
      throw new Error("请输入目标模型名");
    }

    const protocol = ["responses", "chat", "auto"].includes(params.protocol)
      ? params.protocol
      : "responses";
    const l12Effort = String(params.l12Effort || "low");
    const l3Effort = String(params.l3Effort || "medium");
    const l2Rounds = params.l2Rounds === 1 ? 1 : 3;
    const shortCircuitOnL1Fail = params.shortCircuitOnL1Fail !== false;
    const concurrency = Math.max(1, Math.min(6, Number(params.concurrency) || 3));
    const l3Prompt = String(params.l3Prompt || "").trim();

    const runId = randomUUID().slice(0, 12);
    const run = {
      id: runId,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      status: "running", // running | done | cancelled
      config: {
        model,
        protocol,
        l12Effort,
        l3Effort,
        l2Rounds,
        shortCircuitOnL1Fail,
        concurrency,
        layers,
        l3Prompt,
      },
      items: accounts.map((acct) => ({
        pin: acct.pin,
        provider: acct.provider,
        providerName: acct.providerName || acct.provider,
        label: acct.label || acct.id || acct.pin,
        official: Boolean(acct.official),
        kind: acct.kind || "key",
        status: "queued", // queued | running | done | cancelled
        progressText: "排队等待中…",
        verdict: null,
        verdictLabel: "",
        shortCircuited: false,
        l1: layers.l1 ? null : { status: "disabled" },
        l2: layers.l2 ? null : { status: "disabled" },
        l3: layers.l3 ? null : { status: "disabled" },
        usage: mergeUsage(),
        elapsedMs: 0,
      })),
    };

    const controller = new AbortController();
    const entry = { run, controller, listeners: new Set() };
    activeRuns.set(runId, entry);

    // Fire and forget async pool execution
    executeRun(entry, concurrency).catch((err) => {
      run.status = "done";
      run.error = String(err?.message || err);
      run.finishedAt = new Date().toISOString();
      emit(runId, "run_done", run);
      storage?.appendRun(run);
      scheduleRunEvict(runId);
    });

    return run;
  }

  async function executeAccount(entry, item) {
    const { run, controller } = entry;
    const { signal } = controller;
    const { model, protocol, l12Effort, l3Effort, l2Rounds, shortCircuitOnL1Fail, layers, l3Prompt } =
      run.config;

    if (signal.aborted) {
      item.status = "cancelled";
      item.progressText = "已取消";
      item.verdict = "cancelled";
      item.verdictLabel = "已取消";
      emit(run.id, "item_update", item);
      return;
    }

    const itemStart = Date.now();
    item.status = "running";
    item.progressText = "准备开始…";
    emit(run.id, "item_update", item);

    let effectiveProtocol = protocol;

    const pushProgress = (p) => {
      item.progressText = p.message || "";
      emit(run.id, "item_progress", {
        pin: item.pin,
        stage: p.stage,
        step: p.step,
        message: item.progressText,
      });
    };

    // --- L1 ---
    if (layers.l1) {
      item.l1 = await l1Runner({
        gatewayUrl,
        apiKey,
        provider: item.provider,
        pin: item.pin,
        model,
        protocol: effectiveProtocol,
        effort: l12Effort,
        signal,
        onProgress: pushProgress,
      });
      if (item.l1?.protocol) {
        effectiveProtocol = item.l1.protocol;
      }
      item.usage = mergeUsage(item.l1?.usage);
      item.elapsedMs = Date.now() - itemStart;

      // Short-circuit immediately on L1 failure/degradation to save tokens
      if (
        shortCircuitOnL1Fail &&
        (item.l1.status === "degraded" || item.l1.status === "error") &&
        (layers.l2 || layers.l3)
      ) {
        item.shortCircuited = true;
        const skipReason =
          item.l1.status === "degraded"
            ? "L1 已判定降智，按短接策略立刻停止以节省 token"
            : "L1 请求失败，按短接策略跳过后续层";
        if (layers.l2) item.l2 = { status: "skipped", reason: skipReason };
        if (layers.l3) item.l3 = { status: "skipped", reason: skipReason };
        const overall = computeOverallVerdict(item);
        item.verdict = overall.verdict;
        item.verdictLabel = overall.label;
        item.status = signal.aborted ? "cancelled" : "done";
        item.progressText = overall.label;
        emit(run.id, "item_update", item);
        return;
      }
      emit(run.id, "item_update", item);
    }

    // --- L2 ---
    if (layers.l2 && !signal.aborted) {
      item.l2 = await l2Runner({
        dataDir: storage.dataDir,
        gatewayUrl,
        apiKey,
        provider: item.provider,
        pin: item.pin,
        model,
        protocol: effectiveProtocol,
        effort: l12Effort,
        rounds: l2Rounds,
        signal,
        onProgress: pushProgress,
      });
      item.usage = mergeUsage(item.l1?.usage, item.l2?.usage);
      item.elapsedMs = Date.now() - itemStart;
      emit(run.id, "item_update", item);
    }

    // --- L3 ---
    if (layers.l3 && !signal.aborted) {
      item.l3 = await l3Runner({
        gatewayUrl,
        apiKey,
        provider: item.provider,
        pin: item.pin,
        model,
        protocol: effectiveProtocol,
        effort: l3Effort,
        prompt: l3Prompt,
        signal,
        onProgress: pushProgress,
      });
      item.usage = mergeUsage(item.l1?.usage, item.l2?.usage, item.l3?.usage);
      item.elapsedMs = Date.now() - itemStart;
      emit(run.id, "item_update", item);
    }

    item.elapsedMs = Date.now() - itemStart;
    if (signal.aborted) {
      item.status = "cancelled";
      item.verdict = "cancelled";
      item.verdictLabel = "已取消";
      item.progressText = "已取消";
    } else {
      const overall = computeOverallVerdict(item);
      item.verdict = overall.verdict;
      item.verdictLabel = overall.label;
      item.status = "done";
      item.progressText = overall.label;
    }
    emit(run.id, "item_update", item);
  }

  async function executeRun(entry, concurrency) {
    const { run, controller } = entry;
    let cursor = 0;
    const workerCount = Math.min(concurrency, run.items.length);

    async function worker() {
      while (cursor < run.items.length) {
        const idx = cursor++;
        await executeAccount(entry, run.items[idx]);
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    run.status = controller.signal.aborted ? "cancelled" : "done";
    run.finishedAt = new Date().toISOString();
    storage?.appendRun(run);
    emit(run.id, "run_done", run);

    // Keep finished run in memory briefly for quick re-reads, then rely on disk history
    scheduleRunEvict(run.id);
  }

  async function executeRetryAccount(entry, item, targetLayers, prevLayers) {
    const { run, controller } = entry;
    const { signal } = controller;
    const { model, protocol, l12Effort, l3Effort, l2Rounds, shortCircuitOnL1Fail, l3Prompt } =
      run.config;

    const restoreRemaining = (fromIdx) => {
      for (let i = fromIdx; i < targetLayers.length; i++) {
        const l = targetLayers[i];
        item[l] = prevLayers[l];
      }
    };

    if (signal.aborted) {
      restoreRemaining(0);
      item.usage = mergeUsage(item.l1?.usage, item.l2?.usage, item.l3?.usage);
      item.elapsedMs = sumLayerElapsedMs(item);
      const overall = computeOverallVerdict(item);
      item.verdict = overall.verdict;
      item.verdictLabel = overall.label;
      item.status = "done";
      item.progressText = "重试已取消";
      emit(run.id, "item_update", item);
      return;
    }

    item.status = "running";
    item.progressText = `准备重试 ${targetLayers.map((l) => l.toUpperCase()).join(" / ")}…`;
    emit(run.id, "item_update", item);

    let effectiveProtocol =
      !targetLayers.includes("l1") && item.l1?.protocol ? item.l1.protocol : protocol;

    const pushProgress = (p) => {
      item.progressText = p.message || "";
      emit(run.id, "item_progress", {
        pin: item.pin,
        stage: p.stage,
        step: p.step,
        message: item.progressText,
      });
    };

    for (let i = 0; i < targetLayers.length; i++) {
      const layer = targetLayers[i];
      if (signal.aborted) {
        restoreRemaining(i);
        break;
      }

      if (layer === "l1") {
        item.l1 = await l1Runner({
          gatewayUrl,
          apiKey,
          provider: item.provider,
          pin: item.pin,
          model,
          protocol: effectiveProtocol,
          effort: l12Effort,
          signal,
          onProgress: pushProgress,
        });
        if (item.l1?.protocol) {
          effectiveProtocol = item.l1.protocol;
        }
        if (item.l1?.status === "ok") {
          item.shortCircuited = false;
        }
        item.usage = mergeUsage(item.l1?.usage, item.l2?.usage, item.l3?.usage);
        item.elapsedMs = sumLayerElapsedMs(item);

        const remaining = targetLayers.slice(i + 1);
        if (
          shortCircuitOnL1Fail &&
          (item.l1.status === "degraded" || item.l1.status === "error") &&
          remaining.length > 0
        ) {
          item.shortCircuited = true;
          const skipReason =
            item.l1.status === "degraded"
              ? "L1 已判定降智，按短接策略立刻停止以节省 token"
              : "L1 请求失败，按短接策略跳过后续层";
          for (const nextLayer of remaining) {
            item[nextLayer] = { status: "skipped", reason: skipReason };
          }
          break;
        }
        emit(run.id, "item_update", item);
      } else if (layer === "l2") {
        item.l2 = await l2Runner({
          dataDir: storage.dataDir,
          gatewayUrl,
          apiKey,
          provider: item.provider,
          pin: item.pin,
          model,
          protocol: effectiveProtocol,
          effort: l12Effort,
          rounds: l2Rounds,
          signal,
          onProgress: pushProgress,
        });
        item.usage = mergeUsage(item.l1?.usage, item.l2?.usage, item.l3?.usage);
        item.elapsedMs = sumLayerElapsedMs(item);
        emit(run.id, "item_update", item);
      } else if (layer === "l3") {
        item.l3 = await l3Runner({
          gatewayUrl,
          apiKey,
          provider: item.provider,
          pin: item.pin,
          model,
          protocol: effectiveProtocol,
          effort: l3Effort,
          prompt: l3Prompt,
          signal,
          onProgress: pushProgress,
        });
        item.usage = mergeUsage(item.l1?.usage, item.l2?.usage, item.l3?.usage);
        item.elapsedMs = sumLayerElapsedMs(item);
        emit(run.id, "item_update", item);
      }
    }

    item.usage = mergeUsage(item.l1?.usage, item.l2?.usage, item.l3?.usage);
    item.elapsedMs = sumLayerElapsedMs(item);
    const overall = computeOverallVerdict(item);
    item.verdict = overall.verdict;
    item.verdictLabel = overall.label;
    item.status = "done";
    item.progressText = signal.aborted ? "重试已取消" : overall.label;
    emit(run.id, "item_update", item);
  }

  async function executeRetry(entry, jobs, concurrency) {
    const { run, controller } = entry;
    let cursor = 0;
    const workerCount = Math.min(concurrency, jobs.length);

    async function worker() {
      while (cursor < jobs.length) {
        const idx = cursor++;
        const job = jobs[idx];
        await executeRetryAccount(entry, job.item, job.layers, job.prevLayers);
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    run.status = controller.signal.aborted ? "cancelled" : "done";
    run.finishedAt = new Date().toISOString();
    storage?.appendRun(run);
    emit(run.id, "run_done", run);
    scheduleRunEvict(run.id);
  }

  function retryRun(runId, params = {}) {
    const existingEntry = activeRuns.get(runId);
    if (existingEntry && existingEntry.run.status === "running") {
      const err = new Error("该检测任务正在运行中，请等待完成或先停止后再重试");
      err.statusCode = 409;
      throw err;
    }

    const baseRun = existingEntry?.run || storage?.getRunById?.(runId);
    if (!baseRun) {
      const err = new Error("未找到对应的检测记录");
      err.statusCode = 404;
      throw err;
    }

    const run = existingEntry?.run || structuredClone(baseRun);
    const rawTargets = Array.isArray(params.targets)
      ? params.targets
      : params.pin
      ? [{ pin: params.pin, layers: params.layers }]
      : [];

    const mergedByPin = new Map();
    for (const t of rawTargets) {
      const pin = String(t?.pin || "").trim();
      if (!pin) continue;
      const reqLayers = Array.isArray(t?.layers) ? t.layers : [t?.layer];
      if (!mergedByPin.has(pin)) mergedByPin.set(pin, new Set());
      for (const l of reqLayers) {
        const key = String(l || "").toLowerCase();
        if (VALID_LAYERS.includes(key) && run.config?.layers?.[key]) {
          mergedByPin.get(pin).add(key);
        }
      }
    }

    const jobs = [];
    for (const item of run.items || []) {
      const layerSet = mergedByPin.get(item.pin);
      if (!layerSet || layerSet.size === 0) continue;
      const layers = VALID_LAYERS.filter((l) => layerSet.has(l));
      const prevLayers = {};
      for (const l of layers) {
        prevLayers[l] = item[l];
        item[l] = { status: "running" };
      }
      item.status = "running";
      item.progressText = `排队重试 ${layers.map((l) => l.toUpperCase()).join(" / ")}…`;
      jobs.push({ item, layers, prevLayers });
    }

    if (jobs.length === 0) {
      const err = new Error("没有可重试的检测层");
      err.statusCode = 400;
      throw err;
    }

    run.status = "running";
    run.finishedAt = null;
    const concurrency = Math.max(
      1,
      Math.min(6, Number(params.concurrency) || Number(run.config?.concurrency) || 3)
    );

    const controller = new AbortController();
    const listeners = existingEntry?.listeners || new Set();
    const entry = { run, controller, listeners };
    activeRuns.set(run.id, entry);

    executeRetry(entry, jobs, concurrency).catch((err) => {
      run.status = "done";
      run.error = String(err?.message || err);
      run.finishedAt = new Date().toISOString();
      storage?.appendRun(run);
      emit(run.id, "run_done", run);
    });

    return run;
  }

  function getRun(runId) {
    const entry = activeRuns.get(runId);
    if (entry) return entry.run;
    return storage?.getRunById?.(runId) || storage?.getHistory().find((r) => r.id === runId) || null;
  }

  function subscribe(runId, listener) {
    const entry = activeRuns.get(runId);
    if (!entry) return null;
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  function cancelRun(runId) {
    const entry = activeRuns.get(runId);
    if (!entry) return false;
    entry.controller.abort(new Error("User cancelled"));
    return true;
  }

  function cancelAll() {
    for (const entry of activeRuns.values()) {
      entry.controller.abort(new Error("Service shutting down"));
    }
  }

  return {
    startRun,
    retryRun,
    getRun,
    subscribe,
    cancelRun,
    cancelAll,
  };
}
