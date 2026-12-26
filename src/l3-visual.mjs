import { DEFAULT_L3_PROMPT } from "./config.mjs";
import {
  buildGatewayHeaders,
  consumeSseStream,
  createStreamTimeoutController,
  extractUsageSummary,
  qualifyModel,
  readErrorBody,
} from "./gateway.mjs";

export function extractHtmlArtifact(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return "";

  // 1. Prefer fenced ```html ... ``` or ``` ... ``` block containing html/svg
  const fenceRe = /```(?:html|htm|svg)?\s*\r?\n([\s\S]*?)```/gi;
  let bestBlock = "";
  let m;
  while ((m = fenceRe.exec(text)) !== null) {
    const candidate = m[1].trim();
    if (candidate.length > bestBlock.length && /<(?:!doctype|html|svg)\b/i.test(candidate)) {
      bestBlock = candidate;
    }
  }
  if (bestBlock) {
    return wrapIfBareSvg(bestBlock);
  }

  // 2. Look for raw <!DOCTYPE html> ... </html> or <html> ... </html>
  const docStart = text.search(/<!doctype\s+html\b|<html\b/i);
  if (docStart >= 0) {
    const endIdx = text.toLowerCase().lastIndexOf("</html>");
    return endIdx > docStart ? text.slice(docStart, endIdx + 7).trim() : text.slice(docStart).trim();
  }

  // 3. Look for bare <svg ...> ... </svg>
  const svgStart = text.search(/<svg\b/i);
  if (svgStart >= 0) {
    const endIdx = text.toLowerCase().lastIndexOf("</svg>");
    const svg = endIdx > svgStart ? text.slice(svgStart, endIdx + 6).trim() : text.slice(svgStart).trim();
    return wrapIfBareSvg(svg);
  }

  return text;
}

function wrapIfBareSvg(code) {
  if (/<html\b|<!doctype\s+html\b/i.test(code)) return code;
  if (/<svg\b/i.test(code)) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>html,body{margin:0;height:100%;display:grid;place-items:center;background:#f8fafc;overflow:hidden}svg{max-width:100%;max-height:100%}</style>
</head>
<body>${code}</body>
</html>`;
  }
  return code;
}

export function inspectHtmlArtifact(html) {
  const content = String(html || "");
  const hasSvg = /<svg\b/i.test(content);
  const isClosed = /<\/html>\s*$/i.test(content) || /<\/svg>\s*$/i.test(content);
  const hasAnimation =
    /@keyframes\b|<animate(?:Transform|Motion)?\b|requestAnimationFrame\b|setInterval\b|\banimation\s*:/i.test(
      content
    );
  const svgElements = (
    content.match(/<(?:path|circle|ellipse|rect|line|polygon|polyline|g)\b/gi) || []
  ).length;
  const lineCount = content ? content.split(/\r?\n/).length : 0;
  const byteLength = Buffer.byteLength(content, "utf8");

  return {
    hasSvg,
    hasAnimation,
    isClosed,
    svgElements,
    lineCount,
    byteLength,
  };
}

export async function runL3Visual({
  gatewayUrl,
  apiKey = "",
  provider,
  pin,
  model,
  protocol = "responses",
  effort = "medium",
  prompt = DEFAULT_L3_PROMPT,
  timeoutMs = 600000,
  idleTimeoutMs = 90000,
  signal,
  onProgress,
}) {
  const startedAt = Date.now();
  const qualifiedModel = qualifyModel(provider, model);
  const isResponses = protocol !== "chat";
  const url = `${gatewayUrl}${isResponses ? "/v1/responses" : "/v1/chat/completions"}`;
  const effectivePrompt = String(prompt || DEFAULT_L3_PROMPT).trim() || DEFAULT_L3_PROMPT;

  const body = isResponses
    ? {
        model: qualifiedModel,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: effectivePrompt }] }],
        store: false,
        stream: true,
        ...(effort && effort !== "none" ? { reasoning: { effort } } : {}),
      }
    : {
        model: qualifiedModel,
        messages: [{ role: "user", content: effectivePrompt }],
        stream: true,
        stream_options: { include_usage: true },
        ...(effort && effort !== "none" ? { reasoning_effort: effort } : {}),
      };

  if (signal?.aborted) {
    return { status: "error", error: "Cancelled", elapsedMs: 0 };
  }

  const timeoutCtrl = createStreamTimeoutController({
    idleTimeoutMs,
    maxTimeoutMs: timeoutMs,
    signal,
  });

  onProgress?.({ stage: "l3", step: "generating", message: `生成视觉动画中 (effort=${effort})…` });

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
        status: "error",
        httpStatus: res.status,
        error: errMsg || `HTTP ${res.status}`,
        elapsedMs: Date.now() - startedAt,
      };
    }

    let rawText = "";
    let usage = null;
    let responseModel = null;
    let streamError = null;
    let firstByteMs = null;
    let lastEmit = 0;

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
                ev.error?.message || ev.response?.error?.message || ev.message || "Stream failed";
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
            const now = Date.now();
            if (now - lastEmit >= 350) {
              lastEmit = now;
              const sec = Math.round((now - startedAt) / 1000);
              onProgress?.({
                stage: "l3",
                step: "generating",
                message: `接收 HTML 中 (${rawText.length.toLocaleString()} 字符 · ${sec}s)…`,
              });
            }
          } else if (!rawText) {
            const now = Date.now();
            if (now - lastEmit >= 1000) {
              lastEmit = now;
              const sec = Math.round((now - startedAt) / 1000);
              onProgress?.({
                stage: "l3",
                step: "generating",
                message: `思考推理中 (effort=${effort} · ${sec}s)…`,
              });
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

    if (streamError && !rawText.trim()) {
      return {
        status: "error",
        error: streamError,
        responseModel,
        usage,
        firstByteMs,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const html = extractHtmlArtifact(rawText);
    const stats = inspectHtmlArtifact(html);
    const status = stats.hasSvg ? (stats.isClosed ? "ok" : "warn") : "warn";

    return {
      status,
      protocol: isResponses ? "responses" : "chat",
      html,
      stats,
      responseModel,
      usage,
      firstByteMs,
      elapsedMs: Date.now() - startedAt,
      error: streamError || (stats.hasSvg ? null : "输出中未检测到 <svg> 元素"),
    };
  } catch (err) {
    const realErr = timeoutCtrl.getAbortError(err);
    return {
      status: "error",
      error: String(realErr?.message || realErr),
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    timeoutCtrl.cleanup();
  }
}
