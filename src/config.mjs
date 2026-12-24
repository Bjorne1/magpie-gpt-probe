import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 3496;
export const DEFAULT_GATEWAY = "http://127.0.0.1:3425";
export const DEFAULT_MODEL = "gpt-6.3-astra";
export const DEFAULT_L12_EFFORT = "low";
export const DEFAULT_L3_EFFORT = "medium";

export const DEFAULT_L3_PROMPT = [
  "直接输出一个完整的单文件 HTML（包含内联 SVG 与 CSS/JS 动画），用 SVG 绘制一个长腿青蛙骑自行车的 2D 动画。",
  "要求：结构完整可直接在浏览器运行，车轮旋转、长腿踩踏板联动与车身律动清晰自然；不要解释、不要使用工具或读取外部文件，只输出完整 HTML 代码。",
].join("");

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
