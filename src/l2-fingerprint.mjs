import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_DATA_URLS,
  generateChallenges,
  loadDetector,
  parseNumbers,
} from "lmfpd-sdk";
import {
  buildGatewayHeaders,
  consumeSseStream,
  createStreamTimeoutController,
  extractUsageSummary,
  mergeUsage,
  qualifyModel,
  readErrorBody,
} from "./gateway.mjs";

let cachedDetectorPromise = null;
let cachedBankPath = null;
let detectorIdleTimer = null;
const DETECTOR_IDLE_MS = 5 * 60 * 1000;

export function releaseDetector() {
  cachedDetectorPromise = null;
  cachedBankPath = null;
  if (detectorIdleTimer) {
    clearTimeout(detectorIdleTimer);
    detectorIdleTimer = null;
  }
}

function scheduleDetectorIdleRelease() {
  if (detectorIdleTimer) clearTimeout(detectorIdleTimer);
  detectorIdleTimer = setTimeout(() => {
    cachedDetectorPromise = null;
    cachedBankPath = null;
    detectorIdleTimer = null;
  }, DETECTOR_IDLE_MS);
  detectorIdleTimer.unref?.();
}

export function getBankStatus(dataDir) {
  const cachePath = join(dataDir, "lmfpd-data.bin");
  if (!existsSync(cachePath)) {
    return {
      cached: false,
      cachePath,
      sizeBytes: 0,
      updatedAt: null,
      loaded: false,
    };
  }
  const st = statSync(cachePath);
  return {
    cached: true,
    cachePath,
    sizeBytes: st.size,
    updatedAt: st.mtime.toISOString(),
    loaded: Boolean(cachedDetectorPromise && cachedBankPath === cachePath),
  };
}

export async function ensureDetector(dataDir, { forceRefresh = false } = {}) {
  const cachePath = join(dataDir, "lmfpd-data.bin");
  if (forceRefresh || !cachedDetectorPromise || cachedBankPath !== cachePath) {
    cachedBankPath = cachePath;
    cachedDetectorPromise = loadDetector({
      source: DEFAULT_DATA_URLS,
      cache: cachePath,
      ttl: forceRefresh ? 0 : 86400,
    }).catch((err) => {
      cachedDetectorPromise = null;
      throw err;
    });
  }
  scheduleDetectorIdleRelease();
  return cachedDetectorPromise;
}

function normalizeModelId(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/^[^/]+\//, "")
    .replace(/[^a-z0-9]+/g, "");
}

function evaluateFingerprintMatch(declaredModel, analysis) {
  if (!analysis || (analysis.decision !== "scored" && analysis.decision !== "partial")) {
    return {
      status: "inconclusive",
      matchedDeclared: false,
      summary:
        analysis?.decision === "not_model"
          ? "输出序列不符合真实大模型分布特征"
          : "有效样本不足，无法给出指纹排名",
    };
  }

  const targetNorm = normalizeModelId(declaredModel);
  const top = analysis.results?.[0];
  const top3 = (analysis.results || []).slice(0, 3);

  const matchOne = (cand) => {
    if (!cand) return false;
    const mNorm = normalizeModelId(cand.model);
    const dNorm = normalizeModelId(cand.display_name);
    return (
      mNorm === targetNorm ||
      dNorm === targetNorm ||
      (targetNorm.length >= 5 && (mNorm.includes(targetNorm) || targetNorm.includes(mNorm)))
    );
  };

  if (matchOne(top)) {
    const probText =
      typeof top.probability === "number" ? ` (${(top.probability * 100).toFixed(1)}%)` : "";
    return {
      status: "ok",
      matchedDeclared: true,
      summary: `Top-1 匹配 ${top.display_name || top.model}${probText}`,
    };
  }

  const inTop3 = top3.find(matchOne);
  if (inTop3) {
    return {
      status: "ok",
      matchedDeclared: true,
      summary: `目标位于前三候选（Top-1 为 ${top?.display_name || top?.model}）`,
    };
  }

  const probText =
    typeof top?.probability === "number" ? ` (${(top.probability * 100).toFixed(1)}%)` : "";
  return {
    status: "mismatch",
    matchedDeclared: false,
    summary: `指纹最接近 ${top?.display_name || top?.model || "未知"}${probText}，与宣称模型存在偏差`,
  };
}

async function runChallengeRequest({
  gatewayUrl,
  apiKey,
  pin,
  qualifiedModel,
  protocol,
  effort,
  challenge,
  timeoutMs = 180000,
  idleTimeoutMs = 60000,
  signal,
  onChunk,
}) {
  const startedAt = Date.now();
  const isResponses = protocol === "responses";
  const url = `${gatewayUrl}${isResponses ? "/v1/responses" : "/v1/chat/completions"}`;

  const body = isResponses
    ? {
        model: qualifiedModel,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: challenge.prompt }] }],
        store: false,
        stream: true,
        ...(effort && effort !== "none" ? { reasoning: { effort } } : {}),
      }
    : {
        model: qualifiedModel,
        messages: [{ role: "user", content: challenge.prompt }],
        stream: true,
        stream_options: { include_usage: true },
        ...(effort && effort !== "none" ? { reasoning_effort: effort } : {}),
      };

  if (signal?.aborted) {
    return {
      id: challenge.id,
      expected_count: challenge.expected_count,
      state: "cancelled",
      count: 0,
      text: "",
      error: "Cancelled",
      elapsedMs: 0,
    };
  }

  const timeoutCtrl = createStreamTimeoutController({
    idleTimeoutMs,
    maxTimeoutMs: timeoutMs,
    signal,
  });

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: buildGatewayHeaders({ apiKey, pin, acceptSse: true }),
      body: JSON.stringify(body),
      signal: timeoutCtrl.signal,
    });
    timeoutCtrl.touch();

    if (!res.ok) {
      const errMsg = await readErrorBody(res);
      return {
        id: challenge.id,
        expected_count: challenge.expected_count,
        state: "failed",
        httpStatus: res.status,
        count: 0,
        text: "",
        error: errMsg || `HTTP ${res.status}`,
        elapsedMs: Date.now() - startedAt,
      };
    }

    let rawText = "";
    let usage = null;
    let responseModel = null;
    let streamError = null;
    let truncated = false;
    let firstByteMs = null;
    let charsSinceCheck = 0;

    const minCharsBeforeEarlyStop = challenge.expected_count * 2;
    const contentType = (res.headers.get("content-type") || "").toLowerCase();

    if (contentType.includes("text/event-stream")) {
      await consumeSseStream(
        res,
        (ev) => {
          if (firstByteMs === null) firstByteMs = Date.now() - startedAt;
          let delta = "";
          if (isResponses) {
            if (ev.type === "response.output_text.delta" && typeof ev.delta === "string") {
              delta = ev.delta;
            } else if (ev.type === "response.completed" && ev.response) {
              responseModel = ev.response.model || responseModel;
              if (ev.response.usage) usage = extractUsageSummary(ev.response.usage);
            } else if (ev.type === "response.created" && ev.response?.model) {
              responseModel = ev.response.model;
            } else if (ev.type === "error" || ev.type === "response.failed") {
              streamError =
                ev.error?.message ||
                ev.response?.error?.message ||
                ev.message ||
                "Stream failed";
            }
          } else {
            if (ev.model && !responseModel) responseModel = ev.model;
            if (ev.usage) usage = extractUsageSummary(ev.usage);
            const c = ev.choices?.[0]?.delta?.content;
            if (typeof c === "string") delta = c;
            if (ev.error) streamError = ev.error.message || "Stream error";
          }

          if (delta) {
            rawText += delta;
            charsSinceCheck += delta.length;
            // Update progress as numbers stream in; wait for stream completion so usage is captured.
            // Only hard-stop if the model runs wildly past 2x expected_count.
            if (charsSinceCheck >= 32) {
              charsSinceCheck = 0;
              const nums = parseNumbers(rawText);
              onChunk?.(Math.min(nums.length, challenge.expected_count));
              if (nums.length >= challenge.expected_count * 2) {
                truncated = true;
                return false;
              }
            }
          }
          return true;
        },
        timeoutCtrl.signal,
        timeoutCtrl.touch
      );
    } else {
      const json = await res.json().catch(() => null);
      firstByteMs = Date.now() - startedAt;
      if (isResponses && json) {
        responseModel = json.model || null;
        usage = extractUsageSummary(json.usage);
        rawText =
          json.output_text ||
          (json.output || [])
            .flatMap((it) => it.content || [])
            .map((p) => p.text || "")
            .join("");
      } else if (json) {
        responseModel = json.model || null;
        usage = extractUsageSummary(json.usage);
        rawText = json.choices?.[0]?.message?.content || "";
      }
    }

    const nums = parseNumbers(rawText).slice(0, challenge.expected_count);
    const minNeeded = Math.max(80, Math.ceil(challenge.expected_count * 0.55));
    const scoredText = nums.join(" ");

    if (streamError && nums.length < minNeeded) {
      return {
        id: challenge.id,
        expected_count: challenge.expected_count,
        state: "failed",
        count: nums.length,
        text: scoredText,
        responseModel,
        usage,
        firstByteMs,
        elapsedMs: Date.now() - startedAt,
        error: streamError,
      };
    }

    return {
      id: challenge.id,
      expected_count: challenge.expected_count,
      state: truncated ? "truncated" : "complete",
      valid: nums.length >= minNeeded,
      count: nums.length,
      text: scoredText,
      responseModel,
      usage,
      firstByteMs,
      elapsedMs: Date.now() - startedAt,
      error: nums.length >= minNeeded ? null : `有效数字不足 (${nums.length}/${minNeeded})`,
    };
  } catch (err) {
    const realErr = timeoutCtrl.getAbortError(err);
    return {
      id: challenge.id,
      expected_count: challenge.expected_count,
      state: signal?.aborted ? "cancelled" : "failed",
      count: 0,
      text: "",
      elapsedMs: Date.now() - startedAt,
      error: String(realErr?.message || realErr),
    };
  } finally {
    timeoutCtrl.cleanup();
  }
}

export async function runL2Fingerprint({
  dataDir,
  gatewayUrl,
  apiKey = "",
  provider,
  pin,
  model,
  protocol = "responses",
  effort = "low",
  rounds = 3,
  signal,
  onProgress,
}) {
  const startedAt = Date.now();
  const count = rounds === 1 ? 1 : 3;
  const qualifiedModel = qualifyModel(provider, model);
  const activeProtocol = protocol === "chat" ? "chat" : "responses";

  onProgress?.({ stage: "l2", step: "bank", message: "加载 Dubias 本地指纹参考库…" });
  const detector = await ensureDetector(dataDir);

  if (signal?.aborted) {
    return { status: "error", error: "Cancelled", elapsedMs: Date.now() - startedAt };
  }

  const challenges = generateChallenges(count);
  onProgress?.({
    stage: "l2",
    step: "sampling",
    message: `并行发送 ${count} 轮指纹挑战（流式早停）…`,
  });

  const progressCounts = new Array(count).fill(0);
  const samples = await Promise.all(
    challenges.map((challenge, idx) =>
      runChallengeRequest({
        gatewayUrl,
        apiKey,
        pin,
        qualifiedModel,
        protocol: activeProtocol,
        effort,
        challenge,
        signal,
        onChunk: (n) => {
          progressCounts[idx] = n;
          onProgress?.({
            stage: "l2",
            step: "sampling",
            message: `指纹采样中 (${progressCounts.map((c, i) => `#${i + 1}:${c}`).join(" / ")})`,
          });
        },
      })
    )
  );

  const validOutputs = samples
    .filter((s) => s.valid && s.text)
    .map((s) => ({ text: s.text, expected_count: s.expected_count }));

  const usage = mergeUsage(...samples.map((s) => s.usage));

  if (validOutputs.length === 0) {
    const firstErr = samples.find((s) => s.error)?.error || "全部采样均未返回足够数字";
    return {
      status: "error",
      summary: `L2 采样失败: ${firstErr}`,
      error: firstErr,
      rounds: count,
      validSamples: 0,
      bankBuiltAt: detector.builtAt,
      topCandidates: [],
      samples: samples.map(({ text: _t, ...rest }) => rest),
      usage,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const analysis = detector.analyze(validOutputs, { strict: false });
  const match = evaluateFingerprintMatch(model, analysis);

  return {
    status: match.status, // "ok" | "mismatch" | "inconclusive" | "error"
    protocol: activeProtocol,
    matchedDeclared: match.matchedDeclared,
    summary: match.summary,
    decision: analysis.decision,
    prediction: analysis.prediction,
    predictionName: analysis.prediction_name,
    familyPrediction: analysis.family_prediction_name || analysis.family_prediction,
    probability: analysis.probability,
    probabilityStatus: analysis.probability_status,
    usedOutputs: analysis.used_outputs,
    rounds: count,
    validSamples: validOutputs.length,
    bankBuiltAt: detector.builtAt,
    topCandidates: (analysis.results || []).slice(0, 5).map((r) => ({
      model: r.model,
      displayName: r.display_name,
      family: r.family_name || r.family,
      score: Number(r.score?.toFixed?.(4) ?? r.score),
      probability: typeof r.probability === "number" ? r.probability : null,
    })),
    sequence: analysis.sequence,
    samples: samples.map(({ text: _t, ...rest }) => rest),
    usage,
    elapsedMs: Date.now() - startedAt,
  };
}
