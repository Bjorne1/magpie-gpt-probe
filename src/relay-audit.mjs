import { randomUUID } from "node:crypto";
import { buildGatewayHeaders, qualifyModel } from "./gateway.mjs";
import { isAstra63, normalizeReasoningEffortForModel } from "./relay/model-profile.mjs";
import { ATOMIC_PROBE_CATALOG, planInspection } from "./relay/probe-plan.mjs";
import { ATOMIC_CATEGORIES, executeFullInspection } from "./relay/probes.mjs";
import { evaluateInspectionReport } from "./relay/scoring.mjs";

export const MAX_AUDIT_ACCOUNTS = 20;

export const RELAY_AUDIT_MODULES = [
  {
    id: "stream_ttft",
    label: "流式首字与假首字鉴伪",
    desc: "SSE 逐帧脉冲、空包抢跑假首字、缓冲伪流式、模型回显与跨档映射 (#01 #02 #04 #05)",
    estRequests: 1,
    estTokensLo: 260,
    estTokensHi: 650,
  },
  {
    id: "injection_canary",
    label: "上下文纯净与套壳嗅探",
    desc: "动态 HEX System 金丝雀、IDE 逆向套壳/隐藏前置 Prompt 差值、零宽水印、3 轮防滑窗 (#08 #09 #10)",
    estRequests: 3,
    estTokensLo: 550,
    estTokensHi: 1200,
  },
  {
    id: "billing_audit",
    label: "BPE 分词对账与防重放",
    desc: "本地 js-tiktoken 分词核算输入/输出虚标、流式/非流式扣费差、双发 ID 唯一性 (#03 #07)",
    estRequests: 4,
    estTokensLo: 420,
    estTokensHi: 850,
  },
  {
    id: "capabilities",
    label: "多模态、工具与边界能力",
    desc: "纯内存现画真 PNG 识图、原生 Tool Calling、Strict JSON Schema、stop/max_tokens、400 Schema、/v1/responses (#06 #11–#14 #17 #18 #20)",
    estRequests: 7,
    estTokensLo: 850,
    estTokensHi: 1800,
  },
  {
    id: "model_authenticity",
    label: "动态随机状态机逻辑验真",
    desc: "每次随机生成寄存器初值与 5 位字母串，检验多步算术与逆序拼接 (#15)",
    estRequests: 1,
    estTokensLo: 220,
    estTokensHi: 600,
  },
  {
    id: "pool_consistency",
    label: "并发混池与 Flex 队列探测",
    desc: "4 路并发采样检出跨档混池、多快照与 Flex 低优先级慢队列 (#16)",
    estRequests: 4,
    estTokensLo: 200,
    estTokensHi: 450,
  },
  {
    id: "prompt_cache",
    label: "长前缀缓存命中终审（高消耗）",
    desc: ">3,360 tok 随机盐长前缀 × 5 轮渐进复读，核验号池粘性与 128-tok 块缓存命中率 (#19)",
    estRequests: 5,
    estTokensLo: 17500,
    estTokensHi: 22000,
    highCost: true,
  },
];

export const RELAY_AUDIT_PRESETS = {
  fast: {
    id: "fast",
    label: "防坑快审",
    desc: "聚焦假首字、套壳/隐藏 Prompt、真 PNG 识图、动态逻辑与混池（跳过长前缀缓存与分词双发）",
    modules: ["stream_ttft", "injection_canary", "capabilities", "model_authenticity", "pool_consistency"],
    includeAudio: false,
  },
  standard: {
    id: "standard",
    label: "标准体检（推荐）",
    desc: "除高消耗长前缀缓存外的全部模块，兼顾全面性与 Token 成本",
    modules: [
      "stream_ttft",
      "injection_canary",
      "billing_audit",
      "capabilities",
      "model_authenticity",
      "pool_consistency",
    ],
    includeAudio: true,
  },
  full: {
    id: "full",
    label: "满血终审（20 项全开）",
    desc: "含 >3,360 tok × 5 轮长前缀缓存命中率终审，适合大额充值前深度验货",
    modules: [
      "stream_ttft",
      "injection_canary",
      "billing_audit",
      "capabilities",
      "model_authenticity",
      "pool_consistency",
      "prompt_cache",
    ],
    includeAudio: true,
  },
};

export function getRelayAuditMetadata() {
  return {
    maxAccounts: MAX_AUDIT_ACCOUNTS,
    presets: RELAY_AUDIT_PRESETS,
    modules: RELAY_AUDIT_MODULES,
    categories: ATOMIC_CATEGORIES,
    catalog: ATOMIC_PROBE_CATALOG,
  };
}

export function estimateRelayAuditCost(modules = [], { model = "", includeAudio = true } = {}) {
  const set = new Set(Array.isArray(modules) ? modules : []);
  let requests = 0;
  let tokensLo = 0;
  let tokensHi = 0;
  for (const mod of RELAY_AUDIT_MODULES) {
    if (!set.has(mod.id)) continue;
    requests += mod.estRequests;
    tokensLo += mod.estTokensLo;
    tokensHi += mod.estTokensHi;
  }
  const hasAudio = includeAudio && isAstra63(model) && set.has("capabilities");
  if (hasAudio) {
    requests += 1;
    tokensLo += 120;
    tokensHi += 320;
  }
  const presetKey = set.has("prompt_cache") ? "full" : "custom";
  const planned = planInspection(model, presetKey, [...set], includeAudio);
  return {
    probeCount: planned.length,
    requests,
    tokensLo,
    tokensHi,
  };
}

export function buildMagpieEndpoints(gatewayUrl) {
  const origin = String(gatewayUrl || "").trim().replace(/\/+$/, "");
  const baseV1 = origin.endsWith("/v1") ? origin : `${origin}/v1`;
  return {
    origin,
    baseV1,
    chatCompletionsUrl: `${baseV1}/chat/completions`,
    responsesUrl: `${baseV1}/responses`,
    modelsUrl: `${baseV1}/models`,
    isMock: false,
  };
}

function summarizeReportForClient(rawReport, evaluation) {
  const ledger = rawReport.ledger || {};
  return {
    score: evaluation.score,
    grade: evaluation.grade,
    gradeLabel: evaluation.gradeLabel,
    verdictDetail: evaluation.verdictDetail,
    categories: evaluation.categories,
    riskFlags: evaluation.riskFlags,
    highlights: evaluation.highlights,
    deductions: evaluation.deductions,
    atomicProbes: rawReport.atomicProbes || [],
    modelCheck: rawReport.modelCheck || null,
    clientProfile: rawReport.clientProfile || null,
    ledger: {
      totalRequests: ledger.totalRequests || 0,
      requestsWithUsage: ledger.requestsWithUsage || 0,
      totalPromptTokensReported: ledger.totalPromptTokensReported || 0,
      totalCompletionTokensReported: ledger.totalCompletionTokensReported || 0,
      totalCachedTokensReported: ledger.totalCachedTokensReported || 0,
      totalCacheWriteTokensReported: ledger.totalCacheWriteTokensReported || 0,
      estimatedOfficialUsd: Number((ledger.estimatedOfficialUsd || 0).toFixed(6)),
      honestBaselineUsd: Number((ledger.honestBaselineUsd || 0).toFixed(6)),
      auditedReportedUsd: Number((ledger.auditedReportedUsd || 0).toFixed(6)),
      overallTokenRatio: ledger.overallTokenRatio ?? null,
      pricingLabel: ledger.pricingLabel || "",
      auditedRoundsCount: Array.isArray(ledger.auditEntries) ? ledger.auditEntries.length : 0,
      auditEntries: (ledger.auditEntries || []).map((e) => ({
        round: e.round,
        label: e.label,
        protocol: e.protocol,
        localIn: e.localIn,
        billedIn: e.billedIn,
        cached: e.cached,
        localOut: e.localOut,
        billedOut: e.billedOut,
        reasoningTok: e.reasoningTok,
        honestUsd: e.honestUsd,
        billedUsd: e.billedUsd,
        ratio: e.ratio,
      })),
    },
    highlightsDetail: {
      stream: rawReport.results?.stream_ttft
        ? {
            status: rawReport.results.stream_ttft.status,
            forcedNonStreamFallback: rawReport.results.stream_ttft.forcedNonStreamFallback,
            responseModel: rawReport.results.stream_ttft.responseModel,
            serviceTier: rawReport.results.stream_ttft.serviceTier,
            dynamics: rawReport.results.stream_ttft.dynamics
              ? {
                  rawFirstFrameMs: rawReport.results.stream_ttft.dynamics.rawFirstFrameMs,
                  firstContentMs: rawReport.results.stream_ttft.dynamics.firstContentMs,
                  realTtftMs: rawReport.results.stream_ttft.dynamics.realTtftMs,
                  totalMs: rawReport.results.stream_ttft.dynamics.totalMs,
                  effectiveTps: rawReport.results.stream_ttft.dynamics.effectiveTps,
                  preContentEmptyFrames: rawReport.results.stream_ttft.dynamics.preContentEmptyFrames,
                  ttftPaddingGapMs: rawReport.results.stream_ttft.dynamics.ttftPaddingGapMs,
                  isFakeTtftPadding: rawReport.results.stream_ttft.dynamics.isFakeTtftPadding,
                  isBufferedPseudoStream: rawReport.results.stream_ttft.dynamics.isBufferedPseudoStream,
                }
              : null,
          }
        : null,
      injection: rawReport.results?.injection_canary
        ? {
            status: rawReport.results.injection_canary.status,
            systemRoleIntact: rawReport.results.injection_canary.systemRoleIntact,
            multiTurnIntact: rawReport.results.injection_canary.multiTurnIntact,
            matchedWrappers: rawReport.results.injection_canary.matchedWrappers || [],
            hiddenDeltaTokens: rawReport.results.injection_canary.promptTokenAudit?.hiddenDeltaTokens ?? null,
            isCodexInstructionsBaseline: Boolean(
              rawReport.results.injection_canary.promptTokenAudit?.isCodexInstructionsBaseline
            ),
            invisibleWatermarkCount: rawReport.results.injection_canary.invisibleWatermark?.count ?? 0,
          }
        : null,
      pool: rawReport.results?.pool_consistency
        ? {
            status: rawReport.results.pool_consistency.status,
            uniqueModels: rawReport.results.pool_consistency.uniqueModels || [],
            flexTierDetected: Boolean(rawReport.results.pool_consistency.flexTierDetected),
            modelDowngradeDetected: Boolean(rawReport.results.pool_consistency.modelDowngradeDetected),
          }
        : null,
      cache: rawReport.results?.prompt_cache
        ? {
            status: rawReport.results.prompt_cache.status,
            effectiveCacheHitPct:
              rawReport.results.prompt_cache.effectiveCacheHitPct ??
              rawReport.results.prompt_cache.avgHitRatioPct ??
              null,
            hitRoundsCount: rawReport.results.prompt_cache.hitRoundsCount ?? 0,
            followUpCount: rawReport.results.prompt_cache.followUpCount ?? 0,
          }
        : null,
      capabilities: rawReport.results?.capabilities
        ? {
            visionPassed: rawReport.results.capabilities.visionAntiDrop?.passed ?? null,
            visionDiagnosis: rawReport.results.capabilities.visionAntiDrop?.diagnosis || "",
            toolsPassed: rawReport.results.capabilities.nativeToolCalling?.passed ?? null,
            strictSchemaPassed: rawReport.results.capabilities.strictJsonSchema?.passed ?? null,
            responsesSupported: rawReport.results.capabilities.responsesEndpoint?.supported ?? null,
            audioPassed: rawReport.results.capabilities.audioInput?.passed ?? null,
            audioDetail: rawReport.results.capabilities.audioInput?.detail || "",
          }
        : null,
      authenticity: rawReport.results?.model_authenticity
        ? {
            status: rawReport.results.model_authenticity.status,
            detail: rawReport.results.model_authenticity.detail || "",
          }
        : null,
    },
    durationMs: rawReport.durationMs || 0,
    startedAtIso: rawReport.startedAtIso,
    finishedAtIso: rawReport.finishedAtIso,
  };
}

export function buildAuditMarkdown(run) {
  const lines = [];
  lines.push(`# 深度网关审计报告 · ${run.config?.model || ""}`);
  lines.push("");
  lines.push(`- **审计 ID**: \`${run.id}\``);
  lines.push(`- **时间**: ${run.createdAt || ""}`);
  lines.push(`- **档位**: ${run.config?.preset || "custom"}`);
  lines.push(`- **启用模块**: ${(run.config?.modules || []).join(", ")}`);
  lines.push("");

  for (const item of run.items || []) {
    lines.push(`## ${item.provider} / ${item.label} (\`${item.pin}\`)`);
    if (item.error) {
      lines.push(`- **状态**: 失败 — ${item.error}`);
      lines.push("");
      continue;
    }
    const r = item.report;
    if (!r) {
      lines.push(`- **状态**: ${item.status}`);
      lines.push("");
      continue;
    }
    lines.push(
      `- **综合评分**: **${r.score} / 100 (${r.grade} 级)** — ${r.gradeLabel}`
    );
    lines.push(
      `- **双轴定性**: ${r.verdictDetail?.authenticityLabel || "—"} · ${r.verdictDetail?.channelLabel || "—"}`
    );
    if (r.verdictDetail?.description) {
      lines.push(`- **结论说明**: ${r.verdictDetail.description}`);
    }
    lines.push(
      `- **消耗统计**: 请求 ${r.ledger?.totalRequests || 0} 次 · 输入 ${(r.ledger?.totalPromptTokensReported || 0).toLocaleString()} tok（缓存 ${(r.ledger?.totalCachedTokensReported || 0).toLocaleString()}） · 输出 ${(r.ledger?.totalCompletionTokensReported || 0).toLocaleString()} tok · 分词成本比 ${r.ledger?.overallTokenRatio ?? "—"}x`
    );
    lines.push("");

    if (r.deductions?.length) {
      lines.push("### 扣分项");
      for (const d of r.deductions) {
        lines.push(`- **${d.points} 分** [${d.category}] ${d.reason}`);
      }
      lines.push("");
    }

    if (r.highlights?.length) {
      lines.push("### 正向亮点");
      for (const h of r.highlights) {
        lines.push(`- ${h}`);
      }
      lines.push("");
    }

    if (r.atomicProbes?.length) {
      lines.push("### 原子探针明细");
      lines.push("");
      lines.push("| # | 探针 | 状态 | 耗时 | 详情 |");
      lines.push("|---:|---|---|---:|---|");
      for (const p of r.atomicProbes) {
        const idx = String((p.index ?? 0) + 1).padStart(2, "0");
        const ms = p.latencyMs ? `${Math.round(p.latencyMs)}ms` : "—";
        const detail = String(p.detail || "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
        lines.push(`| #${idx} | ${p.label || p.key} | ${p.status} | ${ms} | ${detail} |`);
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

export function createRelayAuditRunner({
  gatewayUrl,
  apiKey = "",
  storage,
  inspectFn = executeFullInspection,
}) {
  const activeRuns = new Map();

  function emit(runId, eventName, payload) {
    const entry = activeRuns.get(runId);
    if (!entry) return;
    for (const fn of entry.listeners) {
      try {
        fn(eventName, payload);
      } catch {}
    }
  }

  function createAuditItem(acct) {
    return {
      pin: acct.pin,
      provider: acct.provider,
      providerName: acct.providerName || acct.provider,
      label: acct.label || acct.id || acct.pin,
      official: Boolean(acct.official),
      kind: acct.kind || "key",
      status: "queued",
      progressText: "排队等待中…",
      completedProbes: 0,
      totalProbes: 0,
      liveProbes: [],
      score: null,
      grade: null,
      report: null,
      error: null,
      elapsedMs: 0,
    };
  }

  function startAudit(params) {
    const accounts = Array.isArray(params.accounts) ? params.accounts : [];
    if (accounts.length === 0) {
      throw new Error("请至少选择一个服务商账号");
    }
    if (accounts.length > MAX_AUDIT_ACCOUNTS) {
      throw new Error(`深度网关审计单次最多选择 ${MAX_AUDIT_ACCOUNTS} 个账号（串行执行，避免单次耗时过长与过量消耗 Token）`);
    }

    const model = String(params.model || "").trim();
    if (!model) {
      throw new Error("请输入目标模型名");
    }

    const preset = ["fast", "standard", "full", "custom"].includes(params.preset)
      ? params.preset
      : "standard";

    const validModuleIds = new Set(RELAY_AUDIT_MODULES.map((m) => m.id));
    let modules = Array.isArray(params.modules)
      ? params.modules.filter((m) => validModuleIds.has(m))
      : [];
    if (modules.length === 0) {
      modules = (RELAY_AUDIT_PRESETS[preset] || RELAY_AUDIT_PRESETS.standard).modules;
    }

    const includeAudio =
      typeof params.includeAudio === "boolean"
        ? params.includeAudio
        : (RELAY_AUDIT_PRESETS[preset]?.includeAudio ?? true);

    const rawEffort = String(params.reasoningEffort || "").trim();
    // Validate reasoning effort early for better UX
    const reasoningEffort = rawEffort ? normalizeReasoningEffortForModel(model, rawEffort) : "";
    const concurrency = Math.max(2, Math.min(6, Number(params.concurrency) || 4));
    const cacheRounds = Math.max(2, Math.min(5, Number(params.cacheRounds) || 4));

    const runId = `audit_${randomUUID().slice(0, 10)}`;
    const run = {
      id: runId,
      kind: "relay_audit",
      createdAt: new Date().toISOString(),
      finishedAt: null,
      status: "running",
      config: {
        model,
        preset,
        modules,
        includeAudio,
        reasoningEffort,
        concurrency,
        cacheRounds,
      },
      items: accounts.map((acct) => createAuditItem(acct)),
    };

    const controller = new AbortController();
    const entry = { run, controller, listeners: new Set() };
    activeRuns.set(runId, entry);

    executeAuditRun(entry, run.items).catch((err) => {
      run.status = controller.signal.aborted ? "cancelled" : "done";
      run.error = String(err?.message || err);
      run.finishedAt = new Date().toISOString();
      storage?.appendAuditRun?.(run);
      emit(runId, "run_done", run);
    });

    return run;
  }

  function appendAudit(runId, params = {}) {
    const existingEntry = activeRuns.get(runId);
    if (existingEntry && existingEntry.run.status === "running") {
      const err = new Error("当前深度审计正在运行中，请等待完成或先停止后再追加账号");
      err.statusCode = 409;
      throw err;
    }

    const baseRun = existingEntry?.run || storage?.getAuditRunById?.(runId);
    if (!baseRun) {
      const err = new Error("未找到对应的深度审计报告");
      err.statusCode = 404;
      throw err;
    }

    const accounts = Array.isArray(params.accounts) ? params.accounts : [];
    if (accounts.length === 0) {
      const err = new Error("请至少选择一个要追加的服务商账号");
      err.statusCode = 400;
      throw err;
    }

    // Clone persisted run so we mutate cleanly
    const run = existingEntry ? existingEntry.run : structuredClone(baseRun);
    if (!Array.isArray(run.items)) run.items = [];

    const targets = [];
    for (const acct of accounts) {
      if (!acct?.pin) continue;
      const freshItem = createAuditItem(acct);
      const idx = run.items.findIndex((it) => it.pin === acct.pin);
      if (idx >= 0) {
        run.items[idx] = freshItem;
      } else {
        run.items.push(freshItem);
      }
      targets.push(freshItem);
    }

    if (targets.length === 0) {
      const err = new Error("没有可追加的有效账号");
      err.statusCode = 400;
      throw err;
    }

    if (targets.length > MAX_AUDIT_ACCOUNTS) {
      const err = new Error(`单次最多追加 ${MAX_AUDIT_ACCOUNTS} 个账号`);
      err.statusCode = 400;
      throw err;
    }

    run.status = "running";
    run.finishedAt = null;
    run.error = null;

    const controller = new AbortController();
    const entry = {
      run,
      controller,
      listeners: existingEntry?.listeners || new Set(),
    };
    activeRuns.set(runId, entry);

    executeAuditRun(entry, targets).catch((err) => {
      run.status = controller.signal.aborted ? "cancelled" : "done";
      run.error = String(err?.message || err);
      run.finishedAt = new Date().toISOString();
      storage?.appendAuditRun?.(run);
      emit(runId, "run_done", run);
    });

    return run;
  }

  async function executeAuditRun(entry, targetItems = entry.run.items) {
    const { run, controller } = entry;
    const { signal } = controller;
    const { model, preset, modules, includeAudio, reasoningEffort, concurrency, cacheRounds } =
      run.config;

    const endpoints = buildMagpieEndpoints(gatewayUrl);

    // Always run accounts serially to avoid multiplying concurrency across accounts
    for (const item of targetItems) {
      if (signal.aborted) {
        item.status = "cancelled";
        item.progressText = "已取消";
        emit(run.id, "item_update", item);
        continue;
      }

      const itemStart = Date.now();
      item.status = "running";
      item.progressText = "初始化 20 项审计探针…";
      emit(run.id, "item_update", item);

      const qualifiedModel = qualifyModel(item.provider, model);
      const pinHeader = buildGatewayHeaders({ pin: item.pin })["X-Magpie-Account"];
      const extraHeaders = pinHeader ? { "X-Magpie-Account": pinHeader } : {};

      try {
        const rawReport = await inspectFn({
          endpoints,
          apiKey,
          model: qualifiedModel,
          preset: preset === "full" ? "full" : "custom",
          selectedProbes: modules,
          concurrency,
          cacheRounds,
          reasoningEffort,
          includeAudio,
          extraHeaders,
          magpieGatewayMode: true,
          signal,
          emitEvent: (evType, data) => {
            if (evType === "session_start") {
              item.totalProbes = data.totalAtomicProbes || 0;
              item.liveProbes = (data.probesPlan || []).map((p) => ({
                ...p,
                status: "pending",
                detail: "",
                latencyMs: null,
              }));
              emit(run.id, "item_update", item);
            } else if (evType === "atomic_start") {
              const target = item.liveProbes.find((p) => p.key === data.key);
              if (target) {
                target.status = "running";
                target.detail = data.message || "";
              }
              item.progressText = data.message || `执行 ${data.key}…`;
              emit(run.id, "item_progress", {
                pin: item.pin,
                key: data.key,
                status: "running",
                message: item.progressText,
                completedProbes: item.completedProbes,
                totalProbes: item.totalProbes,
              });
            } else if (evType === "atomic_done") {
              const target = item.liveProbes.find((p) => p.key === data.key);
              if (target) {
                target.status = data.status || "pass";
                target.detail = data.detail || "";
                target.latencyMs = data.latencyMs ?? null;
              }
              item.completedProbes = item.liveProbes.filter(
                (p) => p.status !== "pending" && p.status !== "running"
              ).length;
              item.progressText = `[${item.completedProbes}/${item.totalProbes}] ${data.label || data.key}: ${data.detail || data.status}`;
              emit(run.id, "item_progress", {
                pin: item.pin,
                key: data.key,
                status: data.status,
                detail: data.detail,
                latencyMs: data.latencyMs ?? null,
                message: item.progressText,
                completedProbes: item.completedProbes,
                totalProbes: item.totalProbes,
              });
            }
          },
        });

        const evaluation = evaluateInspectionReport(rawReport);
        const summary = summarizeReportForClient(rawReport, evaluation);
        item.report = summary;
        item.score = evaluation.score;
        item.grade = evaluation.grade;
        item.liveProbes = summary.atomicProbes;
        item.completedProbes = summary.atomicProbes.length;
        item.totalProbes = summary.atomicProbes.length;
        item.elapsedMs = Date.now() - itemStart;
        item.status = signal.aborted ? "cancelled" : "done";
        item.progressText = `${evaluation.score} 分 (${evaluation.grade} 级) · ${evaluation.verdictDetail?.authenticityLabel || ""}`;
      } catch (err) {
        item.elapsedMs = Date.now() - itemStart;
        if (signal.aborted) {
          item.status = "cancelled";
          item.progressText = "已取消";
        } else {
          item.status = "error";
          item.error = String(err?.message || err);
          item.progressText = `审计失败: ${item.error}`;
        }
      }

      emit(run.id, "item_update", item);
    }

    run.status = signal.aborted ? "cancelled" : "done";
    run.finishedAt = new Date().toISOString();
    storage?.appendAuditRun?.(run);
    emit(run.id, "run_done", run);

    setTimeout(() => {
      const e = activeRuns.get(run.id);
      if (e && e.listeners.size === 0 && e.run.status !== "running") activeRuns.delete(run.id);
    }, 2 * 60 * 1000).unref?.();
  }

  function getAuditRun(runId) {
    const entry = activeRuns.get(runId);
    if (entry) return entry.run;
    return storage?.getAuditRunById?.(runId) || null;
  }

  function subscribe(runId, listener) {
    const entry = activeRuns.get(runId);
    if (!entry) return null;
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  function cancelAudit(runId) {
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
    startAudit,
    appendAudit,
    getAuditRun,
    subscribe,
    cancelAudit,
    cancelAll,
  };
}
