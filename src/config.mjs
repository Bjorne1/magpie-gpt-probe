import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 3496;
export const DEFAULT_GATEWAY = "http://127.0.0.1:3425";
export const DEFAULT_MODEL = "gpt-6.3-astra";
export const DEFAULT_L12_EFFORT = "low";
export const DEFAULT_L3_EFFORT = "medium";

export const DEFAULT_L3_PROMPT =
  "直接在项目根目录创建一个HTML，内容是SVG绘制一个长腿青蛙骑自行车的2D动画，不要测试，别用子代理，别读取其他文件，就直接出就行。";

export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"];

export function resolveMagpieConfigDir() {
  if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR;
  if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, "magpie");
  return join(homedir(), ".config", "magpie");
}

export function resolvePort(value) {
  const raw = value ?? process.env.MAGPIE_GPT_PROBE_PORT ?? DEFAULT_PORT;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
}

export function resolveGatewayUrl(value) {
  const raw =
    value ||
    process.env.MAGPIE_GPT_PROBE_GATEWAY ||
    process.env.MAGPIE_ADDR ||
    DEFAULT_GATEWAY;
  const trimmed = String(raw).trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

export function resolveDataDir(value) {
  if (value) return String(value);
  if (process.env.MAGPIE_GPT_PROBE_DATA_DIR) return process.env.MAGPIE_GPT_PROBE_DATA_DIR;
  return join(resolveMagpieConfigDir(), "gpt-probe");
}

export function resolveApiKey(value) {
  return String(
    value ||
      process.env.MAGPIE_GPT_PROBE_API_KEY ||
      process.env.MAGPIE_API_KEY ||
      process.env.MAGPIE_GATEWAY_KEY ||
      ""
  ).trim();
}
