(() => {
  const $ = (id) => document.getElementById(id);
  const manager = $("modelManager");
  const refreshers = [];
  let favorites, draft, api;

  function modelsFor(accounts, enabledOnly, gptOnly) {
    const models = new Set();
    for (const account of accounts) {
      if (enabledOnly && !account.on) continue;
      const list = gptOnly ? account.gptModels : account.models;
      for (const model of list || []) if (model) models.add(model);
    }
    return [...models].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  }

  function bind(el, state) {
    const input = el.modelInput;
    const filter = el.filterMatchModel;
    const list = document.createElement("datalist");
    list.id = input.getAttribute("list");
    // Native suggestions can hide everything except the current input value.
    const picker = document.createElement("select");
    picker.className = "select model-picker";
    picker.setAttribute("aria-label", "选择服务商提供的模型");
    const row = document.createElement("div");
    row.className = "model-row";
    input.replaceWith(row);
    row.append(input, picker, list);

    // A non-GPT favorite must also reveal providers that offer no GPT models.
    function revealFavorite() {
      const target = input.value;
      if (state.accounts.some(a => a.models.includes(target) && !a.gptModels.includes(target))) {
        state.filterGpt = false;
        el.filterGptBtn.classList.remove("on");
      }
    }
    revealFavorite();
    filter.addEventListener("change", () => {
      state.filterMatchModel = Boolean(filter.value);
      if (filter.value) {
        input.value = filter.value;
        revealFavorite();
      }
      input.dispatchEvent(new Event("input"));
    });
    picker.addEventListener("change", () => {
      if (!picker.value) return;
      input.value = picker.value;
      picker.selectedIndex = 0;
      input.dispatchEvent(new Event("input"));
    });
    el.manageModels.addEventListener("click", () => {
      draft = [...favorites];
      $("newFavorite").value = "";
      $("favoriteError").textContent = "";
      $("availableModels").replaceChildren(...modelsFor(state.accounts, false, false).map(m => new Option(m, m)));
      renderDraft();
      manager.showModal();
    });

    let accounts, enabled, gpt;
    function refresh() {
      const target = input.value.trim();
      const choices = new Set(favorites);
      if (target) choices.add(target);
      filter.replaceChildren(new Option("全部模型", ""), ...[...choices].map(m => new Option("仅含 " + m, m)));
      filter.value = state.filterMatchModel ? target : "";
      if (accounts === state.accounts && enabled === state.filterOn && gpt === state.filterGpt) return;
      accounts = state.accounts;
      enabled = state.filterOn;
      gpt = state.filterGpt;
      const models = modelsFor(accounts, enabled, gpt);
      list.replaceChildren(...models.map(m => new Option(m, m)));
      const placeholder = new Option(models.length ? "列表" : "无模型", "");
      placeholder.disabled = true;
      picker.replaceChildren(placeholder, ...models.map(m => new Option(m, m)));
      picker.selectedIndex = 0;
      picker.disabled = !models.length;
      picker.title = models.length ? "查看全部可选模型" : "没有匹配模型，可手动输入或调整筛选";
    }
    refreshers.push(refresh);
    return refresh;
  }

  function renderDraft() {
    $("favoriteRows").replaceChildren(...draft.map((model, index) => {
      const row = document.createElement("div");
      row.className = "control-row";
      const name = document.createElement("span");
      name.textContent = model;
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "defaultFavorite";
      radio.checked = index === 0;
      radio.setAttribute("aria-label", "默认模型 " + model);
      radio.onchange = () => {
        draft.splice(index, 1);
        draft.unshift(model);
        renderDraft();
      };
      const remove = document.createElement("button");
      remove.className = "btn btn-xs";
      remove.textContent = "删除";
      remove.disabled = draft.length === 1;
      remove.onclick = () => {
        draft.splice(index, 1);
        renderDraft();
      };
      row.append(radio, name, index === 0 ? "默认" : "", remove);
      return row;
    }));
  }

  $("newFavorite").onkeydown = (event) => {
    if (event.key === "Enter" && !event.isComposing) $("addFavorite").querySelector("button").click();
  };
  $("addFavorite").querySelector("button").onclick = () => {
    const model = $("newFavorite").value.trim();
    if (!model || draft.includes(model)) {
      $("favoriteError").textContent = model ? "该模型已在列表中" : "请输入模型名称";
      return;
    }
    $("favoriteError").textContent = "";
    draft.push(model);
    $("newFavorite").value = "";
    renderDraft();
  };
  $("cancelFavorites").onclick = () => manager.close();
  $("saveFavorites").onclick = async () => {
    if ($("newFavorite").value.trim()) {
      $("favoriteError").textContent = "请先添加输入的模型，或清空输入框。";
      return;
    }
    $("saveFavorites").disabled = true;
    try {
      const result = await api("/settings", { method: "POST", body: JSON.stringify({ favoriteModels: draft }) });
      favorites = result.settings.favoriteModels;
      refreshers.forEach(refresh => refresh());
      manager.close();
    } catch (err) {
      $("favoriteError").textContent = "保存失败：" + err.message;
    } finally {
      $("saveFavorites").disabled = false;
    }
  };
  window.ModelControls = {
    init(request, models) { api = request; favorites = models; },
    bind,
  };

  // Navigating from the plugin boot page to the service loses the injected SDK.
  // Send the host request synchronously while the click is still active.
  function hostRequest(method, params) {
    return new Promise((resolve, reject) => {
      const id = crypto.getRandomValues(new Uint32Array(4)).join("-");
      function finish(error) {
        clearTimeout(timer);
        window.removeEventListener("message", receive);
        if (error) reject(new Error(error));
        else resolve();
      }
      function receive({ source, data }) {
        if (source === window.parent && data?.magpie === 1 && data.id === id) finish(data.error);
      }
      const timer = setTimeout(() => finish("timeout"), 3000);
      window.addEventListener("message", receive);
      window.parent.postMessage({ magpie: 1, id, method, params }, "*");
    });
  }

  for (const link of document.querySelectorAll("a.ext-link")) {
    link.addEventListener("click", async (event) => {
      if (window.parent === window) return;
      event.preventDefault();
      try {
        await hostRequest("url.open", { url: link.href });
      } catch {
        $("sourceUrl").value = link.href;
        $("sourceStatus").textContent = "无法自动打开，请复制链接到浏览器。";
        $("sourceFallback").showModal();
        $("sourceUrl").select();
      }
    });
  }
  $("copySource").onclick = async () => {
    try {
      await hostRequest("text.copy", { text: $("sourceUrl").value });
      $("sourceStatus").textContent = "链接已复制";
    } catch {
      $("sourceStatus").textContent = "请使用系统复制快捷键复制选中的网址。";
      $("sourceUrl").select();
    }
  };
  $("closeSource").onclick = () => $("sourceFallback").close();
})();
