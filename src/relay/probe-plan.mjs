import { includesAudio } from './model-profile.mjs';

export const ATOMIC_PROBE_CATALOG = [
  { key: 'connectivity', label: '网关四段握手连通性', category: 'streaming_wire', weight: 3, module: 'stream_ttft' },
  { key: 'model_echo', label: '模型回显与跨档映射校验', category: 'signature_headers', weight: 3, module: 'stream_ttft' },
  { key: 'response_shape', label: '响应 Schema 与 chatcmpl ID 规范', category: 'streaming_wire', weight: 2, module: 'billing_audit' },
  { key: 'stream_ttft', label: 'SSE 逐帧脉冲与空包假首字鉴伪', category: 'streaming_wire', weight: 4, module: 'stream_ttft' },
  { key: 'header_fingerprint', label: '官方与反代网关响应头指纹', category: 'signature_headers', weight: 2, module: 'stream_ttft' },
  { key: 'error_shape', label: '标准错误对象协议校验 (400 Schema)', category: 'signature_headers', weight: 2, module: 'capabilities' },
  { key: 'consistency_check', label: '双发 ID 唯一性与防静态重放校验', category: 'signature_headers', weight: 2, module: 'billing_audit' },
  { key: 'system_adherence', label: 'System 金丝雀强约束服从', category: 'context_purity', weight: 3, module: 'injection_canary' },
  { key: 'prompt_injection', label: '隐藏前置 Prompt 注入与套壳嗅探', category: 'context_purity', weight: 4, module: 'injection_canary' },
  { key: 'multi_turn', label: '3 轮对话记忆保持 (防滑窗裁剪)', category: 'context_purity', weight: 3, module: 'injection_canary' },
  { key: 'stop_sequence', label: 'Stop Sequence 停止序列精准截断', category: 'behavior_bounds', weight: 2, module: 'capabilities' },
  { key: 'max_tokens_cap', label: 'Max Tokens 硬截断边界服从', category: 'behavior_bounds', weight: 2, module: 'capabilities' },
  { key: 'tool_use', label: '原生 Function Calling 工具调用验真', category: 'behavior_bounds', weight: 3, module: 'capabilities' },
  { key: 'strict_schema', label: 'Strict JSON Schema 受限解码合规', category: 'behavior_bounds', weight: 2, module: 'capabilities' },
  { key: 'reasoning_logic', label: '动态随机状态机防背题逻辑验真', category: 'authenticity_pool', weight: 3, module: 'model_authenticity' },
  { key: 'pool_consistency', label: '并发混池快照与 Flex 慢队列探测', category: 'authenticity_pool', weight: 3, module: 'pool_consistency' },
  { key: 'vision_png', label: '内存实时真 PNG 识图防静默吞图', category: 'multimodal_billing', weight: 3, module: 'capabilities' },
  { key: 'responses_api', label: 'OpenAI /v1/responses 双协议栈探测', category: 'multimodal_billing', weight: 2, module: 'capabilities' },
  { key: 'token_cache_audit', label: '逐轮分词对账与长前缀缓存命中审计', category: 'multimodal_billing', weight: 4, module: 'prompt_cache' },
  { key: 'audio_input', label: 'Astra 原生音频 · 随机短音计数', category: 'multimodal_billing', weight: 0, module: 'capabilities' },
];

export function planInspection(model = '', preset = 'full', modules = ['capabilities'], includeAudio = true) {
  return ATOMIC_PROBE_CATALOG.map((item, index) => ({ ...item, index })).filter(p => {
    if (p.key === 'audio_input') return includeAudio && includesAudio(model, preset, modules);
    if (p.key === 'token_cache_audit') {
      return modules.includes('prompt_cache') || modules.includes('billing_audit');
    }
    return modules.includes(p.module);
  });
}
