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
    history: [],
    eventSource: null,
    activeTab: "report",
    modalHtml: "",
    modalFilename: "frog-bike.html",
  };

  // DOM refs
  const $ = (id) => document.getElementById(id);
  const el = {
    gatewayBadge: $("gatewayBadge"),
    errorBanner: $("errorBanner"),
    runBtn: $("runBtn"),
    cancelBtn: $("cancelBtn"),
    selCount: $("selCount"),
    selectAllBtn: $("selectAllBtn"),
    clearSelBtn: $("clearSelBtn"),
    refreshAcctBtn: $("refreshAcctBtn"),
    searchInput: $("searchInput"),
    filterOnBtn: $("filterOnBtn"),
    filterMatchModelBtn: $("filterMatchModelBtn"),
    filterGptBtn: $("filterGptBtn"),
    accountList: $("accountList"),
    modelInput: $("modelInput"),
    modelOptions: $("modelOptions"),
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
    tabBtnGallery: $("tabBtnGallery"),
    tabBtnHistory: $("tabBtnHistory"),
    reportContainer: $("reportContainer"),
    galleryContainer: $("galleryContainer"),
    historyContainer: $("historyContainer"),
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

  function renderModelOptions() {
    const set = new Set(["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra"]);
    for (const a of state.accounts) {
      if (state.filterOn && !a.on) continue;
      for (const m of a.gptModels || []) set.add(m);
    }
    const sorted = [...set].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    el.modelOptions.innerHTML = sorted.map((m) => `<option value="${esc(m)}"></option>`).join("");
  }

  function syncMatchModelChipLabel() {
    const m = el.modelInput.value.trim();
    el.filterMatchModelBtn.textContent = m ? `仅含 ${m}` : "仅含目标模型";
  }

  function renderAccounts() {
    syncMatchModelChipLabel();
    const visible = getVisibleAccounts();
    updateSelectionCounts(visible.length);

    if (visible.length === 0) {
      el.accountList.innerHTML = `<div class="empty-state">当前筛选条件下没有包含「${esc(el.modelInput.value.trim() || "目标模型")}」的账号，可切换目标模型或取消「含目标模型」查看其他账号。</div>`;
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

  function switchTab(name) {
    state.activeTab = name;
    document.querySelectorAll(".tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.tab === name);
    });
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${name}`);
    });
    el.clearHistoryBtn.classList.toggle("hidden", name !== "history" || state.history.length === 0);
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

  function renderStageL1(l1) {
    if (!l1) return `<div class="stage-box"><div class="stage-title"><span>L1 硬探针</span><span class="badge b-skip">等待中</span></div><div class="stage-detail">等待执行…</div></div>`;
    if (l1.status === "disabled") return `<div class="stage-box"><div class="stage-title"><span>L1 硬探针</span><span class="badge b-skip">未勾选</span></div><div class="stage-detail">—</div></div>`;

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
        </div>
      </div>
    `;
  }

  function renderStageL2(l2) {
    if (!l2) return `<div class="stage-box"><div class="stage-title"><span>L2 行为指纹</span><span class="badge b-skip">等待中</span></div><div class="stage-detail">等待执行…</div></div>`;
    if (l2.status === "disabled") return `<div class="stage-box"><div class="stage-title"><span>L2 行为指纹</span><span class="badge b-skip">未勾选</span></div><div class="stage-detail">—</div></div>`;
    if (l2.status === "skipped") {
      return `<div class="stage-box"><div class="stage-title"><span>L2 行为指纹</span><span class="badge b-skip">已跳过</span></div><div class="stage-detail">${esc(l2.reason || "已短接")}</div></div>`;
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

    return `
      <div class="stage-box">
        <div class="stage-title">
          <span>L2 行为指纹 (${l2.validSamples ?? 0}/${l2.rounds ?? 0})</span>
          <span class="badge ${verdictBadgeClass(l2.status)}">${badgeText}</span>
        </div>
        <div class="stage-detail">
          ${topList || esc(l2.summary || l2.error || "无排名")}
        </div>
      </div>
    `;
  }

  function renderStageL3(l3, pin) {
    if (!l3) return `<div class="stage-box"><div class="stage-title"><span>L3 视觉盲测</span><span class="badge b-skip">等待中</span></div><div class="stage-detail">等待执行…</div></div>`;
    if (l3.status === "disabled") return `<div class="stage-box"><div class="stage-title"><span>L3 视觉盲测</span><span class="badge b-skip">未勾选</span></div><div class="stage-detail">—</div></div>`;
    if (l3.status === "skipped") {
      return `<div class="stage-box"><div class="stage-title"><span>L3 视觉盲测</span><span class="badge b-skip">已跳过</span></div><div class="stage-detail">${esc(l3.reason || "已短接")}</div></div>`;
    }
    if (l3.status === "error") {
      return `<div class="stage-box"><div class="stage-title"><span>L3 视觉盲测</span><span class="badge b-bad">失败</span></div><div class="stage-detail">${esc(l3.error || "生成失败")}</div></div>`;
    }
    const st = l3.stats || {};
    return `
      <div class="stage-box">
        <div class="stage-title">
          <span>L3 视觉盲测</span>
          <span class="badge ${verdictBadgeClass(l3.status)}">${st.hasSvg ? "已渲染" : "结构异常"}</span>
        </div>
        <div class="stage-detail">
          SVG 元素: <b>${st.svgElements || 0}</b> · 动画: <b>${st.hasAnimation ? "有" : "未检测到"}</b> · ${st.lineCount || 0} 行<br>
          <button class="btn btn-xs" type="button" data-open-gallery="${esc(pin)}" style="margin-top:4px">查看动画对比 →</button>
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

    const html = `<div class="result-cards">${run.items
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
              </div>
            </div>
            <div class="stage-grid">
              ${renderStageL1(item.l1)}
              ${renderStageL2(item.l2)}
              ${renderStageL3(item.l3, item.pin)}
            </div>
          </div>
        `;
      })
      .join("")}</div>`;

    el.reportContainer.innerHTML = html;
  }

  function renderGallery(run) {
    const itemsWithHtml = (run?.items || []).filter((i) => i.l3?.html);
    el.tabBtnGallery.textContent = `L3 视觉动画对比${itemsWithHtml.length ? ` (${itemsWithHtml.length})` : ""}`;

    if (itemsWithHtml.length === 0) {
      el.galleryContainer.innerHTML = `<div class="empty-state">勾选 L3 并完成检测后，各账号生成的 HTML/SVG 动画会在此隔离沙箱中并排播放。</div>`;
      return;
    }

    el.galleryContainer.innerHTML = `<div class="gallery">${itemsWithHtml
      .map((item, idx) => {
        const st = item.l3.stats || {};
        return `
          <div class="art-card">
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

  function renderHistory() {
    el.tabBtnHistory.textContent = `历史记录${state.history.length ? ` (${state.history.length})` : ""}`;
    el.clearHistoryBtn.classList.toggle("hidden", state.activeTab !== "history" || state.history.length === 0);

    if (state.history.length === 0) {
      el.historyContainer.innerHTML = `<div class="empty-state">暂无历史检测记录。</div>`;
      return;
    }

    const rows = state.history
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
        const totalTok = items.reduce((acc, i) => acc + (i.usage?.totalTokens || 0), 0);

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
            const tip = `${it.provider} / ${it.label} · ${it.verdictLabel || it.status}`;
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
            <td class="mono col-nowrap col-right">${totalTok.toLocaleString()}</td>
          </tr>
        `;
      })
      .join("");

    el.historyContainer.innerHTML = `
      <table class="hist-table">
        <thead>
          <tr>
            <th class="col-nowrap">时间</th>
            <th>服务商</th>
            <th class="col-nowrap">模型</th>
            <th class="col-nowrap">检测层</th>
            <th class="col-nowrap">结果概览</th>
            <th class="col-nowrap col-right">总 Token</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;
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
      renderRunReport(state.currentRun);
      renderGallery(state.currentRun);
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
      if (updated.l3?.html) renderGallery(state.currentRun);
    });

    es.addEventListener("run_done", async (ev) => {
      state.currentRun = JSON.parse(ev.data);
      es.close();
      state.eventSource = null;
      renderRunReport(state.currentRun);
      renderGallery(state.currentRun);
      syncRunButtons();
      try {
        const [histRes, bankRes] = await Promise.all([api("/history"), api("/bank/status")]);
        state.history = histRes.history || [];
        renderHistory();
        renderBankStatus(bankRes.bank);
      } catch {}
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
      switchTab("report");
      renderRunReport(state.currentRun);
      renderGallery(state.currentRun);
      syncRunButtons();
      connectRunEvents(res.runId);
    } catch (err) {
      showError(err.message);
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
    renderModelOptions();
    renderAccounts();
  });

  el.filterMatchModelBtn.addEventListener("click", () => {
    state.filterMatchModel = !state.filterMatchModel;
    el.filterMatchModelBtn.classList.toggle("on", state.filterMatchModel);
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

  let modelSaveTimer = null;
  el.modelInput.addEventListener("input", () => {
    renderAccounts();
    clearTimeout(modelSaveTimer);
    const val = el.modelInput.value.trim();
    if (val) {
      modelSaveTimer = setTimeout(() => {
        api("/settings", { method: "POST", body: JSON.stringify({ model: val }) }).catch(() => {});
      }, 500);
    }
  });

  el.refreshAcctBtn.addEventListener("click", async () => {
    showError("");
    el.refreshAcctBtn.disabled = true;
    try {
      const res = await api("/accounts");
      state.accounts = res.accounts || [];
      renderModelOptions();
      renderAccounts();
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

  document.querySelectorAll(".tab").forEach((t) => {
    t.addEventListener("click", () => switchTab(t.dataset.tab));
  });

  el.reportContainer.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-open-gallery]");
    if (btn) switchTab("gallery");
  });

  el.historyContainer.addEventListener("click", (ev) => {
    const row = ev.target.closest("tr[data-run-id]");
    if (!row) return;
    const found = state.history.find((r) => r.id === row.dataset.runId);
    if (!found) return;
    state.currentRun = found;
    renderRunReport(found);
    renderGallery(found);
    syncRunButtons();
    switchTab("report");
  });

  el.clearHistoryBtn.addEventListener("click", async () => {
    await api("/history", { method: "DELETE" }).catch(() => {});
    state.history = [];
    renderHistory();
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
      state.history = data.history || [];

      if (data.gatewayError) {
        el.gatewayBadge.textContent = "网关未连通";
        showError(`连接 Magpie 网关 (${data.gatewayUrl}) 失败：${data.gatewayError}`);
      } else {
        el.gatewayBadge.textContent = `网关 ${data.gatewayUrl.replace(/^https?:\/\//, "")}`;
      }

      const s = data.settings || {};
      populateEfforts(data.defaults?.efforts || ["none", "minimal", "low", "medium", "high", "xhigh"], s.l12Effort, s.l3Effort);
      el.modelInput.value = s.model || "gpt-6.3-astra";
      el.protocolSelect.value = s.protocol || "responses";
      el.l2RoundsSelect.value = String(s.l2Rounds === 1 ? 1 : 3);
      el.shortCircuitChk.checked = s.shortCircuitOnL1Fail !== false;
      el.concurrencySelect.value = String(s.concurrency || 3);
      el.l3PromptInput.value = s.l3Prompt || state.defaultL3Prompt;

      renderBankStatus(data.bank);
      renderModelOptions();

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

      if (state.history.length > 0) {
        state.currentRun = state.history[0];
        renderRunReport(state.currentRun);
        renderGallery(state.currentRun);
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
