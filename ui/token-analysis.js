/**
 * Token & latency comparative analysis engine (shared by browser UI and Node tests).
 * Attaches API to globalThis.TokenAnalysis.
 */
(function (root) {
  function normalizeModelKey(model) {
    return String(model || "")
      .trim()
      .toLowerCase()
      .replace(/^[^/]+\//, "");
  }

  function getLayerEffort(run, layer) {
    const cfg = run?.config || {};
    if (layer === "l3") return String(cfg.l3Effort || "medium");
    return String(cfg.l12Effort || "low");
  }

  function getEffectiveProtocol(run, item, layer) {
    const layerObj = item?.[layer];
    if (layerObj?.protocol) return String(layerObj.protocol);
    if (item?.l1?.protocol) return String(item.l1.protocol);
    const cfgProto = String(run?.config?.protocol || "responses");
    return cfgProto === "chat" ? "chat" : "responses";
  }

  function hasValidUsage(usage) {
    if (!usage || typeof usage !== "object") return false;
    return (
      Number(usage.totalTokens || 0) > 0 ||
      Number(usage.inputTokens || 0) > 0 ||
      Number(usage.outputTokens || 0) > 0
    );
  }

  function isLayerUsable(layerObj) {
    if (!layerObj || typeof layerObj !== "object") return false;
    return !["disabled", "skipped", "error"].includes(layerObj.status);
  }

  function extractLayerMetrics(item, layer) {
    const layerObj = item?.[layer];
    if (!layerObj || layerObj.status === "disabled" || layerObj.status === "skipped") {
      return null;
    }

    const u = layerObj.usage || null;
    const validUsage = hasValidUsage(u);
    const inputTokens = validUsage ? Number(u.inputTokens || 0) : 0;
    const outputTokens = validUsage ? Number(u.outputTokens || 0) : 0;
    const cachedTokens = validUsage ? Number(u.cachedTokens || 0) : 0;
    const reasoningTokens = validUsage ? Number(u.reasoningTokens || 0) : 0;
    const visibleOutputTokens = Math.max(0, outputTokens - reasoningTokens);
    const totalTokens = validUsage ? Number(u.totalTokens || inputTokens + outputTokens) : 0;
    const cacheHitRate = inputTokens > 0 ? Math.min(1, cachedTokens / inputTokens) : 0;

    let totalRounds = 1;
    let usageRounds = validUsage ? 1 : 0;
    let perRoundNormalized = false;

    if (layer === "l2") {
      const samples = Array.isArray(layerObj.samples) ? layerObj.samples : [];
      totalRounds = Number(layerObj.rounds || samples.length || 1) || 1;
      if (samples.length > 0) {
        usageRounds = samples.filter((s) => hasValidUsage(s?.usage)).length;
      } else {
        usageRounds = validUsage ? totalRounds : 0;
      }
      perRoundNormalized = true;
    }

    const divisor = perRoundNormalized ? Math.max(1, usageRounds) : 1;

    return {
      layer,
      status: layerObj.status || "error",
      hasUsage: validUsage,
      elapsedMs: Number(layerObj.elapsedMs || 0),
      totalRounds,
      usageRounds,
      perRoundNormalized,
      inputTokens,
      outputTokens,
      cachedTokens,
      reasoningTokens,
      visibleOutputTokens,
      totalTokens,
      cacheHitRate,
      // Normalized comparison metrics (per-round mean for L2; layer total for L1/L3)
      metricInput: validUsage ? Math.round(inputTokens / divisor) : 0,
      metricCached: validUsage ? Math.round(cachedTokens / divisor) : 0,
      metricReasoning: validUsage ? Math.round(reasoningTokens / divisor) : 0,
      metricVisibleOutput: validUsage ? Math.round(visibleOutputTokens / divisor) : 0,
      metricOutput: validUsage ? Math.round(outputTokens / divisor) : 0,
      metricTotal: validUsage ? Math.round(totalTokens / divisor) : 0,
    };
  }

  function median(values) {
    const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
    if (nums.length === 0) return 0;
    const mid = Math.floor(nums.length / 2);
    return nums.length % 2 === 1 ? nums[mid] : Math.round((nums[mid - 1] + nums[mid]) / 2);
  }

  function computePctDelta(val, base) {
    if (!base || base <= 0) return null;
    return (val - base) / base;
  }

  function resolveLayerBaseline(run, history, layer) {
    const items = Array.isArray(run?.items) ? run.items : [];
    const targetModel = normalizeModelKey(run?.config?.model);
    const targetEffort = getLayerEffort(run, layer);

    // 1. Official account in current run
    for (const item of items) {
      if (!item.official) continue;
      const layerObj = item[layer];
      if (!isLayerUsable(layerObj)) continue;
      const metrics = extractLayerMetrics(item, layer);
      if (metrics?.hasUsage) {
        return {
          kind: "current_official",
          pin: item.pin,
          provider: item.provider,
          label: item.label,
          official: true,
          runId: run.id,
          createdAt: run.createdAt,
          protocol: getEffectiveProtocol(run, item, layer),
          effort: targetEffort,
          item,
          metrics,
        };
      }
    }

    // Determine target protocol from current run's completed items (or config)
    const sampleItem = items.find((it) => isLayerUsable(it?.[layer])) || items[0] || null;
    const targetProtocol = getEffectiveProtocol(run, sampleItem, layer);

    // 2. Most recent matching official record in history
    const histList = Array.isArray(history) ? history : [];
    const sortedHist = [...histList].sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );

    for (const hRun of sortedHist) {
      if (!hRun || hRun.id === run?.id) continue;
      if (normalizeModelKey(hRun.config?.model) !== targetModel) continue;
      if (getLayerEffort(hRun, layer) !== targetEffort) continue;

      for (const hItem of hRun.items || []) {
        if (!hItem.official) continue;
        if (!isLayerUsable(hItem[layer])) continue;
        const hProto = getEffectiveProtocol(hRun, hItem, layer);
        if (hProto !== targetProtocol) continue;
        const metrics = extractLayerMetrics(hItem, layer);
        if (metrics?.hasUsage) {
          return {
            kind: "history_official",
            pin: hItem.pin,
            provider: hItem.provider,
            label: hItem.label,
            official: true,
            runId: hRun.id,
            createdAt: hRun.createdAt,
            protocol: hProto,
            effort: targetEffort,
            item: hItem,
            metrics,
          };
        }
      }
    }

    // 3. Fallback: peer median when >= 2 items in current run have valid usage
    const peerMetrics = items
      .filter((it) => isLayerUsable(it?.[layer]))
      .map((it) => extractLayerMetrics(it, layer))
      .filter((m) => m?.hasUsage);

    if (peerMetrics.length >= 2) {
      const mInput = median(peerMetrics.map((m) => m.metricInput));
      const mCached = median(peerMetrics.map((m) => m.metricCached));
      const mReasoning = median(peerMetrics.map((m) => m.metricReasoning));
      const mVisible = median(peerMetrics.map((m) => m.metricVisibleOutput));
      const mOutput = median(peerMetrics.map((m) => m.metricOutput));
      const mTotal = median(peerMetrics.map((m) => m.metricTotal));
      return {
        kind: "peer_median",
        pin: "__peer_median__",
        provider: "组内中位数",
        label: `${peerMetrics.length} 家参考`,
        official: false,
        runId: run?.id || null,
        createdAt: run?.createdAt || null,
        protocol: targetProtocol,
        effort: targetEffort,
        item: null,
        metrics: {
          layer,
          status: "ok",
          hasUsage: true,
          elapsedMs: median(peerMetrics.map((m) => m.elapsedMs)),
          totalRounds: peerMetrics[0].totalRounds,
          usageRounds: peerMetrics[0].usageRounds,
          perRoundNormalized: layer === "l2",
          inputTokens: mInput,
          outputTokens: mOutput,
          cachedTokens: mCached,
          reasoningTokens: mReasoning,
          visibleOutputTokens: mVisible,
          totalTokens: mTotal,
          cacheHitRate: mInput > 0 ? Math.min(1, mCached / mInput) : 0,
          metricInput: mInput,
          metricCached: mCached,
          metricReasoning: mReasoning,
          metricVisibleOutput: mVisible,
          metricOutput: mOutput,
          metricTotal: mTotal,
        },
      };
    }

    return {
      kind: "none",
      pin: null,
      provider: "",
      label: "",
      official: false,
      runId: null,
      createdAt: null,
      protocol: targetProtocol,
      effort: targetEffort,
      item: null,
      metrics: null,
    };
  }

  function diagnoseAgainstBaseline(metrics, baseline, { layer, effort = "low", isBaselineRow = false } = {}) {
    const flags = [];
    const deltas = {
      inputDiff: null,
      inputPct: null,
      reasoningDiff: null,
      reasoningPct: null,
      visibleOutputDiff: null,
      visibleOutputPct: null,
      totalRatio: null,
    };

    if (!metrics) return { deltas, flags };

    if (!metrics.hasUsage) {
      if (isLayerUsable({ status: metrics.status })) {
        flags.push({
          code: "missing_usage",
          severity: "warn",
          label: "Usage 缺失",
          detail: "上游未返回 token 用量字段，无法核验真实消耗",
        });
      }
      return { deltas, flags };
    }

    if (metrics.perRoundNormalized && metrics.usageRounds < metrics.totalRounds) {
      flags.push({
        code: "partial_usage_rounds",
        severity: "info",
        label: `仅 ${metrics.usageRounds}/${metrics.totalRounds} 轮有 Usage`,
        detail: "部分采样轮次未返回 usage，已按有效轮数折算单轮均值对比",
      });
    }

    const baseM = baseline?.metrics;
    if (!baseM || !baseM.hasUsage || isBaselineRow) {
      return { deltas, flags };
    }

    deltas.inputDiff = metrics.metricInput - baseM.metricInput;
    deltas.inputPct = computePctDelta(metrics.metricInput, baseM.metricInput);
    deltas.reasoningDiff = metrics.metricReasoning - baseM.metricReasoning;
    deltas.reasoningPct = computePctDelta(metrics.metricReasoning, baseM.metricReasoning);
    deltas.visibleOutputDiff = metrics.metricVisibleOutput - baseM.metricVisibleOutput;
    deltas.visibleOutputPct = computePctDelta(metrics.metricVisibleOutput, baseM.metricVisibleOutput);
    deltas.totalRatio = baseM.metricTotal > 0 ? metrics.metricTotal / baseM.metricTotal : null;

    // 1. Input significantly higher -> hidden prompt / tool injection
    if (deltas.inputDiff >= 500 && deltas.inputPct !== null && deltas.inputPct >= 0.2) {
      const fixedPrefix = metrics.cacheHitRate >= 0.5;
      flags.push({
        code: "input_high",
        severity: "warn",
        label: fixedPrefix ? "疑似固定前缀注入" : "疑似提示词注入",
        detail: `输入较基准高 +${deltas.inputDiff.toLocaleString()} tok (+${Math.round(
          deltas.inputPct * 100
        )}%)${fixedPrefix ? `，且缓存命中率 ${Math.round(metrics.cacheHitRate * 100)}%` : ""}`,
      });
    }

    // 2. Input significantly lower -> different upstream wrapper / channel
    if (deltas.inputDiff <= -500 && deltas.inputPct !== null && deltas.inputPct <= -0.2) {
      flags.push({
        code: "input_low",
        severity: "info",
        label: "输入偏低·外壳不同",
        detail: `输入较基准低 ${deltas.inputDiff.toLocaleString()} tok (${Math.round(
          deltas.inputPct * 100
        )}%)，上游系统提示词或通道包装与基准不一致`,
      });
    }

    // 3. Cache miss when baseline has high input + significant cache hit
    if (baseM.metricInput >= 2000 && baseM.cacheHitRate >= 0.3 && metrics.metricInput >= 2000 && metrics.cachedTokens === 0) {
      flags.push({
        code: "cache_miss",
        severity: "warn",
        label: "缓存未命中",
        detail: `基准缓存命中率 ${Math.round(baseM.cacheHitRate * 100)}%，但该服务商缓存为 0（可能破坏缓存或未透传）`,
      });
    }

    // 4. Reasoning significantly lower -> effort downgrade / non-reasoning model
    if (effort !== "none" && baseM.metricReasoning >= 100 && metrics.metricReasoning < baseM.metricReasoning * 0.5) {
      flags.push({
        code: "reasoning_low",
        severity: "warn",
        label: metrics.metricReasoning === 0 ? "无思考输出" : "思考偏低",
        detail: `思考量 ${metrics.metricReasoning.toLocaleString()} 远低于基准 ${baseM.metricReasoning.toLocaleString()} (${Math.round(
          (deltas.reasoningPct || 0) * 100
        )}%)，疑似偷降 reasoning effort`,
      });
    }

    // 5. L3 visible output significantly lower -> terse / degraded generation
    if (
      layer === "l3" &&
      baseM.metricVisibleOutput >= 300 &&
      deltas.visibleOutputDiff <= -300 &&
      metrics.metricVisibleOutput < baseM.metricVisibleOutput * 0.5
    ) {
      flags.push({
        code: "output_low",
        severity: "warn",
        label: "输出偏简略",
        detail: `可见输出 ${metrics.metricVisibleOutput.toLocaleString()} 显著低于基准 ${baseM.metricVisibleOutput.toLocaleString()} (${Math.round(
          (deltas.visibleOutputPct || 0) * 100
        )}%)`,
      });
    }

    return { deltas, flags };
  }

  function collectAccountHistory(history, { pin, provider, model, layer, protocol, effort, excludeRunId }) {
    const targetModel = normalizeModelKey(model);
    const out = [];
    const sorted = [...(Array.isArray(history) ? history : [])].sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );

    for (const hRun of sorted) {
      if (!hRun || hRun.id === excludeRunId) continue;
      if (normalizeModelKey(hRun.config?.model) !== targetModel) continue;
      if (getLayerEffort(hRun, layer) !== effort) continue;

      for (const hItem of hRun.items || []) {
        const sameAccount = pin ? hItem.pin === pin : hItem.provider === provider;
        if (!sameAccount) continue;
        if (!isLayerUsable(hItem[layer])) continue;
        if (getEffectiveProtocol(hRun, hItem, layer) !== protocol) continue;
        const m = extractLayerMetrics(hItem, layer);
        if (!m?.hasUsage) continue;
        out.push({
          runId: hRun.id,
          createdAt: hRun.createdAt,
          verdict: hItem.verdict,
          verdictLabel: hItem.verdictLabel,
          metrics: m,
        });
        if (out.length >= 5) return out;
      }
    }
    return out;
  }

  function buildLayerComparison(run, history, layer, { includeHistoryPeers = false } = {}) {
    const items = Array.isArray(run?.items) ? run.items : [];
    const model = run?.config?.model || "";
    const effort = getLayerEffort(run, layer);
    const baseline = resolveLayerBaseline(run, history, layer);
    const protocol = baseline.protocol || getEffectiveProtocol(run, items[0], layer);

    const rows = [];
    const seenPins = new Set();

    // If baseline comes from history, prepend it as the reference row
    if (baseline.kind === "history_official" && baseline.metrics) {
      rows.push({
        source: "history_baseline",
        isBaseline: true,
        pin: baseline.pin,
        provider: baseline.provider,
        label: baseline.label,
        official: true,
        runId: baseline.runId,
        createdAt: baseline.createdAt,
        verdict: baseline.item?.verdict || "ok",
        verdictLabel: baseline.item?.verdictLabel || "正常",
        metrics: baseline.metrics,
        deltas: diagnoseAgainstBaseline(baseline.metrics, baseline, { layer, effort, isBaselineRow: true }).deltas,
        flags: [],
        driftHistory: collectAccountHistory(history, {
          pin: baseline.pin,
          provider: baseline.provider,
          model,
          layer,
          protocol,
          effort,
          excludeRunId: baseline.runId,
        }),
      });
    }

    // Current run items
    const currentRows = [];
    for (const item of items) {
      const metrics = extractLayerMetrics(item, layer);
      if (!metrics) continue;
      seenPins.add(item.pin);
      const isBaseline = baseline.kind === "current_official" && baseline.pin === item.pin;
      const diag = diagnoseAgainstBaseline(metrics, baseline, { layer, effort, isBaselineRow: isBaseline });
      currentRows.push({
        source: "current",
        isBaseline,
        pin: item.pin,
        provider: item.provider,
        label: item.label,
        official: Boolean(item.official),
        runId: run.id,
        createdAt: run.createdAt,
        verdict: item.verdict || item[layer]?.status || "ok",
        verdictLabel: item.verdictLabel || "",
        metrics,
        deltas: diag.deltas,
        flags: diag.flags,
        driftHistory: collectAccountHistory(history, {
          pin: item.pin,
          provider: item.provider,
          model,
          layer,
          protocol,
          effort,
          excludeRunId: run.id,
        }),
      });
    }

    // Put current official baseline at top among current rows
    currentRows.sort((a, b) => (b.isBaseline ? 1 : 0) - (a.isBaseline ? 1 : 0));
    rows.push(...currentRows);

    // Optionally merge latest matching historical records of other providers
    let historyPeersAvailable = 0;
    const histPeerCandidates = [];
    const targetModel = normalizeModelKey(model);
    const sortedHist = [...(Array.isArray(history) ? history : [])].sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );

    const peerSeen = new Set(seenPins);
    if (baseline.kind === "history_official" && baseline.pin) {
      peerSeen.add(baseline.pin);
    }

    for (const hRun of sortedHist) {
      if (!hRun || hRun.id === run?.id) continue;
      if (normalizeModelKey(hRun.config?.model) !== targetModel) continue;
      if (getLayerEffort(hRun, layer) !== effort) continue;

      for (const hItem of hRun.items || []) {
        if (peerSeen.has(hItem.pin)) continue;
        if (!isLayerUsable(hItem[layer])) continue;
        if (getEffectiveProtocol(hRun, hItem, layer) !== protocol) continue;
        const m = extractLayerMetrics(hItem, layer);
        if (!m?.hasUsage) continue;
        peerSeen.add(hItem.pin);
        historyPeersAvailable++;
        if (includeHistoryPeers) {
          const diag = diagnoseAgainstBaseline(m, baseline, { layer, effort, isBaselineRow: false });
          histPeerCandidates.push({
            source: "history_peer",
            isBaseline: false,
            pin: hItem.pin,
            provider: hItem.provider,
            label: hItem.label,
            official: Boolean(hItem.official),
            runId: hRun.id,
            createdAt: hRun.createdAt,
            verdict: hItem.verdict || hItem[layer]?.status || "ok",
            verdictLabel: hItem.verdictLabel || "",
            metrics: m,
            deltas: diag.deltas,
            flags: diag.flags,
            driftHistory: collectAccountHistory(history, {
              pin: hItem.pin,
              provider: hItem.provider,
              model,
              layer,
              protocol,
              effort,
              excludeRunId: hRun.id,
            }),
          });
        }
      }
    }

    if (includeHistoryPeers) {
      rows.push(...histPeerCandidates);
    }

    return {
      layer,
      model,
      protocol,
      effort,
      baseline,
      rows,
      historyPeersAvailable,
    };
  }

  function summarizeRunHistoryTokens(run) {
    const items = Array.isArray(run?.items) ? run.items : [];
    const perAccount = items.map((it) => ({
      pin: it.pin,
      provider: it.provider,
      label: it.label,
      totalTokens: Number(it.usage?.totalTokens || 0),
      inputTokens: Number(it.usage?.inputTokens || 0),
      cachedTokens: Number(it.usage?.cachedTokens || 0),
      reasoningTokens: Number(it.usage?.reasoningTokens || 0),
      outputTokens: Number(it.usage?.outputTokens || 0),
    }));

    const nonZero = perAccount.map((a) => a.totalTokens).filter((n) => n > 0);
    if (perAccount.length === 0 || nonZero.length === 0) {
      return {
        display: "0",
        min: 0,
        max: 0,
        single: true,
        perAccount,
      };
    }

    const min = Math.min(...nonZero);
    const max = Math.max(...nonZero);
    const single = perAccount.length === 1 || min === max;
    const fmt = (n) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString());

    return {
      display: single ? min.toLocaleString() : `${fmt(min)} ~ ${fmt(max)}`,
      min,
      max,
      single,
      perAccount,
    };
  }

  root.TokenAnalysis = {
    normalizeModelKey,
    getLayerEffort,
    getEffectiveProtocol,
    extractLayerMetrics,
    resolveLayerBaseline,
    diagnoseAgainstBaseline,
    buildLayerComparison,
    summarizeRunHistoryTokens,
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
