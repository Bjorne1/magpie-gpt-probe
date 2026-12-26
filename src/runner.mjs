import { randomUUID } from "node:crypto";
import { mergeUsage } from "./gateway.mjs";
import { runL1Probe } from "./l1-probe.mjs";
import { runL2Fingerprint } from "./l2-fingerprint.mjs";
import { runL3Visual } from "./l3-visual.mjs";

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

    // Keep finished run in memory for 10 minutes for quick re-reads, then rely on history
    setTimeout(() => {
      const e = activeRuns.get(run.id);
      if (e && e.listeners.size === 0) activeRuns.delete(run.id);
    }, 10 * 60 * 1000).unref?.();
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
    getRun,
    subscribe,
    cancelRun,
    cancelAll,
  };
}
