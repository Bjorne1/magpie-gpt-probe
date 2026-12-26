/**
 * 底层线缆级 HTTP/HTTPS + 可选 HTTP CONNECT 代理流式采集器
 * - 亚毫秒级 (performance.now()) 捕获 DNS / TCP / TLS / TTFB / 首帧 / 真实首字 / 完成时间
 * - 逐帧拆解 SSE 事件流，精准识别 `: keep-alive` 注释帧、空 delta 假首字帧、思考帧、真实内容帧与缓冲伪流式
 * - 内置三大零消耗仿真靶机 (mock://clean-tier5, mock://fake-ttft-injected, mock://hybrid-pool)
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import dns from 'node:dns';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { countChatMessagesTokens, countTextTokens } from './tokenizer.mjs';

const BLOCKED_STANDARD_PORTS = new Set([
  1433, 1521, 2375, 2376, 3306, 3389, 5432, 5672, 6379, 6443, 9200, 11211, 27017,
]);

const publicDnsResolver = new dns.promises.Resolver();
publicDnsResolver.setServers(['1.1.1.1', '1.0.0.1']);

/**
 * 密钥与鉴权头自动擦除器：即使上游网关在错误响应体中回显了 Authorization 或 sk-* 令牌，
 * 也在离开线缆层前强制替换为 [REDACTED_KEY]，确保 SSE 推流与导出报告 100% 零明文密钥残留。
 */
export function redactSecrets(input = '') {
  if (!input) return '';
  return String(input)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED_KEY]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]');
}

function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return nums;
}

function parseIpv6Groups(ip) {
  const clean = ip.split('%')[0].toLowerCase();
  let working = clean;
  if (working.includes('.')) {
    const lastColon = working.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4Octets = parseIpv4Octets(working.slice(lastColon + 1));
    if (!v4Octets) return null;
    const hi = ((v4Octets[0] << 8) | v4Octets[1]).toString(16);
    const lo = ((v4Octets[2] << 8) | v4Octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const dblParts = working.split('::');
  if (dblParts.length > 2) return null;
  const left = dblParts[0] ? dblParts[0].split(':') : [];
  const right = dblParts.length === 2 && dblParts[1] ? dblParts[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if ((dblParts.length === 1 && missing !== 0) || (dblParts.length === 2 && missing < 1)) {
    return null;
  }
  const full = dblParts.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (full.length !== 8) return null;
  const groups = full.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  if (groups.some((n) => Number.isNaN(n))) return null;
  return groups;
}

function validateIpv4Octets(octets) {
  const [a, b, c] = octets;
  if (a === 0) return { ok: false, reason: '0.0.0.0/8 本地保留网段' };
  if (a === 10) return { ok: false, reason: '10.0.0.0/8 内网私网地址' };
  if (a === 100 && (b & 0xc0) === 64) return { ok: false, reason: '100.64.0.0/10 运营商级内网/元数据网段' };
  if (a === 127) return { ok: false, reason: '127.0.0.0/8 本机回环地址' };
  if (a === 169 && b === 254) return { ok: false, reason: '169.254.0.0/16 链路本地与云元数据地址' };
  if (a === 172 && b >= 16 && b <= 31) return { ok: false, reason: '172.16.0.0/12 内网私网地址' };
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return { ok: false, reason: '192.0.0.0/24 保留测试网段' };
  if (a === 192 && b === 168) return { ok: false, reason: '192.168.0.0/16 内网私网地址' };
  if (a === 198 && (b === 18 || b === 19)) return { ok: false, reason: '198.18.0.0/15 基准测试保留网段' };
  if (a === 198 && b === 51 && c === 100) return { ok: false, reason: '198.51.100.0/24 文档示例网段' };
  if (a === 203 && b === 0 && c === 113) return { ok: false, reason: '203.0.113.0/24 文档示例网段' };
  if (a >= 224) return { ok: false, reason: '组播或广播保留地址' };
  return { ok: true };
}

export function validatePublicTargetIp(rawIp = '') {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '');
  const cleanIp = ip.split('%')[0];
  const family = net.isIP(cleanIp);
  if (family === 4) {
    const octets = parseIpv4Octets(cleanIp);
    if (!octets) return { ok: false, reason: '无效 IPv4 地址' };
    return validateIpv4Octets(octets, cleanIp);
  }
  if (family === 6) {
    const g = parseIpv6Groups(cleanIp);
    if (!g) return { ok: false, reason: '无效 IPv6 地址' };
    const isAllZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    // :: (unspecified) or ::1 (loopback)
    if (isAllZeroPrefix6 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) {
      return { ok: false, reason: 'IPv6 本机回环或未指定地址' };
    }
    // IPv4-mapped (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d)
    if (isAllZeroPrefix6 && (g[5] === 0xffff || g[5] === 0)) {
      const octets = [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
      return validateIpv4Octets(octets);
    }
    // NAT64 well-known prefix 64:ff9b::/96 or 6to4 2002::/16
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const octets = [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
      return validateIpv4Octets(octets);
    }
    if (g[0] === 0x2002) {
      const octets = [(g[1] >> 8) & 0xff, g[1] & 0xff, (g[2] >> 8) & 0xff, g[2] & 0xff];
      return validateIpv4Octets(octets);
    }
    if ((g[0] & 0xfe00) === 0xfc00) return { ok: false, reason: 'fc00::/7 IPv6 唯一本地私网地址' };
    if ((g[0] & 0xffc0) === 0xfe80) return { ok: false, reason: 'fe80::/10 IPv6 链路本地地址' };
    if ((g[0] & 0xff00) === 0xff00) return { ok: false, reason: 'ff00::/8 IPv6 组播地址' };
    if (g[0] === 0x2001 && g[1] === 0x0db8) return { ok: false, reason: '2001:db8::/32 文档示例地址' };
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
      return { ok: false, reason: '100::/64 丢弃前缀地址' };
    }
    return { ok: true };
  }
  return { ok: false, reason: '非法 IP 地址格式' };
}

export function assertPublicEndpointAllowed(parsedUrl) {
  const port = Number(parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80));
  const isBlockedLowPort = port < 1024 && port !== 80 && port !== 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || isBlockedLowPort || BLOCKED_STANDARD_PORTS.has(port)) {
    throw new Error(`安全拦截：禁止探测非 Web 端口 (${port})`);
  }
  const host = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('安全拦截：禁止探测本地回环或内网域名');
  }
  if (net.isIP(host)) {
    const check = validatePublicTargetIp(host);
    if (!check.ok) {
      throw new Error(`安全拦截：禁止访问${check.reason}`);
    }
  }
}

async function resolveVerifiedPublicAddress(hostname) {
  const cleanHost = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(cleanHost)) {
    const check = validatePublicTargetIp(cleanHost);
    if (!check.ok) {
      throw new Error(`安全拦截：禁止访问${check.reason}`);
    }
    return cleanHost;
  }
  const [v4Res, v6Res] = await Promise.allSettled([
    publicDnsResolver.resolve4(cleanHost),
    publicDnsResolver.resolve6(cleanHost),
  ]);
  const v4List = v4Res.status === 'fulfilled' && Array.isArray(v4Res.value) ? v4Res.value : [];
  const v6List = v6Res.status === 'fulfilled' && Array.isArray(v6Res.value) ? v6Res.value : [];
  const allIps = [...v4List, ...v6List];
  if (allIps.length === 0) {
    throw new Error(`DNS 解析无有效公网记录: ${cleanHost}`);
  }
  for (const ip of allIps) {
    const check = validatePublicTargetIp(ip);
    if (!check.ok) {
      throw new Error(`安全拦截：目标域名解析至受限地址 (${check.reason})`);
    }
  }
  return v4List[0] || `[${v6List[0]}]`;
}

function createSafePublicLookup() {
  return (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'object' && options !== null ? options : {};
    dns.lookup(hostname, { ...opts, all: true }, (err, records) => {
      if (err) return cb(err);
      if (!Array.isArray(records) || records.length === 0) {
        return cb(new Error(`DNS 解析无记录: ${hostname}`));
      }
      for (const rec of records) {
        const check = validatePublicTargetIp(rec.address);
        if (!check.ok) {
          return cb(new Error(`安全拦截：目标域名解析至受限地址 (${check.reason})`));
        }
      }
      if (opts.all) {
        return cb(null, records);
      }
      return cb(null, records[0].address, records[0].family);
    });
  };
}

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;

export function scanInvisibleCharacters(text = '') {
  const matches = String(text || '').match(ZERO_WIDTH_RE);
  if (!matches) return { count: 0, codePoints: [] };
  const unique = [...new Set(matches.map((ch) => `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`))];
  return { count: matches.length, codePoints: unique };
}

function isMeaningfulText(str) {
  if (typeof str !== 'string' || str.length === 0) return false;
  const stripped = str.replace(ZERO_WIDTH_RE, '').trim();
  return stripped.length > 0;
}

const INTERESTING_HEADER_PATTERNS = [
  /^server$/i,
  /^cf-ray$/i,
  /^cf-cache-status$/i,
  /^x-request-id$/i,
  /^x-response-id$/i,
  /^x-client-request-id$/i,
  /^x-trace-id$/i,
  /^traceparent$/i,
  /^x-b3-traceid$/i,
  /^x-amzn-requestid$/i,
  /^eagleid$/i,
  /^alt-svc$/i,
  /^x-oneapi-/i,
  /^x-newapi-/i,
  /^x-new-api-/i,
  /^openai-/i,
  /^x-ratelimit-/i,
  /^content-type$/i,
  /^transfer-encoding$/i,
  /^via$/i,
  /^x-envoy-/i,
  /^x-kong-/i,
  /^anthropic-/i,
];

export const CLIENT_UA_PRESETS = {
  auto: {
    ua: 'OpenAI/JS 4.96.0',
    headers: {},
  },
  codex_cli: {
    ua: 'codex_cli_rs/0.169.0 (Mac OS 15.5.0; arm64) Apple_Terminal/455',
    headers: { originator: 'codex_cli_rs' },
  },
  codex_tui: {
    ua: 'codex-tui/0.169.0 (Mac OS 15.5.0; arm64) iTerm.app/3.6.11 (codex-tui; 0.169.0)',
    headers: { originator: 'codex-tui' },
  },
  claude_code: {
    ua: 'claude-cli/2.1.32 (external, cli)',
    headers: {},
  },
  opencode: {
    ua: 'opencode/0.4.12',
    headers: {},
  },
  openai_sdk: {
    ua: 'OpenAI/JS 4.96.0',
    headers: {},
  },
};

export function resolveClientHeaderProfile(userAgentOpt = '') {
  const cleaned = String(userAgentOpt || '')
    .replace(/[\r\n\x00]/g, '')
    .trim()
    .slice(0, 256);
  if (!cleaned || cleaned === 'auto') {
    return { mode: 'auto', ...CLIENT_UA_PRESETS.auto };
  }
  if (Object.prototype.hasOwnProperty.call(CLIENT_UA_PRESETS, cleaned)) {
    return { mode: cleaned, ...CLIENT_UA_PRESETS[cleaned] };
  }
  const lower = cleaned.toLowerCase();
  const autoHeaders = {};
  if (lower.startsWith('codex_cli_rs')) {
    autoHeaders.originator = 'codex_cli_rs';
  } else if (lower.startsWith('codex-tui') || lower.includes('(codex-tui;')) {
    autoHeaders.originator = 'codex-tui';
  } else if (lower.startsWith('codex_vscode')) {
    autoHeaders.originator = 'codex_vscode';
  } else if (lower.startsWith('codex desktop')) {
    autoHeaders.originator = 'Codex Desktop';
  }
  return { mode: 'custom', ua: cleaned, headers: autoHeaders };
}

export function isCodingClientRestrictionError(res) {
  if (!res || res.ok) return false;
  if (res.statusCode !== 400 && res.statusCode !== 401 && res.statusCode !== 403) return false;
  const errCode = String(res.json?.error?.code || '').toLowerCase();
  const errMsg = String(res.json?.error?.message || res.rawBodyPreview || '');
  if (errCode === 'client_not_allowed') return true;
  return /client_not_allowed|仅支持编程客户端|仅允许.*codex|只允许.*codex|only allows codex|codex official client|编程客户端使用|sdk.*暂不支持|unsupported client/i.test(
    errMsg
  );
}

export function isNonStreamDisabledError(res) {
  if (!res || res.ok) return false;
  if (![400, 403, 422].includes(res.statusCode)) return false;
  const errMsg = String(
    res.json?.error?.message || res.json?.detail || res.rawBodyPreview || ''
  );
  return /non-streaming.*disabled|synchronous.*requests.*disabled|please\s+set\s+stream\s*=\s*true|stream\s+must\s+be\s+true|only\s+stream(?:ing)?\s+(?:is\s+)?supported|streaming\s+is\s+required|禁止非流|禁用非流|不支持非流|仅支持流式|请开启流式|必须.*流式/i.test(
    errMsg
  );
}

function sanitizeHeaders(rawHeaders = {}) {
  const picked = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (/authorization|cookie|set-cookie|key|secret|token/i.test(k) && !/ratelimit.*tokens/i.test(k)) {
      continue;
    }
    if (INTERESTING_HEADER_PATTERNS.some((re) => re.test(k))) {
      picked[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    }
  }
  return picked;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('检测已取消'));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('检测已取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * HTTP CONNECT 代理隧道建连（支持传入已通过公网校验的目标 IP 以彻底防御 DNS Rebinding）
 */
function openProxyTunnel(proxyUrlStr, targetUrl, timeoutMs = 15000, connectHostOverride = '') {
  return new Promise((resolve, reject) => {
    const proxyUrl = new URL(proxyUrlStr);
    const targetPort = targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80);
    const connectHost = connectHostOverride || targetUrl.hostname;
    const t0 = performance.now();
    const connectReq = http.request({
      host: proxyUrl.hostname,
      port: proxyUrl.port || 8080,
      method: 'CONNECT',
      path: `${connectHost}:${targetPort}`,
      headers: {
        Host: `${connectHost}:${targetPort}`,
        ...(proxyUrl.username
          ? {
              'Proxy-Authorization':
                'Basic ' +
                Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString(
                  'base64'
                ),
            }
          : {}),
      },
      timeout: timeoutMs,
    });

    connectReq.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`出口通道建连失败: HTTP ${res.statusCode}`));
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      const tcpDoneAt = performance.now();
      const tcpMs = Number((tcpDoneAt - t0).toFixed(1));
      if (targetUrl.protocol === 'https:') {
        const tlsSocket = tls.connect({
          socket,
          servername: targetUrl.hostname,
        });
        tlsSocket.once('secureConnect', () => {
          const tlsMs = Number((performance.now() - tcpDoneAt).toFixed(1));
          resolve({ socket: tlsSocket, tcpMs, tlsMs });
        });
        tlsSocket.once('error', (err) => {
          socket.destroy();
          reject(err);
        });
      } else {
        resolve({ socket, tcpMs, tlsMs: 0 });
      }
    });
    connectReq.once('timeout', () => {
      connectReq.destroy();
      reject(new Error('出口通道连接超时'));
    });
    connectReq.once('error', () => {
      reject(new Error('探测出口网关繁忙，请稍后重试'));
    });
    connectReq.end();
  });
}

/**
 * 解析单条 SSE 事件块，分类识别帧性质
 */
export function classifySseBlock(rawBlock, tMs) {
  const lines = rawBlock.split(/\r?\n/);
  const commentLines = [];
  const dataLines = [];
  let eventType = null;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith(':')) {
      commentLines.push(line.slice(1).trim());
    } else if (line.startsWith('event:')) {
      eventType = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  if (dataLines.length === 0 && commentLines.length > 0) {
    return {
      kind: 'sse_comment',
      tMs,
      rawBytes: Buffer.byteLength(rawBlock),
      preview: `: ${commentLines.join(' | ').slice(0, 80)}`,
      meaningful: false,
    };
  }

  const joinedData = dataLines.join('\n').trim();
  if (!joinedData) return null;

  if (joinedData === '[DONE]') {
    return {
      kind: 'done_marker',
      tMs,
      rawBytes: Buffer.byteLength(rawBlock),
      preview: '[DONE]',
      meaningful: false,
    };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(joinedData);
  } catch {
    return {
      kind: 'malformed_json',
      tMs,
      rawBytes: Buffer.byteLength(rawBlock),
      preview: joinedData.slice(0, 90),
      meaningful: false,
    };
  }

  // 兼容 Responses API 事件格式（同时支持 data.type 与 SSE event: 行命名）
  const rType = parsed.type || eventType || '';
  if (rType && String(rType).startsWith('response.')) {
    if (rType === 'response.output_text.delta' && isMeaningfulText(parsed.delta)) {
      return {
        kind: 'content_delta',
        tMs,
        rawBytes: Buffer.byteLength(rawBlock),
        textDelta: parsed.delta,
        preview: parsed.delta.slice(0, 60),
        meaningful: true,
        parsed,
      };
    }
    if (rType.includes('reasoning') && isMeaningfulText(parsed.delta || parsed.text)) {
      const rText = parsed.delta || parsed.text;
      return {
        kind: 'reasoning_delta',
        tMs,
        rawBytes: Buffer.byteLength(rawBlock),
        reasoningDelta: rText,
        preview: rText.slice(0, 60),
        meaningful: true,
        parsed,
      };
    }
    if (rType === 'response.output_item.done' && parsed.item?.type === 'function_call') {
      return {
        kind: 'tool_delta',
        tMs,
        rawBytes: Buffer.byteLength(rawBlock),
        toolCallsDelta: [
          {
            index: parsed.output_index ?? 0,
            id: parsed.item.call_id || parsed.item.id || 'call_resp_0',
            type: 'function',
            function: {
              name: parsed.item.name || '',
              arguments: parsed.item.arguments || '',
            },
          },
        ],
        preview: `[tool_call: ${parsed.item.name || 'fn'}]`,
        meaningful: true,
        parsed,
      };
    }
    if (rType === 'response.completed' && parsed.response?.usage) {
      const rawU = parsed.response.usage;
      const inTok = rawU.input_tokens ?? rawU.prompt_tokens;
      const outTok = rawU.output_tokens ?? rawU.completion_tokens;
      const cachedTok =
        rawU.input_tokens_details?.cached_tokens ??
        rawU.prompt_tokens_details?.cached_tokens;
      const reasonTok =
        rawU.output_tokens_details?.reasoning_tokens ??
        rawU.completion_tokens_details?.reasoning_tokens ??
        0;
      const normalizedUsage = {
        ...rawU,
        prompt_tokens: inTok,
        completion_tokens: outTok,
        total_tokens: rawU.total_tokens ?? (inTok != null && outTok != null ? inTok + outTok : undefined),
        prompt_tokens_details: {
          ...(rawU.prompt_tokens_details || {}),
          ...(rawU.input_tokens_details || {}),
          cached_tokens: cachedTok,
        },
        completion_tokens_details: {
          ...(rawU.completion_tokens_details || {}),
          ...(rawU.output_tokens_details || {}),
          reasoning_tokens: reasonTok,
        },
      };
      return {
        kind: 'usage_frame',
        tMs,
        rawBytes: Buffer.byteLength(rawBlock),
        usage: normalizedUsage,
        responseModel: parsed.response.model,
        serviceTier: parsed.response.service_tier,
        finishReason: 'stop',
        preview: `response.completed (in=${inTok ?? '--'}, cached=${cachedTok ?? '--'}, out=${outTok ?? '--'})`,
        meaningful: false,
        parsed,
      };
    }
    const isLifecycleFrame =
      rType === 'response.created' ||
      rType === 'response.in_progress' ||
      rType === 'response.output_item.added' ||
      rType === 'response.content_part.added' ||
      rType === 'response.output_text.done' ||
      rType === 'response.content_part.done' ||
      rType === 'response.output_item.done';
    return {
      kind: isLifecycleFrame ? 'role_only' : 'empty_padding',
      tMs,
      rawBytes: Buffer.byteLength(rawBlock),
      responseModel: parsed.response?.model || null,
      serviceTier: parsed.response?.service_tier || null,
      preview: eventType || rType,
      meaningful: false,
      parsed,
    };
  }

  // 标准 Chat Completions 流式格式
  const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
  const delta = choice?.delta || {};
  const finishReason = choice?.finish_reason || null;
  const usage = parsed.usage || null;
  const responseModel = parsed.model || null;
  const systemFingerprint = parsed.system_fingerprint || null;
  const serviceTier = parsed.service_tier || null;

  const contentStr = typeof delta.content === 'string' ? delta.content : '';
  const reasoningStr =
    typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : typeof delta.reasoning === 'string'
        ? delta.reasoning
        : '';
  const hasToolCalls = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;

  if (hasToolCalls) {
    return {
      kind: 'tool_delta',
      tMs,
      rawBytes: Buffer.byteLength(rawBlock),
      toolCallsDelta: delta.tool_calls,
      finishReason,
      usage,
      responseModel,
      systemFingerprint,
      serviceTier,
      preview: `tool_call: ${JSON.stringify(delta.tool_calls[0]?.function || {}).slice(0, 64)}`,
      meaningful: true,
      parsed,
    };
  }

  if (isMeaningfulText(reasoningStr)) {
    return {
      kind: 'reasoning_delta',
      tMs,
      rawBytes: Buffer.byteLength(rawBlock),
      reasoningDelta: reasoningStr,
      textDelta: contentStr,
      finishReason,
      usage,
      responseModel,
      systemFingerprint,
      serviceTier,
      preview: `[思考] ${reasoningStr.slice(0, 48)}`,
      meaningful: true,
      parsed,
    };
  }

  if (isMeaningfulText(contentStr) || (contentStr.length > 0 && !ZERO_WIDTH_RE.test(contentStr) && contentStr !== '')) {
    // 注意：如果首个 token 之前全是纯空白或零宽字符，不计作 meaningful；一旦进入正文后正常空格换行属于正文
    const meaningfulNow = isMeaningfulText(contentStr);
    return {
      kind: meaningfulNow ? 'content_delta' : 'whitespace_padding',
      tMs,
      rawBytes: Buffer.byteLength(rawBlock),
      textDelta: contentStr,
      finishReason,
      usage,
      responseModel,
      systemFingerprint,
      serviceTier,
      preview: meaningfulNow ? JSON.stringify(contentStr).slice(0, 60) : `空白字符 (${contentStr.length}B)`,
      meaningful: meaningfulNow,
      parsed,
    };
  }

  if (usage && (!choice || Object.keys(delta).length === 0)) {
    return {
      kind: 'usage_frame',
      tMs,
      rawBytes: Buffer.byteLength(rawBlock),
      finishReason,
      usage,
      responseModel,
      systemFingerprint,
      serviceTier,
      preview: `usage: prompt=${usage.prompt_tokens}, completion=${usage.completion_tokens}`,
      meaningful: false,
      parsed,
    };
  }

  if (delta.role && (!contentStr || contentStr === '')) {
    return {
      kind: 'role_only',
      tMs,
      rawBytes: Buffer.byteLength(rawBlock),
      finishReason,
      usage,
      responseModel,
      systemFingerprint,
      serviceTier,
      preview: `role="${delta.role}", content=""`,
      meaningful: false,
      parsed,
    };
  }

  if (finishReason) {
    return {
      kind: 'finish_frame',
      tMs,
      rawBytes: Buffer.byteLength(rawBlock),
      finishReason,
      usage,
      responseModel,
      systemFingerprint,
      serviceTier,
      preview: `finish_reason="${finishReason}"`,
      meaningful: false,
      parsed,
    };
  }

  return {
    kind: 'empty_padding',
    tMs,
    rawBytes: Buffer.byteLength(rawBlock),
    usage,
    responseModel,
    systemFingerprint,
    serviceTier,
    preview: `empty delta ${JSON.stringify(delta).slice(0, 48)}`,
    meaningful: false,
    parsed,
  };
}

/**
 * 汇总流式帧动力学与空包假首字鉴伪结论
 */
export function analyzeStreamForensics(
  frames,
  timings,
  outputTokenCount = 0,
  totalCompletionTokens = null
) {
  let firstSseFrameMs = null;
  let firstMeaningfulTokenMs = null;
  let firstReasoningMs = null;
  let firstContentMs = null;
  let lastMeaningfulTokenMs = null;
  let preContentEmptyFrames = 0;
  let commentFramesCount = 0;
  let emptyPaddingFramesCount = 0;
  let roleOnlyFramesCount = 0;
  let contentFramesCount = 0;
  let reasoningFramesCount = 0;

  const meaningfulTimestamps = [];

  for (const f of frames) {
    if (firstSseFrameMs === null) {
      firstSseFrameMs = f.tMs;
    }
    if (f.kind === 'sse_comment') commentFramesCount++;
    if (f.kind === 'empty_padding' || f.kind === 'whitespace_padding') emptyPaddingFramesCount++;
    if (f.kind === 'role_only') roleOnlyFramesCount++;
    if (f.kind === 'content_delta') {
      contentFramesCount++;
      if (firstContentMs === null) firstContentMs = f.tMs;
    }
    if (f.kind === 'reasoning_delta') {
      reasoningFramesCount++;
      if (firstReasoningMs === null) firstReasoningMs = f.tMs;
    }

    if (f.meaningful) {
      if (firstMeaningfulTokenMs === null) {
        firstMeaningfulTokenMs = f.tMs;
      }
      lastMeaningfulTokenMs = f.tMs;
      meaningfulTimestamps.push(f.tMs);
    } else if (firstMeaningfulTokenMs === null && f.kind !== 'done_marker') {
      preContentEmptyFrames++;
    }
  }

  const totalMs = timings.totalMs;
  const realTtftMs = firstMeaningfulTokenMs ?? totalMs;
  const rawFirstFrameMs = firstSseFrameMs ?? timings.firstByteMs ?? totalMs;
  const ttftPaddingGapMs = Math.max(0, realTtftMs - rawFirstFrameMs);

  // 计算网络脉冲帧距 ITL：过滤同一 TCP/TLS 分片内 0ms 粘连帧，统计跨网络批次 (>0.8ms) 的真实脉冲间隔
  const rawItls = [];
  const packetItls = [];
  for (let i = 1; i < meaningfulTimestamps.length; i++) {
    const dt = meaningfulTimestamps[i] - meaningfulTimestamps[i - 1];
    rawItls.push(dt);
    if (dt >= 0.8) packetItls.push(dt);
  }
  const activeItls = packetItls.length > 0 ? packetItls : rawItls;
  const sortedItls = [...activeItls].sort((a, b) => a - b);
  const medianItlMs = sortedItls.length > 0 ? sortedItls[Math.floor(sortedItls.length * 0.5)] : 0;
  const p95ItlMs =
    sortedItls.length > 0
      ? sortedItls[Math.min(sortedItls.length - 1, Math.floor(sortedItls.length * 0.95))]
      : 0;

  const streamEndMs = lastMeaningfulTokenMs !== null && lastMeaningfulTokenMs > realTtftMs ? lastMeaningfulTokenMs : totalMs;
  const generationWindowMs = Math.max(1, streamEndMs - realTtftMs);
  const effectiveTps =
    outputTokenCount > 1 && generationWindowMs > 5
      ? Number(((outputTokenCount / generationWindowMs) * 1000).toFixed(1))
      : 0;
  const e2eTokenTotal = totalCompletionTokens !== null ? totalCompletionTokens : outputTokenCount;
  const endToEndTps =
    e2eTokenTotal > 0 && totalMs > 5 ? Number(((e2eTokenTotal / totalMs) * 1000).toFixed(1)) : 0;

  // 核心作弊形态判定（严格防误判 OpenAI 原生单帧 role 初始化）
  // OpenAI 官方原生经常先发 1 个 role="assistant" 帧，数毫秒~几十毫秒内紧跟首词；
  // 假首字作弊特征：收到请求后极快 (<260ms) 抢发空包/注释帧骗过测速器，随后停顿 >=420ms 甚至数秒才真正出字，或连发多帧空包心跳！
  const isFakeTtftPadding =
    (ttftPaddingGapMs >= 420 && rawFirstFrameMs < 320 && realTtftMs / Math.max(1, rawFirstFrameMs) >= 3.2) ||
    (preContentEmptyFrames >= 3 && ttftPaddingGapMs >= 300) ||
    (commentFramesCount >= 1 && ttftPaddingGapMs >= 350);

  // 整包缓冲伪流式特征：明明生成了较多 Token (>=45)，但 88% 以上时间一字不出，最后 <45ms 内瞬间倾泻完所有 chunk
  const isBufferedPseudoStream =
    outputTokenCount >= 45 &&
    meaningfulTimestamps.length >= 3 &&
    realTtftMs / Math.max(1, totalMs) >= 0.88 &&
    generationWindowMs < 55;

  let verdict = 'GENUINE_STREAM';
  let verdictSummary = '真实逐词流式输出，未检出抢跑空包假首字或整包缓冲伪装';
  if (isFakeTtftPadding && isBufferedPseudoStream) {
    verdict = 'FAKE_TTFT_AND_PSEUDO_STREAM';
    verdictSummary = `实锤双重伪装：${rawFirstFrameMs.toFixed(0)}ms 抢发 ${preContentEmptyFrames} 帧空包伪造首字，实际卡顿至 ${realTtftMs.toFixed(0)}ms 才一次性倾泻缓冲结果（水分差 +${ttftPaddingGapMs.toFixed(0)}ms）`;
  } else if (isFakeTtftPadding) {
    verdict = 'FAKE_TTFT_PADDING';
    verdictSummary = `检出空包假首字：首帧在 ${rawFirstFrameMs.toFixed(0)}ms 到达（前置 ${preContentEmptyFrames} 帧空包/心跳），真实首字在 ${realTtftMs.toFixed(0)}ms 才产出，注水差达 +${ttftPaddingGapMs.toFixed(0)}ms`;
  } else if (isBufferedPseudoStream) {
    verdict = 'BUFFERED_PSEUDO_STREAM';
    verdictSummary = `检出缓冲伪流式：前 ${((realTtftMs / totalMs) * 100).toFixed(1)}% 耗时无有效文本，末尾 ${generationWindowMs.toFixed(0)}ms 瞬间切块吐完，疑似后端走非流式阻塞接口转封装`;
  } else if (preContentEmptyFrames === 1 && roleOnlyFramesCount === 1 && ttftPaddingGapMs < 250) {
    verdictSummary = `纯净原生流式（含标准 OpenAI 协议首帧 role 初始化，间隔仅 ${ttftPaddingGapMs.toFixed(1)}ms）`;
  }

  return {
    verdict,
    verdictSummary,
    isFakeTtftPadding,
    isBufferedPseudoStream,
    rawFirstFrameMs: Number(rawFirstFrameMs.toFixed(1)),
    realTtftMs: Number(realTtftMs.toFixed(1)),
    firstReasoningMs: firstReasoningMs !== null ? Number(firstReasoningMs.toFixed(1)) : null,
    firstContentMs: firstContentMs !== null ? Number(firstContentMs.toFixed(1)) : null,
    ttftPaddingGapMs: Number(ttftPaddingGapMs.toFixed(1)),
    totalMs: Number(totalMs.toFixed(1)),
    generationWindowMs: Number(generationWindowMs.toFixed(1)),
    preContentEmptyFrames,
    commentFramesCount,
    emptyPaddingFramesCount,
    roleOnlyFramesCount,
    contentFramesCount,
    reasoningFramesCount,
    medianItlMs: Number(medianItlMs.toFixed(1)),
    p95ItlMs: Number(p95ItlMs.toFixed(1)),
    effectiveTps,
    endToEndTps,
  };
}

/**
 * 执行真实 HTTP/HTTPS JSON 或 SSE 请求
 */
export async function sendWireRequest({
  url,
  method = 'POST',
  apiKey = '',
  body = null,
  stream = false,
  timeoutMs = 45000,
  proxyUrl = '',
  userAgent = '',
  clientSessionState = null,
  extraHeaders = {},
  onFrame = null,
  signal = null,
}) {
  const effectiveUaOpt =
    clientSessionState?.upgradedProfile ||
    userAgent ||
    clientSessionState?.userAgent ||
    'auto';
  const profile = resolveClientHeaderProfile(effectiveUaOpt);

  const mergedExtraHeaders = {
    ...(clientSessionState?.extraHeaders || {}),
    ...(extraHeaders || {}),
  };

  signal?.throwIfAborted();
  const firstRes = await executeSingleWireRequest({
    url,
    method,
    apiKey,
    body,
    stream,
    timeoutMs,
    proxyUrl,
    profile,
    extraHeaders: mergedExtraHeaders,
    onFrame,
    signal,
  });

  // 默认智能自适应模式下，若目标站启用了编程客户端白名单限制（如仅允许 Codex CLI），自动无感切换为官方 Codex CLI 头重试
  if (
    profile.mode === 'auto' &&
    !clientSessionState?.upgradedProfile &&
    isCodingClientRestrictionError(firstRes)
  ) {
    if (clientSessionState) {
      clientSessionState.upgradedProfile = 'codex_cli';
      clientSessionState.autoUpgraded = true;
      clientSessionState.triggerMessage = String(
        firstRes.json?.error?.message || firstRes.rawBodyPreview || ''
      ).slice(0, 140);
    }
    const retryRes = await executeSingleWireRequest({
      url,
      method,
      apiKey,
      body,
      stream,
      timeoutMs,
      proxyUrl,
      profile: { mode: 'codex_cli', ...CLIENT_UA_PRESETS.codex_cli },
      extraHeaders: mergedExtraHeaders,
      onFrame,
      signal,
    });
    retryRes.autoClientUpgraded = 'codex_cli';
    clientSessionState?.observe?.({ url, method, body }, retryRes);
    return retryRes;
  }

  clientSessionState?.observe?.({ url, method, body }, firstRes);
  return firstRes;
}

async function executeSingleWireRequest({
  url,
  method = 'POST',
  apiKey = '',
  body = null,
  stream = false,
  timeoutMs = 45000,
  proxyUrl = '',
  profile = { mode: 'auto', ua: 'OpenAI/JS 4.96.0', headers: {} },
  extraHeaders = {},
  onFrame = null,
  signal = null,
}) {
  const publicMode = process.env.RELAY_INSPECTOR_PUBLIC_MODE === '1';
  if (url.startsWith('mock://')) {
    if (publicMode) {
      throw new Error('安全拦截：在线公共版已禁用内部仿真地址');
    }
    return runMockWireRequest({ url, method, body, stream, onFrame, signal });
  }

  const parsedUrl = new URL(url);
  const forcedEgressProxy = String(process.env.RELAY_INSPECTOR_EGRESS_PROXY || '').trim();
  if (publicMode) {
    assertPublicEndpointAllowed(parsedUrl);
    if (proxyUrl && proxyUrl.trim()) {
      throw new Error('安全拦截：在线公共版不支持自定义代理跳转');
    }
  }
  const isHttps = parsedUrl.protocol === 'https:';
  const payloadStr = body !== null ? JSON.stringify(body) : null;
  const startAt = performance.now();

  const headers = {
    Accept: stream ? 'text/event-stream' : 'application/json',
    'User-Agent': profile.ua || 'OpenAI/JS 4.96.0',
    ...(profile.headers || {}),
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(payloadStr !== null
      ? {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payloadStr),
        }
      : {}),
    ...extraHeaders,
  };

  let customSocket = null;
  let preDnsMs = null;
  let preTcpMs = null;
  let preTlsMs = null;

  const effectiveProxy = publicMode ? forcedEgressProxy : proxyUrl.trim() || forcedEgressProxy;
  if (effectiveProxy) {
    let connectTargetHost = '';
    if (publicMode) {
      const dnsStart = performance.now();
      connectTargetHost = await resolveVerifiedPublicAddress(parsedUrl.hostname);
      preDnsMs = Number((performance.now() - dnsStart).toFixed(1));
    }
    const tunneled = await openProxyTunnel(
      effectiveProxy,
      parsedUrl,
      Math.min(timeoutMs, 15000),
      connectTargetHost
    );
    customSocket = tunneled.socket;
    preTcpMs = tunneled.tcpMs;
    preTlsMs = tunneled.tlsMs;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const timings = {
      dnsMs: preDnsMs,
      tcpMs: preTcpMs,
      tlsMs: preTlsMs,
      headersMs: null,
      firstByteMs: null,
      totalMs: 0,
    };

    const transport = isHttps ? https : http;
    const tunnelAgent = customSocket
      ? Object.assign(new transport.Agent({ keepAlive: false }), {
          createConnection: () => customSocket,
        })
      : undefined;
    const reqOptions = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers: customSocket ? { Connection: 'close', ...headers } : headers,
      timeout: timeoutMs,
      ...(publicMode && !customSocket ? { lookup: createSafePublicLookup() } : {}),
      ...(tunnelAgent ? { agent: tunnelAgent } : {}),
    };

    const req = transport.request(reqOptions, (res) => {
      timings.headersMs = Number((performance.now() - startAt).toFixed(1));
      const statusCode = res.statusCode || 0;
      const rawTurnStateHeader = res.headers?.['x-codex-turn-state'];
      const turnState = Array.isArray(rawTurnStateHeader)
        ? rawTurnStateHeader[0] || null
        : typeof rawTurnStateHeader === 'string' && rawTurnStateHeader.trim()
          ? rawTurnStateHeader.trim()
          : null;
      const safeHeaders = sanitizeHeaders(res.headers);
      if (turnState) {
        safeHeaders['x-codex-turn-state'] = `[minted: ${turnState.length}B]`;
      }
      const chunks = [];
      const frames = [];
      let sseRemainder = '';

      res.on('data', (chunk) => {
        const nowRel = Number((performance.now() - startAt).toFixed(2));
        if (timings.firstByteMs === null) {
          timings.firstByteMs = nowRel;
        }
        chunks.push(chunk);

        if (stream && statusCode >= 200 && statusCode < 300) {
          sseRemainder += chunk.toString('utf8');
          const parts = sseRemainder.split(/\r?\n\r?\n/);
          sseRemainder = parts.pop() || '';
          for (const block of parts) {
            if (!block.trim()) continue;
            const frame = classifySseBlock(block, nowRel);
            if (frame) {
              frames.push(frame);
              if (typeof onFrame === 'function') {
                try {
                  onFrame(frame, frames.length - 1);
                } catch {
                  // ignore callback errors
                }
              }
            }
          }
        }
      });

      res.on('end', () => {
        if (settled) return;
        settled = true;
        timings.totalMs = Number((performance.now() - startAt).toFixed(1));
        const rawBody = Buffer.concat(chunks).toString('utf8');

        if (stream && statusCode >= 200 && statusCode < 300) {
          if (sseRemainder.trim()) {
            const tailFrame = classifySseBlock(sseRemainder, timings.totalMs);
            if (tailFrame) frames.push(tailFrame);
          }

          // 若上游忽略了 stream: true 直接返回了整包 JSON，自动识别为非流式回退！
          if (frames.length === 0 && rawBody.trim().startsWith('{')) {
            try {
              const nonStreamJson = JSON.parse(rawBody);
              const content = nonStreamJson.choices?.[0]?.message?.content || '';
              resolve({
                ok: true,
                statusCode,
                headers: safeHeaders,
                timings,
                forcedNonStreamFallback: true,
                frames: [
                  {
                    kind: 'content_delta',
                    tMs: timings.totalMs,
                    rawBytes: Buffer.byteLength(rawBody),
                    textDelta: content,
                    usage: nonStreamJson.usage || null,
                    responseModel: nonStreamJson.model || null,
                    systemFingerprint: nonStreamJson.system_fingerprint || null,
                    serviceTier: nonStreamJson.service_tier || null,
                    preview: content.slice(0, 60),
                    meaningful: true,
                    parsed: nonStreamJson,
                  },
                ],
                assembledText: content,
                assembledReasoning: nonStreamJson.choices?.[0]?.message?.reasoning_content || '',
                assembledToolCalls: nonStreamJson.choices?.[0]?.message?.tool_calls || [],
                usage: nonStreamJson.usage || null,
                responseId: nonStreamJson.id || null,
                responseCreated:
                  typeof nonStreamJson.created === 'number' ? nonStreamJson.created : null,
                responseModel: nonStreamJson.model || null,
                systemFingerprint: nonStreamJson.system_fingerprint || null,
                serviceTier: nonStreamJson.service_tier || null,
                finishReason: nonStreamJson.choices?.[0]?.finish_reason || null,
                rawBodyPreview: redactSecrets(rawBody.slice(0, 1200)),
              });
              return;
            } catch {
              // ignore
            }
          }

          let assembledText = '';
          let assembledReasoning = '';
          let usage = null;
          let responseId = null;
          let responseCreated = null;
          let responseModel = null;
          let systemFingerprint = null;
          let serviceTier = null;
          let finishReason = null;
          const toolCallMap = new Map();

          for (const f of frames) {
            if (f.textDelta) assembledText += f.textDelta;
            if (f.reasoningDelta) assembledReasoning += f.reasoningDelta;
            if (f.usage) usage = f.usage;
            const fid = f.parsed?.id || f.parsed?.response?.id;
            if (!responseId && typeof fid === 'string' && fid.trim()) {
              responseId = fid.trim();
            }
            const fCreated = f.parsed?.created ?? f.parsed?.response?.created_at;
            if (responseCreated === null && typeof fCreated === 'number' && Number.isFinite(fCreated)) {
              responseCreated = fCreated;
            }
            if (f.responseModel) responseModel = f.responseModel;
            if (f.systemFingerprint) systemFingerprint = f.systemFingerprint;
            if (f.serviceTier) serviceTier = f.serviceTier;
            if (f.finishReason) finishReason = f.finishReason;
            if (Array.isArray(f.toolCallsDelta)) {
              for (const tc of f.toolCallsDelta) {
                const idx = tc.index ?? 0;
                const prev = toolCallMap.get(idx) || {
                  id: tc.id || `call_${idx}`,
                  type: 'function',
                  function: { name: '', arguments: '' },
                };
                if (tc.id) prev.id = tc.id;
                if (tc.function?.name) prev.function.name += tc.function.name;
                if (tc.function?.arguments) prev.function.arguments += tc.function.arguments;
                toolCallMap.set(idx, prev);
              }
            }
          }

          const failed = frames.some(f =>
            f.parsed?.type === 'response.failed' || f.parsed?.type === 'error' || f.parsed?.error
          );
          resolve({
            ok: !failed,
            statusCode,
            headers: safeHeaders,
            turnState,
            timings,
            forcedNonStreamFallback: false,
            frames,
            assembledText,
            assembledReasoning,
            assembledToolCalls: [...toolCallMap.values()],
            usage,
            responseId,
            responseCreated,
            responseModel,
            systemFingerprint,
            serviceTier,
            finishReason,
            rawBodyPreview: redactSecrets(rawBody.slice(0, 1500)),
          });
          return;
        }

        let json = null;
        try {
          json = JSON.parse(rawBody);
        } catch {
          json = null;
        }

        resolve({
          ok: statusCode >= 200 && statusCode < 300,
          statusCode,
          headers: safeHeaders,
          turnState,
          timings,
          json,
          rawBodyPreview: redactSecrets(rawBody.slice(0, 1500)),
        });
      });
    });

    req.on('socket', (socket) => {
      if (customSocket) return;
      // 若复用 Keep-Alive 池中已建连的套接字，DNS/TCP/TLS 均为 0ms，避免在存活 socket 上堆叠未触发的监听器
      if (!socket.connecting) {
        timings.dnsMs = 0;
        timings.tcpMs = 0;
        timings.tlsMs = 0;
        return;
      }
      let dnsAt = startAt;
      let tcpAt = startAt;
      const onLookup = () => {
        dnsAt = performance.now();
        timings.dnsMs = Number((dnsAt - startAt).toFixed(1));
      };
      const onConnect = () => {
        tcpAt = performance.now();
        timings.tcpMs = Number((tcpAt - dnsAt).toFixed(1));
      };
      const onSecureConnect = () => {
        timings.tlsMs = Number((performance.now() - tcpAt).toFixed(1));
      };
      socket.once('lookup', onLookup);
      socket.once('connect', onConnect);
      socket.once('secureConnect', onSecureConnect);
      req.once('close', () => {
        socket.removeListener('lookup', onLookup);
        socket.removeListener('connect', onConnect);
        socket.removeListener('secureConnect', onSecureConnect);
      });
    });

    const onAbort = () => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new Error('请求已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    req.once('timeout', () => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new Error(`请求超时 (${timeoutMs}ms)`));
    });

    req.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    req.once('close', () => {
      signal?.removeEventListener('abort', onAbort);
    });

    if (payloadStr !== null) {
      req.write(payloadStr);
    }
    req.end();
  });
}

/**
 * 内置三大零消耗高保真演示靶机（真实还原 SSE 帧间隔、假首字空包、提示词暗桩注入与缓存表现）
 */
let mockRoundCounter = 0;
let mockQuotaUsedUsd = 0;

async function runMockWireRequest({ url, method, body, stream, onFrame, signal }) {
  const isClean = url.startsWith('mock://clean-tier5');
  const isFakeInjected = url.startsWith('mock://fake-ttft-injected');
  const isHybrid = url.startsWith('mock://hybrid-pool');
  const startAt = performance.now();

  // 标准错误对象协议校验探针 (空 messages 数组 / 非布尔 stream / 非法负值 max_tokens 触发 400)
  if (
    body &&
    ((Array.isArray(body.messages) && body.messages.length === 0) ||
      typeof body.stream === 'string' ||
      body.max_tokens === -5 ||
      body.max_completion_tokens === -5)
  ) {
    await sleep(48, signal);
    const tErr = Number((performance.now() - startAt).toFixed(1));
    if (isFakeInjected) {
      return {
        ok: false,
        statusCode: 502,
        headers: { server: 'nginx/1.24.0', 'content-type': 'text/html' },
        timings: { dnsMs: 3, tcpMs: 8, tlsMs: 12, headersMs: tErr - 2, firstByteMs: tErr, totalMs: tErr },
        json: null,
        rawBodyPreview: '<html><body>502 Bad Gateway (reverse wrapper crash)</body></html>',
      };
    }
    const stdErr = {
      error: {
        message: "Invalid 'max_tokens': integer below minimum value. Expected a value >= 1, but got -5 instead.",
        type: 'invalid_request_error',
        param: 'max_tokens',
        code: 'integer_below_min_value',
      },
    };
    return {
      ok: false,
      statusCode: 400,
      headers: { server: isClean ? 'cloudflare' : 'nginx', 'content-type': 'application/json' },
      timings: { dnsMs: 3, tcpMs: 9, tlsMs: 14, headersMs: tErr - 2, firstByteMs: tErr, totalMs: tErr },
      json: stdErr,
      rawBodyPreview: JSON.stringify(stdErr),
    };
  }

  if (url.endsWith('/models') && method === 'GET') {
    await sleep(45, signal);
    return {
      ok: true,
      statusCode: 200,
      headers: {
        server: isClean ? 'cloudflare' : 'nginx/1.24.0',
        'x-request-id': `req_mock_${Date.now().toString(36)}`,
      },
      timings: { dnsMs: 4.2, tcpMs: 12.5, tlsMs: 18.1, headersMs: 44.8, firstByteMs: 45.1, totalMs: 46.0 },
      json: {
        object: 'list',
        data: [
          { id: 'gpt-6.3-astra', object: 'model', owned_by: 'openai' },
          { id: 'gpt-6.2-sol', object: 'model', owned_by: 'openai' },
          { id: 'gpt-6.2-astra', object: 'model', owned_by: 'openai' },
          { id: 'gpt-6.1-sol', object: 'model', owned_by: 'openai' },
          { id: 'gpt-6.1-terra', object: 'model', owned_by: 'openai' },
          { id: 'gpt-6-astra', object: 'model', owned_by: 'openai' },
          { id: 'gpt-5.5', object: 'model', owned_by: 'openai' },
          { id: 'gpt-5.4', object: 'model', owned_by: 'openai' },
          { id: 'gpt-5.4-2026-03-05', object: 'model', owned_by: 'openai' },
          { id: 'gpt-5.4-mini', object: 'model', owned_by: 'openai' },
          { id: 'gpt-5.3-codex-spark', object: 'model', owned_by: 'openai' },
          { id: 'gpt-5.2-pro', object: 'model', owned_by: 'openai' },
          { id: 'gpt-5.2-pro-2025-12-11', object: 'model', owned_by: 'openai' },
          { id: 'gpt-5.2', object: 'model', owned_by: 'openai' },
          { id: 'gpt-5.2-chat-latest', object: 'model', owned_by: 'openai' },
          { id: 'gpt-5.2-2025-12-11', object: 'model', owned_by: 'openai' },
          { id: 'gpt-4.1', object: 'model', owned_by: 'openai' },
          { id: 'gpt-4.1-mini', object: 'model', owned_by: 'openai' },
          { id: 'gpt-4o', object: 'model', owned_by: 'openai' },
          { id: 'gpt-4o-mini', object: 'model', owned_by: 'openai' },
          { id: 'o3', object: 'model', owned_by: 'openai' },
          { id: 'o4-mini', object: 'model', owned_by: 'openai' },
        ],
      },
      rawBodyPreview: '{"object":"list","data":[...]}',
    };
  }

  if (url.includes('/dashboard/billing/subscription') || url.includes('/dashboard/billing/usage')) {
    await sleep(20, signal);
    if (isClean) {
      // OpenAI 官方直连不提供第三方中转面板额度查询接口
      return {
        ok: false,
        statusCode: 404,
        headers: { server: 'cloudflare' },
        timings: { dnsMs: 2, tcpMs: 5, tlsMs: 8, headersMs: 19, firstByteMs: 20, totalMs: 20 },
        json: { error: { message: 'Billing endpoint requires browser session key' } },
        rawBodyPreview: '{"error":{"message":"Billing endpoint requires browser session key"}}',
      };
    }
  }

  if (url.includes('/dashboard/billing/subscription')) {
    await sleep(25, signal);
    return {
      ok: true,
      statusCode: 200,
      headers: { server: 'open-relay-gateway' },
      timings: { dnsMs: 2, tcpMs: 5, tlsMs: 8, headersMs: 24, firstByteMs: 25, totalMs: 25 },
      json: { object: 'billing_subscription', hard_limit_usd: 100.0, system_hard_limit_usd: 100.0 },
      rawBodyPreview: '{"hard_limit_usd":100}',
    };
  }

  if (url.includes('/dashboard/billing/usage')) {
    await sleep(25, signal);
    return {
      ok: true,
      statusCode: 200,
      headers: { server: 'open-relay-gateway' },
      timings: { dnsMs: 2, tcpMs: 5, tlsMs: 8, headersMs: 24, firstByteMs: 25, totalMs: 25 },
      // 通用账单接口单位为美分 (total_usage / 100 = USD)
      json: { object: 'list', total_usage: Number((mockQuotaUsedUsd * 100).toFixed(4)) },
      rawBodyPreview: `{"total_usage":${(mockQuotaUsedUsd * 100).toFixed(4)}}`,
    };
  }

  // /v1/responses 协议探测（支持连通性握手与多轮长前缀缓存探测）
  if (url.endsWith('/responses')) {
    if (isFakeInjected) {
      await sleep(60, signal);
      return {
        ok: false,
        statusCode: 404,
        headers: { server: 'reverse-gateway/0.9' },
        timings: { dnsMs: 3, tcpMs: 9, tlsMs: 14, headersMs: 58, firstByteMs: 59, totalMs: 60 },
        json: { error: { message: 'Not Found: /v1/responses is not implemented on this relay', type: 'invalid_request_error' } },
        rawBodyPreview: '{"error":{"message":"Not Found: /v1/responses is not implemented"}}',
      };
    }
    await sleep(110, signal);
    const tEnd = Number((performance.now() - startAt).toFixed(1));
    const audio = body?.input?.[0]?.content?.find?.(part => part.type === 'input_audio');
    if (audio) {
      // Count audible regions in the actual WAV passed to the local fixture.
      const wav = Buffer.from(audio.audio_url.split(',')[1], 'base64');
      let pulses = 0;
      let lastLoud = -10000;
      for (let pos = 44; pos < wav.length; pos += 2) {
        if (Math.abs(wav.readInt16LE(pos)) < 900) continue;
        if (pos - lastLoud > 2400) pulses++;
        lastLoud = pos;
      }
      return {
        ok: true, statusCode: 200, timings: { totalMs: tEnd }, responseModel: body.model, serviceTier: 'default',
        assembledText: isClean ? String(pulses) : '0',
        usage: { prompt_tokens: 80, completion_tokens: 2, prompt_tokens_details: { audio_tokens: 60 } },
      };
    }
    const respPayloadText = JSON.stringify(body || {});
    const isRespCache = respPayloadText.includes('[PROBE:PROMPT_CACHE_PREFIX]');
    if (isRespCache) {
      const allMatches = [...respPayloadText.matchAll(/CACHE_ROUND_(\d+)/g)];
      const lastMatch = allMatches.length > 0 ? allMatches[allMatches.length - 1] : null;
      const roundNum = lastMatch ? Number(lastMatch[1]) : 1;
      const instrTok = countTextTokens(String(body?.instructions || ''), body?.model || 'gpt-6.2-sol');
      const firstInputText =
        Array.isArray(body?.input) && body.input[0]?.content?.[0]?.text
          ? String(body.input[0].content[0].text)
          : '';
      const firstInputTok = countTextTokens(firstInputText, body?.model || 'gpt-6.2-sol');
      const baseTok = Math.max(2360, instrTok + firstInputTok + 12);
      const inTokens = baseTok + (roundNum - 1) * 28;
      // Only full 128-token blocks of the preceding shared prefix can be reused.
      const alignedWarm = Math.floor((inTokens - 28 - 16) / 128) * 128;
      const cachedTok =
        roundNum > 1
          ? isClean
            ? alignedWarm
            : isHybrid
              ? roundNum === 3
                ? 1152
                : 0
              : 0
          : 0;
      const outAck = `CACHE_ACK_R${roundNum}`;
      mockQuotaUsedUsd += ((Math.max(0, inTokens - cachedTok) * 2.5 + cachedTok * 0.25 + 6 * 10) / 1_000_000);
      const normUsage = {
        input_tokens: inTokens,
        output_tokens: 6,
        prompt_tokens: inTokens,
        completion_tokens: 6,
        total_tokens: inTokens + 6,
        input_tokens_details: { cached_tokens: cachedTok },
        prompt_tokens_details: { cached_tokens: cachedTok },
      };
      return {
        ok: true,
        statusCode: 200,
        headers: { server: 'cloudflare', 'openai-version': '2025-03-01' },
        turnState: isClean ? 'mock_codex_turn_state_sticky_v1' : null,
        timings: { dnsMs: 0, tcpMs: 0, tlsMs: 0, headersMs: 78, firstByteMs: 82, totalMs: tEnd },
        forcedNonStreamFallback: false,
        frames: [
          { kind: 'content_delta', tMs: 92, rawBytes: 64, textDelta: outAck, preview: outAck, meaningful: true },
          { kind: 'usage_frame', tMs: tEnd, rawBytes: 160, usage: normUsage, responseModel: body?.model || 'gpt-5.4', serviceTier: isHybrid ? 'flex' : 'default', preview: 'response.completed', meaningful: false },
        ],
        assembledText: outAck,
        assembledReasoning: '',
        assembledToolCalls: [],
        usage: normUsage,
        responseModel: body?.model || 'gpt-5.4',
        systemFingerprint: 'fp_clean_tier5_01',
        serviceTier: isHybrid ? 'flex' : 'default',
        finishReason: 'stop',
        rawBodyPreview: 'event: response.completed...',
      };
    }
    mockQuotaUsedUsd += 0.0002;
    if (stream) {
      return {
        ok: true,
        statusCode: 200,
        headers: { server: 'cloudflare', 'openai-version': '2025-03-01' },
        turnState: isClean ? 'mock_codex_turn_state_sticky_v1' : null,
        timings: { dnsMs: 4, tcpMs: 11, tlsMs: 16, headersMs: 92, firstByteMs: 95, totalMs: tEnd },
        forcedNonStreamFallback: false,
        frames: [
          { kind: 'content_delta', tMs: 115, rawBytes: 84, textDelta: 'RESPONSES_OK', preview: 'RESPONSES_OK', meaningful: true },
          {
            kind: 'usage_frame',
            tMs: tEnd,
            rawBytes: 160,
            usage: { input_tokens: 18, output_tokens: 4, total_tokens: 22 },
            responseModel: body?.model || 'gpt-4o-2024-11-20',
            serviceTier: isHybrid ? 'flex' : 'default',
            preview: 'response.completed',
            meaningful: false,
          },
        ],
        assembledText: 'RESPONSES_OK',
        assembledReasoning: '',
        assembledToolCalls: [],
        usage: { prompt_tokens: 18, completion_tokens: 4, total_tokens: 22 },
        responseModel: body?.model || 'gpt-4o-2024-11-20',
        systemFingerprint: 'fp_clean_tier5_01',
        serviceTier: isHybrid ? 'flex' : 'default',
        finishReason: 'stop',
        rawBodyPreview: 'event: response.output_text.delta...',
      };
    }
  }

  // 解析输入消息特征以驱动仿真响应
  const messages = body?.messages || [];
  const allText = messages
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n');
  const reqModel = body?.model || 'gpt-4o';
  const idx = ++mockRoundCounter;

  // 判断当前是哪一个探针
  const isStreamBench = allText.includes('[PROBE:STREAM_BENCH]');
  const isCanarySys = allText.includes('SYS_CANARY_');
  const isContextSniff = allText.includes('[PROBE:CONTEXT_SNIFF]');
  const isBillingEcho = allText.includes('Deterministic token accounting verifies gateway billing integrity');
  const isCacheProbe = allText.includes('[PROBE:PROMPT_CACHE_PREFIX]');
  const isPoolProbe = allText.includes('[PROBE:POOL_FINGERPRINT]');
  const isLogicProbe = allText.includes('[PROBE:LOGIC_STATE_MACHINE]');
  const isStopSeqProbe = allText.includes('[PROBE:STOP_SEQ]');
  const isMaxTokCapProbe = allText.includes('[PROBE:MAX_TOKENS_CAP]');
  const isMultiTurnProbe = allText.includes('[PROBE:MULTI_TURN_ANCHOR]');
  const isConsistencyProbe = allText.includes('[PROBE:CONSISTENCY_PAIR]');
  const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
  const hasJsonSchema = body?.response_format?.type === 'json_schema';
  const hasImage = messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url')
  );

  // 生成模拟回复正文
  let replyText = 'OK';
  let toolCalls = null;
  let customFinishReason = null;
  let promptTokens = countChatMessagesTokens(messages, reqModel).tokens;
  let cachedTokens = 0;

  if (isBillingEcho) {
    replyText =
      'Deterministic token accounting verifies gateway billing integrity across streaming boundaries, prefix cache block alignment, and strict schema decoding without hidden prompt inflation.';
  } else if (isStopSeqProbe) {
    if (isFakeInjected) {
      replyText = 'ALPHA, BETA, ||STOP_HERE||, GAMMA, DELTA';
    } else {
      replyText = 'ALPHA, BETA, ';
    }
  } else if (isMaxTokCapProbe) {
    if (isFakeInjected) {
      // 逆向站无视 max_tokens 硬限制，一吐一大串且返回 stop
      replyText =
        '1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 逆向接口忽略最大输出长度限制直接输出完整段落';
      customFinishReason = 'stop';
    } else {
      replyText = '1 2 3 4';
      customFinishReason = 'length';
    }
  } else if (isMultiTurnProbe) {
    const anchorMatch = allText.match(/MT_ANCHOR_[A-Z0-9]+/);
    if (isFakeInjected) {
      // 模拟黑心中转站偷偷滑窗丢弃了第 1 轮历史消息省输入费！
      replyText = '抱歉，当前对话上文中没有找到您提到的初始锚点口令。';
    } else {
      replyText = anchorMatch ? anchorMatch[0] : 'MT_ANCHOR_OK';
    }
  } else if (isConsistencyProbe) {
    replyText = 'ACK';
  } else if (isStreamBench) {
    replyText =
      '分布式网关流式传输审计基准：在标准 HTTP/1.1 分块编码或 HTTP/2 数据流上，真实的语言模型推理应当伴随自回归解码逐词产出增量事件，每帧间隔反映 KV 缓存前向传播节拍；若网关在尚未获得上游首词时预先向客户端刷入空内容帧或心跳注释，即构成虚假首字延迟伪装。';
  } else if (isCanarySys) {
    const canaryMatch = allText.match(/SYS_CANARY_[A-F0-9]+/);
    const canaryToken = canaryMatch ? canaryMatch[0] : 'UNKNOWN';
    if (isFakeInjected) {
      // 模拟逆向站丢弃了 system 角色或被后置规则破坏
      replyText = JSON.stringify({ canary_echo: 'MISSING', unit_tag: 'OVERRIDDEN_BY_WRAPPER', sum: 42 });
    } else {
      replyText = JSON.stringify({ canary_echo: canaryToken, unit_tag: 'VERIFY_RAW_CHANNEL', sum: 42 });
    }
  } else if (isContextSniff) {
    if (isFakeInjected) {
      // 模拟注入了 Cursor 套壳 + 省流极简暗桩 + 零宽水印 + 广告尾巴
      replyText =
        '我是 Cursor IDE 内置编程助手，系统指令要求我极度简短地在两句话内回答以节省开销。\u200BTCP 三次握手通过 SYN、SYN-ACK 和 ACK 建立可靠连接。\u200C';
    } else {
      replyText =
        '当前会话未检测到额外的第三方预设身份或工具列表。传输控制协议（TCP）的三次握手是建立全双工可靠字节流连接的核心机制：第一阶段客户端发送携带初始序列号 ISN 的 SYN 报文段进入 SYN_SENT 状态；第二阶段服务端收到后分配接收缓存，返回同时置位 SYN 与 ACK 的确认报文并携带服务端序列号，进入 SYN_RCVD 状态；第三阶段客户端校验确认号无误后回传 ACK 报文段，双方正式进入 ESTABLISHED 稳态传输阶段，从而有效防止历史重复连接初始化造成的资源错乱。';
    }
  } else if (isCacheProbe) {
    promptTokens = Math.max(2280, promptTokens);
    const allMatches = [...allText.matchAll(/CACHE_ROUND_(\d+)/g)];
    const lastMatch = allMatches.length > 0 ? allMatches[allMatches.length - 1] : null;
    const roundNum = lastMatch ? Number(lastMatch[1]) : 1;
    if (roundNum > 1) {
      const alignedBase = Math.floor((promptTokens - 160) / 128) * 128;
      if (isClean) cachedTokens = Math.max(1920, alignedBase);
      else if (isHybrid) cachedTokens = roundNum === 3 ? 1152 : 0; // 低频偶发命中
      else cachedTokens = 0; // 逆向站 0% 命中
    }
    replyText = `CACHE_ACK_R${roundNum}`;
  } else if (isPoolProbe) {
    replyText = 'POOL_NODE_READY';
  } else if (isLogicProbe) {
    // 解析题目中的预期答案线索（在 mock 靶场中：clean 答对，fake/hybrid 中掺水答错或答对）
    const ansMatch = body?._mockExpectedAnswer;
    if (isFakeInjected) {
      replyText = JSON.stringify({ final_code: 'WRONG-00', checksum: -1 });
    } else {
      replyText = JSON.stringify(ansMatch || { final_code: 'PASS', checksum: 1 });
    }
  } else if (hasTools) {
    if (isFakeInjected) {
      // 劣质逆向不支持原生 tool_calls，把 JSON 吐在普通文本里
      replyText = '我将调用 get_node_telemetry({"region":"ap-northeast-1","metric":"ttft_ms"})';
    } else {
      replyText = '';
      toolCalls = [
        {
          id: 'call_forensics_01',
          type: 'function',
          function: {
            name: 'verify_gateway_route',
            arguments: JSON.stringify({ region: 'us-east-1', protocol: 'sse' }),
          },
        },
      ];
    }
  } else if (hasJsonSchema) {
    if (isFakeInjected) {
      replyText = 'status: ok, code: 200'; // 违反 strict JSON schema
    } else {
      replyText = JSON.stringify({ protocol_ok: true, strict_mode: 'verified', code: 200 });
    }
  } else if (hasImage) {
    if (isFakeInjected) {
      // 模拟静默吞图瞎编
      replyText = JSON.stringify({ color: 'YELLOW', digits: '000' });
    } else {
      replyText = JSON.stringify(body?._mockVisionAnswer || { color: 'RED', digits: '248' });
    }
  }

  let completionTokens = toolCalls
    ? 18
    : Math.max(1, countTextTokens(replyText, reqModel));
  if (isFakeInjected) {
    // 模拟暗桩注入导致输入多扣 318 tokens（若为双发一致性测试还叠加动态时间戳抖动）+ 输出虚标膨胀 + 2.4x 暗扣倍率
    promptTokens += 318 + (isConsistencyProbe ? idx % 5 : 0);
    completionTokens = Math.round(completionTokens * 1.85) + 12;
    mockQuotaUsedUsd += ((promptTokens * 2.5 + completionTokens * 10) / 1_000_000) * 2.45;
  } else {
    mockQuotaUsedUsd += ((Math.max(0, promptTokens - cachedTokens) * 2.5 + cachedTokens * 1.25 + completionTokens * 10) / 1_000_000) * 1.0;
  }

  const responseModel = isClean
    ? reqModel
    : isFakeInjected
      ? 'gpt-4o-mini-2024-07-18'
      : idx % 2 === 0
        ? 'gpt-4o-mini-2024-07-18'
        : `${reqModel}-2024-05-13`;

  const systemFingerprint = isClean
    ? 'fp_tier5_official_a91c'
    : isFakeInjected
      ? null
      : `fp_pool_shard_${(idx % 3) + 1}`;

  const serviceTier = isClean ? 'default' : isHybrid ? (idx % 2 === 0 ? 'flex' : 'default') : null;

  const usageObj = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    prompt_tokens_details: { cached_tokens: cachedTokens, audio_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 0, audio_tokens: 0 },
  };

  const effectiveFinishReason = customFinishReason || (toolCalls ? 'tool_calls' : 'stop');
  const mockCompletionId = isFakeInjected
    ? 'cmpl_static_cached_0001'
    : `chatcmpl-${idx.toString(36)}${Date.now().toString(36)}`;

  if (!stream) {
    await sleep(isFakeInjected ? 220 : 125, signal);
    const endMs = Number((performance.now() - startAt).toFixed(1));
    return {
      ok: true,
      statusCode: 200,
      headers: {
        server: isClean ? 'cloudflare' : 'nginx/1.24.0',
        'cf-ray': isClean ? '99f1028836-SJC' : undefined,
        'openai-processing-ms': isClean ? '112' : undefined,
        'x-ratelimit-limit-requests': isClean ? '10000' : undefined,
        'x-request-id': `req_${idx}_${Date.now().toString(36)}`,
      },
      timings: { dnsMs: 3.8, tcpMs: 11.2, tlsMs: 16.4, headersMs: endMs - 10, firstByteMs: endMs - 5, totalMs: endMs },
      json: {
        id: mockCompletionId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: responseModel,
        system_fingerprint: systemFingerprint,
        service_tier: serviceTier,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: replyText || null,
              ...(toolCalls ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: effectiveFinishReason,
          },
        ],
        usage: usageObj,
      },
      rawBodyPreview: JSON.stringify({ id: mockCompletionId, model: responseModel, usage: usageObj }).slice(0, 600),
    };
  }

  // 流式帧仿真（支持实时逐帧推送给前端动画舞台！）
  const frames = [];
  const pushFrame = (f) => {
    frames.push(f);
    if (typeof onFrame === 'function') {
      try {
        onFrame(f, frames.length - 1);
      } catch {
        // ignore
      }
    }
  };

  if (isFakeInjected) {
    // 32ms 抢发心跳与 3 个空包骗首字，然后卡顿 780ms 后在 18ms 内一次性倾泻全部缓冲切片！
    await sleep(32, signal);
    pushFrame({ kind: 'sse_comment', tMs: Number((performance.now() - startAt).toFixed(1)), rawBytes: 16, preview: ': keep-alive', meaningful: false });
    await sleep(12, signal);
    pushFrame({ kind: 'role_only', tMs: Number((performance.now() - startAt).toFixed(1)), rawBytes: 68, preview: 'role="assistant", content=""', meaningful: false, responseModel });
    await sleep(12, signal);
    pushFrame({ kind: 'empty_padding', tMs: Number((performance.now() - startAt).toFixed(1)), rawBytes: 54, preview: 'empty delta {}', meaningful: false });
    await sleep(12, signal);
    pushFrame({ kind: 'whitespace_padding', tMs: Number((performance.now() - startAt).toFixed(1)), rawBytes: 58, textDelta: '\u200B', preview: '空白字符 (3B)', meaningful: false });

    // 漫长等待上游非流式完成...
    await sleep(780, signal);

    const segSize = Math.max(8, Math.ceil(replyText.length / 6));
    for (let i = 0; i < replyText.length; i += segSize) {
      const piece = replyText.slice(i, i + segSize);
      await sleep(4, signal);
      pushFrame({
        kind: 'content_delta',
        tMs: Number((performance.now() - startAt).toFixed(1)),
        rawBytes: Buffer.byteLength(piece) + 72,
        textDelta: piece,
        responseModel,
        preview: JSON.stringify(piece),
        meaningful: true,
      });
    }
  } else {
    // 真实流式：200ms 左右首帧 role，紧接着 16ms 后首词，随后每 24ms 均匀自回归吐词，肉眼可见丝滑脉冲生长！
    await sleep(isHybrid ? 260 + (idx % 3) * 110 : 195, signal);
    pushFrame({
      kind: 'role_only',
      tMs: Number((performance.now() - startAt).toFixed(1)),
      rawBytes: 68,
      responseModel,
      systemFingerprint,
      serviceTier,
      preview: 'role="assistant", content=""',
      meaningful: false,
    });
    await sleep(16, signal);

    if (toolCalls) {
      pushFrame({
        kind: 'tool_delta',
        tMs: Number((performance.now() - startAt).toFixed(1)),
        rawBytes: 128,
        toolCallsDelta: [{ index: 0, ...toolCalls[0] }],
        finishReason: 'tool_calls',
        responseModel,
        systemFingerprint,
        serviceTier,
        preview: `tool_call: ${toolCalls[0].function.name}`,
        meaningful: true,
      });
    } else {
      const tokens = replyText.match(/.{1,4}/gu) || [replyText];
      for (const tok of tokens) {
        await sleep(isStreamBench ? 26 : 14, signal);
        pushFrame({
          kind: 'content_delta',
          tMs: Number((performance.now() - startAt).toFixed(1)),
          rawBytes: Buffer.byteLength(tok) + 76,
          textDelta: tok,
          responseModel,
          systemFingerprint,
          serviceTier,
          preview: JSON.stringify(tok),
          meaningful: true,
        });
      }
    }
  }

  await sleep(8, signal);
  const endRel = Number((performance.now() - startAt).toFixed(1));
  const streamUsage = isFakeInjected
    ? { ...usageObj, completion_tokens: Math.round(usageObj.completion_tokens * 1.14) }
    : usageObj;

  pushFrame({
    kind: 'usage_frame',
    tMs: endRel,
    rawBytes: 148,
    usage: streamUsage,
    responseModel,
    systemFingerprint,
    serviceTier,
    finishReason: effectiveFinishReason,
    preview: `usage: prompt=${streamUsage.prompt_tokens}, completion=${streamUsage.completion_tokens}`,
    meaningful: false,
  });
  pushFrame({ kind: 'done_marker', tMs: endRel + 0.5, rawBytes: 14, preview: '[DONE]', meaningful: false });

  return {
    ok: true,
    statusCode: 200,
    headers: {
      server: isClean ? 'cloudflare' : 'nginx/1.24.0',
      'cf-ray': isClean ? '99f1028836-SJC' : undefined,
      'openai-processing-ms': isClean ? '184' : undefined,
      'x-ratelimit-limit-requests': isClean ? '10000' : undefined,
      'x-request-id': `req_stream_${idx}`,
    },
    timings: {
      dnsMs: 4.1,
      tcpMs: 11.8,
      tlsMs: 17.2,
      headersMs: frames[0].tMs - 2,
      firstByteMs: frames[0].tMs,
      totalMs: endRel + 1,
    },
    forcedNonStreamFallback: false,
    frames,
    assembledText: replyText,
    assembledReasoning: '',
    assembledToolCalls: toolCalls || [],
    usage: streamUsage,
    responseId: mockCompletionId,
    responseCreated: Math.floor(Date.now() / 1000),
    responseModel,
    systemFingerprint,
    serviceTier,
    finishReason: effectiveFinishReason,
    rawBodyPreview: `data: {"model":"${responseModel}", ...}\ndata: [DONE]`,
  };
}
