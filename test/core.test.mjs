import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isGptRelatedAccount, isStandardGptModel } from "../src/gateway.mjs";
import { evaluateL1Verdict } from "../src/l1-probe.mjs";
import { releaseDetector } from "../src/l2-fingerprint.mjs";
import { extractHtmlArtifact, inspectHtmlArtifact, runL3Visual } from "../src/l3-visual.mjs";
import { isCodexProtocolBaseline } from "../src/relay/probes.mjs";
import { countTextTokens, releaseTokenizers } from "../src/relay/tokenizer.mjs";
import { createProbeRunner } from "../src/runner.mjs";
import { startProbeServer } from "../src/server.mjs";
import { createStorage } from "../src/storage.mjs";
import {
  buildLayerComparison,
  extractLayerMetrics,
  summarizeRunHistoryTokens,
} from "../src/token-analysis.mjs";
import { PROBE_WAV_BASE64, PROBE_WAV_BUFFER, PROBE_WAV_BYTES } from "../src/wav.mjs";

const tempDirs = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "magpie-gpt-probe-test-"));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("GPT model and account filtering", () => {
  test("favorite models persist in default-first order independently of the last probe", () => {
    const dataDir = makeTempDir();
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ model: "legacy-model" }));
    const storage = createStorage(dataDir);
    expect(storage.getSettings().favoriteModels).toEqual(["gpt-6.3-astra"]);
    storage.saveSettings({ favoriteModels: [" other-model ", "gpt-7", "other-model", "", null] });
    storage.saveSettings({ model: "temporary" });
    expect(createStorage(dataDir).getSettings().favoriteModels).toEqual(["other-model", "gpt-7"]);
    expect(storage.saveSettings({ favoriteModels: [] }).favoriteModels).toEqual(["gpt-6.3-astra"]);
  });

  test("accepts standard GPT/Codex/o-series models and rejects non-GPT or format aliases", () => {
    expect(isStandardGptModel("gpt-6.3-astra")).toBe(true);
    expect(isStandardGptModel("gpt-5-codex")).toBe(true);
    expect(isStandardGptModel("o3-mini")).toBe(true);
    expect(isStandardGptModel("gpt-6-astra-cc-format")).toBe(false);
    expect(isStandardGptModel("deepseek-v4.1-flash")).toBe(false);
    expect(isStandardGptModel("claude-opus-4-7")).toBe(false);
  });

  test("excludes accounts with empty models or non-GPT models regardless of provider name", () => {
    expect(isGptRelatedAccount({ provider: "agent-gpt", models: [] })).toBe(false);
    expect(isGptRelatedAccount({ provider: "any", models: ["deepseek-v4", "claude-opus-4-7"] })).toBe(false);
    expect(isGptRelatedAccount({ provider: "jws-0-05", models: ["gpt-6.3-astra"] })).toBe(true);
  });
});

describe("WAV probe generator", () => {
  test("produces valid 0.5s 16kHz 16-bit mono PCM WAV", () => {
    expect(PROBE_WAV_BUFFER.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(PROBE_WAV_BUFFER.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(PROBE_WAV_BYTES).toBe(44 + 16000 * 0.5 * 2);
    expect(PROBE_WAV_BASE64.length).toBeGreaterThan(10000);
  });
});

describe("L1 verdict logic", () => {
  test("marks normal when top_p=1.0 and audio recognized", () => {
    const v = evaluateL1Verdict(
      { ok: true, httpStatus: 200, topP: 1.0, reply: "OK" },
      { ok: true, httpStatus: 200, topP: 1.0, reply: "A short high-pitched electronic beep." },
      "responses"
    );
    expect(v.status).toBe("ok");
    expect(v.topPStatus).toBe("ok");
    expect(v.audioStatus).toBe("ok");
  });

  test("marks degraded when top_p deviates (0.98)", () => {
    const v = evaluateL1Verdict(
      { ok: true, httpStatus: 200, topP: 0.98, reply: "OK" },
      { ok: true, httpStatus: 200, topP: 0.98, reply: "Beep sound." },
      "responses"
    );
    expect(v.status).toBe("degraded");
    expect(v.topPStatus).toBe("degraded");
  });

  test("marks degraded when audio returns HTTP 400", () => {
    const v = evaluateL1Verdict(
      { ok: true, httpStatus: 200, topP: 1.0, reply: "OK" },
      { ok: false, httpStatus: 400, error: "invalid_request_error" },
      "responses"
    );
    expect(v.status).toBe("degraded");
    expect(v.audioStatus).toBe("degraded");
  });

  test("marks degraded when proxy strips audio and model says no audio attached", () => {
    const v = evaluateL1Verdict(
      { ok: true, httpStatus: 200, topP: 1.0, reply: "OK" },
      { ok: true, httpStatus: 200, topP: 1.0, reply: "I cannot hear the audio because no audio file was provided." },
      "responses"
    );
    expect(v.status).toBe("degraded");
    expect(v.audioStatus).toBe("degraded");
  });

  test("allows Chat protocol with omitted top_p when audio passes", () => {
    const v = evaluateL1Verdict(
      { ok: true, httpStatus: 200, topP: null, reply: "OK" },
      { ok: true, httpStatus: 200, topP: null, reply: "Two electronic beeps." },
      "chat"
    );
    expect(v.status).toBe("ok");
    expect(v.topPStatus).toBe("na");
  });
});

describe("L3 HTML extraction and inspection", () => {
  test("extracts fenced html block and detects SVG + animation", () => {
    const raw =
      "Here is the animation:\n```html\n<!doctype html><html><head><style>@keyframes spin{to{transform:rotate(360deg)}}</style></head><body><svg><circle cx='10' cy='10' r='5'/><path d='M0 0 L10 10'/></svg></body></html>\n```";
    const html = extractHtmlArtifact(raw);
    expect(html.startsWith("<!doctype html>")).toBe(true);
    const stats = inspectHtmlArtifact(html);
    expect(stats.hasSvg).toBe(true);
    expect(stats.hasAnimation).toBe(true);
    expect(stats.isClosed).toBe(true);
    expect(stats.svgElements).toBe(2);
  });

  test("wraps bare svg into valid HTML document", () => {
    const html = extractHtmlArtifact("<svg viewBox='0 0 100 100'><rect width='10' height='10'/></svg>");
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<svg");
  });
});

describe("Runner short-circuit and orchestration", () => {
  test("immediately skips L2 and L3 when L1 detects downgrade", async () => {
    const storage = createStorage(makeTempDir());
    let l2Called = 0;
    let l3Called = 0;

    const runner = createProbeRunner({
      gatewayUrl: "http://127.0.0.1:1",
      storage,
      l1Runner: async () => ({
        status: "degraded",
        topP: 0.98,
        topPStatus: "degraded",
        audioStatus: "degraded",
        reasons: ["top_p 偏移"],
        usage: { inputTokens: 20, outputTokens: 10, cachedTokens: 0, uncachedInputTokens: 20, reasoningTokens: 0, totalTokens: 30 },
        elapsedMs: 12,
      }),
      l2Runner: async () => {
        l2Called++;
        return { status: "ok" };
      },
      l3Runner: async () => {
        l3Called++;
        return { status: "ok", html: "<svg></svg>" };
      },
    });

    const done = new Promise((resolve) => {
      const run = runner.startRun({
        accounts: [{ pin: "jws/1", provider: "jws", label: "test" }],
        model: "gpt-6.3-astra",
        layers: { l1: true, l2: true, l3: true },
        shortCircuitOnL1Fail: true,
      });
      runner.subscribe(run.id, (ev, data) => {
        if (ev === "run_done") resolve(data);
      });
    });

    const finalRun = await done;
    expect(l2Called).toBe(0);
    expect(l3Called).toBe(0);
    expect(finalRun.items[0].verdict).toBe("degraded");
    expect(finalRun.items[0].shortCircuited).toBe(true);
    expect(finalRun.items[0].l2.status).toBe("skipped");
    expect(finalRun.items[0].l3.status).toBe("skipped");
  });
});

describe("HTTP server + mock Magpie gateway integration", () => {
  test("serves bootstrap, persists custom L3 prompt, and runs L1+L3 end-to-end", async () => {
    // Start a tiny mock Magpie gateway
    const mockGateway = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/v1/magpie/accounts") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                provider: "codex",
                providerName: "codex",
                id: "acc1",
                pin: "codex/acc1",
                kind: "account",
                label: "demo",
                on: true,
                models: ["gpt-6.3-astra"],
              },
            ],
          })
        );
        return;
      }
      if (url.pathname === "/v1/responses") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const content = body.input?.[0]?.content || [];
        const hasAudio = content.some((p) => p.type === "input_audio");
        const promptText = content.find((p) => p.type === "input_text")?.text || "";

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const reply = hasAudio
          ? "A short high-pitched electronic beep."
          : promptText.includes("CUSTOM_FROG")
          ? "<!doctype html><html><style>@keyframes w{to{transform:rotate(1turn)}}</style><body><svg><circle cx='10' cy='10' r='5'/></svg></body></html>"
          : "OK";
        res.write(
          `data: ${JSON.stringify({
            type: "response.created",
            response: { model: body.model, top_p: 1.0, temperature: 1.0, service_tier: "auto" },
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: reply })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              model: body.model,
              top_p: 1.0,
              temperature: 1.0,
              service_tier: "default",
              usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
            },
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise((r) => mockGateway.listen(0, "127.0.0.1", r));
    const gwPort = mockGateway.address().port;

    const srv = await startProbeServer({
      port: 0,
      gatewayUrl: `http://127.0.0.1:${gwPort}`,
      dataDir: makeTempDir(),
    });

    try {
      // Verify CORS preflight & Origin: null (Magpie sandboxed iframe)
      const optRes = await fetch(`${srv.url}/api/bootstrap`, {
        method: "OPTIONS",
        headers: { Origin: "null" },
      });
      expect(optRes.status).toBe(204);
      expect(optRes.headers.get("access-control-allow-origin")).toBe("null");

      const bootRes = await fetch(`${srv.url}/api/bootstrap`, {
        headers: { Origin: "null" },
      });
      expect(bootRes.status).toBe(200);
      expect(bootRes.headers.get("access-control-allow-origin")).toBe("null");
      const boot = await bootRes.json();
      expect(boot.accounts.length).toBe(1);
      expect(boot.accounts[0].official).toBe(true);

      // Untrusted external origin must be rejected
      const evilRes = await fetch(`${srv.url}/api/bootstrap`, {
        headers: { Origin: "https://evil.example" },
      });
      expect(evilRes.status).toBe(403);

      // Persist custom L3 prompt
      const saved = await fetch(`${srv.url}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ l3Prompt: "CUSTOM_FROG animation please" }),
      }).then((r) => r.json());
      expect(saved.settings.l3Prompt).toBe("CUSTOM_FROG animation please");

      // Run L1 + L3
      const started = await fetch(`${srv.url}/api/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accounts: boot.accounts,
          model: "gpt-6.3-astra",
          protocol: "responses",
          l12Effort: "low",
          l3Effort: "medium",
          l3Prompt: saved.settings.l3Prompt,
          layers: { l1: true, l2: false, l3: true },
        }),
      }).then((r) => r.json());

      const assetRes = await fetch(`${srv.url}/token-analysis.js`);
      expect(assetRes.status).toBe(200);
      expect(await assetRes.text()).toContain("TokenAnalysis");

      // Wait for completion via SSE
      const sseRes = await fetch(`${srv.url}/api/probe/${started.runId}/events`);
      const sseText = await sseRes.text();
      expect(sseText).toContain("event: run_done");

      const finalRes = await fetch(`${srv.url}/api/probe/${started.runId}`).then((r) => r.json());
      expect(finalRes.run.status).toBe("done");
      expect(finalRes.run.items[0].verdict).toBe("ok");
      expect(finalRes.run.items[0].l1.topP).toBe(1.0);
      expect(finalRes.run.items[0].l3.stats.hasSvg).toBe(true);
      expect(finalRes.run.items[0].l3.stats.hasAnimation).toBe(true);

      // Verify paginated history API, detail endpoint, context endpoint, and single-item delete
      const histPage = await fetch(`${srv.url}/api/history?page=1&pageSize=10&layer=l3`).then((r) => r.json());
      expect(histPage.total).toBe(1);
      expect(histPage.items.length).toBe(1);
      expect(histPage.items[0].items[0].l3.html).toBeUndefined();

      const { provider, pin } = finalRes.run.items[0];
      const filters = new URLSearchParams({ view: "l3", provider, pin });
      const visual = await fetch(`${srv.url}/api/history?${filters}`).then(r => r.json());
      expect(visual.items[0].metrics).toEqual({ hasSvg: true, hasAnimation: true });
      expect(visual.items[0].pin).toBe(pin);
      filters.set("provider", "other");
      expect((await fetch(`${srv.url}/api/history?${filters}`).then(r => r.json())).total).toBe(0);

      const detailRes = await fetch(`${srv.url}/api/history/${started.runId}`).then((r) => r.json());
      expect(detailRes.run.id).toBe(started.runId);
      expect(detailRes.run.items[0].l3.html).toContain("<svg");
      expect(detailRes.historyContext.length).toBe(1);

      const ctxRes = await fetch(`${srv.url}/api/history/context?model=gpt-6.3-astra`).then((r) => r.json());
      expect(ctxRes.items.length).toBe(1);

      const delRes = await fetch(`${srv.url}/api/history/${started.runId}`, { method: "DELETE" }).then((r) =>
        r.json()
      );
      expect(delRes.ok).toBe(true);
      expect(delRes.deleted).toBe(true);

      const histAfterDel = await fetch(`${srv.url}/api/history?page=1&pageSize=10`).then((r) => r.json());
      expect(histAfterDel.total).toBe(0);
    } finally {
      srv.close();
      mockGateway.close();
    }
  });
});

describe("Token & latency comparative analysis", () => {
  const makeUsage = (input, cached, reasoning, output) => ({
    inputTokens: input,
    cachedTokens: cached,
    uncachedInputTokens: Math.max(0, input - cached),
    reasoningTokens: reasoning,
    outputTokens: output,
    totalTokens: input + output,
  });

  test("auto-matches historical official baseline and flags prompt injection & wrapper mismatch", () => {
    const histOfficialRun = {
      id: "run-official",
      createdAt: "2026-12-26T01:24:27.000Z",
      config: {
        model: "gpt-6.3-astra",
        protocol: "responses",
        l12Effort: "low",
        layers: { l1: false, l2: true, l3: false },
      },
      items: [
        {
          pin: "codex/acc1",
          provider: "codex",
          label: "official",
          official: true,
          verdict: "ok",
          verdictLabel: "正常",
          l2: {
            status: "ok",
            protocol: "responses",
            rounds: 3,
            elapsedMs: 18500,
            samples: [
              { usage: makeUsage(4200, 3584, 150, 400) },
              { usage: makeUsage(4200, 3584, 150, 400) },
              { usage: makeUsage(4200, 3584, 150, 400) },
            ],
            usage: makeUsage(12600, 10752, 450, 1200),
          },
          usage: makeUsage(12600, 10752, 450, 1200),
        },
      ],
    };

    const currentThirdRun = {
      id: "run-third",
      createdAt: "2026-12-26T02:11:58.000Z",
      config: {
        model: "gpt-6.3-astra",
        protocol: "responses",
        l12Effort: "low",
        layers: { l1: false, l2: true, l3: false },
      },
      items: [
        {
          pin: "jws-0-09/k1",
          provider: "jws-0-09",
          label: "k1",
          official: false,
          verdict: "ok",
          verdictLabel: "正常",
          l2: {
            status: "ok",
            protocol: "responses",
            rounds: 3,
            elapsedMs: 22800,
            samples: [
              { usage: makeUsage(5500, 5120, 140, 415) },
              { usage: makeUsage(5500, 5120, 140, 415) },
              { usage: makeUsage(5500, 5120, 140, 415) },
            ],
            usage: makeUsage(16500, 15360, 420, 1245),
          },
          usage: makeUsage(16500, 15360, 420, 1245),
        },
        {
          pin: "xiao-gpt/k1",
          provider: "xiao-gpt",
          label: "k1",
          official: false,
          verdict: "ok",
          verdictLabel: "正常",
          l2: {
            status: "ok",
            protocol: "responses",
            rounds: 3,
            elapsedMs: 26300,
            samples: [
              { usage: makeUsage(3200, 2816, 140, 431) },
              { usage: makeUsage(3200, 2816, 140, 431) },
              { usage: makeUsage(3200, 2816, 140, 431) },
            ],
            usage: makeUsage(9600, 8448, 420, 1293),
          },
          usage: makeUsage(9600, 8448, 420, 1293),
        },
      ],
    };

    const comp = buildLayerComparison(currentThirdRun, [currentThirdRun, histOfficialRun], "l2");
    expect(comp.baseline.kind).toBe("history_official");
    expect(comp.baseline.provider).toBe("codex");
    expect(comp.rows[0].isBaseline).toBe(true);
    expect(comp.rows[0].source).toBe("history_baseline");

    const jwsRow = comp.rows.find((r) => r.provider === "jws-0-09");
    expect(jwsRow.flags.some((f) => f.code === "input_high" && f.label === "疑似固定前缀注入")).toBe(true);

    const xiaoRow = comp.rows.find((r) => r.provider === "xiao-gpt");
    expect(xiaoRow.flags.some((f) => f.code === "input_low")).toBe(true);
  });

  test("normalizes L2 per-round metrics when some rounds lack usage", () => {
    const item = {
      l2: {
        status: "ok",
        rounds: 3,
        elapsedMs: 12000,
        samples: [
          { usage: makeUsage(5000, 4000, 100, 300) },
          { usage: null },
          { usage: makeUsage(5000, 4000, 100, 300) },
        ],
        usage: makeUsage(10000, 8000, 200, 600),
      },
    };
    const m = extractLayerMetrics(item, "l2");
    expect(m.usageRounds).toBe(2);
    expect(m.totalRounds).toBe(3);
    expect(m.metricInput).toBe(5000);
    expect(m.metricReasoning).toBe(100);
  });

  test("flags reasoning downgrade, terse L3 output, and merges historical peers", () => {
    const oldPeerRun = {
      id: "run-old-peer",
      createdAt: "2026-12-25T10:00:00.000Z",
      config: {
        model: "gpt-6.3-astra",
        protocol: "responses",
        l3Effort: "medium",
        layers: { l1: false, l2: false, l3: true },
      },
      items: [
        {
          pin: "hist-vendor/1",
          provider: "hist-vendor",
          label: "v1",
          official: false,
          verdict: "ok",
          verdictLabel: "正常",
          l3: {
            status: "ok",
            protocol: "responses",
            elapsedMs: 30000,
            usage: makeUsage(4000, 3000, 1000, 2600),
          },
          usage: makeUsage(4000, 3000, 1000, 2600),
        },
      ],
    };

    const currentRun = {
      id: "run-l3",
      createdAt: "2026-12-26T03:00:00.000Z",
      config: {
        model: "gpt-6.3-astra",
        protocol: "responses",
        l3Effort: "medium",
        layers: { l1: false, l2: false, l3: true },
      },
      items: [
        {
          pin: "codex/1",
          provider: "codex",
          label: "official",
          official: true,
          verdict: "ok",
          verdictLabel: "正常",
          l3: {
            status: "ok",
            protocol: "responses",
            elapsedMs: 28000,
            usage: makeUsage(4000, 3000, 1200, 2800),
          },
          usage: makeUsage(4000, 3000, 1200, 2800),
        },
        {
          pin: "cheap/1",
          provider: "cheap",
          label: "c1",
          official: false,
          verdict: "ok",
          verdictLabel: "正常",
          l3: {
            status: "ok",
            protocol: "responses",
            elapsedMs: 9000,
            usage: makeUsage(4100, 0, 100, 500),
          },
          usage: makeUsage(4100, 0, 100, 500),
        },
      ],
    };

    const comp = buildLayerComparison(currentRun, [currentRun, oldPeerRun], "l3", {
      includeHistoryPeers: true,
    });
    expect(comp.baseline.kind).toBe("current_official");
    expect(comp.historyPeersAvailable).toBe(1);
    expect(comp.rows.some((r) => r.source === "history_peer" && r.provider === "hist-vendor")).toBe(true);

    const cheapRow = comp.rows.find((r) => r.provider === "cheap");
    expect(cheapRow.flags.some((f) => f.code === "reasoning_low")).toBe(true);
    expect(cheapRow.flags.some((f) => f.code === "output_low")).toBe(true);
    expect(cheapRow.flags.some((f) => f.code === "cache_miss")).toBe(true);
  });

  test("summarizes per-account token range for history table", () => {
    const multi = summarizeRunHistoryTokens({
      items: [
        { pin: "a/1", provider: "a", label: "1", usage: { totalTokens: 17745 } },
        { pin: "b/1", provider: "b", label: "1", usage: { totalTokens: 10893 } },
        { pin: "c/1", provider: "c", label: "1", usage: { totalTokens: 17732 } },
      ],
    });
    expect(multi.single).toBe(false);
    expect(multi.display).toBe("10.9k ~ 17.7k");

    const single = summarizeRunHistoryTokens({
      items: [{ pin: "codex/1", provider: "codex", label: "1", usage: { totalTokens: 13800 } }],
    });
    expect(single.single).toBe(true);
    expect(single.display).toBe("13,800");
  });
});

describe("Storage split index/details, pagination, and legacy migration", () => {
  test("layer history filters individual executed accounts before pagination and reads legacy metrics", () => {
    const dir = makeTempDir();
    const storage = createStorage(dir);
    storage.appendRun({
      id: "mixed", createdAt: new Date().toISOString(),
      config: { model: "gpt-test", layers: { l1: true, l2: true } },
      items: [
        { provider: "a", providerName: "Alpha", pin: "a/1", label: "first",
          l1: { status: "ok", topPStatus: "ok", audioStatus: "ok", text: { ok: true, firstByteMs: 20 } },
          l2: { status: "mismatch", topCandidates: [{ model: "other", score: 0, family: "test" }] } },
        { provider: "a", pin: "a/2", label: "second", l1: { status: "error" }, l2: { status: "skipped" } },
        { provider: "b", pin: "b/1", label: "third", l2: { status: "error" }, l3: { status: "disabled" } },
      ],
    });
    const page = storage.listHistory({ view: "l2", pageSize: 1, page: 2 });
    expect(page.total).toBe(2);
    expect(page.batchCount).toBe(1);
    expect(page.items[0].pin).toBe("b/1");
    expect(page.items[0].status).toBe("error");
    expect(storage.listHistory({ view: "l3" }).total).toBe(0);
    expect(storage.listHistory({ provider: "a", query: "third" }).total).toBe(0);
    expect(storage.listHistory({ provider: "a", pin: "b/1" }).total).toBe(0);
    const filtered = storage.listHistory({ view: "l2", provider: "a", model: "GPT-test", query: "alpha" });
    expect(filtered.accounts.map(a => a.value)).toEqual(["a/1", "a/2"]);
    expect(filtered.total).toBe(1);
    expect(filtered.items[0].metrics.score).toBe(0);
    expect(storage.listHistory({ view: "l1", pin: "a/2" }).items[0].status).toBe("error");

    const legacy = JSON.stringify(storage.getHistory(), (key, value) => key === "metrics" ? undefined : value);
    writeFileSync(join(dir, "history-index.json"), legacy);
    const reopened = createStorage(dir);
    expect(reopened.listHistory({ view: "l2" }).items[0].metrics).toEqual(filtered.items[0].metrics);
    expect(reopened.listHistory({ view: "l1" }).items[0].metrics).toEqual({
      textStatus: "ok", topPStatus: "ok", audioStatus: "ok", firstByteMs: 20,
    });
  });

  test("retains more than 30 runs, strips heavy payloads from index, paginates/filters, and deletes single runs", () => {
    const dir = makeTempDir();
    const storage = createStorage(dir);

    for (let i = 1; i <= 45; i++) {
      const model = i % 2 === 0 ? "gpt-6.3-astra" : "gpt-6.2-sol";
      const isOfficial = i === 40;
      storage.appendRun({
        id: `run_${String(i).padStart(3, "0")}`,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
        status: "done",
        config: {
          model,
          protocol: "responses",
          l12Effort: "low",
          l3Effort: "medium",
          layers: { l1: true, l2: i % 3 === 0, l3: i % 5 === 0 },
        },
        items: [
          {
            pin: isOfficial ? "codex/main" : `vendor-${i}/k1`,
            provider: isOfficial ? "codex" : `vendor-${i}`,
            label: isOfficial ? "main" : "k1",
            official: isOfficial,
            status: "done",
            verdict: "ok",
            verdictLabel: "正常",
            usage: { inputTokens: 100, outputTokens: 50, cachedTokens: 0, reasoningTokens: 0, totalTokens: 150 },
            elapsedMs: 500,
            l1: {
              status: "ok",
              protocol: "responses",
              elapsedMs: 500,
              usage: { inputTokens: 100, outputTokens: 50, cachedTokens: 0, reasoningTokens: 0, totalTokens: 150 },
              text: { ok: true, reply: "OK_LONG_TEXT" },
              audio: { ok: true, reply: "Two electronic beeps" },
            },
            l2: i % 3 === 0 ? { status: "ok", protocol: "responses", rounds: 3, elapsedMs: 1200 } : { status: "disabled" },
            l3: i % 5 === 0 ? { status: "ok", protocol: "responses", elapsedMs: 3000, html: "<html><svg></svg></html>" } : { status: "disabled" },
          },
        ],
      });
    }

    // All 45 runs must be retained (no 30-run truncation)
    const p1 = storage.listHistory({ page: 1, pageSize: 20 });
    expect(p1.total).toBe(45);
    expect(p1.totalAll).toBe(45);
    expect(p1.totalPages).toBe(3);
    expect(p1.items.length).toBe(20);
    expect(p1.items[0].id).toBe("run_045");

    // Index omits heavy HTML and raw text replies, while detail preserves them
    expect(p1.items[0].items[0].l3.html).toBeUndefined();
    expect(p1.items[0].items[0].l1.text).toBeUndefined();
    const full45 = storage.getRunById("run_045");
    expect(full45.items[0].l3.html).toBe("<html><svg></svg></html>");
    expect(full45.items[0].l1.audio.reply).toBe("Two electronic beeps");

    // Page 3 has remaining 5 items
    const p3 = storage.listHistory({ page: 3, pageSize: 20 });
    expect(p3.items.length).toBe(5);
    expect(p3.items[4].id).toBe("run_001");

    // Filtering by model, layer, and query
    const filtered = storage.listHistory({ model: "gpt-6.3-astra", layer: "l3", query: "codex" });
    expect(filtered.total).toBe(1);
    expect(filtered.items[0].id).toBe("run_040");

    // Model context lookup works for TokenAnalysis baseline matching across all runs
    const ctx = storage.getHistoryContextByModel("gpt-6.3-astra");
    expect(ctx.length).toBe(22);
    expect(ctx.some((r) => r.id === "run_040")).toBe(true);

    // Single run deletion
    expect(storage.deleteRun("run_045")).toBe(true);
    expect(storage.getRunById("run_045")).toBeNull();
    expect(storage.listHistory({ page: 1, pageSize: 20 }).totalAll).toBe(44);
  });

  test("migrates legacy history.json into history-index.json and runs/*.json", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "history.json"),
      JSON.stringify([
        {
          id: "legacy_001",
          createdAt: "2026-12-20T00:00:00.000Z",
          status: "done",
          config: { model: "gpt-6.3-astra", protocol: "responses", layers: { l1: true, l2: false, l3: true } },
          items: [
            {
              pin: "codex/1",
              provider: "codex",
              label: "1",
              official: true,
              verdict: "ok",
              verdictLabel: "正常",
              l1: { status: "ok", protocol: "responses", text: { ok: true, reply: "OK" } },
              l3: { status: "ok", protocol: "responses", html: "<html><svg/></html>" },
            },
          ],
        },
      ]),
      "utf8"
    );

    const storage = createStorage(dir);
    const page = storage.listHistory({ page: 1, pageSize: 10 });
    expect(page.total).toBe(1);
    expect(page.items[0].id).toBe("legacy_001");
    expect(page.items[0].items[0].l3.html).toBeUndefined();

    const full = storage.getRunById("legacy_001");
    expect(full.items[0].l3.html).toBe("<html><svg/></html>");
  });
});


describe("Relay Audit (20-probe deep gateway forensics)", async () => {
  const {
    MAX_AUDIT_ACCOUNTS,
    buildAuditMarkdown,
    createRelayAuditRunner,
    estimateRelayAuditCost,
    getRelayAuditMetadata,
  } = await import("../src/relay-audit.mjs");
  const { countTextTokens } = await import("../src/relay/tokenizer.mjs");

  test("exposes 7 modules, 3 presets, 20 atomic probes, and accurate token estimation", () => {
    const meta = getRelayAuditMetadata();
    expect(meta.maxAccounts).toBe(MAX_AUDIT_ACCOUNTS);
    expect(meta.maxAccounts).toBeGreaterThanOrEqual(20);
    expect(meta.modules.length).toBe(7);
    expect(meta.catalog.length).toBe(20);
    expect(Object.keys(meta.presets)).toEqual(["fast", "standard", "full"]);

    const std = estimateRelayAuditCost(meta.presets.standard.modules, {
      model: "gpt-6.3-astra",
      includeAudio: true,
    });
    const full = estimateRelayAuditCost(meta.presets.full.modules, {
      model: "gpt-6.3-astra",
      includeAudio: true,
    });
    expect(std.tokensHi).toBeLessThan(8000);
    expect(full.tokensLo).toBeGreaterThan(18000);
    expect(countTextTokens("Hello GPT-6.3 Astra", "gpt-6.3-astra")).toBeGreaterThan(0);
  });

  test("supports 4+ accounts serially, enforces safety cap, and appends accounts in place", async () => {
    const storage = createStorage(makeTempDir());
    const observedCalls = [];

    const runner = createRelayAuditRunner({
      gatewayUrl: "http://127.0.0.1:3425",
      storage,
      inspectFn: async (opts) => {
        observedCalls.push({
          model: opts.model,
          pinHeader: opts.extraHeaders?.["X-Magpie-Account"],
          magpieGatewayMode: opts.magpieGatewayMode,
          modules: opts.selectedProbes,
        });
        opts.emitEvent("session_start", {
          totalAtomicProbes: 1,
          probesPlan: [{ index: 0, key: "connectivity", label: "网关连通性", category: "streaming_wire" }],
        });
        opts.emitEvent("atomic_done", {
          key: "connectivity",
          label: "网关连通性",
          status: "pass",
          detail: "HTTP 200",
          latencyMs: 42,
        });
        return {
          model: opts.model,
          startedAtIso: new Date().toISOString(),
          finishedAtIso: new Date().toISOString(),
          durationMs: 120,
          capturedHeaders: { "content-type": "text/event-stream" },
          atomicProbes: [
            { index: 0, key: "connectivity", label: "网关连通性", category: "streaming_wire", status: "pass", detail: "HTTP 200", latencyMs: 42 },
          ],
          results: {
            stream_ttft: {
              status: "pass",
              forcedNonStreamFallback: false,
              responseModel: "gpt-6.3-astra",
              dynamics: {
                rawFirstFrameMs: 80,
                firstContentMs: 95,
                realTtftMs: 95,
                totalMs: 320,
                effectiveTps: 68,
                preContentEmptyFrames: 0,
                ttftPaddingGapMs: 15,
                isFakeTtftPadding: false,
                isBufferedPseudoStream: false,
              },
            },
          },
          ledger: {
            totalRequests: 1,
            requestsWithUsage: 1,
            totalPromptTokensReported: 40,
            totalCompletionTokensReported: 60,
            totalCachedTokensReported: 0,
            totalCacheWriteTokensReported: 0,
            estimatedOfficialUsd: 0.0027,
            honestBaselineUsd: 0.0027,
            auditedReportedUsd: 0.0027,
            overallTokenRatio: 1.0,
            pricingLabel: "GPT-6.3 Astra",
            auditEntries: [],
          },
          modelCheck: { status: "pass", matched: true, downgraded: false, samples: [] },
        };
      },
    });

    // Exceeding safety cap must throw
    const tooMany = Array.from({ length: MAX_AUDIT_ACCOUNTS + 1 }, (_, i) => ({
      pin: `a/${i + 1}`,
      provider: "a",
      label: String(i + 1),
    }));
    expect(() =>
      runner.startAudit({
        accounts: tooMany,
        model: "gpt-6.3-astra",
      })
    ).toThrow(`最多选择 ${MAX_AUDIT_ACCOUNTS} 个账号`);

    // 4 accounts in a single audit run must succeed serially
    const done4 = new Promise((resolve) => {
      const run = runner.startAudit({
        accounts: [
          { pin: "jws/k1", provider: "jws", label: "k1" },
          { pin: "jws/k2", provider: "jws", label: "k2" },
          { pin: "jws/k3", provider: "jws", label: "k3" },
          { pin: "jws/k4", provider: "jws", label: "k4" },
        ],
        model: "gpt-6.3-astra",
        preset: "fast",
      });
      runner.subscribe(run.id, (ev, data) => {
        if (ev === "run_done") resolve(data);
      });
    });

    const finalRun = await done4;
    expect(finalRun.status).toBe("done");
    expect(finalRun.items.length).toBe(4);
    expect(observedCalls.length).toBe(4);
    expect(observedCalls[0].model).toBe("jws/gpt-6.3-astra");
    expect(observedCalls[0].pinHeader).toBe("jws/k1");
    expect(observedCalls[3].pinHeader).toBe("jws/k4");
    expect(observedCalls[0].magpieGatewayMode).toBe(true);
    expect(finalRun.items[0].score).toBeGreaterThanOrEqual(95);
    expect(finalRun.items[0].grade).toBe("S");

    // Append a 5th account in place without re-running the first 4
    const appendedRun = await new Promise((resolve) => {
      const run = runner.appendAudit(finalRun.id, {
        accounts: [{ pin: "codex/main", provider: "codex", label: "main", official: true }],
      });
      runner.subscribe(run.id, (ev, data) => {
        if (ev === "run_done") resolve(data);
      });
    });
    expect(appendedRun.id).toBe(finalRun.id);
    expect(appendedRun.items.length).toBe(5);
    expect(observedCalls.length).toBe(5);
    expect(observedCalls[4].pinHeader).toBe("codex/main");
    expect(storage.getAuditRunById(finalRun.id)?.items?.length).toBe(5);

    const md = buildAuditMarkdown(appendedRun);
    expect(md).toContain("深度网关审计报告");
    expect(md).toContain("jws / k1");
    expect(md).toContain("codex / main");
    expect(md).toContain("100 / 100");

    // Stored in independent audit history
    const hist = storage.listAuditHistory();
    expect(hist.length).toBe(1);
    expect(hist[0].id).toBe(finalRun.id);
    expect(storage.getAuditRunById(finalRun.id)?.items?.[0]?.report?.score).toBe(finalRun.items[0].score);
    expect(storage.deleteAuditRun(finalRun.id)).toBe(true);
    expect(storage.listAuditHistory().length).toBe(0);
  });

  test("server exposes relay-audit asset, bootstrap metadata, context peers, and merged markdown", async () => {
    const srv = await startProbeServer({
      port: 0,
      gatewayUrl: "http://127.0.0.1:1",
      dataDir: makeTempDir(),
    });
    try {
      const controls = await fetch(`${srv.url}/controls.js`);
      expect(controls.status).toBe(200);
      expect(await controls.text()).toContain("ModelControls");
      const jsRes = await fetch(`${srv.url}/relay-audit.js`);
      expect(jsRes.status).toBe(200);
      expect(await jsRes.text()).toContain("RelayAuditUI");

      const metaRes = await fetch(`${srv.url}/api/relay-audit/meta`).then((r) => r.json());
      expect(metaRes.catalog.length).toBe(20);
      expect(metaRes.modules.length).toBe(7);
      expect(metaRes.maxAccounts).toBe(MAX_AUDIT_ACCOUNTS);

      const bootRes = await fetch(`${srv.url}/api/bootstrap`).then((r) => r.json());
      expect(bootRes.relayAudit.meta.maxAccounts).toBe(MAX_AUDIT_ACCOUNTS);
      expect(Array.isArray(bootRes.relayAudit.history)).toBe(true);

      // Seed two persisted audit runs for the same model and one for a different model
      const makeStubReport = (score) => ({
        score,
        grade: score >= 94 ? "S" : "A",
        gradeLabel: "优秀",
        verdictDetail: { authenticityLabel: "真模型", channelLabel: "直连" },
        categories: [],
        riskFlags: [],
        highlights: [],
        deductions: [],
        atomicProbes: [],
        ledger: { totalRequests: 5, totalPromptTokensReported: 100, totalCompletionTokensReported: 50, overallTokenRatio: 1.0 },
        highlightsDetail: {},
      });
      srv.storage.appendAuditRun({
        id: "audit_old_peer",
        kind: "relay_audit",
        createdAt: "2026-12-25T10:00:00.000Z",
        status: "done",
        config: { model: "gpt-6.3-astra", preset: "standard", modules: ["stream_ttft"] },
        items: [
          {
            pin: "vendor-old/k4",
            provider: "vendor-old",
            label: "k4",
            official: false,
            status: "done",
            score: 96,
            grade: "S",
            report: makeStubReport(96),
          },
        ],
      });
      srv.storage.appendAuditRun({
        id: "audit_other_model",
        kind: "relay_audit",
        createdAt: "2026-12-25T11:00:00.000Z",
        status: "done",
        config: { model: "gpt-6.2-sol", preset: "standard", modules: ["stream_ttft"] },
        items: [
          {
            pin: "vendor-sol/k1",
            provider: "vendor-sol",
            label: "k1",
            official: false,
            status: "done",
            score: 90,
            grade: "A",
            report: makeStubReport(90),
          },
        ],
      });
      srv.storage.appendAuditRun({
        id: "audit_current",
        kind: "relay_audit",
        createdAt: "2026-12-26T10:00:00.000Z",
        status: "done",
        config: { model: "gpt-6.3-astra", preset: "standard", modules: ["stream_ttft"] },
        items: [
          {
            pin: "codex/main",
            provider: "codex",
            label: "main",
            official: true,
            status: "done",
            score: 100,
            grade: "S",
            report: makeStubReport(100),
          },
        ],
      });

      const ctxRes = await fetch(
        `${srv.url}/api/relay-audit/context?model=gpt-6.3-astra&excludeRunId=audit_current`
      ).then((r) => r.json());
      expect(ctxRes.peers.length).toBe(1);
      expect(ctxRes.peers[0].item.pin).toBe("vendor-old/k4");
      expect(ctxRes.peers[0].sourceRunId).toBe("audit_old_peer");

      const mdRes = await fetch(
        `${srv.url}/api/relay-audit/audit_current/markdown?extraPins=${encodeURIComponent("vendor-old/k4")}`
      ).then((r) => r.json());
      expect(mdRes.markdown).toContain("codex / main");
      expect(mdRes.markdown).toContain("vendor-old / k4");
    } finally {
      srv.close();
    }
  });
});

describe("Per-layer and batch retry", () => {
  test("retries only L3 in place, preserves L1/L2, recalculates metrics, and supports retrying persisted runs", async () => {
    const dataDir = makeTempDir();
    const storage = createStorage(dataDir);
    let l1Calls = 0;
    let l2Calls = 0;
    let l3Calls = 0;
    let observedL3Protocol = null;

    const makeRunner = () =>
      createProbeRunner({
        gatewayUrl: "http://127.0.0.1:1",
        storage,
        l1Runner: async () => {
          l1Calls++;
          return {
            status: "ok",
            protocol: "responses",
            topP: 1,
            topPStatus: "ok",
            audioStatus: "ok",
            usage: {
              inputTokens: 100,
              outputTokens: 20,
              cachedTokens: 0,
              uncachedInputTokens: 100,
              reasoningTokens: 0,
              totalTokens: 120,
            },
            elapsedMs: 1000,
          };
        },
        l2Runner: async () => {
          l2Calls++;
          return {
            status: "ok",
            rounds: 3,
            validSamples: 3,
            usage: {
              inputTokens: 300,
              outputTokens: 60,
              cachedTokens: 0,
              uncachedInputTokens: 300,
              reasoningTokens: 0,
              totalTokens: 360,
            },
            elapsedMs: 2000,
          };
        },
        l3Runner: async ({ protocol }) => {
          l3Calls++;
          observedL3Protocol = protocol;
          if (l3Calls === 1) {
            return { status: "error", error: "Timeout after 150000ms", elapsedMs: 150000 };
          }
          return {
            status: "ok",
            protocol,
            html: "<!doctype html><html><body><svg><circle r='5'/></svg></body></html>",
            stats: { hasSvg: true, hasAnimation: true, svgElements: 1, lineCount: 1 },
            usage: {
              inputTokens: 500,
              outputTokens: 400,
              cachedTokens: 0,
              uncachedInputTokens: 500,
              reasoningTokens: 100,
              totalTokens: 900,
            },
            elapsedMs: 5000,
          };
        },
      });

    const runner1 = makeRunner();
    const initialRun = await new Promise((resolve) => {
      const run = runner1.startRun({
        accounts: [{ pin: "codex/1", provider: "codex", label: "acc1", official: true }],
        model: "gpt-6.3-astra",
        protocol: "auto",
        layers: { l1: true, l2: true, l3: true },
      });
      runner1.subscribe(run.id, (ev, data) => {
        if (ev === "run_done") resolve(data);
      });
    });

    expect(initialRun.items[0].verdict).toBe("error");
    expect(initialRun.items[0].l1.status).toBe("ok");
    expect(initialRun.items[0].l2.status).toBe("ok");
    expect(initialRun.items[0].l3.status).toBe("error");

    // Retry only L3 on a fresh runner instance (loaded from persisted storage)
    const runner2 = makeRunner();
    const retriedRun = await new Promise((resolve) => {
      const run = runner2.retryRun(initialRun.id, {
        targets: [{ pin: "codex/1", layers: ["l3"] }],
      });
      runner2.subscribe(run.id, (ev, data) => {
        if (ev === "run_done") resolve(data);
      });
    });

    expect(l1Calls).toBe(1);
    expect(l2Calls).toBe(1);
    expect(l3Calls).toBe(2);
    expect(observedL3Protocol).toBe("responses");
    expect(retriedRun.id).toBe(initialRun.id);
    expect(retriedRun.items[0].verdict).toBe("ok");
    expect(retriedRun.items[0].verdictLabel).toBe("正常");
    expect(retriedRun.items[0].l3.status).toBe("ok");
    expect(retriedRun.items[0].usage.totalTokens).toBe(120 + 360 + 900);
    expect(retriedRun.items[0].elapsedMs).toBe(1000 + 2000 + 5000);
    expect(storage.getHistory().length).toBe(1);
    expect(storage.getRunById(initialRun.id)?.items?.[0]?.verdict).toBe("ok");
  });

  test("HTTP POST /api/probe/:runId/retry retries failed L3 and updates run in place", async () => {
    let l3Attempt = 0;
    const mockGateway = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/v1/responses") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const content = body.input?.[0]?.content || [];
        const hasAudio = content.some((p) => p.type === "input_audio");
        const promptText = content.find((p) => p.type === "input_text")?.text || "";
        const isL3 = promptText.includes("RETRY_L3_TEST");

        if (isL3) {
          l3Attempt++;
          if (l3Attempt === 1) {
            res.writeHead(504, { "Content-Type": "text/plain" });
            res.end("Gateway Timeout");
            return;
          }
        }

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const reply = hasAudio
          ? "A short high-pitched electronic beep."
          : isL3
          ? "<!doctype html><html><style>@keyframes spin{to{transform:rotate(1turn)}}</style><body><svg><circle cx='10' cy='10' r='5'/></svg></body></html>"
          : "OK";
        res.write(
          `data: ${JSON.stringify({
            type: "response.created",
            response: { model: body.model, top_p: 1.0, service_tier: "default" },
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: reply })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              model: body.model,
              top_p: 1.0,
              service_tier: "default",
              usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
            },
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise((r) => mockGateway.listen(0, "127.0.0.1", r));
    const gwPort = mockGateway.address().port;

    const srv = await startProbeServer({
      port: 0,
      gatewayUrl: `http://127.0.0.1:${gwPort}`,
      dataDir: makeTempDir(),
    });

    try {
      const started = await fetch(`${srv.url}/api/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accounts: [{ pin: "codex/acc1", provider: "codex", label: "demo", official: true }],
          model: "gpt-6.3-astra",
          protocol: "responses",
          l12Effort: "low",
          l3Effort: "medium",
          l3Prompt: "RETRY_L3_TEST",
          layers: { l1: true, l2: false, l3: true },
        }),
      }).then((r) => r.json());

      // Wait for initial run completion
      let runState = null;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 40));
        const polled = await fetch(`${srv.url}/api/probe/${started.runId}`).then((r) => r.json());
        if (polled.run.status !== "running") {
          runState = polled.run;
          break;
        }
      }
      expect(runState.items[0].l1.status).toBe("ok");
      expect(runState.items[0].l3.status).toBe("error");
      expect(runState.items[0].verdict).toBe("error");

      // Trigger L3 retry via HTTP
      const retryRes = await fetch(`${srv.url}/api/probe/${started.runId}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targets: [{ pin: "codex/acc1", layers: ["l3"] }] }),
      });
      expect(retryRes.status).toBe(200);

      let retriedState = null;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 40));
        const polled = await fetch(`${srv.url}/api/probe/${started.runId}`).then((r) => r.json());
        if (polled.run.status !== "running") {
          retriedState = polled.run;
          break;
        }
      }
      expect(retriedState.items[0].l1.status).toBe("ok");
      expect(retriedState.items[0].l3.status).toBe("ok");
      expect(retriedState.items[0].verdict).toBe("ok");

      // Missing run returns 404
      const missingRes = await fetch(`${srv.url}/api/probe/not_exists/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targets: [{ pin: "codex/acc1", layers: ["l3"] }] }),
      });
      expect(missingRes.status).toBe(404);
    } finally {
      srv.close();
      mockGateway.close();
    }
  });
});

describe("L3 streaming idle timeout and hard cap", () => {
  test("keeps alive past idleTimeoutMs when SSE chunks arrive steadily, and aborts when stream stalls", async () => {
    let mode = "steady";
    const mockGateway = http.createServer(async (req, res) => {
      for await (const _ of req) {}
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          type: "response.created",
          response: { model: "gpt-6.3-astra" },
        })}\n\n`
      );

      if (mode === "steady") {
        const chunks = [
          "<!doctype html><html><body>",
          "<svg><circle cx='10' cy='10' r='5'/>",
          "</svg></body></html>",
        ];
        for (const chunk of chunks) {
          await new Promise((r) => setTimeout(r, 45));
          res.write(
            `data: ${JSON.stringify({ type: "response.output_text.delta", delta: chunk })}\n\n`
          );
        }
        await new Promise((r) => setTimeout(r, 45));
        res.write(
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              model: "gpt-6.3-astra",
              usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
            },
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
      } else {
        // Stall after initial event until client aborts
        req.on("close", () => {
          if (!res.writableEnded) res.end();
        });
      }
    });

    await new Promise((r) => mockGateway.listen(0, "127.0.0.1", r));
    const gwPort = mockGateway.address().port;

    try {
      // Total stream duration ~180ms > idleTimeoutMs (100ms), must succeed because chunks reset idle timer
      mode = "steady";
      const okRes = await runL3Visual({
        gatewayUrl: `http://127.0.0.1:${gwPort}`,
        provider: "codex",
        pin: "codex/1",
        model: "gpt-6.3-astra",
        protocol: "responses",
        idleTimeoutMs: 100,
        timeoutMs: 2000,
      });
      expect(okRes.status).toBe("ok");
      expect(okRes.stats.hasSvg).toBe(true);

      // Stalled stream must abort promptly at idleTimeoutMs with clear message
      mode = "stall";
      const stallRes = await runL3Visual({
        gatewayUrl: `http://127.0.0.1:${gwPort}`,
        provider: "codex",
        pin: "codex/1",
        model: "gpt-6.3-astra",
        protocol: "responses",
        idleTimeoutMs: 100,
        timeoutMs: 2000,
      });
      expect(stallRes.status).toBe("error");
      expect(stallRes.error).toContain("Stream idle timeout after 100ms");
    } finally {
      mockGateway.close();
    }
  });
});

describe("Codex protocol baseline & idle memory release", () => {
  test("recognizes modern ~3558 tok Codex instructions baseline when System/multi-turn intact and delta is constant", () => {
    expect(
      isCodexProtocolBaseline({
        canaryOk: true,
        multiTurnOk: true,
        hiddenPromptTokenDelta: 3558,
        canaryPromptDelta: 3540,
      })
    ).toBe(true);

    // Must still reject when System instruction is lost (e.g. overwritten)
    expect(
      isCodexProtocolBaseline({
        canaryOk: false,
        multiTurnOk: true,
        hiddenPromptTokenDelta: 3474,
        canaryPromptDelta: 3470,
      })
    ).toBe(false);

    // Must reject when delta scales significantly instead of staying constant
    expect(
      isCodexProtocolBaseline({
        canaryOk: true,
        multiTurnOk: true,
        hiddenPromptTokenDelta: 3558,
        canaryPromptDelta: 4500,
      })
    ).toBe(false);
  });

  test("releases cached tokenizers and detector cleanly and reloads on demand", () => {
    const n1 = countTextTokens("hello codex baseline", "gpt-6.3-astra");
    expect(n1).toBeGreaterThan(0);
    releaseTokenizers();
    releaseDetector();
    const n2 = countTextTokens("hello codex baseline", "gpt-6.3-astra");
    expect(n2).toBe(n1);
  });
});
