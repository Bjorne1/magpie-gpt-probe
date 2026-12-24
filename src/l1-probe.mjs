import {
  buildGatewayHeaders,
  consumeSseStream,
  extractUsageSummary,
  mergeUsage,
  qualifyModel,
  readErrorBody,
} from "./gateway.mjs";
import { PROBE_WAV_BASE64, PROBE_WAV_DATA_URI } from "./wav.mjs";

const AUDIO_REFUSAL_RE =
  /(cannot\s+(hear|listen|process|access|play)\s+(the\s+)?audio|no\s+audio(\s+file|\s+attached|\s+provided)?|didn['’]t\s+receive\s+any\s+audio|unable\s+to\s+(hear|process)\s+audio|没有收到音频|无法(听|处理|解析|播放)音频|看不到.*音频|没有.*音频)/i;

const RESPONSES_UNSUPPORTED_RE =
  /(not\s+found|unsupported\s+(path|endpoint)|invalid\s+url|404|method\s+not\s+allowed|responses\s+api\s+is\s+not\s+supported)/i;

function isTopPOk(val) {
  return typeof val === "number" && Number.isFinite(val) && Math.abs(val - 1.0) < 1e-9;
}

function buildResponsesBody({ qualifiedModel, effort, withAudio }) {
  const content = [
    {
      type: "input_text",
      text: withAudio
        ? "What do you hear in this audio? Reply in under 12 words."
        : "Reply with OK only.",
    },
  ];
  if (withAudio) {
    content.push({
      type: "input_audio",
      audio_url: PROBE_WAV_DATA_URI,
    });
  }
  const body = {
    model: qualifiedModel,
    instructions: withAudio
      ? "Briefly describe what you hear in the audio in under 12 words."
      : "Reply with OK.",
    input: [{ type: "message", role: "user", content }],
    store: false,
    stream: true,
  };
  if (effort && effort !== "none") {
    body.reasoning = { effort };
  }
  return body;
}

function buildChatBody({ qualifiedModel, effort, withAudio }) {
  const content = withAudio
    ? [
        {
          type: "text",
          text: "What do you hear in this audio? Briefly describe it in under 12 words.",
        },
        {
          type: "input_audio",
          input_audio: {
            data: PROBE_WAV_BASE64,
            format: "wav",
          },
        },
      ]
    : "Reply with OK only.";

  const body = {
    model: qualifiedModel,
    messages: [{ role: "user", content }],
    stream: true,
    stream_options: { include_usage: true },
  };
  if (effort && effort !== "none") {
    body.reasoning_effort = effort;
  }
  return body;
}

async function runSingleL1Request({
  gatewayUrl,
  apiKey,
  pin,
  qualifiedModel,
  protocol,
  effort,
  withAudio,
  timeoutMs = 30000,
  signal,
}) {
  const startedAt = Date.now();
  const isResponses = protocol === "responses";
  const url = `${gatewayUrl}${isResponses ? "/v1/responses" : "/v1/chat/completions"}`;
  const body = isResponses
    ? buildResponsesBody({ qualifiedModel, effort, withAudio })
    : buildChatBody({ qualifiedModel, effort, withAudio });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
  const onOuterAbort = () => ctrl.abort(signal.reason || new Error("Cancelled"));
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      return { ok: false, httpStatus: 0, error: "Cancelled", elapsedMs: 0, protocol };
    }
    signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: buildGatewayHeaders({ apiKey, pin, acceptSse: true }),
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });

    if (!res.ok) {
      const errMsg = await readErrorBody(res);
      return {
        ok: false,
        httpStatus: res.status,
        error: errMsg || `HTTP ${res.status}`,
        elapsedMs: Date.now() - startedAt,
        protocol,
      };
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    let reply = "";
    let topPCreated = null;
    let topPCompleted = null;
    let temperature = null;
    let serviceTier = null;
    let responseModel = null;
    let usage = null;
    let streamError = null;
    let firstByteMs = null;

    if (contentType.includes("text/event-stream")) {
      await consumeSseStream(
        res,
        (ev) => {
          if (firstByteMs === null) firstByteMs = Date.now() - startedAt;
          if (isResponses) {
            const type = ev.type;
            if (type === "response.output_text.delta" && typeof ev.delta === "string") {
              reply += ev.delta;
            } else if (type === "response.created" && ev.response) {
              const r = ev.response;
              if (typeof r.top_p === "number") topPCreated = r.top_p;
              if (typeof r.temperature === "number") temperature = r.temperature;
              if (r.service_tier) serviceTier = r.service_tier;
              if (r.model) responseModel = r.model;
            } else if (type === "response.completed" && ev.response) {
              const r = ev.response;
              if (typeof r.top_p === "number") topPCompleted = r.top_p;
              if (typeof r.temperature === "number") temperature = r.temperature;
              if (r.service_tier) serviceTier = r.service_tier;
              if (r.model) responseModel = r.model;
              if (r.usage) usage = extractUsageSummary(r.usage);
              if (!reply && Array.isArray(r.output)) {
                for (const item of r.output) {
                  for (const part of item.content || []) {
                    if (typeof part.text === "string") reply += part.text;
                  }
                }
              }
            } else if (type === "error" || type === "response.failed") {
              streamError =
                ev.error?.message ||
                ev.response?.error?.message ||
                ev.message ||
                JSON.stringify(ev).slice(0, 300);
            }
          } else {
            // Chat Completions SSE
            if (ev.model && !responseModel) responseModel = ev.model;
            if (ev.service_tier) serviceTier = ev.service_tier;
            if (typeof ev.top_p === "number") topPCompleted = ev.top_p;
            if (ev.usage) usage = extractUsageSummary(ev.usage);
            const delta = ev.choices?.[0]?.delta?.content;
            if (typeof delta === "string") reply += delta;
            if (ev.error) {
              streamError = ev.error.message || JSON.stringify(ev.error).slice(0, 300);
            }
          }
        },
        ctrl.signal
      );
    } else {
      // Non-streaming JSON fallback if proxy ignored stream:true
      const json = await res.json().catch(() => null);
      firstByteMs = Date.now() - startedAt;
      if (json?.error) {
        streamError = json.error.message || JSON.stringify(json.error).slice(0, 300);
      } else if (isResponses && json) {
        responseModel = json.model || null;
        if (typeof json.top_p === "number") topPCompleted = json.top_p;
        if (typeof json.temperature === "number") temperature = json.temperature;
        serviceTier = json.service_tier || null;
        usage = extractUsageSummary(json.usage);
        if (typeof json.output_text === "string") {
          reply = json.output_text;
        } else if (Array.isArray(json.output)) {
          for (const item of json.output) {
            for (const part of item.content || []) {
              if (typeof part.text === "string") reply += part.text;
            }
          }
        }
      } else if (json) {
        responseModel = json.model || null;
        serviceTier = json.service_tier || null;
        usage = extractUsageSummary(json.usage);
        reply = json.choices?.[0]?.message?.content || "";
      }
    }

    const topP = topPCompleted ?? topPCreated;
    return {
      ok: !streamError,
      httpStatus: res.status,
      protocol,
      reply: reply.trim(),
      topP,
      topPCreated,
      topPCompleted,
      temperature,
      serviceTier,
      responseModel,
      usage,
      firstByteMs,
      elapsedMs: Date.now() - startedAt,
      error: streamError,
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: 0,
      protocol,
      error: String(err?.message || err),
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

export function evaluateL1Verdict(textRes, audioRes, protocol) {
  // Evaluate top_p
  const topPValues = [textRes?.topP, audioRes?.topP].filter(
    (v) => typeof v === "number" && Number.isFinite(v)
  );
  let topPStatus = "na";
  if (topPValues.length > 0) {
    topPStatus = topPValues.every(isTopPOk) ? "ok" : "degraded";
  } else if (protocol === "responses" && textRes?.ok) {
    topPStatus = "missing";
  }

  // Evaluate audio
  let audioStatus = "skipped";
  let audioReason = "";
  if (audioRes) {
    if (audioRes.ok && audioRes.reply) {
      if (AUDIO_REFUSAL_RE.test(audioRes.reply)) {
        audioStatus = "degraded";
        audioReason = "模型回复无法听见/未收到音频（上游可能剥离了音频载荷）";
      } else {
        audioStatus = "ok";
      }
    } else if (
      [400, 415, 422].includes(audioRes.httpStatus) ||
      /audio|modality|unsupported/i.test(audioRes.error || "")
    ) {
      audioStatus = "degraded";
      audioReason = audioRes.error || `HTTP ${audioRes.httpStatus} 拒收音频`;
    } else {
      audioStatus = "error";
      audioReason = audioRes.error || "音频探针请求失败";
    }
  }

  // Overall L1 verdict
  let status = "error";
  const reasons = [];

  if (!textRes?.ok) {
    status = "error";
    reasons.push(`文本探针失败: ${textRes?.error || `HTTP ${textRes?.httpStatus}`}`);
  } else if (topPStatus === "degraded" || audioStatus === "degraded") {
    status = "degraded";
    if (topPStatus === "degraded") {
      reasons.push(`top_p 偏移 (${topPValues.join(" / ")} ≠ 1.0)`);
    }
    if (audioStatus === "degraded") {
      reasons.push(`音频探针异常: ${audioReason}`);
    }
  } else if (audioStatus === "ok") {
    status = "ok";
    if (topPStatus === "ok") {
      reasons.push("top_p=1.0 且原生音频识别正常");
    } else {
      reasons.push("原生音频识别正常（接口未返回 top_p 字段）");
    }
  } else {
    status = "error";
    reasons.push(audioReason || "探针未完成");
  }

  return {
    status, // "ok" | "degraded" | "error"
    topPStatus,
    topP: topPValues[0] ?? null,
    audioStatus,
    reasons,
  };
}

export async function runL1Probe({
  gatewayUrl,
  apiKey = "",
  provider,
  pin,
  model,
  protocol = "responses",
  effort = "low",
  signal,
  onProgress,
}) {
  const startedAt = Date.now();
  const qualifiedModel = qualifyModel(provider, model);
  let activeProtocol = protocol === "chat" ? "chat" : "responses";

  onProgress?.({ stage: "l1", step: "text", message: `发送文本探针 (${activeProtocol})…` });
  let textRes = await runSingleL1Request({
    gatewayUrl,
    apiKey,
    pin,
    qualifiedModel,
    protocol: activeProtocol,
    effort,
    withAudio: false,
    signal,
  });

  // Auto-fallback from Responses to Chat if endpoint unsupported
  if (
    !textRes.ok &&
    protocol === "auto" &&
    activeProtocol === "responses" &&
    ([404, 405, 501].includes(textRes.httpStatus) ||
      RESPONSES_UNSUPPORTED_RE.test(textRes.error || ""))
  ) {
    activeProtocol = "chat";
    onProgress?.({ stage: "l1", step: "text", message: "Responses 不支持，自动回退 Chat…" });
    textRes = await runSingleL1Request({
      gatewayUrl,
      apiKey,
      pin,
      qualifiedModel,
      protocol: activeProtocol,
      effort,
      withAudio: false,
      signal,
    });
  }

  let audioRes = null;
  if (textRes.ok && !signal?.aborted) {
    onProgress?.({ stage: "l1", step: "audio", message: "发送 0.5s 双音 WAV 音频探针…" });
    audioRes = await runSingleL1Request({
      gatewayUrl,
      apiKey,
      pin,
      qualifiedModel,
      protocol: activeProtocol,
      effort,
      withAudio: true,
      signal,
    });
  }

  const verdict = evaluateL1Verdict(textRes, audioRes, activeProtocol);
  const usage = mergeUsage(textRes?.usage, audioRes?.usage);

  return {
    ...verdict,
    protocol: activeProtocol,
    model: qualifiedModel,
    responseModel: audioRes?.responseModel || textRes?.responseModel || null,
    serviceTier: audioRes?.serviceTier || textRes?.serviceTier || null,
    temperature: textRes?.temperature ?? null,
    text: textRes,
    audio: audioRes,
    usage,
    elapsedMs: Date.now() - startedAt,
  };
}
