import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_L3_PROMPT, REASONING_EFFORTS } from "./config.mjs";
import { fetchMagpieAccounts } from "./gateway.mjs";
import { ensureDetector, getBankStatus } from "./l2-fingerprint.mjs";
import {
  buildAuditMarkdown,
  createRelayAuditRunner,
  getRelayAuditMetadata,
} from "./relay-audit.mjs";
import { createProbeRunner } from "./runner.mjs";
import { createStorage } from "./storage.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, "..");
const UI_DIR = join(ROOT_DIR, "ui");
const PAGE_DIR = join(ROOT_DIR, "page");

const SERVICE_ID = "magpie-gpt-probe";

function loadStaticAssets() {
  return new Map([
    ["/", { body: readFileSync(join(UI_DIR, "index.html")), type: "text/html; charset=utf-8" }],
    ["/index.html", { body: readFileSync(join(UI_DIR, "index.html")), type: "text/html; charset=utf-8" }],
    ["/style.css", { body: readFileSync(join(UI_DIR, "style.css")), type: "text/css; charset=utf-8" }],
    ["/token-analysis.js", { body: readFileSync(join(UI_DIR, "token-analysis.js")), type: "application/javascript; charset=utf-8" }],
    ["/relay-audit.js", { body: readFileSync(join(UI_DIR, "relay-audit.js")), type: "application/javascript; charset=utf-8" }],
    ["/controls.js", { body: readFileSync(join(UI_DIR, "controls.js")), type: "application/javascript; charset=utf-8" }],
    ["/app.js", { body: readFileSync(join(UI_DIR, "app.js")), type: "application/javascript; charset=utf-8" }],
    ["/icon.svg", { body: readFileSync(join(PAGE_DIR, "icon.svg")), type: "image/svg+xml" }],
  ]);
}

function buildCorsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || origin === "null") return true;
  const host = String(req.headers.host || "").toLowerCase();
  const normalized = String(origin).toLowerCase();
  if (normalized === `http://${host}` || normalized === `https://${host}`) return true;
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(normalized)) return true;
  return false;
}

function sendJson(req, res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(payload),
    ...buildCorsHeaders(req),
  });
  res.end(payload);
}

async function readJsonBody(req, maxBytes = 1_048_576) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error("Request body too large");
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

async function tryRetireExistingOwner(port, ownerFile) {
  try {
    if (!existsSync(ownerFile)) return false;
    const saved = JSON.parse(readFileSync(ownerFile, "utf8"));
    if (!saved?.secret || Number(saved.port) !== port) return false;
    const res = await fetch(`http://127.0.0.1:${port}/api/_retire`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Probe-Retire-Secret": saved.secret,
      },
      body: "{}",
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return false;
    await new Promise((r) => setTimeout(r, 150));
    return true;
  } catch {
    return false;
  }
}

export async function startProbeServer({
  port,
  gatewayUrl,
  apiKey = "",
  dataDir,
  host = "127.0.0.1",
}) {
  const storage = createStorage(dataDir);
  const runner = createProbeRunner({ gatewayUrl, apiKey, storage });
  const auditRunner = createRelayAuditRunner({ gatewayUrl, apiKey, storage });
  const assets = loadStaticAssets();
  const retireSecret = randomBytes(24).toString("hex");
  const ownerFile = join(dataDir, "service-owner.json");

  let server;
  const closeSelf = () => {
    runner.cancelAll();
    auditRunner.cancelAll();
    if (server) {
      server.close();
      server.closeAllConnections?.();
    }
  };

  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = url.pathname;
      const method = (req.method || "GET").toUpperCase();

      if (!isAllowedOrigin(req)) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Origin not allowed" }));
        return;
      }

      // CORS preflight for Magpie sandboxed iframe (Origin: null)
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          ...buildCorsHeaders(req),
        });
        res.end();
        return;
      }

      // Static UI assets served from memory cache
      if (method === "GET" && assets.has(pathname)) {
        const asset = assets.get(pathname);
        const isHtml = pathname === "/" || pathname === "/index.html";
        res.writeHead(200, {
          "Content-Type": asset.type,
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
          "Content-Length": asset.body.length,
          ...(isHtml ? {} : buildCorsHeaders(req)),
        });
        res.end(asset.body);
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        sendJson(req, res, 200, { ok: true, service: SERVICE_ID, port, gatewayUrl });
        return;
      }

      if (method === "POST" && pathname === "/api/_retire") {
        const token = req.headers["x-probe-retire-secret"];
        if (token !== retireSecret) {
          sendJson(req, res, 403, { error: "Forbidden" });
          return;
        }
        sendJson(req, res, 200, { ok: true });
        setTimeout(closeSelf, 30);
        return;
      }

      if (method === "GET" && pathname === "/api/bootstrap") {
        let accounts = [];
        let gatewayError = null;
        try {
          accounts = await fetchMagpieAccounts({
            gatewayUrl,
            apiKey,
            signal: AbortSignal.timeout(4000),
          });
        } catch (err) {
          gatewayError = String(err?.message || err);
        }
        const historyPage = storage.listHistory({ page: 1, pageSize: 20 });
        const latestSummary = historyPage.items[0] || null;
        const latestRun = latestSummary ? storage.getRunById(latestSummary.id) : null;
        const historyContext = latestRun?.config?.model
          ? storage.getHistoryContextByModel(latestRun.config.model)
          : [];
        const auditHistory = storage.listAuditHistory({ limit: 30 });
        const latestAudit = auditHistory[0] ? storage.getAuditRunById(auditHistory[0].id) : null;
        sendJson(req, res, 200, {
          gatewayUrl,
          gatewayError,
          accounts,
          settings: storage.getSettings(),
          defaults: {
            l3Prompt: DEFAULT_L3_PROMPT,
            efforts: REASONING_EFFORTS,
          },
          bank: getBankStatus(dataDir),
          latestRun,
          historyPage,
          historyContext,
          history: historyPage.items,
          relayAudit: {
            meta: getRelayAuditMetadata(),
            latestAudit,
            history: auditHistory,
          },
        });
        return;
      }

      if (method === "GET" && pathname === "/api/accounts") {
        const accounts = await fetchMagpieAccounts({
          gatewayUrl,
          apiKey,
          signal: AbortSignal.timeout(5000),
        });
        sendJson(req, res, 200, { accounts });
        return;
      }

      if (method === "POST" && pathname === "/api/settings") {
        const body = await readJsonBody(req);
        const saved = storage.saveSettings(body);
        sendJson(req, res, 200, { settings: saved });
        return;
      }

      if (method === "GET" && pathname === "/api/bank/status") {
        sendJson(req, res, 200, { bank: getBankStatus(dataDir) });
        return;
      }

      if (method === "POST" && pathname === "/api/bank/refresh") {
        const detector = await ensureDetector(dataDir, { forceRefresh: true });
        sendJson(req, res, 200, {
          ok: true,
          builtAt: detector.builtAt,
          bank: getBankStatus(dataDir),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/history") {
        const result = storage.listHistory({
          page: url.searchParams.get("page") || 1,
          pageSize: url.searchParams.get("pageSize") || 20,
          query: url.searchParams.get("q") || "",
          model: url.searchParams.get("model") || "",
          layer: url.searchParams.get("layer") || "",
          view: url.searchParams.get("view") || "",
          provider: url.searchParams.get("provider") || "",
          pin: url.searchParams.get("pin") || "",
        });
        sendJson(req, res, 200, { ...result, history: result.items });
        return;
      }

      if (method === "GET" && pathname === "/api/history/context") {
        const model = url.searchParams.get("model") || "";
        sendJson(req, res, 200, {
          model,
          items: storage.getHistoryContextByModel(model),
        });
        return;
      }

      const historyItemMatch = pathname.match(/^\/api\/history\/([a-zA-Z0-9_-]+)$/);
      if (historyItemMatch) {
        const [, runId] = historyItemMatch;
        if (method === "GET") {
          const run = runner.getRun(runId) || storage.getRunById(runId);
          if (!run) {
            sendJson(req, res, 404, { error: "History run not found" });
            return;
          }
          const historyContext = run.config?.model
            ? storage.getHistoryContextByModel(run.config.model)
            : [];
          sendJson(req, res, 200, { run, historyContext });
          return;
        }
        if (method === "DELETE") {
          const deleted = storage.deleteRun(runId);
          sendJson(req, res, 200, { ok: true, deleted });
          return;
        }
      }

      if (method === "DELETE" && pathname === "/api/history") {
        storage.clearHistory();
        sendJson(req, res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/api/probe") {
        const body = await readJsonBody(req);
        // Persist user's latest settings automatically
        storage.saveSettings({
          model: body.model,
          protocol: body.protocol,
          l12Effort: body.l12Effort,
          l3Effort: body.l3Effort,
          l2Rounds: body.l2Rounds,
          shortCircuitOnL1Fail: body.shortCircuitOnL1Fail,
          concurrency: body.concurrency,
          l3Prompt: body.l3Prompt,
        });
        const run = runner.startRun(body);
        sendJson(req, res, 200, { runId: run.id, run });
        return;
      }

      const probeMatch = pathname.match(/^\/api\/probe\/([a-zA-Z0-9_-]+)(?:\/(events|cancel|retry))?$/);
      if (probeMatch) {
        const [, runId, sub] = probeMatch;
        if (!sub && method === "GET") {
          const run = runner.getRun(runId);
          if (!run) {
            sendJson(req, res, 404, { error: "Run not found" });
            return;
          }
          sendJson(req, res, 200, { run });
          return;
        }
        if (sub === "cancel" && method === "POST") {
          const ok = runner.cancelRun(runId);
          sendJson(req, res, 200, { ok });
          return;
        }
        if (sub === "retry" && method === "POST") {
          const body = await readJsonBody(req);
          try {
            const run = runner.retryRun(runId, body);
            sendJson(req, res, 200, { runId: run.id, run });
          } catch (err) {
            sendJson(req, res, err?.statusCode || 400, { error: String(err?.message || err) });
          }
          return;
        }
        if (sub === "events" && method === "GET") {
          const run = runner.getRun(runId);
          if (!run) {
            sendJson(req, res, 404, { error: "Run not found" });
            return;
          }
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
            ...buildCorsHeaders(req),
          });
          res.flushHeaders?.();

          const sendEvent = (name, data) => {
            if (res.writableEnded) return;
            res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
          };

          sendEvent("snapshot", run);
          if (run.status !== "running") {
            sendEvent("run_done", run);
            res.end();
            return;
          }

          const unsubscribe = runner.subscribe(runId, (name, data) => {
            sendEvent(name, data);
            if (name === "run_done") {
              res.end();
            }
          });

          const heartbeat = setInterval(() => {
            if (!res.writableEnded) res.write(": ping\n\n");
          }, 15000);

          req.on("close", () => {
            clearInterval(heartbeat);
            unsubscribe?.();
          });
          return;
        }
      }

      // --- Relay Audit (20-probe deep gateway forensics) ---
      if (method === "GET" && pathname === "/api/relay-audit/meta") {
        sendJson(req, res, 200, getRelayAuditMetadata());
        return;
      }

      if (method === "GET" && pathname === "/api/relay-audit/history") {
        sendJson(req, res, 200, {
          items: storage.listAuditHistory({ limit: url.searchParams.get("limit") || 30 }),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/relay-audit/context") {
        const model = url.searchParams.get("model") || "";
        const excludeRunId = url.searchParams.get("excludeRunId") || "";
        const runs = storage.getAuditContextByModel(model, { limit: 30 });
        const peerMap = new Map();
        for (const r of runs) {
          if (excludeRunId && r.id === excludeRunId) continue;
          for (const it of r.items || []) {
            if (!it?.pin || !it.report) continue;
            if (!peerMap.has(it.pin)) {
              peerMap.set(it.pin, {
                sourceRunId: r.id,
                sourceCreatedAt: r.createdAt || null,
                sourcePreset: r.config?.preset || "custom",
                item: it,
              });
            }
          }
        }
        sendJson(req, res, 200, {
          model,
          peers: [...peerMap.values()],
        });
        return;
      }

      if (method === "DELETE" && pathname === "/api/relay-audit/history") {
        storage.clearAuditHistory();
        sendJson(req, res, 200, { ok: true });
        return;
      }

      const auditHistoryItemMatch = pathname.match(/^\/api\/relay-audit\/history\/([a-zA-Z0-9_-]+)$/);
      if (auditHistoryItemMatch) {
        const [, runId] = auditHistoryItemMatch;
        if (method === "DELETE") {
          const deleted = storage.deleteAuditRun(runId);
          sendJson(req, res, 200, { ok: true, deleted });
          return;
        }
      }

      if (method === "POST" && pathname === "/api/relay-audit") {
        const body = await readJsonBody(req);
        const run = auditRunner.startAudit(body);
        sendJson(req, res, 200, { runId: run.id, run });
        return;
      }

      const auditMatch = pathname.match(
        /^\/api\/relay-audit\/([a-zA-Z0-9_-]+)(?:\/(events|cancel|markdown|append))?$/
      );
      if (auditMatch) {
        const [, runId, sub] = auditMatch;
        if (!sub && method === "GET") {
          const run = auditRunner.getAuditRun(runId);
          if (!run) {
            sendJson(req, res, 404, { error: "Audit run not found" });
            return;
          }
          sendJson(req, res, 200, { run });
          return;
        }
        if (sub === "cancel" && method === "POST") {
          const ok = auditRunner.cancelAudit(runId);
          sendJson(req, res, 200, { ok });
          return;
        }
        if (sub === "append" && method === "POST") {
          const body = await readJsonBody(req);
          try {
            const run = auditRunner.appendAudit(runId, body);
            sendJson(req, res, 200, { runId: run.id, run });
          } catch (err) {
            sendJson(req, res, err?.statusCode || 400, { error: String(err?.message || err) });
          }
          return;
        }
        if (sub === "markdown" && method === "GET") {
          const run = auditRunner.getAuditRun(runId);
          if (!run) {
            sendJson(req, res, 404, { error: "Audit run not found" });
            return;
          }
          const extraPinsRaw = url.searchParams.get("extraPins") || "";
          const extraPins = extraPinsRaw
            ? new Set(
                extraPinsRaw
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
              )
            : null;
          let targetRun = run;
          if (extraPins && extraPins.size > 0 && run.config?.model) {
            const existingPins = new Set((run.items || []).map((it) => it.pin));
            const mergedItems = [...(run.items || [])];
            const ctxRuns = storage.getAuditContextByModel(run.config.model, { limit: 30 });
            for (const cr of ctxRuns) {
              if (cr.id === run.id) continue;
              for (const it of cr.items || []) {
                if (!it?.pin || !it.report) continue;
                if (extraPins.has(it.pin) && !existingPins.has(it.pin)) {
                  existingPins.add(it.pin);
                  mergedItems.push(it);
                }
              }
            }
            targetRun = { ...run, items: mergedItems };
          }
          sendJson(req, res, 200, {
            filename: `${run.id}-${String(run.config?.model || "audit").replace(/[^a-zA-Z0-9._-]+/g, "_")}.md`,
            markdown: buildAuditMarkdown(targetRun),
          });
          return;
        }
        if (sub === "events" && method === "GET") {
          const run = auditRunner.getAuditRun(runId);
          if (!run) {
            sendJson(req, res, 404, { error: "Audit run not found" });
            return;
          }
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
            ...buildCorsHeaders(req),
          });
          res.flushHeaders?.();

          const sendEvent = (name, data) => {
            if (res.writableEnded) return;
            res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
          };

          sendEvent("snapshot", run);
          if (run.status !== "running") {
            sendEvent("run_done", run);
            res.end();
            return;
          }

          const unsubscribe = auditRunner.subscribe(runId, (name, data) => {
            sendEvent(name, data);
            if (name === "run_done") {
              res.end();
            }
          });

          const heartbeat = setInterval(() => {
            if (!res.writableEnded) res.write(": ping\n\n");
          }, 15000);

          req.on("close", () => {
            clearInterval(heartbeat);
            unsubscribe?.();
          });
          return;
        }
      }

      sendJson(req, res, 404, { error: "Not found" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(req, res, 500, { error: String(err?.message || err) });
      } else {
        res.end();
      }
    }
  });

  const listen = () =>
    new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      server.once("error", onErr);
      server.listen(port, host, () => {
        server.off("error", onErr);
        resolve();
      });
    });

  try {
    await listen();
  } catch (err) {
    if (err?.code === "EADDRINUSE") {
      const retired = await tryRetireExistingOwner(port, ownerFile);
      if (retired) {
        await listen();
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  try {
    writeFileSync(
      ownerFile,
      JSON.stringify({ pid: process.pid, port, secret: retireSecret }),
      { encoding: "utf8", mode: 0o600 }
    );
  } catch {}

  const actualPort = server.address()?.port ?? port;
  return {
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    close: closeSelf,
    storage,
    runner,
    auditRunner,
  };
}
