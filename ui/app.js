(() => {
  const qs = new URLSearchParams(location.search);

  // Theme initialization + live sync with Magpie host
  function applyTheme(dark) {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }
  const initialTheme = qs.get("theme");
  if (initialTheme === "dark" || initialTheme === "light") {
    applyTheme(initialTheme === "dark");
  } else {
    applyTheme(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  }
  window.addEventListener("message", (ev) => {
    const d = ev.data;
    if (d && typeof d === "object" && typeof d.dark === "boolean") {
      applyTheme(d.dark);
    } else if (d?.theme && typeof d.theme.dark === "boolean") {
      applyTheme(d.theme.dark);
    }
  });

  const BUILTIN_DEFAULT_L3_PROMPT =
    "直接在项目根目录创建一个HTML，内容是SVG绘制一个长腿青蛙骑自行车的2D动画，不要测试，别用子代理，别读取其他文件，就直接出就行。";

  const state = {
    accounts: [],
    selectedPins: new Set(),
    filterOn: true,
    filterMatchModel: true,
    filterGpt: true,
    search: "",
    defaultL3Prompt: BUILTIN_DEFAULT_L3_PROMPT,
    currentRun: null,
    historyContext: [],
    historyPage: {
      items: [],
      total: 0,
      totalAll: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      models: [],
    },
    historyFilter: {
      query: "",
      model: "",
      layer: "",
      view: "",
      provider: "",
      pin: "",
    },
    eventSource: null,
    activeMode: "quick",
    activeTab: "report",
    analysisLayer: null,
    includeHistoryPeers: false,
    onlyAbnormal: false,
    modalHtml: "",
    modalFilename: "frog-bike.html",
  };

  // DOM refs
  const $ = (id) => document.getElementById(id);
  const el = {
    gatewayBadge: $("gatewayBadge"),
    errorBanner: $("errorBanner"),
    quickTopActions: $("quickTopActions"),
    auditTopActions: $("auditTopActions"),
    viewQuickProbe: $("viewQuickProbe"),
    viewRelayAudit: $("viewRelayAudit"),
    modeBtnQuick: $("modeBtnQuick"),
    modeBtnAudit: $("modeBtnAudit"),
    runBtn: $("runBtn"),
    cancelBtn: $("cancelBtn"),
    selCount: $("selCount"),
    selectAllBtn: $("selectAllBtn"),
    clearSelBtn: $("clearSelBtn"),
    refreshAcctBtn: $("refreshAcctBtn"),
    searchInput: $("searchInput"),
    filterOnBtn: $("filterOnBtn"),
    filterMatchModel: $("filterMatchModel"),
    manageModels: $("filterMatchModel").parentElement.querySelector(".manage-models"),
    filterGptBtn: $("filterGptBtn"),
    accountList: $("accountList"),
    modelInput: $("modelInput"),
    protocolSelect: $("protocolSelect"),
    l12EffortSelect: $("l12EffortSelect"),
    l3EffortSelect: $("l3EffortSelect"),
    chkL1: $("chkL1"),
    chkL2: $("chkL2"),
    chkL3: $("chkL3"),
    cardL1: $("cardL1"),
    cardL2: $("cardL2"),
    cardL3: $("cardL3"),
    l2RoundsSelect: $("l2RoundsSelect"),
    bankStatusPill: $("bankStatusPill"),
    refreshBankBtn: $("refreshBankBtn"),
    togglePromptBtn: $("togglePromptBtn"),
    promptEditor: $("promptEditor"),
    l3PromptInput: $("l3PromptInput"),
    promptStatus: $("promptStatus"),
    resetPromptBtn: $("resetPromptBtn"),
    savePromptBtn: $("savePromptBtn"),
    shortCircuitChk: $("shortCircuitChk"),
    concurrencySelect: $("concurrencySelect"),
    estTok: $("estTok"),
    runSummaryMeta: $("runSummaryMeta"),
    clearHistoryBtn: $("clearHistoryBtn"),
    tabBtnReport: $("tabBtnReport"),
    tabBtnL1: $("tabBtnL1"),
    tabBtnL2: $("tabBtnL2"),
    tabBtnGallery: $("tabBtnGallery"),
    tabBtnHistory: $("tabBtnHistory"),
    reportContainer: $("reportContainer"),
    l1Container: $("l1Container"),
    l2Container: $("l2Container"),
    galleryContainer: $("galleryContainer"),
    historyContainer: $("historyContainer"),
    historyViews: $("historyViews"),
    histProviderFilter: $("histProviderFilter"),
    histAccountFilter: $("histAccountFilter"),
    histSearchInput: $("histSearchInput"),
    histModelFilter: $("histModelFilter"),
    histLayerFilter: $("histLayerFilter"),
    histPageSizeSelect: $("histPageSizeSelect"),
    historyPagination: $("historyPagination"),
    previewModal: $("previewModal"),
    modalBackdrop: $("modalBackdrop"),
    modalTitle: $("modalTitle"),
    modalIframe: $("modalIframe"),
    modalCode: $("modalCode"),
    modalToggleCodeBtn: $("modalToggleCodeBtn"),
    modalDownloadBtn: $("modalDownloadBtn"),
    modalCloseBtn: $("modalCloseBtn"),
  };

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showError(msg) {
    if (!msg) {
      el.errorBanner.classList.add("hidden");
      el.errorBanner.textContent = "";
      return;
    }
    el.errorBanner.textContent = msg;
    el.errorBanner.classList.remove("hidden");
  }

  async function api(path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.body !== undefined && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(`./api${path}`, {
      ...opts,
      headers,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function autoResizePrompt() {
    el.l3PromptInput.style.height = "auto";
    el.l3PromptInput.style.height = `${Math.max(88, el.l3PromptInput.scrollHeight + 4)}px`;
  }

  function populateEfforts(efforts, l12Default, l3Default) {
    const labels = {
      none: "none（关闭思考）",
      minimal: "minimal",
      low: "low（省流推荐）",
      medium: "medium（均衡）",
      high: "high",
      xhigh: "xhigh",
    };
    const html = efforts
      .map((e) => `<option value="${esc(e)}">${esc(labels[e] || e)}</option>`)
      .join("");
    el.l12EffortSelect.innerHTML = html;
    el.l3EffortSelect.innerHTML = html;
    el.l12EffortSelect.value = l12Default || "low";
    el.l3EffortSelect.value = l3Default || "medium";
  }

  function renderBankStatus(bank) {
    if (!bank) return;
    if (bank.cached) {
      const mb = (bank.sizeBytes / (1024 * 1024)).toFixed(1);
      el.bankStatusPill.textContent = `本地库已缓存 (${mb} MB)`;
    } else {
      el.bankStatusPill.textContent = "首次跑 L2 自动缓存参考库";
    }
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
    const targetModel = el.modelInput.value.trim();
    return state.accounts.filter((a) => {
      if (state.filterOn && !a.on) return false;
      if (state.filterGpt && !a.gptRelated) return false;
      if (state.filterMatchModel && !accountHasTargetModel(a, targetModel)) return false;
      if (q) {
        const hay = `${a.provider} ${a.providerName} ${a.label} ${a.pin} ${a.models.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderAccounts() {
    el.refreshModels?.();
    const visible = getVisibleAccounts();
    updateSelectionCounts(visible.length);

    if (visible.length === 0) {
      el.accountList.innerHTML = `<div class="empty-state">当前筛选条件下没有匹配账号，可调整筛选或目标模型。</div>`;
      return;
    }

    // Group by provider, official providers first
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

    const targetModel = el.modelInput.value.trim();
    const parts = [];
    for (const [provider, list] of sortedGroups) {
      const isOff = list.some((x) => x.official);
      parts.push(
        `<div class="provider-group-label"><span>${esc(provider)} · ${isOff ? "官方订阅" : "第三方/Key"}</span><span>${list.length} 账号</span></div>`
      );
      for (const a of list) {
        const checked = state.selectedPins.has(a.pin);
        const hasTarget = targetModel && a.models.includes(targetModel);
        const modelHint =
          a.models.length === 0
            ? "未报模型列表 · 直接使用右侧目标模型"
            : hasTarget
            ? `含 ${targetModel} 等 ${a.models.length} 个模型`
            : `已列出 ${a.models.length} 个模型（可手输覆盖）`;
        parts.push(`
          <label class="acct-row ${checked ? "selected" : ""} ${a.on ? "" : "disabled-acct"}">
            <input type="checkbox" data-pin="${esc(a.pin)}" ${checked ? "checked" : ""}>
            <div class="acct-info">
              <div class="acct-name">
                <span>${esc(a.provider)} / ${esc(a.label)}</span>
                <span class="badge ${a.official ? "b-official" : "b-third"}">${a.official ? "官方" : "第三方"}</span>
                ${a.on ? "" : '<span class="badge b-skip">未启用</span>'}
              </div>
              <div class="acct-sub mono">${esc(a.pin)} · ${esc(modelHint)}</div>
            </div>
          </label>
        `);
      }
    }
    el.accountList.innerHTML = parts.join("");
  }

  function updateSelectionCounts(visibleTotal) {
    const n = state.selectedPins.size;
    el.selCount.textContent = `已选 ${n} / ${visibleTotal ?? getVisibleAccounts().length}`;
    const running = state.currentRun?.status === "running";
    el.runBtn.textContent = running ? "检测进行中…" : `▶ 开始检测 (${n} 账号)`;
    el.runBtn.disabled = running || n === 0;
  }

  function syncLayersUi() {
    const l1 = el.chkL1.checked;
    const l2 = el.chkL2.checked;
    const l3 = el.chkL3.checked;
    el.cardL1.classList.toggle("checked", l1);
    el.cardL2.classList.toggle("checked", l2);
    el.cardL3.classList.toggle("checked", l3);

    const rounds = Number(el.l2RoundsSelect.value) === 1 ? 1 : 3;
    let lo = 0;
    let hi = 0;
    if (l1) { lo += 90; hi += 180; }
    if (l2) {
      if (rounds === 1) { lo += 500; hi += 900; }
      else { lo += 1500; hi += 2600; }
    }
    if (l3) { lo += 1800; hi += 4800; }
    el.estTok.textContent = lo === 0 ? "请至少勾选一项检测层" : `预估 ~${lo.toLocaleString()}–${hi.toLocaleString()} tok / 账号`;
  }

  function applyPreset(name) {
    document.querySelectorAll("[data-preset]").forEach((b) => {
      b.classList.toggle("active-preset", b.dataset.preset === name);
    });
    el.chkL1.checked = true;
    el.chkL2.checked = name === "third" || name === "full";
    el.chkL3.checked = name === "full";
    syncLayersUi();
  }

  function switchMode(mode) {
    state.activeMode = mode === "audit" ? "audit" : "quick";
    const isAudit = state.activeMode === "audit";
    el.modeBtnQuick?.classList.toggle("active", !isAudit);
    el.modeBtnAudit?.classList.toggle("active", isAudit);
    el.viewQuickProbe?.classList.toggle("hidden", isAudit);
    el.viewRelayAudit?.classList.toggle("hidden", !isAudit);
    el.quickTopActions?.classList.toggle("hidden", isAudit);
    el.auditTopActions?.classList.toggle("hidden", !isAudit);
  }

  function switchTab(name) {
    state.activeTab = name;
    document.querySelectorAll(".tab[data-tab]").forEach((t) => {
      t.classList.toggle("active", t.dataset.tab === name);
    });
    document.querySelectorAll("#viewQuickProbe .tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${name}`);
    });
    el.clearHistoryBtn.classList.toggle(
      "hidden",
      name !== "history" || !!state.historyPage.view || (state.historyPage?.totalAll || 0) === 0
    );
  }

  function focusPinInTab(tabName, pin) {
    switchTab(tabName);
    if (!pin) return;
    const panel = document.getElementById(`tab-${tabName}`);
    if (!panel) return;
    requestAnimationFrame(() => {
      const target = panel.querySelector(`[data-detail-pin="${CSS.escape(pin)}"]`);
      if (!target) return;
      target.scrollIntoView({ behavior: "smooth", block: "nearest" });
      target.classList.remove("detail-focus");
      void target.offsetWidth;
      target.classList.add("detail-focus");
      setTimeout(() => target.classList.remove("detail-focus"), 1800);
    });
  }

  function verdictBadgeClass(v) {
    if (v === "ok") return "b-ok";
    if (v === "degraded" || v === "error") return "b-bad";
    if (v === "mismatch" || v === "warn") return "b-warn";
    return "b-skip";
  }

  function formatMs(ms) {
    if (!ms) return "—";
    return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
  }

  function formatTokens(u) {
    if (!u || !u.totalTokens) return "0";
    const cached = u.cachedTokens ? `（命中缓存 ${u.cachedTokens.toLocaleString()}）` : "";
    return `${u.totalTokens.toLocaleString()}${cached}`;
  }

  function formatShortTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatDeltaText(diff, pct) {
    if (diff === null || diff === undefined) return "";
    const sign = diff > 0 ? "+" : "";
    const pctText =
      pct !== null && pct !== undefined && Number.isFinite(pct)
        ? ` (${pct > 0 ? "+" : ""}${Math.round(pct * 100)}%)`
        : "";
    return `${sign}${diff.toLocaleString()}${pctText}`;
  }

  function renderFlagBadges(flags) {
    if (!flags || flags.length === 0) return "";
    return flags
      .map((f) => {
        const cls = f.severity === "warn" ? "b-warn" : "b-info";
        return `<span class="badge ${cls}" title="${esc(f.detail || f.label)}">${esc(f.label)}</span>`;
      })
      .join("");
  }

  function renderStageTokenFooter(metrics, flags) {
    if (!metrics) return "";
    if (!metrics.hasUsage) {
      return `<div class="stage-tok"><span>Usage 未返回</span>${renderFlagBadges(flags)}</div>`;
    }
    const prefix = metrics.perRoundNormalized
      ? `单轮均值 (${metrics.usageRounds}/${metrics.totalRounds}轮): `
      : "";
    const cachePart = metrics.metricCached
      ? ` (缓存 ${Math.round(metrics.cacheHitRate * 100)}%)`
      : "";
    const parts = [
      `${prefix}输入 <b>${metrics.metricInput.toLocaleString()}</b>${cachePart}`,
      `思考 <b>${metrics.metricReasoning.toLocaleString()}</b>`,
      `输出 <b>${metrics.metricVisibleOutput.toLocaleString()}</b>`,
    ];
    return `<div class="stage-tok"><span>${parts.join(" · ")}</span>${renderFlagBadges(flags)}</div>`;
  }

  function renderStageRetryBtn(layer, pin, isRunRunning, emphasize = false) {
    const label = emphasize ? `↻ 重试 ${layer.toUpperCase()}` : "↻ 重试";
    const cls = emphasize ? "btn btn-xs btn-retry" : "btn btn-xs btn-retry-subtle";
    const dis = isRunRunning ? " disabled" : "";
    return `<button class="${cls}" type="button" data-retry-layer="${layer}" data-pin="${esc(pin)}" title="仅重新检测该账号的 ${layer.toUpperCase()}，保留其他层结果"${dis}>${label}</button>`;
  }

  function collectFailedRetryTargets(run) {
    const targets = [];
    let layerCount = 0;
    const enabled = run?.config?.layers || {};
    for (const item of run?.items || []) {
      const layers = [];
      const l1Failed = item.l1?.status === "error" || !item.l1;
      if (enabled.l1 && l1Failed) {
        layers.push("l1");
      }
      if (
        enabled.l2 &&
        (!item.l2 ||
          item.l2.status === "error" ||
          item.l2.status === "inconclusive" ||
          (item.l2.status === "skipped" && l1Failed))
      ) {
        layers.push("l2");
      }
      if (
        enabled.l3 &&
        (!item.l3 || item.l3.status === "error" || (item.l3.status === "skipped" && l1Failed))
      ) {
        layers.push("l3");
      }
      if (layers.length > 0) {
        targets.push({ pin: item.pin, layers });
        layerCount += layers.length;
      }
    }
    return { targets, layerCount };
  }

  function renderStageL1(l1, pin, diag, isRunRunning) {
    if (!l1) {
      return `<div class="stage-box"><div class="stage-title"><span>L1 硬探针</span><span class="badge b-skip">等待中</span></div><div class="stage-detail">${
        isRunRunning
          ? "等待执行…"
          : `未完成<div class="stage-actions">${renderStageRetryBtn("l1", pin, isRunRunning, true)}</div>`
      }</div></div>`;
    }
    if (l1.status === "disabled") return `<div class="stage-box"><div class="stage-title"><span>L1 硬探针</span><span class="badge b-skip">未勾选</span></div><div class="stage-detail">—</div></div>`;
    if (l1.status === "running") {
      return `<div class="stage-box"><div class="stage-title"><span>L1 硬探针</span><span class="badge b-warn">重试中</span></div><div class="stage-detail">正在重新检测…</div></div>`;
    }

    const badgeText = l1.status === "ok" ? "通过" : l1.status === "degraded" ? "降智" : "失败";
    const topPText =
      typeof l1.topP === "number"
        ? `<b>${l1.topP}</b>`
        : l1.topPStatus === "na"
        ? "接口未返回"
        : "缺失";
    const audioLine = l1.audio
      ? l1.audioStatus === "ok"
        ? `音频: "${esc(l1.audio.reply.slice(0, 80))}"`
        : `音频异常: ${esc(l1.audio.error || l1.reasons?.join("; ") || "拒收")}`
      : l1.text?.error
      ? `文本失败: ${esc(l1.text.error)}`
      : "未执行音频探针";

    return `
      <div class="stage-box">
        <div class="stage-title">
          <span>L1 硬探针 (${esc(l1.protocol || "")})</span>
          <span class="badge ${verdictBadgeClass(l1.status)}">${badgeText}</span>
        </div>
        <div class="stage-detail">
          top_p: ${topPText}${l1.serviceTier ? ` · tier: ${esc(l1.serviceTier)}` : ""}<br>
          ${audioLine}
          <div class="stage-actions">
            <button class="btn btn-xs" type="button" data-open-layer="l1" data-pin="${esc(pin)}">查看 L1 明细 →</button>
            ${renderStageRetryBtn("l1", pin, isRunRunning, l1.status === "error")}
          </div>
        </div>
        ${renderStageTokenFooter(diag?.metrics, diag?.flags)}
      </div>
    `;
  }

  function renderStageL2(l2, pin, diag, isRunRunning) {
    if (!l2) {
      return `<div class="stage-box"><div class="stage-title"><span>L2 行为指纹</span><span class="badge b-skip">等待中</span></div><div class="stage-detail">${
        isRunRunning
          ? "等待执行…"
          : `未完成<div class="stage-actions">${renderStageRetryBtn("l2", pin, isRunRunning, true)}</div>`
      }</div></div>`;
    }
    if (l2.status === "disabled") return `<div class="stage-box"><div class="stage-title"><span>L2 行为指纹</span><span class="badge b-skip">未勾选</span></div><div class="stage-detail">—</div></div>`;
    if (l2.status === "running") {
      return `<div class="stage-box"><div class="stage-title"><span>L2 行为指纹</span><span class="badge b-warn">重试中</span></div><div class="stage-detail">正在重新检测…</div></div>`;
    }
    if (l2.status === "skipped") {
      return `<div class="stage-box"><div class="stage-title"><span>L2 行为指纹</span><span class="badge b-skip">已跳过</span></div><div class="stage-detail">${esc(l2.reason || "已短接")}<div class="stage-actions">${renderStageRetryBtn("l2", pin, isRunRunning, true)}</div></div></div>`;
    }

    const badgeText =
      l2.status === "ok"
        ? "匹配"
        : l2.status === "mismatch"
        ? "不匹配"
        : l2.status === "inconclusive"
        ? "样本不足"
        : "失败";
    const topList = (l2.topCandidates || [])
      .slice(0, 3)
      .map((c, i) => {
        const p = typeof c.probability === "number" ? ` ${(c.probability * 100).toFixed(1)}%` : "";
        return `#${i + 1} <b>${esc(c.displayName || c.model)}</b>${p}`;
      })
      .join("<br>");

    const emphasizeRetry = l2.status === "error" || l2.status === "inconclusive";
    return `
      <div class="stage-box">
        <div class="stage-title">
          <span>L2 行为指纹 (${l2.validSamples ?? 0}/${l2.rounds ?? 0})</span>
          <span class="badge ${verdictBadgeClass(l2.status)}">${badgeText}</span>
        </div>
        <div class="stage-detail">
          ${topList || esc(l2.summary || l2.error || "无排名")}
          <div class="stage-actions">
            <button class="btn btn-xs" type="button" data-open-layer="l2" data-pin="${esc(pin)}">查看 L2 明细 →</button>
            ${renderStageRetryBtn("l2", pin, isRunRunning, emphasizeRetry)}
          </div>
        </div>
        ${renderStageTokenFooter(diag?.metrics, diag?.flags)}
      </div>
    `;
  }

  function renderStageL3(l3, pin, diag, isRunRunning) {
    if (!l3) {
      return `<div class="stage-box"><div class="stage-title"><span>L3 视觉盲测</span><span class="badge b-skip">等待中</span></div><div class="stage-detail">${
        isRunRunning
          ? "等待执行…"
          : `未完成<div class="stage-actions">${renderStageRetryBtn("l3", pin, isRunRunning, true)}</div>`
      }</div></div>`;
    }
    if (l3.status === "disabled") return `<div class="stage-box"><div class="stage-title"><span>L3 视觉盲测</span><span class="badge b-skip">未勾选</span></div><div class="stage-detail">—</div></div>`;
    if (l3.status === "running") {
      return `<div class="stage-box"><div class="stage-title"><span>L3 视觉盲测</span><span class="badge b-warn">重试中</span></div><div class="stage-detail">正在重新生成…</div></div>`;
    }
    if (l3.status === "skipped") {
      return `<div class="stage-box"><div class="stage-title"><span>L3 视觉盲测</span><span class="badge b-skip">已跳过</span></div><div class="stage-detail">${esc(l3.reason || "已短接")}<div class="stage-actions">${renderStageRetryBtn("l3", pin, isRunRunning, true)}</div></div></div>`;
    }
    if (l3.status === "error") {
      return `<div class="stage-box"><div class="stage-title"><span>L3 视觉盲测</span><span class="badge b-bad">失败</span></div><div class="stage-detail">${esc(l3.error || "生成失败")}<div class="stage-actions">${renderStageRetryBtn("l3", pin, isRunRunning, true)}</div></div></div>`;
    }
    const st = l3.stats || {};
    return `
      <div class="stage-box">
        <div class="stage-title">
          <span>L3 视觉盲测</span>
          <span class="badge ${verdictBadgeClass(l3.status)}">${st.hasSvg ? "已渲染" : "结构异常"}</span>
        </div>
        <div class="stage-detail">
          SVG 元素: <b>${st.svgElements || 0}</b> · 动画: <b>${st.hasAnimation ? "有" : "未检测到"}</b> · ${st.lineCount || 0} 行
          <div class="stage-actions">
            <button class="btn btn-xs" type="button" data-open-layer="gallery" data-pin="${esc(pin)}">查看动画对比 →</button>
            ${renderStageRetryBtn("l3", pin, isRunRunning, false)}
          </div>
        </div>
        ${renderStageTokenFooter(diag?.metrics, diag?.flags)}
      </div>
    `;
  }

  function buildDriftTooltip(driftHistory, perRound) {
    if (!driftHistory || driftHistory.length === 0) return "";
    const unit = perRound ? "单轮" : "合计";
    return [
      `同配置历史记录（最近 ${driftHistory.length} 次，${unit}）：`,
      ...driftHistory.map((h) => {
        const m = h.metrics;
        const cache = m.metricCached ? ` / 缓存 ${Math.round(m.cacheHitRate * 100)}%` : "";
        return `${formatShortTime(h.createdAt)} · 输入 ${m.metricInput.toLocaleString()}${cache} · 思考 ${m.metricReasoning.toLocaleString()} · 总计 ${m.metricTotal.toLocaleString()} · ${formatMs(m.elapsedMs)}`;
      }),
    ].join("\n");
  }

  function renderAnalysisPanel(run, enabledLayers, comparisons) {
    if (!enabledLayers.length) return "";
    const activeLayer =
      state.analysisLayer && enabledLayers.includes(state.analysisLayer)
        ? state.analysisLayer
        : enabledLayers[enabledLayers.length - 1];
    state.analysisLayer = activeLayer;

    const comp = comparisons[activeLayer];
    if (!comp || comp.rows.length === 0) return "";

    const layerLabel = activeLayer.toUpperCase();
    const isL2 = activeLayer === "l2";
    const base = comp.baseline;

    let basePill = `<span class="pill-subtle">无官方基准</span>`;
    if (base.kind === "current_official") {
      basePill = `<span class="badge b-official">基准: ${esc(base.provider)} (本次官方)</span>`;
    } else if (base.kind === "history_official") {
      basePill = `<span class="badge b-official" title="自动匹配历史上最近一次同模型/同层/同协议与 effort 的官方记录">基准: ${esc(base.provider)} (历史 ${esc(formatShortTime(base.createdAt))})</span>`;
    } else if (base.kind === "peer_median") {
      basePill = `<span class="pill-subtle" title="当前与历史均无同配置官方记录，以组内中位数作为横向参考">无官方基准 · 组内中位数参考</span>`;
    }

    const layerSwitchHtml =
      enabledLayers.length > 1
        ? `<div class="layer-switch">${enabledLayers
            .map(
              (l) =>
                `<button type="button" data-analysis-layer="${l}" class="${
                  l === activeLayer ? "active" : ""
                }">${l.toUpperCase()}</button>`
            )
            .join("")}</div>`
        : "";

    const histBtnHtml =
      comp.historyPeersAvailable > 0 || state.includeHistoryPeers
        ? `<button type="button" class="chip-toggle ${
            state.includeHistoryPeers ? "on" : ""
          }" data-toggle-history-peers="1" title="将历史上同模型/同层/同协议与 effort 测过的其他服务商最近一次结果合并进对比表">${
            state.includeHistoryPeers
              ? `已合并历史 (${comp.historyPeersAvailable})`
              : `合并历史服务商 (+${comp.historyPeersAvailable})`
          }</button>`
        : "";

    const rowsHtml = comp.rows
      .map((row) => {
        const m = row.metrics;
        const d = row.deltas || {};
        const rowCls = row.isBaseline
          ? "analysis-row-baseline"
          : row.source === "history_peer"
          ? "analysis-row-history"
          : "";

        const sourceBadge = row.isBaseline
          ? `<span class="badge b-official">${row.source === "history_baseline" ? "历史基准" : "官方基准"}</span>`
          : row.source === "history_peer"
          ? `<span class="badge b-skip">历史 ${esc(formatShortTime(row.createdAt))}</span>`
          : `<span class="badge ${row.official ? "b-official" : "b-third"}">${row.official ? "官方" : "第三方"}</span>`;

        const timeTag =
          row.source === "history_baseline"
            ? `<span class="analysis-sub">${esc(formatShortTime(row.createdAt))}</span>`
            : "";

        const driftTag =
          row.driftHistory && row.driftHistory.length > 0
            ? `<span class="drift-pill" title="${esc(buildDriftTooltip(row.driftHistory, isL2))}">历次 ${row.driftHistory.length}</span>`
            : "";

        const inputDeltaCls =
          row.flags.some((f) => f.code === "input_high")
            ? "delta-warn"
            : row.flags.some((f) => f.code === "input_low")
            ? "delta-info"
            : "delta-muted";
        const reasoningDeltaCls = row.flags.some((f) => f.code === "reasoning_low")
          ? "delta-warn"
          : "delta-muted";
        const outputDeltaCls = row.flags.some((f) => f.code === "output_low")
          ? "delta-warn"
          : "delta-muted";

        const cacheSub = m.hasUsage
          ? m.metricCached > 0
            ? `缓存 ${m.metricCached.toLocaleString()} (${Math.round(m.cacheHitRate * 100)}%)`
            : "缓存 0"
          : "—";

        const inputDeltaHtml =
          !row.isBaseline && d.inputDiff !== null
            ? `<div class="cell-sub ${inputDeltaCls}">${esc(formatDeltaText(d.inputDiff, d.inputPct))}</div>`
            : "";

        const reasoningDeltaHtml =
          !row.isBaseline && d.reasoningDiff !== null && (base.metrics?.metricReasoning || 0) >= 100
            ? `<div class="cell-sub ${reasoningDeltaCls}">${esc(formatDeltaText(d.reasoningDiff, d.reasoningPct))}</div>`
            : "";

        const outputDeltaHtml =
          !row.isBaseline && activeLayer === "l3" && d.visibleOutputDiff !== null
            ? `<div class="cell-sub ${outputDeltaCls}">${esc(formatDeltaText(d.visibleOutputDiff, d.visibleOutputPct))}</div>`
            : "";

        const totalSub =
          isL2 && m.hasUsage
            ? `<div class="cell-sub">合计 ${m.totalTokens.toLocaleString()} (${m.usageRounds}/${m.totalRounds}轮)</div>`
            : !row.isBaseline && d.totalRatio
            ? `<div class="cell-sub">${d.totalRatio.toFixed(2)}x</div>`
            : "";

        const diagHtml =
          row.flags.length > 0
            ? `<div class="diag-list">${renderFlagBadges(row.flags)}</div>`
            : row.isBaseline
            ? `<span class="analysis-sub">参考基准</span>`
            : base.kind !== "none" && m.hasUsage
            ? `<span class="badge b-ok">与基准一致</span>`
            : `<span class="analysis-sub">—</span>`;

        return `
          <tr class="${rowCls}">
            <td>
              <div class="analysis-provider">
                <span>${esc(row.provider)} / ${esc(row.label)}</span>
                ${sourceBadge}
                ${timeTag}
                ${driftTag}
              </div>
            </td>
            <td><span class="badge ${verdictBadgeClass(row.verdict)}">${esc(row.verdictLabel || row.verdict)}</span></td>
            <td class="num mono">${formatMs(m.elapsedMs)}</td>
            <td class="num">
              <div class="cell-main">${m.hasUsage ? m.metricInput.toLocaleString() : "—"}</div>
              <div class="cell-sub">${esc(cacheSub)}</div>
              ${inputDeltaHtml}
            </td>
            <td class="num">
              <div class="cell-main">${m.hasUsage ? m.metricReasoning.toLocaleString() : "—"}</div>
              ${reasoningDeltaHtml}
            </td>
            <td class="num">
              <div class="cell-main">${m.hasUsage ? m.metricVisibleOutput.toLocaleString() : "—"}</div>
              ${outputDeltaHtml}
            </td>
            <td class="num">
              <div class="cell-main">${m.hasUsage ? m.metricTotal.toLocaleString() : "—"}</div>
              ${totalSub}
            </td>
            <td>${diagHtml}</td>
          </tr>
        `;
      })
      .join("");

    return `
      <div class="analysis-box">
        <div class="analysis-head">
          <div class="analysis-title">
            <span>Token &amp; 耗时对比分析</span>
            <span class="pill-subtle">${layerLabel} · ${esc(comp.protocol)} · effort=${esc(comp.effort)}${isL2 ? " · 单轮均值" : ""}</span>
            ${basePill}
          </div>
          <div class="analysis-controls">
            ${layerSwitchHtml}
            ${histBtnHtml}
          </div>
        </div>
        <div class="analysis-table-wrap">
          <table class="analysis-table">
            <thead>
              <tr>
                <th>服务商</th>
                <th>判定</th>
                <th class="num">耗时</th>
                <th class="num">${isL2 ? "单轮输入 / 缓存" : "输入 / 缓存"}</th>
                <th class="num">${isL2 ? "单轮思考" : "思考"}</th>
                <th class="num">${isL2 ? "单轮输出" : "可见输出"}</th>
                <th class="num">${isL2 ? "单轮总计" : "总计"}</th>
                <th>Token 诊断</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function summarizeL1Cell(l1) {
    if (!l1) return '<span class="badge b-skip">等待</span>';
    if (l1.status === "disabled") return '<span class="analysis-sub">—</span>';
    if (l1.status === "running") return '<span class="badge b-warn">检测中</span>';
    const cls = verdictBadgeClass(l1.status);
    const label = l1.status === "ok" ? "正常" : l1.status === "degraded" ? "降智" : "失败";
    const details = [];
    if (typeof l1.topP === "number") details.push(`top_p=${l1.topP}`);
    if (l1.audioStatus === "ok") details.push("音频✓");
    else if (l1.audioStatus === "degraded") details.push("音频✕");
    else if (l1.audioStatus === "error") details.push("音频错");
    return `<span class="badge ${cls}">${label}</span>${
      details.length ? `<div class="cell-sub">${esc(details.join(" · "))}</div>` : ""
    }`;
  }

  function summarizeL2Cell(l2) {
    if (!l2) return '<span class="badge b-skip">等待</span>';
    if (l2.status === "disabled") return '<span class="analysis-sub">—</span>';
    if (l2.status === "running") return '<span class="badge b-warn">检测中</span>';
    if (l2.status === "skipped") return '<span class="badge b-skip">已短接</span>';
    const cls = verdictBadgeClass(l2.status);
    const label =
      l2.status === "ok"
        ? "匹配"
        : l2.status === "mismatch"
        ? "换模"
        : l2.status === "inconclusive"
        ? "样本不足"
        : "失败";
    const top = l2.topCandidates?.[0];
    const sub = top
      ? `${top.displayName || top.model}${
          typeof top.probability === "number" ? ` ${Math.round(top.probability * 100)}%` : ""
        }`
      : "";
    return `<span class="badge ${cls}">${label}</span>${
      sub ? `<div class="cell-sub">${esc(sub)}</div>` : ""
    }`;
  }

  function summarizeL3Cell(l3) {
    if (!l3) return '<span class="badge b-skip">等待</span>';
    if (l3.status === "disabled") return '<span class="analysis-sub">—</span>';
    if (l3.status === "running") return '<span class="badge b-warn">生成中</span>';
    if (l3.status === "skipped") return '<span class="badge b-skip">已短接</span>';
    if (l3.status === "error") return '<span class="badge b-bad">失败</span>';
    const st = l3.stats || {};
    const cls = verdictBadgeClass(l3.status);
    const label = st.hasSvg ? "正常" : "异常";
    const sub = st.hasSvg
      ? `${st.svgElements || 0} 元素 · ${st.hasAnimation ? "动画✓" : "无动画"}`
      : "无 SVG";
    return `<span class="badge ${cls}">${label}</span><div class="cell-sub">${esc(sub)}</div>`;
  }

  function isAbnormalItem(item) {
    if (item.status !== "done") return false;
    return item.verdict && item.verdict !== "ok";
  }

  function renderVerdictOverview(run, enabledLayers) {
    const items = run?.items || [];
    if (!items.length) return "";

    let okCount = 0;
    let degradedCount = 0;
    let otherBadCount = 0;
    for (const it of items) {
      if (it.status !== "done") continue;
      if (it.verdict === "ok") okCount++;
      else if (it.verdict === "degraded" || it.verdict === "mismatch") degradedCount++;
      else otherBadCount++;
    }
    const abnormalCount = degradedCount + otherBadCount;
    const visibleItems = state.onlyAbnormal ? items.filter(isAbnormalItem) : items;

    const showL1 = enabledLayers.includes("l1");
    const showL2 = enabledLayers.includes("l2");
    const showL3 = enabledLayers.includes("l3");

    const rowsHtml = visibleItems.length
      ? visibleItems
          .map((item) => {
            const verdictHtml =
              item.status === "done"
                ? `<span class="badge ${verdictBadgeClass(item.verdict)}">${esc(item.verdictLabel || item.verdict)}</span>`
                : item.status === "running"
                ? `<span class="badge b-warn">检测中</span>`
                : item.status === "cancelled"
                ? `<span class="badge b-skip">已取消</span>`
                : `<span class="badge b-skip">排队中</span>`;
            const rowCls =
              item.verdict === "degraded" || item.verdict === "mismatch"
                ? "overview-row-bad"
                : item.official
                ? "analysis-row-baseline"
                : "";
            return `
              <tr class="${rowCls}" data-jump-card-pin="${esc(item.pin)}">
                <td>
                  <div class="analysis-provider">
                    <strong>${esc(item.provider)} / ${esc(item.label)}</strong>
                    <span class="badge ${item.official ? "b-official" : "b-third"}">${item.official ? "官方" : "第三方"}</span>
                  </div>
                </td>
                <td>${verdictHtml}</td>
                ${showL1 ? `<td>${summarizeL1Cell(item.l1)}</td>` : ""}
                ${showL2 ? `<td>${summarizeL2Cell(item.l2)}</td>` : ""}
                ${showL3 ? `<td>${summarizeL3Cell(item.l3)}</td>` : ""}
                <td class="num">
                  <div class="cell-main mono">${formatMs(item.elapsedMs)}</div>
                  <div class="cell-sub mono">${item.usage?.totalTokens ? `${item.usage.totalTokens.toLocaleString()} tok` : "—"}</div>
                </td>
                <td>
                  <button class="btn btn-xs" type="button" data-open-audit-pin="${esc(item.pin)}" title="带入深度网关审计">深度审计 →</button>
                </td>
              </tr>
            `;
          })
          .join("")
      : `<tr><td colspan="${4 + enabledLayers.length}" class="audit-probe-detail" style="text-align:center;padding:12px;">当前全部账号检测正常，无降智或异常项。</td></tr>`;

    return `
      <div class="analysis-box verdict-overview-box">
        <div class="analysis-head">
          <div class="analysis-title">
            <span>降智结论总览</span>
            <span class="badge b-ok">正常 ${okCount}</span>
            ${degradedCount > 0 ? `<span class="badge b-bad">疑似降智/换模 ${degradedCount}</span>` : ""}
            ${otherBadCount > 0 ? `<span class="badge b-warn">异常/待确认 ${otherBadCount}</span>` : ""}
          </div>
          <div class="analysis-controls">
            ${
              abnormalCount > 0 || state.onlyAbnormal
                ? `<button type="button" class="chip-toggle ${
                    state.onlyAbnormal ? "on" : ""
                  }" data-toggle-only-abnormal="1">仅看降智/异常 (${abnormalCount})</button>`
                : ""
            }
          </div>
        </div>
        <div class="analysis-table-wrap">
          <table class="analysis-table audit-cmp-table">
            <thead>
              <tr>
                <th>服务商</th>
                <th>综合结论</th>
                ${showL1 ? `<th>L1 硬探针</th>` : ""}
                ${showL2 ? `<th>L2 行为指纹</th>` : ""}
                ${showL3 ? `<th>L3 视觉盲测</th>` : ""}
                <th class="num">耗时 / Token</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderRunReport(run) {
    if (!run || !run.items?.length) {
      el.reportContainer.innerHTML = `<div class="empty-state">选择左侧账号和检测层后，点击右上角「开始检测」按需发起探测。</div>`;
      el.tabBtnReport.textContent = "综合检测报告";
      return;
    }

    const doneCount = run.items.filter((i) => i.status === "done" || i.status === "cancelled").length;
    el.tabBtnReport.textContent = `综合检测报告 (${doneCount}/${run.items.length})`;
    el.runSummaryMeta.textContent =
      run.status === "running"
        ? `检测中 (${doneCount}/${run.items.length}) · 模型 ${run.config.model}`
        : `已完成 · 模型 ${run.config.model} · ${new Date(run.createdAt).toLocaleTimeString()}`;

    const enabledLayers = ["l1", "l2", "l3"].filter((l) => run.config?.layers?.[l]);
    const comparisons = {};
    const diagByPinLayer = new Map();
    if (window.TokenAnalysis) {
      for (const l of enabledLayers) {
        const comp = window.TokenAnalysis.buildLayerComparison(run, state.historyContext, l, {
          includeHistoryPeers: state.includeHistoryPeers,
        });
        comparisons[l] = comp;
        for (const r of comp.rows) {
          if (r.source === "current") {
            diagByPinLayer.set(`${r.pin}::${l}`, { metrics: r.metrics, flags: r.flags });
          }
        }
      }
    }

    const isRunRunning = run.status === "running";
    const failedSummary = collectFailedRetryTargets(run);
    const retryBannerHtml =
      !isRunRunning && failedSummary.layerCount > 0
        ? `
          <div class="report-retry-bar">
            <span class="report-retry-hint">本次检测存在 <b>${failedSummary.layerCount}</b> 个失败/未完成层（涉及 ${failedSummary.targets.length} 个账号），可原位补跑并保留其他层结果。</span>
            <button class="btn btn-xs btn-retry" type="button" data-retry-failed="1">↻ 重试全部失败层 (${failedSummary.layerCount})</button>
          </div>
        `
        : "";

    const overviewHtml = renderVerdictOverview(run, enabledLayers);
    const analysisHtml = renderAnalysisPanel(run, enabledLayers, comparisons);
    const visibleCards = state.onlyAbnormal ? run.items.filter(isAbnormalItem) : run.items;

    const html = `${retryBannerHtml}${overviewHtml}${analysisHtml}<div class="result-cards">${visibleCards
      .map((item) => {
        const statusBadge =
          item.status === "done"
            ? `<span class="badge ${verdictBadgeClass(item.verdict)}">${esc(item.verdictLabel)}</span>`
            : item.status === "running"
            ? `<span class="badge b-warn">检测中</span>`
            : item.status === "cancelled"
            ? `<span class="badge b-skip">已取消</span>`
            : `<span class="badge b-skip">排队中</span>`;

        return `
          <div class="res-card" data-card-pin="${esc(item.pin)}">
            <div class="res-head">
              <div class="res-id">
                ${statusBadge}
                <span>${esc(item.provider)} / ${esc(item.label)}</span>
                <span class="badge ${item.official ? "b-official" : "b-third"}">${item.official ? "官方" : "第三方"}</span>
                <span class="mono" style="color:var(--muted-fg)">${esc(run.config.model)}</span>
              </div>
              <div class="res-metrics">
                <span data-progress-pin="${esc(item.pin)}">${esc(item.progressText || "")}</span>
                <span>耗时 ${formatMs(item.elapsedMs)}</span>
                <span>Token: ${formatTokens(item.usage)}</span>
                <button class="btn btn-xs" type="button" data-open-audit-pin="${esc(item.pin)}" title="带入该账号与模型进入 20 项深度网关审计">深度审计 →</button>
              </div>
            </div>
            <div class="stage-grid">
              ${renderStageL1(item.l1, item.pin, diagByPinLayer.get(`${item.pin}::l1`), isRunRunning)}
              ${renderStageL2(item.l2, item.pin, diagByPinLayer.get(`${item.pin}::l2`), isRunRunning)}
              ${renderStageL3(item.l3, item.pin, diagByPinLayer.get(`${item.pin}::l3`), isRunRunning)}
            </div>
          </div>
        `;
      })
      .join("")}</div>`;

    el.reportContainer.innerHTML = html;
  }

  function formatUsageInline(u) {
    if (!u || !u.totalTokens) return "未返回";
    const cache = u.cachedTokens ? `（缓存 ${u.cachedTokens.toLocaleString()}）` : "";
    const reason = u.reasoningTokens ? ` · 思考 ${u.reasoningTokens.toLocaleString()}` : "";
    const visOut = Math.max(0, Number(u.outputTokens || 0) - Number(u.reasoningTokens || 0));
    return `输入 ${Number(u.inputTokens || 0).toLocaleString()}${cache}${reason} · 输出 ${visOut.toLocaleString()} · 合计 ${Number(u.totalTokens || 0).toLocaleString()}`;
  }

  function renderL1SubProbe(title, sub, status) {
    if (!sub) {
      return `
        <div class="probe-subcard">
          <div class="probe-subhead">
            <span>${esc(title)}</span>
            <span class="badge b-skip">未执行</span>
          </div>
          <div class="stage-detail">前置探针未通过或被取消，未发送此步请求。</div>
        </div>
      `;
    }
    const okBadge = status
      ? `<span class="badge ${verdictBadgeClass(status)}">${status === "ok" ? "通过" : status === "degraded" ? "降智/异常" : "失败"}</span>`
      : `<span class="badge ${sub.ok ? "b-ok" : "b-bad"}">${sub.ok ? "成功" : "失败"}</span>`;

    const topPDetail =
      typeof sub.topP === "number"
        ? `${sub.topP}${
            typeof sub.topPCreated === "number" &&
            typeof sub.topPCompleted === "number" &&
            sub.topPCreated !== sub.topPCompleted
              ? ` (created ${sub.topPCreated} → completed ${sub.topPCompleted})`
              : ""
          }`
        : "接口未返回";

    const replyBlock = sub.error
      ? `<pre class="reply-box is-error">${esc(sub.error)}</pre>`
      : `<pre class="reply-box">${esc(sub.reply || "(空回复)")}</pre>`;

    return `
      <div class="probe-subcard">
        <div class="probe-subhead">
          <span>${esc(title)}</span>
          ${okBadge}
        </div>
        <div class="kv-grid">
          <div class="kv-item">
            <span class="kv-label">HTTP 状态</span>
            <span class="kv-val mono">${sub.httpStatus || "—"}</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">top_p</span>
            <span class="kv-val mono">${esc(topPDetail)}</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">首字延迟 (TTFT)</span>
            <span class="kv-val mono">${formatMs(sub.firstByteMs)}</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">总耗时</span>
            <span class="kv-val mono">${formatMs(sub.elapsedMs)}</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">上游返回模型</span>
            <span class="kv-val mono">${esc(sub.responseModel || "—")}</span>
          </div>
          <div class="kv-item">
            <span class="kv-label">service_tier</span>
            <span class="kv-val mono">${esc(sub.serviceTier || "—")}</span>
          </div>
        </div>
        <div class="stage-detail">Token: <span class="mono">${esc(formatUsageInline(sub.usage))}</span></div>
        ${replyBlock}
      </div>
    `;
  }

  function renderL1Details(run) {
    const l1Items = (run?.items || []).filter((i) => i.l1 && i.l1.status !== "disabled");
    el.tabBtnL1.textContent = `L1 硬探针明细${l1Items.length ? ` (${l1Items.length})` : ""}`;
    el.tabBtnL1.classList.toggle("tab-empty", l1Items.length === 0);

    if (l1Items.length === 0) {
      el.l1Container.innerHTML = `<div class="empty-state">勾选 L1 并完成检测后，各账号的文本/音频双探针完整参数、首字延迟与回复原文会在此展示。</div>`;
      return;
    }

    el.l1Container.innerHTML = `<div class="detail-list">${l1Items
      .map((item) => {
        const l1 = item.l1;
        const badgeText = l1.status === "ok" ? "通过" : l1.status === "degraded" ? "疑似降智" : "失败";
        const reasonsHtml = (l1.reasons || [])
          .map((r) => `<span class="badge ${verdictBadgeClass(l1.status)}">${esc(r)}</span>`)
          .join("");
        const textStatus = l1.text?.ok ? (l1.topPStatus === "degraded" ? "degraded" : "ok") : "error";

        return `
          <div class="detail-card" data-detail-pin="${esc(item.pin)}">
            <div class="res-head">
              <div class="res-id">
                <span class="badge ${verdictBadgeClass(l1.status)}">${badgeText}</span>
                <span>${esc(item.provider)} / ${esc(item.label)}</span>
                <span class="badge ${item.official ? "b-official" : "b-third"}">${item.official ? "官方" : "第三方"}</span>
              </div>
              <div class="res-metrics">
                <span>协议 <b class="mono">${esc(l1.protocol || run.config?.protocol || "—")}</b></span>
                <span>耗时 ${formatMs(l1.elapsedMs)}</span>
                <span>Token: ${formatTokens(l1.usage)}</span>
              </div>
            </div>
            <div class="detail-meta-bar">
              <span>声明模型: <b class="mono">${esc(run.config?.model || "—")}</b></span>
              <span>上游返回模型: <b class="mono">${esc(l1.responseModel || "—")}</b></span>
              <span>top_p: <b class="mono">${typeof l1.topP === "number" ? l1.topP : esc(l1.topPStatus || "—")}</b></span>
              <span>temperature: <b class="mono">${typeof l1.temperature === "number" ? l1.temperature : "—"}</b></span>
              <span>service_tier: <b class="mono">${esc(l1.serviceTier || "—")}</b></span>
            </div>
            ${reasonsHtml ? `<div class="reason-list">${reasonsHtml}</div>` : ""}
            <div class="probe-split">
              ${renderL1SubProbe("① 文本采样探针 (top_p 检查)", l1.text, textStatus)}
              ${renderL1SubProbe("② 音频模态探针 (0.5s 双音 WAV)", l1.audio, l1.audioStatus === "skipped" ? null : l1.audioStatus)}
            </div>
          </div>
        `;
      })
      .join("")}</div>`;
  }

  function renderL2Details(run) {
    const l2Items = (run?.items || []).filter(
      (i) => i.l2 && i.l2.status !== "disabled" && i.l2.status !== "skipped"
    );
    el.tabBtnL2.textContent = `L2 指纹明细${l2Items.length ? ` (${l2Items.length})` : ""}`;
    el.tabBtnL2.classList.toggle("tab-empty", l2Items.length === 0);

    if (l2Items.length === 0) {
      const skippedCount = (run?.items || []).filter((i) => i.l2?.status === "skipped").length;
      el.l2Container.innerHTML = `<div class="empty-state">${
        skippedCount > 0
          ? `本次检测中 ${skippedCount} 个账号在 L1 阶段触发短接策略，已跳过 L2 行为指纹采样。`
          : "勾选 L2 并完成检测后，各账号的 Top-5 候选概率分布、模型家族判定与逐轮采样明细会在此展示。"
      }</div>`;
      return;
    }

    el.l2Container.innerHTML = `<div class="detail-list">${l2Items
      .map((item) => {
        const l2 = item.l2;
        const badgeText =
          l2.status === "ok"
            ? "匹配"
            : l2.status === "mismatch"
            ? "疑似换模"
            : l2.status === "inconclusive"
            ? "样本不足"
            : "失败";

        const candidates = l2.topCandidates || [];
        const maxProb = Math.max(
          0.01,
          ...candidates.map((c) => (typeof c.probability === "number" ? c.probability : 0))
        );
        const candHtml =
          candidates.length > 0
            ? `<div class="cand-list">${candidates
                .map((c, idx) => {
                  const hasProb = typeof c.probability === "number";
                  const pct = hasProb ? (c.probability * 100).toFixed(1) : null;
                  const barWidth = hasProb
                    ? Math.max(3, Math.round((c.probability / maxProb) * 100))
                    : Math.max(10, 100 - idx * 18);
                  return `
                    <div class="cand-row ${idx === 0 ? "is-top1" : ""}">
                      <div class="cand-top">
                        <div class="cand-name">
                          <span class="mono">#${idx + 1}</span>
                          <span>${esc(c.displayName || c.model)}</span>
                          ${c.family ? `<span class="pill-subtle">${esc(c.family)}</span>` : ""}
                        </div>
                        <div class="mono" style="color:var(--muted-fg)">
                          ${pct !== null ? `<b style="color:var(--fg)">${pct}%</b> · ` : ""}score ${esc(c.score ?? "—")}
                        </div>
                      </div>
                      <div class="cand-bar-track"><div class="cand-bar-fill" style="width:${barWidth}%"></div></div>
                    </div>
                  `;
                })
                .join("")}</div>`
            : `<div class="stage-detail">${esc(l2.error || l2.summary || "无候选排名数据")}</div>`;

        const samples = l2.samples || [];
        const samplesHtml =
          samples.length > 0
            ? `<div class="sample-table-wrap"><table class="sample-table">
                <thead>
                  <tr>
                    <th>轮次</th>
                    <th>状态</th>
                    <th class="num">有效数字</th>
                    <th class="num">TTFT</th>
                    <th class="num">耗时</th>
                    <th class="num">输入 / 缓存</th>
                    <th class="num">思考 / 输出</th>
                    <th>返回模型 / 备注</th>
                  </tr>
                </thead>
                <tbody>
                  ${samples
                    .map((s, idx) => {
                      const stCls = s.valid ? "b-ok" : s.state === "cancelled" ? "b-skip" : "b-bad";
                      const u = s.usage;
                      const inTxt = u?.totalTokens
                        ? `${Number(u.inputTokens || 0).toLocaleString()}${u.cachedTokens ? ` / ${Number(u.cachedTokens).toLocaleString()}` : ""}`
                        : "—";
                      const outTxt = u?.totalTokens
                        ? `${Number(u.reasoningTokens || 0).toLocaleString()} / ${Math.max(
                            0,
                            Number(u.outputTokens || 0) - Number(u.reasoningTokens || 0)
                          ).toLocaleString()}`
                        : "—";
                      const note = s.error ? `⚠ ${s.error}` : s.responseModel || "—";
                      return `
                        <tr>
                          <td class="mono">#${idx + 1}</td>
                          <td><span class="badge ${stCls}">${esc(s.state || (s.valid ? "ok" : "failed"))}</span></td>
                          <td class="num mono">${s.count ?? 0} / ${s.expected_count ?? "—"}</td>
                          <td class="num mono">${formatMs(s.firstByteMs)}</td>
                          <td class="num mono">${formatMs(s.elapsedMs)}</td>
                          <td class="num mono">${esc(inTxt)}</td>
                          <td class="num mono">${esc(outTxt)}</td>
                          <td class="mono" style="max-width:220px;overflow:hidden;text-overflow:ellipsis" title="${esc(note)}">${esc(note)}</td>
                        </tr>
                      `;
                    })
                    .join("")}
                </tbody>
              </table></div>`
            : `<div class="stage-detail">无逐轮采样记录</div>`;

        return `
          <div class="detail-card" data-detail-pin="${esc(item.pin)}">
            <div class="res-head">
              <div class="res-id">
                <span class="badge ${verdictBadgeClass(l2.status)}">${badgeText}</span>
                <span>${esc(item.provider)} / ${esc(item.label)}</span>
                <span class="badge ${item.official ? "b-official" : "b-third"}">${item.official ? "官方" : "第三方"}</span>
              </div>
              <div class="res-metrics">
                <span>有效样本 <b>${l2.validSamples ?? 0}/${l2.rounds ?? 0}</b></span>
                <span>耗时 ${formatMs(l2.elapsedMs)}</span>
                <span>Token: ${formatTokens(l2.usage)}</span>
              </div>
            </div>
            <div class="detail-meta-bar">
              <span>判定结论: <b>${esc(l2.summary || "—")}</b></span>
              <span>模型家族: <b class="mono">${esc(l2.familyPrediction || "—")}</b></span>
              <span>决策状态: <b class="mono">${esc(l2.decision || "—")}${l2.probabilityStatus ? ` (${l2.probabilityStatus})` : ""}</b></span>
              <span>参考库版本: <b class="mono">${esc(l2.bankBuiltAt ? formatShortTime(l2.bankBuiltAt) : "—")}</b></span>
            </div>
            <div class="l2-grid">
              <div class="probe-subcard">
                <div class="probe-subhead"><span>Top-5 行为指纹候选分布</span></div>
                ${candHtml}
              </div>
              <div class="probe-subcard">
                <div class="probe-subhead"><span>逐轮采样明细 (${samples.length} 轮)</span></div>
                ${samplesHtml}
              </div>
            </div>
          </div>
        `;
      })
      .join("")}</div>`;
  }

  function renderGallery(run) {
    const itemsWithHtml = (run?.items || []).filter((i) => i.l3?.html);
    el.tabBtnGallery.textContent = `L3 视觉动画对比${itemsWithHtml.length ? ` (${itemsWithHtml.length})` : ""}`;
    el.tabBtnGallery.classList.toggle("tab-empty", itemsWithHtml.length === 0);

    if (itemsWithHtml.length === 0) {
      el.galleryContainer.innerHTML = `<div class="empty-state">勾选 L3 并完成检测后，各账号生成的 HTML/SVG 动画会在此隔离沙箱中并排播放。</div>`;
      return;
    }

    el.galleryContainer.innerHTML = `<div class="gallery">${itemsWithHtml
      .map((item, idx) => {
        const st = item.l3.stats || {};
        return `
          <div class="art-card" data-detail-pin="${esc(item.pin)}">
            <div class="art-head">
              <span>${esc(item.provider)} / ${esc(item.label)} · <span class="mono">${esc(run.config.model)}</span></span>
              <span class="badge ${verdictBadgeClass(item.verdict)}">${esc(item.verdictLabel || "已生成")}</span>
            </div>
            <iframe class="art-frame" sandbox="allow-scripts" data-art-idx="${idx}"></iframe>
            <div class="art-foot">
              <span>SVG 元素 ${st.svgElements || 0} · ${st.hasAnimation ? "含动画" : "无动画"} · ${st.lineCount || 0} 行 · ${formatMs(item.l3.elapsedMs)}</span>
              <div class="head-right">
                <button class="btn btn-xs" type="button" data-preview-idx="${idx}">放大 / 源码</button>
                <button class="btn btn-xs" type="button" data-download-idx="${idx}">导出 HTML</button>
              </div>
            </div>
          </div>
        `;
      })
      .join("")}</div>`;

    // Assign srcdoc safely via DOM property to avoid HTML escaping issues
    const iframes = el.galleryContainer.querySelectorAll("iframe[data-art-idx]");
    iframes.forEach((frame) => {
      const idx = Number(frame.dataset.artIdx);
      frame.srcdoc = itemsWithHtml[idx]?.l3?.html || "";
    });

    el.galleryContainer.querySelectorAll("[data-preview-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = itemsWithHtml[Number(btn.dataset.previewIdx)];
        if (item) openPreviewModal(item, run.config.model);
      });
    });

    el.galleryContainer.querySelectorAll("[data-download-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = itemsWithHtml[Number(btn.dataset.downloadIdx)];
        if (item) downloadHtml(item.l3.html, makeFilename(item, run.config.model));
      });
    });
  }

  function renderAllResults(run) {
    renderRunReport(run);
    renderL1Details(run);
    renderL2Details(run);
    renderGallery(run);
  }

  function historyOptions(select, title, options, key) {
    const selected = state.historyFilter[key];
    select.replaceChildren(new Option(title, ""));
    for (const { value, label } of options || []) {
      select.add(new Option(label, value));
    }
    if (selected && !options?.some(o => o.value === selected)) {
      select.add(new Option(selected, selected));
    }
    select.value = selected;
  }

  function renderLayerHistory(view, rows) {
    const headings = {
      l1: ["文本", "音频", "top_p", "文本首字节"],
      l2: ["首选模型", "模型家族", "首选得分"],
      l3: ["SVG", "动画"],
    };
    const labels = {
      ok: "通过", degraded: "疑似降智", error: "失败", mismatch: "疑似换模",
      inconclusive: "样本不足", warn: "需复核", missing: "缺失", na: "不适用", skipped: "跳过",
    };
    const flag = value => value == null ? "—" : value ? "有" : "无";
    const headers = ["时间", "服务商", "账号", "模型", ...headings[view], "耗时", "判定"];
    const body = rows.map(row => {
      const m = row.metrics;
      const fields = view === "l1"
        ? [labels[m.textStatus], labels[m.audioStatus], labels[m.topPStatus], formatMs(m.firstByteMs)]
        : view === "l2" ? [m.prediction, m.family, m.score]
        : [flag(m.hasSvg), flag(m.hasAnimation)];
      const values = [new Date(row.createdAt).toLocaleString(), row.provider, row.label,
        row.model, ...fields, formatMs(row.elapsedMs)];
      const verdict = view === "l2" && row.status === "ok" ? "匹配" : labels[row.status];
      return `<tr class="hist-row" data-run-id="${esc(row.id)}" data-view="${view}" data-pin="${esc(row.pin)}">
        ${values.map(value => `<td class="col-nowrap">${esc(value ?? "—")}</td>`).join("")}
        <td><button type="button" class="btn btn-xs ${verdictBadgeClass(row.status)}"
          title="查看检测详情">${esc(verdict || row.status)} ›</button></td></tr>`;
    }).join("");
    el.historyContainer.innerHTML = `<div class="hist-table-wrap"><table class="hist-table">
      <thead><tr>${headers.map(h => `<th class="col-nowrap">${h}</th>`).join("")}</tr></thead>
      <tbody>${body}</tbody></table></div>`;
  }

  function renderHistoryPagination() {
    const hp = state.historyPage;
    if (!hp || hp.total === 0) {
      el.historyPagination.classList.add("hidden");
      el.historyPagination.innerHTML = "";
      return;
    }
    el.historyPagination.classList.remove("hidden");

    const { page, totalPages, total, totalAll, pageSize } = hp;
    const startIdx = (page - 1) * pageSize + 1;
    const endIdx = Math.min(total, page * pageSize);
    const infoText =
      totalAll > total
        ? `筛选结果 ${startIdx}–${endIdx} / ${total} 条（总计 ${totalAll} 条）`
        : `第 ${startIdx}–${endIdx} 条，共 ${total} 条记录 · 第 ${page} / ${totalPages} 页`;

    // Build compact page number list
    const pages = [];
    const addPage = (p) => {
      if (p >= 1 && p <= totalPages && !pages.includes(p)) pages.push(p);
    };
    addPage(1);
    for (let p = page - 1; p <= page + 1; p++) addPage(p);
    addPage(totalPages);
    pages.sort((a, b) => a - b);

    const btnParts = [
      `<button class="btn btn-xs" type="button" data-hist-page="${page - 1}" ${page <= 1 ? "disabled" : ""}>上一页</button>`,
    ];
    let lastP = 0;
    for (const p of pages) {
      if (lastP && p - lastP > 1) {
        btnParts.push(`<span class="panel-meta" style="padding:0 3px">…</span>`);
      }
      btnParts.push(
        `<button class="btn btn-xs page-btn ${p === page ? "active" : ""}" type="button" data-hist-page="${p}">${p}</button>`
      );
      lastP = p;
    }
    btnParts.push(
      `<button class="btn btn-xs" type="button" data-hist-page="${page + 1}" ${page >= totalPages ? "disabled" : ""}>下一页</button>`
    );

    el.historyPagination.innerHTML = `
      <span>${esc(infoText)}</span>
      <div class="page-controls">${btnParts.join("")}</div>
    `;
  }

  function renderHistory() {
    const hp = state.historyPage;
    const itemsList = hp?.items || [];
    const totalAll = hp.batchCount ?? hp.totalAll ?? itemsList.length;
    const filter = state.historyFilter;
    for (const button of el.historyViews.querySelectorAll("[data-view]")) {
      const active = button.dataset.view === (hp.view || "");
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    el.histLayerFilter.hidden = !!hp.view;
    historyOptions(el.histProviderFilter, "全部服务商", hp.providers, "provider");
    historyOptions(el.histAccountFilter, "全部账号", hp.accounts, "pin");
    historyOptions(el.histModelFilter, "全部模型", hp.models.map(value => ({ value, label: value })), "model");

    el.tabBtnHistory.textContent = `历史记录${totalAll ? ` (${totalAll})` : ""}`;
    el.clearHistoryBtn.classList.toggle("hidden", state.activeTab !== "history" || !!hp.view || totalAll === 0);

    if (itemsList.length === 0) {
      const hasFilter = Boolean(
        filter.query || filter.model || filter.provider || filter.pin || (!hp.view && filter.layer)
      );
      el.historyContainer.innerHTML = `<div class="empty-state">${
        hasFilter ? "当前筛选条件下没有匹配的历史记录。" : "暂无历史检测记录。"
      }</div>`;
      renderHistoryPagination();
      return;
    }

    if (hp.view) {
      renderLayerHistory(hp.view, itemsList);
      renderHistoryPagination();
      return;
    }

    const rows = itemsList
      .map((run) => {
        const items = run.items || [];
        const layers = [
          run.config?.layers?.l1 ? "L1" : "",
          run.config?.layers?.l2 ? "L2" : "",
          run.config?.layers?.l3 ? "L3" : "",
        ]
          .filter(Boolean)
          .join("+");
        const okN = items.filter((i) => i.verdict === "ok").length;
        const badN = items.filter((i) => i.verdict === "degraded" || i.verdict === "mismatch").length;
        const errN = items.filter((i) => i.verdict === "error" || i.verdict === "warn").length;
        const tokSummary = window.TokenAnalysis
          ? window.TokenAnalysis.summarizeRunHistoryTokens(run)
          : {
              display: items.reduce((acc, i) => acc + (i.usage?.totalTokens || 0), 0).toLocaleString(),
              perAccount: [],
            };
        const tokTip = tokSummary.perAccount
          .map((a) => {
            const cache = a.cachedTokens ? `，缓存 ${a.cachedTokens.toLocaleString()}` : "";
            const reason = a.reasoningTokens ? `，思考 ${a.reasoningTokens.toLocaleString()}` : "";
            return `${a.provider}/${a.label}: ${a.totalTokens.toLocaleString()} (输入 ${a.inputTokens.toLocaleString()}${cache}${reason})`;
          })
          .join("\n");

        const providerCounts = new Map();
        for (const it of items) {
          providerCounts.set(it.provider, (providerCounts.get(it.provider) || 0) + 1);
        }
        const MAX_PROVIDERS = 5;
        const shownItems = items.slice(0, MAX_PROVIDERS);
        const overflow = items.length - shownItems.length;
        const providerTags = shownItems
          .map((it) => {
            const multiSame = (providerCounts.get(it.provider) || 0) > 1;
            const text = multiSame ? `${it.provider}/${it.label}` : it.provider;
            const dotCls =
              it.verdict === "ok"
                ? "dot-ok"
                : it.verdict === "degraded" || it.verdict === "error"
                ? "dot-bad"
                : it.verdict === "mismatch" || it.verdict === "warn"
                ? "dot-warn"
                : "dot-skip";
            const tokPart = it.usage?.totalTokens
              ? ` · Token ${it.usage.totalTokens.toLocaleString()}${
                  it.usage.cachedTokens ? ` (缓存 ${it.usage.cachedTokens.toLocaleString()})` : ""
                }`
              : "";
            const tip = `${it.provider} / ${it.label} · ${it.verdictLabel || it.status}${tokPart}`;
            return `<span class="hist-provider-tag" title="${esc(tip)}"><span class="dot ${dotCls}"></span>${esc(text)}</span>`;
          })
          .join("");
        const overflowTag =
          overflow > 0
            ? `<span class="hist-provider-tag hist-more" title="${esc(
                items
                  .slice(MAX_PROVIDERS)
                  .map((it) => `${it.provider}/${it.label}`)
                  .join(", ")
              )}">+${overflow}</span>`
            : "";

        return `
          <tr class="hist-row" data-run-id="${esc(run.id)}">
            <td class="mono col-nowrap">${esc(new Date(run.createdAt).toLocaleString())}</td>
            <td class="col-providers"><div class="hist-providers">${providerTags}${overflowTag}</div></td>
            <td class="mono col-nowrap">${esc(run.config?.model || "")}</td>
            <td class="col-nowrap">${esc(layers)}</td>
            <td class="col-nowrap">
              ${okN ? `<span class="badge b-ok">正常 ${okN}</span> ` : ""}
              ${badN ? `<span class="badge b-bad">异常 ${badN}</span> ` : ""}
              ${errN ? `<span class="badge b-warn">失败/待定 ${errN}</span>` : ""}
              ${!okN && !badN && !errN ? `<span class="badge b-skip">${esc(run.status)}</span>` : ""}
            </td>
            <td class="mono col-nowrap col-right" title="${esc(tokTip)}">${esc(tokSummary.display)}</td>
            <td class="col-nowrap col-right">
              <button class="btn btn-xs btn-ghost-danger" type="button" data-delete-run="${esc(run.id)}" title="删除这条历史记录">删除</button>
            </td>
          </tr>
        `;
      })
      .join("");

    el.historyContainer.innerHTML = `
      <div class="hist-table-wrap">
        <table class="hist-table">
          <thead>
            <tr>
              <th class="col-nowrap">时间</th>
              <th>服务商</th>
              <th class="col-nowrap">模型</th>
              <th class="col-nowrap">检测层</th>
              <th class="col-nowrap">结果概览</th>
              <th class="col-nowrap col-right">单账号 Token</th>
              <th class="col-nowrap col-right">操作</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
    renderHistoryPagination();
  }

  let historyRequest = 0;
  async function loadHistoryPage(page = state.historyPage.page) {
    const params = new URLSearchParams();
    params.set("page", String(Math.max(1, page)));
    params.set("pageSize", String(state.historyPage.pageSize || 20));
    if (state.historyFilter.query) params.set("q", state.historyFilter.query);
    const request = ++historyRequest;
    for (const key of ["model", "view", "provider", "pin", "layer"]) {
      if (key === "layer" && state.historyFilter.view) continue;
      if (state.historyFilter[key]) params.set(key, state.historyFilter[key]);
    }
    const res = await api(`/history?${params.toString()}`);
    if (request !== historyRequest) return;
    state.historyPage = res;
    renderHistory();
  }

  async function loadHistoryContextForModel(model) {
    if (!model) {
      state.historyContext = [];
      return;
    }
    try {
      const res = await api(`/history/context?model=${encodeURIComponent(model)}`);
      state.historyContext = res.items || [];
    } catch {
      state.historyContext = [];
    }
  }

  function makeFilename(item, model) {
    const safe = (s) => String(s || "").replace(/[^a-zA-Z0-9._-]+/g, "_");
    return `${safe(item.provider)}_${safe(item.label)}_${safe(model)}.html`;
  }

  function downloadHtml(html, filename) {
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function openPreviewModal(item, model) {
    state.modalHtml = item.l3?.html || "";
    state.modalFilename = makeFilename(item, model);
    el.modalTitle.textContent = `${item.provider} / ${item.label} · ${model}`;
    el.modalIframe.srcdoc = state.modalHtml;
    el.modalCode.textContent = state.modalHtml;
    el.modalIframe.classList.remove("hidden");
    el.modalCode.classList.add("hidden");
    el.modalToggleCodeBtn.textContent = "查看源码";
    el.previewModal.classList.remove("hidden");
  }

  function closePreviewModal() {
    el.previewModal.classList.add("hidden");
    el.modalIframe.srcdoc = "";
  }

  function syncRunButtons() {
    const running = state.currentRun?.status === "running";
    el.cancelBtn.classList.toggle("hidden", !running);
    updateSelectionCounts();
  }

  function connectRunEvents(runId) {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    const es = new EventSource(`./api/probe/${encodeURIComponent(runId)}/events`);
    state.eventSource = es;

    es.addEventListener("snapshot", (ev) => {
      state.currentRun = JSON.parse(ev.data);
      renderAllResults(state.currentRun);
      syncRunButtons();
    });

    es.addEventListener("item_progress", (ev) => {
      const p = JSON.parse(ev.data);
      if (!state.currentRun) return;
      const item = state.currentRun.items.find((i) => i.pin === p.pin);
      if (item) item.progressText = p.message;
      const node = el.reportContainer.querySelector(`[data-progress-pin="${CSS.escape(p.pin)}"]`);
      if (node) node.textContent = p.message;
    });

    es.addEventListener("item_update", (ev) => {
      const updated = JSON.parse(ev.data);
      if (!state.currentRun) return;
      const idx = state.currentRun.items.findIndex((i) => i.pin === updated.pin);
      if (idx >= 0) state.currentRun.items[idx] = updated;
      renderRunReport(state.currentRun);
      if (updated.l1 && updated.l1.status !== "disabled") renderL1Details(state.currentRun);
      if (updated.l2 && updated.l2.status !== "disabled") renderL2Details(state.currentRun);
      if (updated.l3?.html) renderGallery(state.currentRun);
    });

    es.addEventListener("run_done", async (ev) => {
      state.currentRun = JSON.parse(ev.data);
      es.close();
      state.eventSource = null;
      syncRunButtons();
      try {
        await Promise.all([
          loadHistoryPage(1),
          loadHistoryContextForModel(state.currentRun?.config?.model),
          api("/bank/status").then((bankRes) => renderBankStatus(bankRes.bank)),
        ]);
      } catch {}
      renderAllResults(state.currentRun);
    });

    es.onerror = () => {
      if (state.currentRun?.status !== "running") {
        es.close();
        state.eventSource = null;
      }
    };
  }

  async function startProbe() {
    showError("");
    const selectedAccounts = state.accounts.filter((a) => state.selectedPins.has(a.pin));
    if (selectedAccounts.length === 0) {
      showError("请先在左侧选择至少一个服务商账号。");
      return;
    }
    const layers = {
      l1: el.chkL1.checked,
      l2: el.chkL2.checked,
      l3: el.chkL3.checked,
    };
    if (!layers.l1 && !layers.l2 && !layers.l3) {
      showError("请至少勾选一个检测层（L1 / L2 / L3）。");
      return;
    }

    try {
      const payload = {
        accounts: selectedAccounts,
        model: el.modelInput.value.trim(),
        protocol: el.protocolSelect.value,
        l12Effort: el.l12EffortSelect.value,
        l3Effort: el.l3EffortSelect.value,
        l2Rounds: Number(el.l2RoundsSelect.value),
        shortCircuitOnL1Fail: el.shortCircuitChk.checked,
        concurrency: Number(el.concurrencySelect.value),
        l3Prompt: el.l3PromptInput.value.trim() || state.defaultL3Prompt,
        layers,
      };
      const res = await api("/probe", { method: "POST", body: JSON.stringify(payload) });
      state.currentRun = res.run;
      await loadHistoryContextForModel(payload.model);
      switchTab("report");
      renderAllResults(state.currentRun);
      syncRunButtons();
      connectRunEvents(res.runId);
    } catch (err) {
      showError(err.message);
    }
  }

  async function retryProbeTargets(targets) {
    showError("");
    if (!state.currentRun?.id) return;
    if (state.currentRun.status === "running") {
      showError("当前检测任务仍在运行中，请等待完成或先停止后再重试。");
      return;
    }
    if (!Array.isArray(targets) || targets.length === 0) return;

    try {
      const res = await api(`/probe/${encodeURIComponent(state.currentRun.id)}/retry`, {
        method: "POST",
        body: JSON.stringify({
          targets,
          concurrency: Number(el.concurrencySelect.value) || undefined,
        }),
      });
      state.currentRun = res.run;
      renderAllResults(state.currentRun);
      syncRunButtons();
      connectRunEvents(res.runId);
    } catch (err) {
      showError(`发起重试失败: ${err.message}`);
    }
  }

  // Event bindings
  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
  });

  [el.chkL1, el.chkL2, el.chkL3].forEach((c) => c.addEventListener("change", syncLayersUi));
  el.l2RoundsSelect.addEventListener("change", syncLayersUi);

  el.accountList.addEventListener("change", (ev) => {
    const box = ev.target.closest("input[data-pin]");
    if (!box) return;
    const pin = box.dataset.pin;
    if (box.checked) state.selectedPins.add(pin);
    else state.selectedPins.delete(pin);
    box.closest(".acct-row")?.classList.toggle("selected", box.checked);
    updateSelectionCounts();
  });

  el.selectAllBtn.addEventListener("click", () => {
    for (const a of getVisibleAccounts()) state.selectedPins.add(a.pin);
    renderAccounts();
  });

  el.clearSelBtn.addEventListener("click", () => {
    state.selectedPins.clear();
    renderAccounts();
  });

  el.filterOnBtn.addEventListener("click", () => {
    state.filterOn = !state.filterOn;
    el.filterOnBtn.classList.toggle("on", state.filterOn);
    renderAccounts();
  });

  el.filterGptBtn.addEventListener("click", () => {
    state.filterGpt = !state.filterGpt;
    el.filterGptBtn.classList.toggle("on", state.filterGpt);
    renderAccounts();
  });

  el.searchInput.addEventListener("input", () => {
    state.search = el.searchInput.value;
    renderAccounts();
  });

  el.modelInput.addEventListener("input", renderAccounts);

  el.refreshAcctBtn.addEventListener("click", async () => {
    showError("");
    el.refreshAcctBtn.disabled = true;
    try {
      const res = await api("/accounts");
      state.accounts = res.accounts || [];
      renderAccounts();
      window.RelayAuditUI?.syncAccounts?.(state.accounts);
    } catch (err) {
      showError(`刷新账号失败: ${err.message}`);
    } finally {
      el.refreshAcctBtn.disabled = false;
    }
  });

  el.togglePromptBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const isNowHidden = el.promptEditor.classList.toggle("hidden");
    el.togglePromptBtn.textContent = isNowHidden ? "自定义提示词 ▾" : "收起提示词 ▴";
    if (!isNowHidden) {
      if (!el.l3PromptInput.value.trim()) {
        el.l3PromptInput.value = state.defaultL3Prompt;
      }
      requestAnimationFrame(autoResizePrompt);
    }
  });

  el.l3PromptInput.addEventListener("input", autoResizePrompt);

  el.savePromptBtn.addEventListener("click", async () => {
    try {
      const res = await api("/settings", {
        method: "POST",
        body: JSON.stringify({ l3Prompt: el.l3PromptInput.value }),
      });
      el.l3PromptInput.value = res.settings.l3Prompt;
      el.promptStatus.textContent = "已保存到本地配置 ✓";
    } catch (err) {
      el.promptStatus.textContent = `保存失败: ${err.message}`;
    }
  });

  el.resetPromptBtn.addEventListener("click", async () => {
    el.l3PromptInput.value = state.defaultL3Prompt;
    autoResizePrompt();
    try {
      await api("/settings", {
        method: "POST",
        body: JSON.stringify({ l3Prompt: state.defaultL3Prompt }),
      });
      el.promptStatus.textContent = "已恢复默认青蛙骑车提示词 ✓";
    } catch {}
  });

  el.refreshBankBtn.addEventListener("click", async () => {
    showError("");
    el.refreshBankBtn.disabled = true;
    el.refreshBankBtn.textContent = "下载中…";
    try {
      const res = await api("/bank/refresh", { method: "POST", body: "{}" });
      renderBankStatus(res.bank);
    } catch (err) {
      showError(`更新 Dubias 参考库失败: ${err.message}`);
    } finally {
      el.refreshBankBtn.disabled = false;
      el.refreshBankBtn.textContent = "更新参考库";
    }
  });

  el.runBtn.addEventListener("click", startProbe);

  el.cancelBtn.addEventListener("click", async () => {
    if (!state.currentRun?.id) return;
    await api(`/probe/${encodeURIComponent(state.currentRun.id)}/cancel`, { method: "POST" }).catch(() => {});
  });

  el.modeBtnQuick?.addEventListener("click", () => switchMode("quick"));
  el.modeBtnAudit?.addEventListener("click", () => switchMode("audit"));

  document.querySelectorAll(".tab[data-tab]").forEach((t) => {
    t.addEventListener("click", () => switchTab(t.dataset.tab));
  });

  el.reportContainer.addEventListener("click", (ev) => {
    const retryFailedBtn = ev.target.closest("[data-retry-failed]");
    if (retryFailedBtn && !retryFailedBtn.disabled) {
      const { targets } = collectFailedRetryTargets(state.currentRun);
      if (targets.length > 0) retryProbeTargets(targets);
      return;
    }
    const retryLayerBtn = ev.target.closest("[data-retry-layer]");
    if (retryLayerBtn && !retryLayerBtn.disabled) {
      const pin = retryLayerBtn.dataset.pin;
      const layer = retryLayerBtn.dataset.retryLayer;
      if (pin && layer) retryProbeTargets([{ pin, layers: [layer] }]);
      return;
    }
    const auditBtn = ev.target.closest("[data-open-audit-pin]");
    if (auditBtn) {
      const pin = auditBtn.dataset.openAuditPin;
      const model = state.currentRun?.config?.model || el.modelInput.value.trim();
      window.RelayAuditUI?.prefillFromQuickProbe?.({ pin, model });
      switchMode("audit");
      return;
    }
    const layerJump = ev.target.closest("[data-open-layer]");
    if (layerJump) {
      focusPinInTab(layerJump.dataset.openLayer, layerJump.dataset.pin || "");
      return;
    }
    const layerBtn = ev.target.closest("[data-analysis-layer]");
    if (layerBtn) {
      state.analysisLayer = layerBtn.dataset.analysisLayer;
      if (state.currentRun) renderRunReport(state.currentRun);
      return;
    }
    const histToggle = ev.target.closest("[data-toggle-history-peers]");
    if (histToggle) {
      state.includeHistoryPeers = !state.includeHistoryPeers;
      if (state.currentRun) renderRunReport(state.currentRun);
      return;
    }
    const abnormalToggle = ev.target.closest("[data-toggle-only-abnormal]");
    if (abnormalToggle) {
      state.onlyAbnormal = !state.onlyAbnormal;
      if (state.currentRun) renderRunReport(state.currentRun);
      return;
    }
    const jumpRow = ev.target.closest("tr[data-jump-card-pin]");
    if (jumpRow) {
      const pin = jumpRow.dataset.jumpCardPin;
      const card = el.reportContainer.querySelector(
        `.res-card[data-card-pin="${CSS.escape(pin)}"]`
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

  el.historyContainer.addEventListener("click", async (ev) => {
    const delBtn = ev.target.closest("[data-delete-run]");
    if (delBtn) {
      ev.stopPropagation();
      const runId = delBtn.dataset.deleteRun;
      if (!runId) return;
      if (!window.confirm("确定删除这条历史测试记录吗？删除后无法恢复。")) return;
      try {
        await api(`/history/${encodeURIComponent(runId)}`, { method: "DELETE" });
        const nextPage =
          state.historyPage.items.length <= 1 && state.historyPage.page > 1
            ? state.historyPage.page - 1
            : state.historyPage.page;
        await loadHistoryPage(nextPage);
        if (state.currentRun?.config?.model) {
          await loadHistoryContextForModel(state.currentRun.config.model);
          renderRunReport(state.currentRun);
        }
      } catch (err) {
        showError(`删除历史记录失败: ${err.message}`);
      }
      return;
    }

    const row = ev.target.closest("tr[data-run-id]");
    if (!row) return;
    const runId = row.dataset.runId;
    if (!runId) return;
    try {
      const detail = await api(`/history/${encodeURIComponent(runId)}`);
      if (!detail?.run) return;
      state.currentRun = detail.run;
      state.historyContext = detail.historyContext || [];
      renderAllResults(state.currentRun);
      syncRunButtons();
      const { view, pin } = row.dataset;
      if (view === "l3") {
        const item = detail.run.items.find(i => i.pin === pin);
        if (item?.l3?.html) focusPinInTab("gallery", pin);
        else switchTab("report");
      } else if (view) focusPinInTab(view, pin);
      else switchTab("report");
    } catch (err) {
      showError(`加载历史详情失败: ${err.message}`);
    }
  });

  el.historyPagination.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-hist-page]");
    if (!btn || btn.disabled) return;
    const p = Number(btn.dataset.histPage);
    if (Number.isFinite(p) && p >= 1) {
      loadHistoryPage(p).catch((err) => showError(`翻页失败: ${err.message}`));
    }
  });

  let histSearchTimer = null;
  el.histSearchInput.addEventListener("input", () => {
    state.historyFilter.query = el.histSearchInput.value.trim();
    clearTimeout(histSearchTimer);
    histSearchTimer = setTimeout(() => {
      loadHistoryPage(1).catch((err) => showError(`搜索历史失败: ${err.message}`));
    }, 220);
  });

  function updateHistoryFilter(key, value) {
    clearTimeout(histSearchTimer);
    state.historyFilter[key] = value;
    if (key === "provider") state.historyFilter.pin = "";
    loadHistoryPage(1).catch(err => showError(`筛选历史失败: ${err.message}`));
  }

  el.historyViews.addEventListener("click", ev => {
    const button = ev.target.closest("[data-view]");
    if (button) updateHistoryFilter("view", button.dataset.view);
  });
  for (const [select, key] of [[el.histProviderFilter, "provider"], [el.histAccountFilter, "pin"],
    [el.histModelFilter, "model"], [el.histLayerFilter, "layer"]]) {
    select.addEventListener("change", () => updateHistoryFilter(key, select.value));
  }

  el.histPageSizeSelect.addEventListener("change", () => {
    state.historyPage.pageSize = Number(el.histPageSizeSelect.value) || 20;
    loadHistoryPage(1).catch((err) => showError(`切换每页条数失败: ${err.message}`));
  });

  el.clearHistoryBtn.addEventListener("click", async () => {
    const total = state.historyPage?.totalAll || 0;
    if (!window.confirm(`确定清空全部 ${total} 条历史检测记录吗？历史记录是重要的对比参考，清空后无法恢复。`)) {
      return;
    }
    await api("/history", { method: "DELETE" }).catch(() => {});
    state.historyContext = [];
    await loadHistoryPage(1).catch(() => {});
    if (state.currentRun) renderRunReport(state.currentRun);
  });

  el.modalToggleCodeBtn.addEventListener("click", () => {
    const showingCode = el.modalCode.classList.toggle("hidden");
    el.modalIframe.classList.toggle("hidden", !showingCode);
    el.modalToggleCodeBtn.textContent = showingCode ? "查看源码" : "查看动画";
  });
  el.modalDownloadBtn.addEventListener("click", () => downloadHtml(state.modalHtml, state.modalFilename));
  el.modalCloseBtn.addEventListener("click", closePreviewModal);
  el.modalBackdrop.addEventListener("click", closePreviewModal);
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") closePreviewModal();
  });

  // Initial bootstrap (single fast local call, zero upstream LLM requests)
  async function bootstrap() {
    try {
      const data = await api("/bootstrap");
      state.accounts = data.accounts || [];
      state.defaultL3Prompt = data.defaults?.l3Prompt || "";
      state.historyContext = data.historyContext || [];
      if (data.historyPage) {
        state.historyPage = data.historyPage;
      } else {
        const list = data.history || [];
        state.historyPage = {
          items: list,
          total: list.length,
          totalAll: list.length,
          page: 1,
          pageSize: 20,
          totalPages: 1,
          models: [],
        };
      }

      if (data.gatewayError) {
        el.gatewayBadge.textContent = "网关未连通";
        showError(`连接 Magpie 网关 (${data.gatewayUrl}) 失败：${data.gatewayError}`);
      } else {
        el.gatewayBadge.textContent = `网关 ${data.gatewayUrl.replace(/^https?:\/\//, "")}`;
      }

      const s = data.settings || {};
      populateEfforts(data.defaults?.efforts || ["none", "minimal", "low", "medium", "high", "xhigh"], s.l12Effort, s.l3Effort);
      window.ModelControls.init(api, s.favoriteModels);
      el.modelInput.value = s.favoriteModels[0];
      el.protocolSelect.value = s.protocol || "responses";
      el.l2RoundsSelect.value = String(s.l2Rounds === 1 ? 1 : 3);
      el.shortCircuitChk.checked = s.shortCircuitOnL1Fail !== false;
      el.concurrencySelect.value = String(s.concurrency || 3);
      el.l3PromptInput.value = s.l3Prompt || state.defaultL3Prompt;

      renderBankStatus(data.bank);
      el.refreshModels = window.ModelControls.bind(el, state);
      window.RelayAuditUI?.init?.({
        api,
        showError,
        accounts: state.accounts,
        defaultModel: el.modelInput.value,
        relayAudit: data.relayAudit,
      });

      // Auto-select provider if opened from Magpie provider menu action (?provider=...)
      const focusProvider = qs.get("provider");
      if (focusProvider) {
        for (const a of state.accounts) {
          if (a.provider === focusProvider && a.on) state.selectedPins.add(a.pin);
        }
      }

      renderAccounts();
      applyPreset("official");
      renderHistory();

      if (data.latestRun) {
        state.currentRun = data.latestRun;
        renderAllResults(state.currentRun);
      } else {
        renderAllResults(null);
      }
    } catch (err) {
      el.gatewayBadge.textContent = "服务异常";
      showError(`初始化失败: ${err.message}`);
    }
  }

  // Pre-populate default prompt & efforts immediately so UI is ready before bootstrap resolves
  el.l3PromptInput.value = state.defaultL3Prompt;
  populateEfforts(["none", "minimal", "low", "medium", "high", "xhigh"], "low", "medium");

  bootstrap();
})();
