(() => {
  const DEFAULT_MAX_ACCOUNTS = 20;

  const state = {
    meta: null,
    accounts: [],
    selectedPins: new Set(),
    filterOn: true,
    filterMatchModel: true,
    filterGpt: true,
    search: "",
    preset: "standard",
    selectedModules: new Set([
      "stream_ttft",
      "injection_canary",
      "billing_audit",
      "capabilities",
      "model_authenticity",
      "pool_consistency",
    ]),
    includeAudio: true,
    currentRun: null,
    history: [],
    historyPeers: [],
    historyPeersKey: "",
    mergedPeerPins: new Set(),
    eventSource: null,
    activeSubTab: "report",
    excludedDeductions: new Set(),
    baselinePin: null,
    lastRunId: null,
    api: null,
    showError: null,
  };

  function getMaxAccounts() {
    return Number(state.meta?.maxAccounts) || DEFAULT_MAX_ACCOUNTS;
  }

  function normalizeModelKey(model) {
    return String(model || "")
      .trim()
      .toLowerCase()
      .replace(/^[^/]+\//, "");
  }

  const $ = (id) => document.getElementById(id);
  let el = {};

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatMs(ms) {
    if (ms === null || ms === undefined || Number.isNaN(Number(ms))) return "—";
    const n = Number(ms);
    if (n <= 0) return "—";
    return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`;
  }

  function formatShortTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function gradeBadgeClass(grade) {
    if (grade === "S" || grade === "A") return "grade-good";
    if (grade === "B") return "grade-mid";
    if (grade === "C") return "grade-warn";
    return "grade-bad";
  }

  function probeStatusBadge(status) {
    if (status === "pass") return '<span class="badge b-ok">通过</span>';
    if (status === "fail") return '<span class="badge b-bad">失败</span>';
    if (status === "warn") return '<span class="badge b-warn">警告</span>';
    if (status === "running") return '<span class="badge b-warn">检测中…</span>';
    if (status === "skipped") return '<span class="badge b-skip">跳过</span>';
    return '<span class="badge b-skip">待测</span>';
  }

  function accountHasTargetModel(account, targetModel) {
    const target = String(targetModel || "").trim().toLowerCase();
    if (!target) return true;
    const bare = target.replace(/^[^/]+\//, "");
    return (account.models || []).some((m) => {
      const lm = String(m).toLowerCase();
      return lm === target || lm === bare;
    });
  }

  function getVisibleAccounts() {
    const q = state.search.trim().toLowerCase();
    const targetModel = el.modelInput?.value.trim() || "";
    return state.accounts.filter((a) => {
      if (state.filterOn && !a.on) return false;
      if (state.filterGpt && !a.gptRelated) return false;
      if (state.filterMatchModel && !accountHasTargetModel(a, targetModel)) return false;
      if (q) {
        const hay = `${a.provider} ${a.providerName} ${a.label} ${a.pin} ${(a.models || []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function updateEstimateAndButtons() {
    const mods = state.meta?.modules || [];
    let reqs = 0;
    let lo = 0;
    let hi = 0;
    for (const m of mods) {
      if (!state.selectedModules.has(m.id)) continue;
      reqs += m.estRequests || 0;
      lo += m.estTokensLo || 0;
      hi += m.estTokensHi || 0;
    }
    const model = el.modelInput?.value.trim().toLowerCase() || "";
    const isAstra63 = model.includes("gpt-6.3-astra");
    if (state.includeAudio && isAstra63 && state.selectedModules.has("capabilities")) {
      reqs += 1;
      lo += 120;
      hi += 320;
    }

    const n = state.selectedPins.size;
    const maxAccounts = getMaxAccounts();
    if (el.estMeta) {
      if (state.selectedModules.size === 0) {
        el.estMeta.textContent = "请至少勾选 1 个审计模块";
      } else if (n > 1) {
        el.estMeta.textContent = `约 ${reqs} 次请求 · ~${lo.toLocaleString()}–${hi.toLocaleString()} tok/账号（${n} 账号合计 ~${(
          lo * n
        ).toLocaleString()}–${(hi * n).toLocaleString()} tok）`;
      } else {
        el.estMeta.textContent = `约 ${reqs} 次请求 · 预估 ~${lo.toLocaleString()}–${hi.toLocaleString()} tok / 账号`;
      }
    }

    if (el.selCount) {
      el.selCount.textContent = n >= maxAccounts ? `已选 ${n} / 上限 ${maxAccounts}` : `已选 ${n}`;
    }

    const running = state.currentRun?.status === "running";
    if (el.runBtn) {
      el.runBtn.textContent = running ? "深度审计进行中…" : `▶ 开始深度审计 (${n} 账号)`;
      el.runBtn.disabled = running || n === 0 || state.selectedModules.size === 0;
    }
    if (el.cancelBtn) {
      el.cancelBtn.classList.toggle("hidden", !running);
    }

    if (el.appendBtn) {
      const cur = state.currentRun;
      const curModelKey = normalizeModelKey(cur?.config?.model);
      const inputModelKey = normalizeModelKey(el.modelInput?.value);
      const canAppend =
        !running &&
        Boolean(cur?.id && cur.items?.length) &&
        n > 0 &&
        (!inputModelKey || !curModelKey || curModelKey === inputModelKey);
      el.appendBtn.classList.toggle("hidden", !canAppend);
      if (canAppend) {
        const existingPins = new Set((cur.items || []).map((it) => it.pin));
        let newCount = 0;
        let existingCount = 0;
        for (const pin of state.selectedPins) {
          if (existingPins.has(pin)) existingCount++;
          else newCount++;
        }
        if (newCount > 0 && existingCount === 0) {
          el.appendBtn.textContent = `+ 追加到当前报告 (${newCount} 账号)`;
        } else if (newCount > 0 && existingCount > 0) {
          el.appendBtn.textContent = `+ 追加/重测到当前报告 (${n} 账号)`;
        } else {
          el.appendBtn.textContent = `↻ 重测并更新当前报告 (${existingCount} 账号)`;
        }
      }
    }
  }

  function renderAccounts() {
    if (!el.accountList) return;
    const targetModel = el.modelInput?.value.trim() || "";
    if (el.filterMatchModelBtn) {
      el.filterMatchModelBtn.textContent = targetModel ? `仅含 ${targetModel}` : "仅含目标模型";
    }
    const visible = getVisibleAccounts();
    updateEstimateAndButtons();

    if (visible.length === 0) {
      el.accountList.innerHTML = `<div class="empty-state">当前筛选条件下没有匹配账号，可调整筛选或目标模型。</div>`;
      return;
    }

    const groups = new Map();
    for (const a of visible) {
      if (!groups.has(a.provider)) groups.set(a.provider, []);
      groups.get(a.provider).push(a);
    }
    const sortedGroups = [...groups.entries()].sort(([, listA], [, listB]) => {
      const offA = listA.some((x) => x.official) ? 0 : 1;
      const offB = listB.some((x) => x.official) ? 0 : 1;
      if (offA !== offB) return offA - offB;
      return listA[0].provider.localeCompare(listB[0].provider);
    });

    const parts = [];
    for (const [provider, list] of sortedGroups) {
      const isOff = list.some((x) => x.official);
      parts.push(
        `<div class="provider-group-label"><span>${esc(provider)} · ${isOff ? "官方订阅" : "第三方/Key"}</span><span>${list.length} 账号</span></div>`
      );
      const maxAccounts = getMaxAccounts();
      for (const a of list) {
        const checked = state.selectedPins.has(a.pin);
        const disabled = !checked && state.selectedPins.size >= maxAccounts;
        parts.push(`
          <label class="acct-row ${checked ? "selected" : ""} ${a.on ? "" : "disabled-acct"} ${disabled ? "audit-limit-dim" : ""}">
            <input type="checkbox" data-audit-pin="${esc(a.pin)}" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""}>
            <div class="acct-info">
              <div class="acct-name">
                <span>${esc(a.provider)} / ${esc(a.label)}</span>
                <span class="badge ${a.official ? "b-official" : "b-third"}">${a.official ? "官方" : "第三方"}</span>
                ${a.on ? "" : '<span class="badge b-skip">未启用</span>'}
              </div>
              <div class="acct-sub mono">${esc(a.pin)}</div>
            </div>
          </label>
        `);
      }
    }
    el.accountList.innerHTML = parts.join("");
  }

  function renderModules() {
    if (!el.modulesGrid) return;
    const mods = state.meta?.modules || [];
    el.modulesGrid.innerHTML = mods
      .map((m) => {
        const checked = state.selectedModules.has(m.id);
        return `
          <label class="audit-mod-card ${checked ? "checked" : ""} ${m.highCost ? "high-cost" : ""}">
            <input type="checkbox" data-audit-mod="${esc(m.id)}" ${checked ? "checked" : ""}>
            <div class="audit-mod-body">
              <div class="audit-mod-top">
                <span class="audit-mod-title">${esc(m.label)}</span>
                <span class="pill-subtle ${m.highCost ? "pill-cost-warn" : ""}">~${m.estTokensLo.toLocaleString()}–${m.estTokensHi.toLocaleString()} tok</span>
              </div>
              <div class="audit-mod-desc">${esc(m.desc)}</div>
            </div>
          </label>
        `;
      })
      .join("");
    updateEstimateAndButtons();
  }

  function applyPreset(presetId) {
    const preset = state.meta?.presets?.[presetId];
    if (!preset) return;
    state.preset = presetId;
    state.selectedModules = new Set(preset.modules || []);
    state.includeAudio = preset.includeAudio !== false;
    if (el.includeAudioChk) el.includeAudioChk.checked = state.includeAudio;
    document.querySelectorAll("[data-audit-preset]").forEach((btn) => {
      btn.classList.toggle("active-preset", btn.dataset.auditPreset === presetId);
    });
    renderModules();
  }

  function switchSubTab(name) {
    state.activeSubTab = name;
    document.querySelectorAll("[data-audit-subtab]").forEach((t) => {
      t.classList.toggle("active", t.dataset.auditSubtab === name);
    });
    el.reportPanel?.classList.toggle("active", name === "report");
    el.historyPanel?.classList.toggle("active", name === "history");
    el.clearHistoryBtn?.classList.toggle("hidden", name !== "history" || state.history.length === 0);
  }

  function downloadFile(content, filename, mime = "text/plain;charset=utf-8") {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function scoreToGrade(score) {
    if (score >= 94) return "S";
    if (score >= 85) return "A";
    if (score >= 72) return "B";
    if (score >= 55) return "C";
    return "D";
  }

  function computeAdjustedAudit(report) {
    const rawScore = Number(report?.score ?? 0);
    const rawGrade = report?.grade || scoreToGrade(rawScore);
    const allDeductions = Array.isArray(report?.deductions) ? report.deductions : [];
    const excluded = state.excludedDeductions;
    if (!excluded || excluded.size === 0) {
      return {
        score: rawScore,
        grade: rawGrade,
        rawScore,
        rawGrade,
        adjusted: false,
        activeDeductions: allDeductions,
        excludedCount: 0,
      };
    }
    let score = 100;
    const activeDeductions = [];
    let excludedCount = 0;
    for (const d of allDeductions) {
      if (excluded.has(d.category)) {
        excludedCount++;
        continue;
      }
      const pts = Math.abs(Number(d.points) || 0);
      score = Math.max(0, score - pts);
      activeDeductions.push(d);
    }
    // Preserve any non-deduction base offset if rawScore wasn't 100 - sum(deductions)
    const rawSum = allDeductions.reduce((s, d) => s + Math.abs(Number(d.points) || 0), 0);
    const baseOffset = rawScore - Math.max(0, 100 - rawSum);
    const finalScore = Math.max(0, Math.min(100, score + baseOffset));
    return {
      score: finalScore,
      grade: scoreToGrade(finalScore),
      rawScore,
      rawGrade,
      adjusted: excludedCount > 0,
      activeDeductions,
      excludedCount,
    };
  }

  function getAvailableHistoryPeers(run) {
    if (!run?.items) return [];
    const currentPins = new Set(run.items.map((it) => it.pin));
    return (state.historyPeers || []).filter(
      (p) => p?.item?.pin && p.item.report && !currentPins.has(p.item.pin)
    );
  }

  function getEffectiveRun(run) {
    if (!run) return null;
    const availablePeers = getAvailableHistoryPeers(run);
    if (availablePeers.length === 0 || state.mergedPeerPins.size === 0) {
      return run;
    }
    const mergedItems = [...(run.items || [])];
    for (const p of availablePeers) {
      if (state.mergedPeerPins.has(p.item.pin)) {
        mergedItems.push({
          ...p.item,
          _historyMeta: {
            sourceRunId: p.sourceRunId,
            sourceCreatedAt: p.sourceCreatedAt,
            sourcePreset: p.sourcePreset,
          },
        });
      }
    }
    return { ...run, items: mergedItems };
  }

  async function refreshHistoryPeers(run, { force = false } = {}) {
    const model = run?.config?.model || "";
    const runId = run?.id || "";
    if (!model || !runId) {
      state.historyPeers = [];
      state.historyPeersKey = "";
      return;
    }
    const key = `${runId}|${normalizeModelKey(model)}`;
    if (!force && state.historyPeersKey === key) return;
    state.historyPeersKey = key;
    const res = await state
      .api(
        `/relay-audit/context?model=${encodeURIComponent(model)}&excludeRunId=${encodeURIComponent(
          runId
        )}`
      )
      .catch(() => null);
    if (state.historyPeersKey !== key) return;
    state.historyPeers = Array.isArray(res?.peers) ? res.peers : [];
    // Prune merged pins that are no longer available
    const availSet = new Set(getAvailableHistoryPeers(state.currentRun).map((p) => p.item.pin));
    for (const pin of [...state.mergedPeerPins]) {
      if (!availSet.has(pin)) state.mergedPeerPins.delete(pin);
    }
    if (state.currentRun?.id === runId) {
      renderReport(state.currentRun, { skipPeerFetch: true });
    }
  }

  function syncRunComparisonDefaults(run) {
    const runId = run?.id || null;
    if (runId !== state.lastRunId) {
      state.lastRunId = runId;
      state.excludedDeductions = new Set();
      state.mergedPeerPins = new Set();
      const items = run?.items || [];
      const official = items.find((i) => i.official);
      state.baselinePin = official ? official.pin : null;
    }
  }

  function validateBaselinePin(effectiveRun) {
    if (state.baselinePin && !(effectiveRun?.items || []).some((i) => i.pin === state.baselinePin)) {
      const official = (effectiveRun?.items || []).find((i) => i.official);
      state.baselinePin = official ? official.pin : null;
    }
  }

  function getAuditCoreStatus(item, adj) {
    const r = item.report;
    if (!r) {
      return { cls: "b-skip", text: item.status === "running" ? "审计中" : item.status === "error" ? "失败" : "待测" };
    }
    const inj = r.highlightsDetail?.injection;
    const pool = r.highlightsDetail?.pool;
    const downgrade = Boolean(r.modelCheck?.downgraded || pool?.modelDowngradeDetected);
    if (downgrade) return { cls: "b-bad", text: "型号降级" };
    if (inj && inj.systemRoleIntact === false) return { cls: "b-bad", text: "System 被篡改" };
    if (inj && inj.matchedWrappers?.length > 0) return { cls: "b-bad", text: "疑似套壳" };
    if (adj.score >= 85) return { cls: "b-ok", text: "表现正常" };
    if (adj.score >= 70) return { cls: "b-warn", text: "轻度异常" };
    return { cls: "b-bad", text: "存在异常" };
  }

  function formatDiffMs(val, base) {
    if (val == null || base == null || Number.isNaN(val) || Number.isNaN(base)) return "";
    const diff = val - base;
    if (Math.abs(diff) < 50) return "";
    const sign = diff > 0 ? "+" : "-";
    const abs = Math.abs(diff);
    const text = abs < 1000 ? `${Math.round(abs)}ms` : `${(abs / 1000).toFixed(1)}s`;
    return `<div class="cell-sub ${diff > 1500 ? "delta-warn" : "delta-muted"}">${sign}${text}</div>`;
  }

  function formatDiffNum(val, base, suffix = "", warnThreshold = null) {
    if (val == null || base == null || Number.isNaN(val) || Number.isNaN(base)) return "";
    const diff = val - base;
    if (Math.abs(diff) < 0.005) return "";
    const sign = diff > 0 ? "+" : "";
    const formatted = Number.isInteger(diff) ? diff.toLocaleString() : diff.toFixed(2);
    const cls = warnThreshold !== null && diff >= warnThreshold ? "delta-warn" : "delta-muted";
    return `<div class="cell-sub ${cls}">${sign}${formatted}${suffix}</div>`;
  }

  function renderAuditSummaryTable(effectiveRun, rawRun) {
    const items = effectiveRun?.items || [];
    const doneItems = items.filter((i) => i.report);
    if (doneItems.length === 0) return "";

    const availablePeers = getAvailableHistoryPeers(rawRun || effectiveRun);
    const mergedCount = availablePeers.filter((p) => state.mergedPeerPins.has(p.item.pin)).length;
    const unmergedCount = availablePeers.length - mergedCount;

    const historyPeerBarHtml =
      availablePeers.length > 0
        ? `
          <div class="audit-filter-bar audit-peer-bar">
            <span class="audit-filter-label">跨历史合并对比（同模型 ${esc(
              effectiveRun.config?.model || ""
            )}）：</span>
            <div class="audit-filter-chips">
              ${availablePeers
                .map((p) => {
                  const it = p.item;
                  const isMerged = state.mergedPeerPins.has(it.pin);
                  const scoreTag = it.grade ? `${it.score}分(${it.grade})` : "";
                  const timeTag = formatShortTime(p.sourceCreatedAt);
                  return `<button type="button" class="chip-toggle ${
                    isMerged ? "on" : ""
                  }" data-toggle-history-peer="${esc(it.pin)}" title="${
                    isMerged ? "点击移出当前对比" : "点击将该历史审计结果并入当前对比表"
                  }">${isMerged ? "已并入: " : "+ "}${esc(it.provider)} / ${esc(it.label)}${
                    scoreTag ? ` · ${esc(scoreTag)}` : ""
                  }${timeTag ? ` · ${esc(timeTag)}` : ""}</button>`;
                })
                .join("")}
              ${
                unmergedCount > 0
                  ? `<button type="button" class="btn btn-xs" data-merge-all-peers="1">一键并入全部 (+${unmergedCount})</button>`
                  : ""
              }
              ${
                mergedCount > 0
                  ? `<button type="button" class="btn btn-xs" data-clear-merged-peers="1">清空并入</button>`
                  : ""
              }
            </div>
          </div>
        `
        : "";

    const baselineItem = state.baselinePin
      ? doneItems.find((i) => i.pin === state.baselinePin) || null
      : null;

    // Collect all deduction categories across finished items
    const catMap = new Map();
    const baseCatSet = new Set((baselineItem?.report?.deductions || []).map((d) => d.category));
    for (const it of doneItems) {
      for (const d of it.report?.deductions || []) {
        const cur = catMap.get(d.category) || {
          category: d.category,
          count: 0,
          inBaseline: baseCatSet.has(d.category),
          maxPts: 0,
        };
        cur.count++;
        cur.maxPts = Math.max(cur.maxPts, Math.abs(Number(d.points) || 0));
        catMap.set(d.category, cur);
      }
    }
    const categories = [...catMap.values()].sort((a, b) => {
      if (a.inBaseline !== b.inBaseline) return a.inBaseline ? -1 : 1;
      return b.count - a.count || b.maxPts - a.maxPts;
    });

    const baseTtft =
      baselineItem?.report?.highlightsDetail?.stream?.dynamics?.firstContentMs ??
      baselineItem?.report?.highlightsDetail?.stream?.dynamics?.realTtftMs ??
      null;
    const baseHidden = baselineItem?.report?.highlightsDetail?.injection?.hiddenDeltaTokens ?? null;
    const baseRatio = baselineItem?.report?.ledger?.overallTokenRatio ?? null;

    const baselineOptions = [
      `<option value="" ${!baselineItem ? "selected" : ""}>无对照基准</option>`,
      ...doneItems.map(
        (it) =>
          `<option value="${esc(it.pin)}" ${baselineItem?.pin === it.pin ? "selected" : ""}>${esc(
            it.provider
          )} / ${esc(it.label)}${it.official ? " (官方)" : ""}${it._historyMeta ? " [历史]" : ""}</option>`
      ),
    ].join("");

    const deductionFilterHtml =
      categories.length > 0
        ? `
          <div class="audit-filter-bar">
            <span class="audit-filter-label">扣分项筛选（点击可手动剔除并即时重算总分）：</span>
            <div class="audit-filter-chips">
              ${categories
                .map((c) => {
                  const isExcluded = state.excludedDeductions.has(c.category);
                  const commonTag = c.inBaseline ? " · 基准同发" : "";
                  return `<button type="button" class="chip-toggle ${
                    isExcluded ? "chip-excluded" : "on"
                  }" data-toggle-deduction="${esc(c.category)}" title="${
                    isExcluded ? "点击恢复该项扣分" : "点击剔除该项扣分并重算总分"
                  }">${isExcluded ? "已剔除: " : ""}${esc(c.category)} (${c.count}/${
                    doneItems.length
                  }${commonTag})</button>`;
                })
                .join("")}
              ${
                baseCatSet.size > 0
                  ? `<button type="button" class="btn btn-xs" data-exclude-baseline-common="1" title="一键剔除基准账号也触发的共性扣分项">一键剔除基准共性项 (${baseCatSet.size})</button>`
                  : ""
              }
              ${
                state.excludedDeductions.size > 0
                  ? `<button type="button" class="btn btn-xs" data-reset-deductions="1">恢复全部扣分</button>`
                  : ""
              }
            </div>
          </div>
        `
        : "";

    const rowsHtml = items
      .map((item) => {
        const r = item.report;
        const isBase = baselineItem && item.pin === baselineItem.pin;
        if (!r) {
          return `
            <tr>
              <td>
                <div class="analysis-provider">
                  <span>${esc(item.provider)} / ${esc(item.label)}</span>
                  <span class="badge ${item.official ? "b-official" : "b-third"}">${item.official ? "官方" : "第三方"}</span>
                </div>
              </td>
              <td colspan="6" class="audit-probe-detail">${esc(item.progressText || item.error || "等待中…")}</td>
            </tr>
          `;
        }

        const adj = computeAdjustedAudit(r);
        const core = getAuditCoreStatus(item, adj);
        const stDyn = r.highlightsDetail?.stream?.dynamics;
        const ttft = stDyn ? (stDyn.firstContentMs ?? stDyn.realTtftMs ?? null) : null;
        const tps = stDyn?.effectiveTps ?? null;
        const hidden = r.highlightsDetail?.injection?.hiddenDeltaTokens ?? null;
        const ratio = r.ledger?.overallTokenRatio ?? null;
        const probes = r.atomicProbes || [];
        const passCnt = probes.filter((p) => p.status === "pass").length;

        const scoreHtml = `
          <div class="audit-cmp-score">
            <span class="audit-mini-grade ${gradeBadgeClass(adj.grade)}">${esc(adj.grade)}</span>
            <div>
              <div class="cell-main mono">${adj.score}<span class="cell-sub">/100</span></div>
              ${
                adj.adjusted
                  ? `<div class="cell-sub">原 ${adj.rawScore} (${esc(adj.rawGrade)})</div>`
                  : ""
              }
            </div>
          </div>
        `;

        const activeDedHtml =
          adj.activeDeductions.length > 0
            ? `<div class="diag-list">${adj.activeDeductions
                .map(
                  (d) =>
                    `<span class="badge b-bad" title="${esc(d.reason)}">${d.points} ${esc(
                      d.category
                    )}</span>`
                )
                .join("")}</div>`
            : `<span class="badge b-ok">${adj.adjusted ? "剔除后无差异扣分" : "零扣分"}</span>`;

        return `
          <tr class="${isBase ? "analysis-row-baseline" : ""}" data-jump-audit-pin="${esc(item.pin)}">
            <td>
              <div class="analysis-provider">
                <strong>${esc(item.provider)} / ${esc(item.label)}</strong>
                <span class="badge ${item.official ? "b-official" : "b-third"}">${item.official ? "官方" : "第三方"}</span>
                ${
                  item._historyMeta
                    ? `<span class="badge b-info" title="来自历史审计 ${esc(
                        item._historyMeta.sourceRunId
                      )}">历史 ${esc(formatShortTime(item._historyMeta.sourceCreatedAt))}</span>`
                    : ""
                }
                ${isBase ? `<span class="badge b-official">对照基准</span>` : ""}
              </div>
            </td>
            <td>${scoreHtml}</td>
            <td><span class="badge ${core.cls}">${esc(core.text)}</span></td>
            <td>${activeDedHtml}</td>
            <td class="num">
              <div class="cell-main mono">${formatMs(ttft)}</div>
              ${!isBase ? formatDiffMs(ttft, baseTtft) : `<div class="cell-sub">基准</div>`}
            </td>
            <td class="num">
              <div class="cell-main mono">${tps ? `${tps} tok/s` : "—"}</div>
            </td>
            <td class="num">
              <div class="cell-main mono">${hidden != null ? `+${hidden}` : "—"}</div>
              ${!isBase ? formatDiffNum(hidden, baseHidden, " tok", 200) : `<div class="cell-sub">基准</div>`}
            </td>
            <td class="num">
              <div class="cell-main mono">${ratio != null ? `${ratio}x` : "—"}</div>
              ${!isBase ? formatDiffNum(ratio, baseRatio, "x", 0.2) : `<div class="cell-sub">基准</div>`}
            </td>
            <td class="num mono">${passCnt}/${probes.length}</td>
          </tr>
        `;
      })
      .join("");

    return `
      <div class="analysis-box audit-summary-box">
        <div class="analysis-head">
          <div class="analysis-title">
            <span>横向对比总览</span>
            <span class="pill-subtle">${esc(effectiveRun.config?.model || "")} · ${doneItems.length}/${items.length} 完成</span>
            ${
              mergedCount > 0
                ? `<span class="badge b-info">含 ${mergedCount} 个历史合并账号</span>`
                : ""
            }
            ${
              state.excludedDeductions.size > 0
                ? `<span class="badge b-info">已剔除 ${state.excludedDeductions.size} 项共性扣分</span>`
                : ""
            }
          </div>
          <div class="analysis-controls">
            <label class="audit-base-label">
              <span>对照基准：</span>
              <select class="select select-xs" data-audit-baseline-select="1">${baselineOptions}</select>
            </label>
          </div>
        </div>
        ${historyPeerBarHtml}
        ${deductionFilterHtml}
        <div class="analysis-table-wrap">
          <table class="analysis-table audit-cmp-table">
            <thead>
              <tr>
                <th>服务商</th>
                <th>有效总分</th>
                <th>降智/状态</th>
                <th>有效扣分项</th>
                <th class="num">首段正文</th>
                <th class="num">生成速率</th>
                <th class="num">隐藏输入</th>
                <th class="num">分词成本比</th>
                <th class="num">通过探针</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderAuditItemCard(item, run) {
    const r = item.report;
    const isRunning = item.status === "running" || item.status === "queued";

    if (!r) {
      const probes = item.liveProbes || [];
      const pct = item.totalProbes > 0 ? Math.round((item.completedProbes / item.totalProbes) * 100) : 0;
      const liveRows = probes.length
        ? `<div class="audit-probe-table-wrap"><table class="audit-probe-table">
            <thead><tr><th>#</th><th>探针</th><th>状态</th><th>耗时</th><th>实时详情</th></tr></thead>
            <tbody>${probes
              .map(
                (p) => `<tr>
                  <td class="mono">#${String((p.index ?? 0) + 1).padStart(2, "0")}</td>
                  <td>${esc(p.label || p.key)}</td>
                  <td>${probeStatusBadge(p.status)}</td>
                  <td class="mono">${formatMs(p.latencyMs)}</td>
                  <td class="audit-probe-detail">${esc(p.detail || "")}</td>
                </tr>`
              )
              .join("")}</tbody>
          </table></div>`
        : "";
      return `
        <div class="audit-card" data-audit-card-pin="${esc(item.pin)}">
          <div class="audit-card-head">
            <div class="res-id">
              <span class="badge ${item.status === "error" ? "b-bad" : isRunning ? "b-warn" : "b-skip"}">${
                item.status === "error"
                  ? "失败"
                  : item.status === "running"
                  ? `审计中 ${item.completedProbes}/${item.totalProbes || "?"}`
                  : item.status === "cancelled"
                  ? "已取消"
                  : "排队中"
              }</span>
              <span>${esc(item.provider)} / ${esc(item.label)}</span>
              <span class="badge ${item.official ? "b-official" : "b-third"}">${item.official ? "官方" : "第三方"}</span>
              <span class="mono" style="color:var(--muted-fg)">${esc(run.config?.model || "")}</span>
            </div>
            <div class="res-metrics">
              <span>${esc(item.progressText || "")}</span>
              ${item.elapsedMs ? `<span>耗时 ${formatMs(item.elapsedMs)}</span>` : ""}
            </div>
          </div>
          ${
            isRunning && item.totalProbes > 0
              ? `<div class="audit-progress-bar"><div class="audit-progress-fill" style="width:${pct}%"></div></div>`
              : ""
          }
          ${item.error ? `<div class="stage-detail err-text">${esc(item.error)}</div>` : ""}
          ${liveRows}
        </div>
      `;
    }

    const vd = r.verdictDetail || {};
    const ledger = r.ledger || {};
    const stDyn = r.highlightsDetail?.stream?.dynamics;
    const cacheInfo = r.highlightsDetail?.cache;
    const adj = computeAdjustedAudit(r);
    const core = getAuditCoreStatus(item, adj);
    const isBase = state.baselinePin === item.pin;

    const categoryPills = (r.categories || [])
      .map((c) => {
        const cls = c.status === "pass" ? "b-ok" : c.status === "fail" ? "b-bad" : "b-warn";
        return `<div class="audit-cat-pill"><span class="badge ${cls}">${c.passedCount}/${c.totalCount}</span><span>${esc(c.label)}</span></div>`;
      })
      .join("");

    const highlightsHtml = (r.highlights || []).length
      ? `<div class="audit-tag-row">${r.highlights
          .map((h) => `<span class="badge b-ok">${esc(h)}</span>`)
          .join("")}</div>`
      : "";

    const deductionsHtml = (r.deductions || []).length
      ? `<div class="audit-deductions">
          <div class="audit-subhead">扣分明细 (${adj.activeDeductions.length} 有效${
            adj.excludedCount > 0 ? ` / ${adj.excludedCount} 已剔除` : ""
          })</div>
          <ul>${r.deductions
            .map((d) => {
              const isEx = state.excludedDeductions.has(d.category);
              return `<li class="${isEx ? "deduction-excluded" : ""}">
                <span class="badge ${isEx ? "b-skip" : "b-bad"} mono">${d.points} 分</span>
                <strong>${esc(d.category)}</strong>：${esc(d.reason)}
                <button type="button" class="btn-link-inline" data-toggle-deduction="${esc(d.category)}">${
                isEx ? "恢复" : "剔除"
              }</button>
              </li>`;
            })
            .join("")}</ul>
        </div>`
      : `<div class="audit-clean-note">零扣分项，已测探针全部符合预期。</div>`;

    const probeRows = (r.atomicProbes || [])
      .map(
        (p) => `
        <tr>
          <td class="mono">#${String((p.index ?? 0) + 1).padStart(2, "0")}</td>
          <td>${esc(p.label || p.key)}</td>
          <td>${probeStatusBadge(p.status)}</td>
          <td class="mono">${formatMs(p.latencyMs)}</td>
          <td class="audit-probe-detail">${esc(p.detail || "")}</td>
        </tr>
      `
      )
      .join("");

    return `
      <div class="audit-card ${isBase ? "audit-card-baseline" : ""}" data-audit-card-pin="${esc(item.pin)}">
        <div class="audit-hero">
          <div class="audit-score-box ${gradeBadgeClass(adj.grade)}">
            <div class="audit-grade">${esc(adj.grade)}</div>
            <div class="audit-score mono">${adj.score}<span>/100</span></div>
            ${
              adj.adjusted
                ? `<div class="audit-score-raw mono">原 ${adj.rawScore}</div>`
                : ""
            }
          </div>
          <div class="audit-hero-main">
            <div class="res-id">
              <strong>${esc(item.provider)} / ${esc(item.label)}</strong>
              <span class="badge ${item.official ? "b-official" : "b-third"}">${item.official ? "官方" : "第三方"}</span>
              ${
                item._historyMeta
                  ? `<span class="badge b-info" title="来自历史审计 ${esc(
                      item._historyMeta.sourceRunId
                    )}">历史 ${esc(formatShortTime(item._historyMeta.sourceCreatedAt))}</span>`
                  : ""
              }
              ${isBase ? `<span class="badge b-official">对照基准</span>` : ""}
              <span class="mono" style="color:var(--muted-fg)">${esc(run.config?.model || "")}</span>
              <span class="badge ${core.cls}">${esc(core.text)}</span>
              ${vd.channelLabel ? `<span class="pill-subtle">${esc(vd.channelLabel)}</span>` : ""}
            </div>
            ${highlightsHtml}
            <div class="audit-cat-grid">${categoryPills}</div>
          </div>
        </div>

        <div class="audit-kpi-grid">
          <div class="audit-kpi">
            <span class="kv-label">首段正文 (TTFT)</span>
            <span class="kv-val mono">${stDyn ? formatMs(stDyn.firstContentMs ?? stDyn.realTtftMs) : "—"}</span>
          </div>
          <div class="audit-kpi">
            <span class="kv-label">生成速率</span>
            <span class="kv-val mono">${stDyn?.effectiveTps ? `${stDyn.effectiveTps} tok/s` : "—"}</span>
          </div>
          <div class="audit-kpi">
            <span class="kv-label">分词成本比</span>
            <span class="kv-val mono">${ledger.overallTokenRatio != null ? `${ledger.overallTokenRatio}x` : "—"}</span>
          </div>
          <div class="audit-kpi">
            <span class="kv-label">长前缀缓存命中</span>
            <span class="kv-val mono">${cacheInfo?.effectiveCacheHitPct != null ? `${cacheInfo.effectiveCacheHitPct}%` : "未测"}</span>
          </div>
          <div class="audit-kpi">
            <span class="kv-label">总请求 / 耗时</span>
            <span class="kv-val mono">${ledger.totalRequests || 0} 次 · ${formatMs(item.elapsedMs)}</span>
          </div>
          <div class="audit-kpi">
            <span class="kv-label">申报总 Token</span>
            <span class="kv-val mono">${((ledger.totalPromptTokensReported || 0) + (ledger.totalCompletionTokensReported || 0)).toLocaleString()}</span>
          </div>
        </div>

        ${deductionsHtml}

        <details class="audit-details">
          <summary>展开原子探针逐项明细 (${(r.atomicProbes || []).length} 项)</summary>
          <div class="audit-probe-table-wrap">
            <table class="audit-probe-table">
              <thead>
                <tr><th>#</th><th>探针项目</th><th>结果</th><th>耗时</th><th>实测详情</th></tr>
              </thead>
              <tbody>${probeRows}</tbody>
            </table>
          </div>
        </details>
      </div>
    `;
  }

  function renderReport(run, { skipPeerFetch = false } = {}) {
    if (!el.reportContainer) return;
    const hasRun = Boolean(run && run.items?.length);
    el.exportMdBtn?.classList.toggle("hidden", !hasRun || run.status === "running");
    el.exportJsonBtn?.classList.toggle("hidden", !hasRun || run.status === "running");

    if (!hasRun) {
      el.reportContainer.innerHTML = `<div class="empty-state">选择左侧账号与审计档位后，点击「开始深度审计」发起 20 项中转站取证。</div>`;
      if (el.runMeta) el.runMeta.textContent = "尚未运行深度审计";
      return;
    }

    syncRunComparisonDefaults(run);
    if (!skipPeerFetch) {
      refreshHistoryPeers(run);
    }

    const effectiveRun = getEffectiveRun(run);
    validateBaselinePin(effectiveRun);
    const doneCount = run.items.filter((i) => i.status === "done" || i.status === "error" || i.status === "cancelled").length;
    const extraCount = (effectiveRun.items?.length || 0) - (run.items?.length || 0);
    if (el.runMeta) {
      el.runMeta.textContent =
        run.status === "running"
          ? `审计中 (${doneCount}/${run.items.length}) · 模型 ${run.config?.model}`
          : `已完成 (${run.items.length} 账号${extraCount > 0 ? ` + ${extraCount} 历史并入` : ""}) · 模型 ${
              run.config?.model
            } · ${new Date(run.createdAt).toLocaleTimeString()}`;
    }

    const summaryHtml = renderAuditSummaryTable(effectiveRun, run);
    el.reportContainer.innerHTML = `${summaryHtml}<div class="audit-cards">${effectiveRun.items
      .map((item) => renderAuditItemCard(item, effectiveRun))
      .join("")}</div>`;
  }

  function renderHistory() {
    if (!el.historyContainer) return;
    if (!state.history.length) {
      el.historyContainer.innerHTML = `<div class="empty-state">暂无深度网关审计历史记录。</div>`;
      el.clearHistoryBtn?.classList.add("hidden");
      return;
    }
    el.clearHistoryBtn?.classList.toggle("hidden", state.activeSubTab !== "history");

    const rows = state.history
      .map((h) => {
        const itemsSummary = (h.items || [])
          .map((it) => {
            const g = it.grade ? `${it.score}分(${it.grade})` : it.error ? "失败" : it.status;
            return `${it.provider}/${it.label}: ${g}`;
          })
          .join(" · ");
        return `
          <tr data-audit-history-id="${esc(h.id)}">
            <td class="mono">${esc(formatShortTime(h.createdAt))}</td>
            <td class="mono">${esc(h.config?.model || "")}</td>
            <td><span class="pill-subtle">${esc(h.config?.preset || "custom")}</span></td>
            <td>${esc(itemsSummary)}</td>
            <td>
              <button class="btn btn-xs btn-ghost-danger" type="button" data-delete-audit="${esc(h.id)}">删除</button>
            </td>
          </tr>
        `;
      })
      .join("");

    el.historyContainer.innerHTML = `
      <div class="hist-table-wrap">
        <table class="hist-table">
          <thead>
            <tr><th>时间</th><th>模型</th><th>档位</th><th>账号与评分</th><th>操作</th></tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  function closeStream() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
  }

  async function refreshHistory() {
    const res = await state.api("/relay-audit/history").catch(() => null);
    if (res?.items) {
      state.history = res.items;
      renderHistory();
    }
  }

  function subscribeRun(runId) {
    closeStream();
    const es = new EventSource(`./api/relay-audit/${encodeURIComponent(runId)}/events`);
    state.eventSource = es;

    es.addEventListener("snapshot", (ev) => {
      try {
        state.currentRun = JSON.parse(ev.data);
        renderReport(state.currentRun);
        updateEstimateAndButtons();
      } catch {}
    });

    es.addEventListener("item_update", (ev) => {
      try {
        const updated = JSON.parse(ev.data);
        if (!state.currentRun) return;
        const idx = state.currentRun.items.findIndex((i) => i.pin === updated.pin);
        if (idx >= 0) state.currentRun.items[idx] = updated;
        renderReport(state.currentRun);
      } catch {}
    });

    es.addEventListener("item_progress", (ev) => {
      try {
        const p = JSON.parse(ev.data);
        if (!state.currentRun) return;
        const item = state.currentRun.items.find((i) => i.pin === p.pin);
        if (!item) return;
        item.progressText = p.message || item.progressText;
        item.completedProbes = p.completedProbes ?? item.completedProbes;
        item.totalProbes = p.totalProbes ?? item.totalProbes;
        const probe = (item.liveProbes || []).find((x) => x.key === p.key);
        if (probe) {
          probe.status = p.status || probe.status;
          if (p.detail !== undefined) probe.detail = p.detail;
          if (p.latencyMs !== undefined) probe.latencyMs = p.latencyMs;
        }
        renderReport(state.currentRun);
      } catch {}
    });

    es.addEventListener("run_done", (ev) => {
      try {
        state.currentRun = JSON.parse(ev.data);
      } catch {}
      closeStream();
      renderReport(state.currentRun, { skipPeerFetch: true });
      refreshHistoryPeers(state.currentRun, { force: true });
      updateEstimateAndButtons();
      refreshHistory();
    });

    es.onerror = () => {
      closeStream();
      updateEstimateAndButtons();
    };
  }

  async function startAudit() {
    state.showError?.("");
    const chosen = state.accounts.filter((a) => state.selectedPins.has(a.pin));
    const maxAccounts = getMaxAccounts();
    if (chosen.length === 0) {
      state.showError?.("请先在左侧选择至少 1 个服务商账号");
      return;
    }
    if (chosen.length > maxAccounts) {
      state.showError?.(`深度审计单次最多选择 ${maxAccounts} 个账号`);
      return;
    }
    const model = el.modelInput?.value.trim() || "";
    if (!model) {
      state.showError?.("请填写目标模型名");
      return;
    }

    try {
      const res = await state.api("/relay-audit", {
        method: "POST",
        body: JSON.stringify({
          accounts: chosen,
          model,
          preset: state.preset,
          modules: [...state.selectedModules],
          includeAudio: state.includeAudio,
          reasoningEffort: el.effortSelect?.value || "",
        }),
      });
      state.currentRun = res.run;
      switchSubTab("report");
      renderReport(state.currentRun);
      updateEstimateAndButtons();
      subscribeRun(res.runId);
    } catch (err) {
      state.showError?.(`启动深度审计失败: ${err.message}`);
    }
  }

  async function appendToCurrentAudit() {
    state.showError?.("");
    if (!state.currentRun?.id) return;
    const chosen = state.accounts.filter((a) => state.selectedPins.has(a.pin));
    const maxAccounts = getMaxAccounts();
    if (chosen.length === 0) {
      state.showError?.("请先在左侧勾选要追加的账号");
      return;
    }
    if (chosen.length > maxAccounts) {
      state.showError?.(`单次最多追加 ${maxAccounts} 个账号`);
      return;
    }

    try {
      const res = await state.api(
        `/relay-audit/${encodeURIComponent(state.currentRun.id)}/append`,
        {
          method: "POST",
          body: JSON.stringify({ accounts: chosen }),
        }
      );
      state.currentRun = res.run;
      // Remove appended pins from temporary history merge set since they are now part of currentRun
      for (const a of chosen) state.mergedPeerPins.delete(a.pin);
      switchSubTab("report");
      renderReport(state.currentRun, { skipPeerFetch: true });
      updateEstimateAndButtons();
      subscribeRun(res.runId);
    } catch (err) {
      state.showError?.(`追加审计失败: ${err.message}`);
    }
  }

  function bindEvents() {
    el.searchInput?.addEventListener("input", () => {
      state.search = el.searchInput.value;
      renderAccounts();
    });

    el.filterOnBtn?.addEventListener("click", () => {
      state.filterOn = !state.filterOn;
      el.filterOnBtn.classList.toggle("on", state.filterOn);
      renderAccounts();
    });

    el.filterMatchModelBtn?.addEventListener("click", () => {
      state.filterMatchModel = !state.filterMatchModel;
      el.filterMatchModelBtn.classList.toggle("on", state.filterMatchModel);
      renderAccounts();
    });

    el.filterGptBtn?.addEventListener("click", () => {
      state.filterGpt = !state.filterGpt;
      el.filterGptBtn.classList.toggle("on", state.filterGpt);
      renderAccounts();
    });

    el.selectAllBtn?.addEventListener("click", () => {
      const maxAccounts = getMaxAccounts();
      const visible = getVisibleAccounts();
      for (const a of visible) {
        if (state.selectedPins.size >= maxAccounts) break;
        state.selectedPins.add(a.pin);
      }
      renderAccounts();
    });

    el.clearSelBtn?.addEventListener("click", () => {
      state.selectedPins.clear();
      renderAccounts();
    });

    el.accountList?.addEventListener("change", (ev) => {
      const cb = ev.target.closest("input[data-audit-pin]");
      if (!cb) return;
      const pin = cb.dataset.auditPin;
      const maxAccounts = getMaxAccounts();
      if (cb.checked) {
        if (state.selectedPins.size >= maxAccounts) {
          cb.checked = false;
          return;
        }
        state.selectedPins.add(pin);
      } else {
        state.selectedPins.delete(pin);
      }
      renderAccounts();
    });

    el.modelInput?.addEventListener("input", () => {
      renderAccounts();
      updateEstimateAndButtons();
    });

    el.includeAudioChk?.addEventListener("change", () => {
      state.includeAudio = el.includeAudioChk.checked;
      updateEstimateAndButtons();
    });

    document.querySelectorAll("[data-audit-preset]").forEach((btn) => {
      btn.addEventListener("click", () => applyPreset(btn.dataset.auditPreset));
    });

    el.modulesGrid?.addEventListener("change", (ev) => {
      const cb = ev.target.closest("input[data-audit-mod]");
      if (!cb) return;
      const mod = cb.dataset.auditMod;
      if (cb.checked) state.selectedModules.add(mod);
      else state.selectedModules.delete(mod);
      state.preset = "custom";
      document.querySelectorAll("[data-audit-preset]").forEach((btn) => {
        btn.classList.remove("active-preset");
      });
      renderModules();
    });

    el.runBtn?.addEventListener("click", startAudit);
    el.appendBtn?.addEventListener("click", appendToCurrentAudit);

    el.cancelBtn?.addEventListener("click", async () => {
      if (!state.currentRun?.id) return;
      await state.api(`/relay-audit/${encodeURIComponent(state.currentRun.id)}/cancel`, {
        method: "POST",
      }).catch(() => {});
    });

    document.querySelectorAll("[data-audit-subtab]").forEach((btn) => {
      btn.addEventListener("click", () => switchSubTab(btn.dataset.auditSubtab));
    });

    el.exportMdBtn?.addEventListener("click", async () => {
      if (!state.currentRun?.id) return;
      try {
        const extraPins = [...state.mergedPeerPins].filter(Boolean);
        const qs = extraPins.length
          ? `?extraPins=${encodeURIComponent(extraPins.join(","))}`
          : "";
        const res = await state.api(
          `/relay-audit/${encodeURIComponent(state.currentRun.id)}/markdown${qs}`
        );
        downloadFile(res.markdown, res.filename || "relay-audit.md", "text/markdown;charset=utf-8");
      } catch (err) {
        state.showError?.(`导出 Markdown 失败: ${err.message}`);
      }
    });

    el.exportJsonBtn?.addEventListener("click", () => {
      if (!state.currentRun) return;
      const effectiveRun = getEffectiveRun(state.currentRun);
      const name = `${state.currentRun.id || "relay-audit"}.json`;
      downloadFile(JSON.stringify(effectiveRun, null, 2), name, "application/json;charset=utf-8");
    });

    el.historyContainer?.addEventListener("click", async (ev) => {
      const delBtn = ev.target.closest("[data-delete-audit]");
      if (delBtn) {
        ev.stopPropagation();
        const id = delBtn.dataset.deleteAudit;
        if (!id || !window.confirm("确定删除这条深度审计记录吗？")) return;
        await state.api(`/relay-audit/history/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(
          (err) => state.showError?.(`删除失败: ${err.message}`)
        );
        await refreshHistory();
        return;
      }
      const row = ev.target.closest("tr[data-audit-history-id]");
      if (!row) return;
      const id = row.dataset.auditHistoryId;
      try {
        const detail = await state.api(`/relay-audit/${encodeURIComponent(id)}`);
        if (detail?.run) {
          state.currentRun = detail.run;
          renderReport(state.currentRun);
          updateEstimateAndButtons();
          switchSubTab("report");
        }
      } catch (err) {
        state.showError?.(`加载审计详情失败: ${err.message}`);
      }
    });

    el.reportContainer?.addEventListener("click", (ev) => {
      const peerBtn = ev.target.closest("[data-toggle-history-peer]");
      if (peerBtn) {
        ev.stopPropagation();
        const pin = peerBtn.dataset.toggleHistoryPeer;
        if (pin) {
          if (state.mergedPeerPins.has(pin)) state.mergedPeerPins.delete(pin);
          else state.mergedPeerPins.add(pin);
          renderReport(state.currentRun, { skipPeerFetch: true });
        }
        return;
      }

      const mergeAllBtn = ev.target.closest("[data-merge-all-peers]");
      if (mergeAllBtn) {
        ev.stopPropagation();
        for (const p of getAvailableHistoryPeers(state.currentRun)) {
          state.mergedPeerPins.add(p.item.pin);
        }
        renderReport(state.currentRun, { skipPeerFetch: true });
        return;
      }

      const clearPeersBtn = ev.target.closest("[data-clear-merged-peers]");
      if (clearPeersBtn) {
        ev.stopPropagation();
        state.mergedPeerPins.clear();
        renderReport(state.currentRun, { skipPeerFetch: true });
        return;
      }

      const toggleBtn = ev.target.closest("[data-toggle-deduction]");
      if (toggleBtn) {
        ev.stopPropagation();
        const cat = toggleBtn.dataset.toggleDeduction;
        if (cat) {
          if (state.excludedDeductions.has(cat)) state.excludedDeductions.delete(cat);
          else state.excludedDeductions.add(cat);
          renderReport(state.currentRun, { skipPeerFetch: true });
        }
        return;
      }

      const commonBtn = ev.target.closest("[data-exclude-baseline-common]");
      if (commonBtn) {
        ev.stopPropagation();
        const effectiveRun = getEffectiveRun(state.currentRun);
        const baseItem = (effectiveRun?.items || []).find((i) => i.pin === state.baselinePin);
        for (const d of baseItem?.report?.deductions || []) {
          state.excludedDeductions.add(d.category);
        }
        renderReport(state.currentRun, { skipPeerFetch: true });
        return;
      }

      const resetBtn = ev.target.closest("[data-reset-deductions]");
      if (resetBtn) {
        ev.stopPropagation();
        state.excludedDeductions.clear();
        renderReport(state.currentRun, { skipPeerFetch: true });
        return;
      }

      const row = ev.target.closest("tr[data-jump-audit-pin]");
      if (row) {
        const pin = row.dataset.jumpAuditPin;
        const card = el.reportContainer.querySelector(
          `.audit-card[data-audit-card-pin="${CSS.escape(pin)}"]`
        );
        if (card) {
          card.scrollIntoView({ behavior: "smooth", block: "nearest" });
          card.classList.remove("detail-focus");
          void card.offsetWidth;
          card.classList.add("detail-focus");
          setTimeout(() => card.classList.remove("detail-focus"), 1500);
        }
      }
    });

    el.reportContainer?.addEventListener("change", (ev) => {
      const sel = ev.target.closest("select[data-audit-baseline-select]");
      if (!sel) return;
      state.baselinePin = sel.value || null;
      renderReport(state.currentRun, { skipPeerFetch: true });
    });

    el.clearHistoryBtn?.addEventListener("click", async () => {
      if (!window.confirm(`确定清空全部 ${state.history.length} 条深度审计记录吗？`)) return;
      await state.api("/relay-audit/history", { method: "DELETE" }).catch(() => {});
      state.history = [];
      state.historyPeers = [];
      state.mergedPeerPins.clear();
      renderHistory();
      renderReport(state.currentRun, { skipPeerFetch: true });
    });
  }

  function init({ api, showError, accounts, defaultModel, relayAudit }) {
    state.api = api;
    state.showError = showError;
    state.meta = relayAudit?.meta || null;
    state.accounts = accounts || [];
    state.history = relayAudit?.history || [];
    state.currentRun = relayAudit?.latestAudit || null;

    el = {
      runBtn: $("auditRunBtn"),
      appendBtn: $("auditAppendBtn"),
      cancelBtn: $("auditCancelBtn"),
      selCount: $("auditSelCount"),
      selectAllBtn: $("auditSelectAllBtn"),
      clearSelBtn: $("auditClearSelBtn"),
      searchInput: $("auditSearchInput"),
      filterOnBtn: $("auditFilterOnBtn"),
      filterMatchModelBtn: $("auditFilterMatchModelBtn"),
      filterGptBtn: $("auditFilterGptBtn"),
      accountList: $("auditAccountList"),
      modelInput: $("auditModelInput"),
      effortSelect: $("auditEffortSelect"),
      includeAudioChk: $("auditIncludeAudioChk"),
      estMeta: $("auditEstMeta"),
      modulesGrid: $("auditModulesGrid"),
      runMeta: $("auditRunMeta"),
      exportMdBtn: $("auditExportMdBtn"),
      exportJsonBtn: $("auditExportJsonBtn"),
      clearHistoryBtn: $("auditClearHistoryBtn"),
      reportPanel: $("auditTabReport"),
      historyPanel: $("auditTabHistory"),
      reportContainer: $("auditReportContainer"),
      historyContainer: $("auditHistoryContainer"),
    };

    if (el.modelInput && defaultModel) {
      el.modelInput.value = defaultModel;
    }

    bindEvents();
    applyPreset("standard");
    renderAccounts();
    renderReport(state.currentRun);
    renderHistory();
  }

  function syncAccounts(accounts) {
    state.accounts = accounts || [];
    renderAccounts();
  }

  function prefillFromQuickProbe({ pin, model }) {
    if (model && el.modelInput) {
      el.modelInput.value = model;
    }
    if (pin) {
      state.selectedPins.clear();
      state.selectedPins.add(pin);
    }
    renderAccounts();
    updateEstimateAndButtons();
  }

  window.RelayAuditUI = {
    init,
    syncAccounts,
    prefillFromQuickProbe,
  };
})();
