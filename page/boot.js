(async () => {
  const DEFAULT_PORT = 3496;
  const msgEl = document.getElementById("boot-message");
  const detailEl = document.getElementById("boot-detail");
  const actionsEl = document.getElementById("boot-actions");
  const retryBtn = document.getElementById("boot-retry");

  retryBtn?.addEventListener("click", () => location.reload());

  function showFail(title, detail) {
    if (msgEl) msgEl.textContent = title;
    if (detailEl) detailEl.textContent = detail || "";
    actionsEl?.classList.add("show");
  }

  function isLocalHost(hostname) {
    const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    return !h || h === "localhost" || h.endsWith(".localhost") || h === "::1" || h.startsWith("127.");
  }

  function parsePort(v) {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
  }

  try {
    let theme = null;
    let lang = "";
    let providerId = "";

    try {
      const ready = await window.magpie?.ready;
      if (ready && typeof ready.dark === "boolean") {
        theme = ready.dark ? "dark" : "light";
        document.body.dataset.theme = theme;
      }
      if (ready && typeof ready.lang === "string") {
        lang = ready.lang;
      }
    } catch {}

    try {
      const ctxProvider = window.magpie?.context?.provider?.id;
      if (typeof ctxProvider === "string" && ctxProvider) {
        providerId = ctxProvider;
      }
    } catch {}

    let port = DEFAULT_PORT;
    try {
      const opts = await window.magpie?.options?.get?.();
      if (opts && opts.port != null) {
        port = parsePort(opts.port);
      }
    } catch {}

    const rawService = window.magpie?.service;
    let targetUrl;
    if (typeof rawService === "string" && /^https?:\/\//i.test(rawService)) {
      targetUrl = new URL(rawService);
      if (!targetUrl.pathname.endsWith("/")) {
        targetUrl.pathname += "/";
      }
    } else {
      if (!isLocalHost(location.hostname)) {
        showFail(
          "当前环境不支持本地插件服务",
          "请升级 Magpie 到支持 page.service 的版本或在本地桌面端打开。"
        );
        return;
      }
      targetUrl = new URL(`http://127.0.0.1:${port}/`);
    }

    if (theme) targetUrl.searchParams.set("theme", theme);
    if (lang) targetUrl.searchParams.set("lang", lang);
    if (providerId) targetUrl.searchParams.set("provider", providerId);

    try {
      window.magpie?.onAction?.((payload) => {
        const pid = payload?.provider?.id || payload?.provider;
        if (typeof pid === "string" && pid) {
          targetUrl.searchParams.set("provider", pid);
          location.replace(targetUrl.href);
        }
      });
    } catch {}

    const timer = setTimeout(() => {
      showFail(
        "插件服务启动超时",
        `未能连接到 ${targetUrl.origin}。请在 Magpie 插件页重新启用 GPT Probe，或点击下方重试。`
      );
    }, 8000);

    window.addEventListener("pagehide", () => clearTimeout(timer), { once: true });
    location.replace(targetUrl.href);
  } catch (err) {
    showFail("启动插件页面失败", String(err?.message || err));
  }
})();
