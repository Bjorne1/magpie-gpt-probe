/**
 * 双轴正交真伪 × 渠道溯源决策树 + 100 分制防坑透明账单
 * 全中立开源准则：无任何域名/品牌白名单，所有网关在同一套探针与分词规则下对等裁决
 */
import { ATOMIC_CATEGORIES } from './probes.mjs';

/**
 * 推导 GPT 中转站双轴正交结论：
 * 1. authenticity: 'authentic' | 'authentic_degraded' | 'third_party' | 'suspicious' | 'counterfeit' | 'inconclusive'
 * 2. channel: 'openai_official' | 'subscription_pool' | 'standard_relay' | 'reverse_wrapper' | null
 */
function deriveVerdictAndChannel(rawReport, score) {
  const r = rawReport.results || {};
  const headers = rawReport.capturedHeaders || {};
  const st = r.stream_ttft;
  const inj = r.injection_canary;
  const bill = r.billing_audit;
  const pc = r.prompt_cache;
  const pool = r.pool_consistency;
  const auth = r.model_authenticity;
  const cap = r.capabilities;

  const signals = [];

  if (st?.status === 'error') {
    return {
      authenticity: 'inconclusive',
      authenticityLabel: '无法判定',
      channel: null,
      channelLabel: '连接中断 / 鉴权失败',
      confidence: 95,
      marketPriceHint: '接口未连通，请检查 Base URL、API Key 或网络代理配置',
      description: '主对话流握手失败，未能获取有效模型响应载荷。',
      signals: [`主通道错误: ${st.errorMessage || st.httpStatus}`],
    };
  }

  const hasOfficialHeaders =
    Boolean(headers['openai-processing-ms']) ||
    Boolean(headers['x-ratelimit-limit-requests']) ||
    Boolean(headers['openai-organization']) ||
    Boolean(headers['openai-version'] && headers['x-request-id']);
  const hasCloudflareRay = Boolean(headers['cf-ray']);
  const hasBillingApi = Boolean(rawReport.ledger?.quotaDeltaAudit?.supported);

  const isFakeTtft = Boolean(st?.dynamics?.isFakeTtftPadding);
  const isPseudoStream = Boolean(st?.dynamics?.isBufferedPseudoStream);
  const hasWrapperInjection = (inj?.matchedWrappers?.length ?? 0) > 0;
  const isCodexBaseline = Boolean(inj?.promptTokenAudit?.isCodexInstructionsBaseline);
  const hasHiddenTokens =
    (inj?.promptTokenAudit?.hiddenDeltaTokens ?? 0) > 24 && !isCodexBaseline;
  const sysLost = inj && !inj.systemRoleIntact;
  const multiTurnLost = inj && inj.multiTurnIntact === false;
  const visionFailed = cap && cap.visionAntiDrop && !cap.visionAntiDrop.passed;
  const toolsFailed = cap && cap.nativeToolCalling && !cap.nativeToolCalling.passed;
  const responsesOk = Boolean(cap?.responsesEndpoint?.supported);
  const cacheHitPct =
    pc?.effectiveCacheHitPct ??
    (pc?.status === 'pass'
      ? (pc.activeHitAvgPct ?? pc.avgHitRatioPct ?? null)
      : (pc?.avgHitRatioPct ?? null));
  const modelDowngraded = Boolean(rawReport.modelCheck?.downgraded || pool?.modelDowngradeDetected);
  const flexTier = Boolean(pool?.flexTierDetected);
  const logicFailed = auth && auth.status === 'fail';
  const tokenRatio = rawReport.ledger?.overallTokenRatio ?? 1.0;
  const quotaRatio = rawReport.ledger?.quotaDeltaAudit?.effectiveMultiplier ?? null;

  // 收集逆向信号与正向信号
  let reverseSignalCount = 0;
  if (isFakeTtft) {
    reverseSignalCount++;
    signals.push(`检出抢跑空包假首字 (+${st.dynamics.ttftPaddingGapMs}ms 注水差)`);
  }
  if (isPseudoStream) {
    reverseSignalCount++;
    signals.push('流式末端整包倾泻，存在非流式阻塞转封装特征');
  }
  if (hasWrapperInjection) {
    reverseSignalCount += 2;
    signals.push(`暴露逆向客户端壳特征: ${inj.matchedWrappers.join(', ')}`);
  }
  if (sysLost) {
    reverseSignalCount++;
    signals.push('System 角色权重失效或被上游固定提示词覆盖');
  }
  if (multiTurnLost) {
    reverseSignalCount++;
    signals.push('3 轮对话丢失首轮历史，存在上下文滑窗裁剪');
  }
  if (visionFailed) {
    reverseSignalCount++;
    signals.push('动态真 PNG 识图失败，高度疑似网页逆向静默吞图');
  }
  if (toolsFailed) {
    reverseSignalCount++;
    signals.push('不支持标准原生 Function Calling (tool_calls)');
  }
  if (hasHiddenTokens) {
    signals.push(`纯用户输入多计 +${inj.promptTokenAudit.hiddenDeltaTokens} tok 隐藏上下文`);
  }
  if (modelDowngraded) {
    const models = rawReport.modelCheck?.samples.filter(s => s.downgraded).map(s => s.model) || pool?.uniqueModels || [];
    signals.push(`返回型号低于所选版本或档位（${[...new Set(models)].join(', ')}）`);
  }
  if (flexTier) {
    signals.push('接口返回了 service_tier="flex"，需核对该型号支持的档位');
  }
  if (hasOfficialHeaders) {
    signals.push('响应头包含 OpenAI 原生处理遥测与速率配额头');
  }
  if (responsesOk) {
    signals.push('原生打通 /v1/responses 新一代协议栈');
  }
  if (pc?.status === 'pass' && cacheHitPct !== null && cacheHitPct >= 65) {
    signals.push(`长前缀自动缓存稳定命中 (${cacheHitPct}%)`);
  }

  // 渠道识别（严格保持厂商中立，不针对任何特定网关品牌绑定专属美化头衔）
  let channel = 'standard_relay';
  let channelLabel = '标准聚合中转网关 (One API / New API / LiteLLM 类)';
  let marketPriceHint = '计费以目标站点的价格和实际扣款为准。';

  if (reverseSignalCount >= 2 || hasWrapperInjection) {
    channel = 'reverse_wrapper';
    channelLabel = '网页 / IDE 客户端逆向套壳接口';
    marketPriceHint = '极低成本逆向源（常来自包月网页/IDE 套壳），切忌按正价官倍 API 付费充值';
  } else if (hasOfficialHeaders && hasCloudflareRay && !hasBillingApi && (cacheHitPct === null || cacheHitPct >= 60)) {
    channel = 'openai_official';
    channelLabel = '兼容 OpenAI 原生响应头';
    marketPriceHint = '按官方公开单价估算，实际费用以目标站点账单为准。';
  } else if (!hasOfficialHeaders && responsesOk && (cacheHitPct === null || cacheHitPct >= 45)) {
    channel = 'subscription_pool';
    channelLabel = 'Responses 兼容网关';
    marketPriceHint = '已测通 Responses，缓存折扣以账单为准。';
  }

  // 真伪品质裁决
  if (modelDowngraded || (logicFailed && reverseSignalCount >= 2) || hasWrapperInjection) {
    return {
      authenticity: 'counterfeit',
      authenticityLabel: modelDowngraded ? '型号降级' : '发现异常',
      channel,
      channelLabel,
      confidence: Math.min(98, 82 + reverseSignalCount * 4),
      marketPriceHint,
      description: modelDowngraded ? '至少一次请求返回了更早版本或较低档位的型号。请核对各接口的实测回显。' : '检测到异常的上下文或响应行为，请查看对应样本。',
      signals,
    };
  }

  if (reverseSignalCount >= 2 || isFakeTtft || tokenRatio > 1.35 || (quotaRatio && quotaRatio > 1.45)) {
    return {
      authenticity: 'suspicious',
      authenticityLabel: '存疑掺水',
      channel,
      channelLabel,
      confidence: 86,
      marketPriceHint,
      description: '检出空包假首字伪装、隐藏 Prompt 计费膨胀或多项原生能力缺失，存在明显人为注水或二次篡改痕迹。',
      signals,
    };
  }

  if (rawReport.modelCheck?.status === 'warn') {
    return {
      authenticity: 'inconclusive', authenticityLabel: '型号待核实', channel, channelLabel,
      confidence: 0, marketPriceHint,
      description: '返回的型号或服务档位缺失或不一致，请核对各接口的回显样本。', signals,
    };
  }

  if (score >= 94 && tokenRatio <= 1.08 && (quotaRatio === null || quotaRatio <= 1.12)) {
    return {
      authenticity: 'authentic',
      authenticityLabel: '表现一致',
      channel,
      channelLabel,
      confidence: hasOfficialHeaders ? 96 : 90,
      marketPriceHint,
      description: '已测项目整体表现与预期一致。接口回显和行为测试只能作为参考，无法证明底层模型身份。',
      signals,
    };
  }

  if (flexTier || (cacheHitPct !== null && cacheHitPct < 50 && score >= 78)) {
    return {
      authenticity: 'authentic_degraded',
      authenticityLabel: '正品微瑕',
      channel,
      channelLabel,
      confidence: 84,
      marketPriceHint,
      description: '底层模型为真 GPT，但存在无粘性多号打散（缓存命中偏低）或混用 Flex 慢速队列等轻度体验折损。',
      signals,
    };
  }

  return {
    authenticity: 'third_party',
    authenticityLabel: '良心中转',
    channel,
    channelLabel,
    confidence: 82,
    marketPriceHint,
    description: '经第三方标准中转网关转发，核心对话、工具与多模态能力正常，未发现恶意注入与假首字欺诈。',
    signals,
  };
}

export function evaluateInspectionReport(rawReport) {
  const r = rawReport.results || {};
  const deductions = [];
  const riskFlags = [];
  const highlights = [];
  let score = 100;

  const deduct = (points, category, reason) => {
    score = Math.max(0, score - points);
    deductions.push({ points: -points, category, reason });
  };

  // 1. 流式与假首字审计
  const st = r.stream_ttft;
  if (st?.status === 'error') {
    deduct(25, '流式首字', `主对话流请求失败: ${st.errorMessage || st.httpStatus}`);
    riskFlags.push({ level: 'danger', tag: '流式主接口不可用' });
  } else if (st?.dynamics) {
    const d = st.dynamics;
    if (st.forcedNonStreamFallback) {
      deduct(18, '流式首字', '网关忽略 stream:true 直接返回非流式整包 JSON');
      riskFlags.push({ level: 'danger', tag: '不支持 SSE 真流式' });
    }
    if (d.firstContentMs === null) {
      deduct(12, '流式正文', '流式请求未收到可见正文，无法测量正文延迟');
      riskFlags.push({ level: 'danger', tag: '缺少流式正文' });
    } else if (d.isFakeTtftPadding) {
      deduct(
        22,
        '空包假首字',
        `首帧 ${d.rawFirstFrameMs}ms 抢跑（前置 ${d.preContentEmptyFrames} 帧空包/心跳），真实首字 ${d.realTtftMs}ms，水分差 +${d.ttftPaddingGapMs}ms`
      );
      riskFlags.push({ level: 'danger', tag: `空包假首字 (+${d.ttftPaddingGapMs.toFixed(0)}ms 水分)` });
    } else {
      highlights.push(`首段正文 ${d.firstContentMs ?? d.realTtftMs} ms`);
    }
    if (d.isBufferedPseudoStream) {
      deduct(16, '缓冲伪流式', '前 88%+ 时间无真实字符，末尾瞬间倾泻切片，疑似非流式转伪装流');
      riskFlags.push({ level: 'danger', tag: '整包缓冲伪流式' });
    }
  }

  // 2. 提示词注入与上下文纯净度
  const inj = r.injection_canary;
  if (inj && inj.status !== 'error') {
    if (!inj.systemRoleIntact) {
      deduct(20, '上下文完整性', 'System 系统指令失效或被上游高权重暗桩覆盖');
      riskFlags.push({ level: 'danger', tag: 'System 指令被吞/被篡改' });
    }
    if (inj.multiTurnIntact === false) {
      deduct(15, '历史滑窗偷裁', '3 轮对话丢失第 1 轮锚点口令，疑似网关偷偷裁剪历史省输入费');
      riskFlags.push({ level: 'danger', tag: '多轮历史被偷偷裁剪' });
    }
    if (inj.matchedWrappers?.length > 0) {
      deduct(22, '逆向套壳注入', `检出客户端逆向壳特征：${inj.matchedWrappers.join('、')}`);
      riskFlags.push({ level: 'danger', tag: inj.matchedWrappers[0] });
    }
    if (
      (inj.promptTokenAudit?.hiddenDeltaTokens ?? 0) > 24 &&
      !inj.promptTokenAudit?.isCodexInstructionsBaseline
    ) {
      deduct(
        15,
        '隐藏 Prompt 注入',
        `纯用户输入莫名多出 +${inj.promptTokenAudit.hiddenDeltaTokens} tokens 输入计费`
      );
      riskFlags.push({
        level: 'danger',
        tag: `暗藏前置 Prompt (+${inj.promptTokenAudit.hiddenDeltaTokens} tok)`,
      });
    }
    if (inj.brevityTruncationSuspected) {
      deduct(10, '省流截断暗桩', `要求 >=130 汉字详述但仅产出 ${inj.cjkLengthProduced} 字`);
      riskFlags.push({ level: 'warn', tag: '疑似省流简短回答暗桩' });
    }
    if ((inj.invisibleWatermark?.count ?? 0) > 0) {
      deduct(8, '不可见水印', `响应混入 ${inj.invisibleWatermark.count} 个零宽字符`);
      riskFlags.push({ level: 'warn', tag: '零宽字符暗水印' });
    }
    if (inj.findings?.length === 0) {
      highlights.push('System 与 3 轮记忆纯净，零注入/零水印');
    }
  }

  // 3. 分词计费与额外收费项审计
  const bill = r.billing_audit;
  if (bill && bill.status !== 'error') {
    const outDelta =
      (bill.nonStreamUsage?.completion_tokens ?? 0) -
      (bill.reasoningTokensDeclared ?? 0) -
      (bill.localExpectedOutputTokens ?? 0);
    if (
      bill.completionInflationRatio &&
      bill.completionInflationRatio > 1.3 &&
      outDelta > 16
    ) {
      deduct(
        18,
        '输出计费虚标',
        `可见输出分词膨胀 ${((bill.completionInflationRatio - 1) * 100).toFixed(0)}% (+${outDelta} tok)`
      );
      riskFlags.push({
        level: 'danger',
        tag: `输出 Token 虚标 ${bill.completionInflationRatio}x`,
      });
    }
    if (bill.idsUnique === false) {
      deduct(12, '防重放签名', '同参双次请求返回了完全相同的静态 ID，疑似假缓存重放');
      riskFlags.push({ level: 'danger', tag: '静态响应 ID 重放嫌疑' });
    }
    if (!bill.streamUsage) {
      deduct(5, '计费透明度', '流式响应不支持 stream_options.include_usage 实时披露账单');
      riskFlags.push({ level: 'warn', tag: '流式不回传 Usage' });
    }
    const stNetOut =
      (bill.streamUsage?.completion_tokens ?? 0) -
      (bill.streamUsage?.completion_tokens_details?.reasoning_tokens ?? 0);
    const nsNetOut =
      (bill.nonStreamUsage?.completion_tokens ?? 0) -
      (bill.reasoningTokensDeclared ?? 0);
    if (
      bill.streamOutputOvercharge &&
      bill.completionInflationRatio &&
      bill.streamOutputOvercharge - bill.completionInflationRatio > 0.16 &&
      stNetOut - nsNetOut > 8
    ) {
      deduct(10, '流式暗算膨胀', `流式净输出计费 (${bill.streamOutputOvercharge}x) 显著高于非流式`);
      riskFlags.push({ level: 'danger', tag: '流式多扣费偏差' });
    }
  }

  // 全轮分词成本比与单轮输入虚标闭环扣分（杜绝高分词膨胀不扣分）
  const overallTokenRatio = rawReport.ledger?.overallTokenRatio ?? 1.0;
  if (overallTokenRatio > 1.5) {
    const pts = Math.min(32, Math.round(20 + (overallTokenRatio - 1.5) * 30));
    deduct(
      pts,
      '全轮分词账单膨胀',
      `全轮申报账单为本地精确分词基线的 ${overallTokenRatio}x（疑似隐性倍率膨胀或未折算缓存单价）`
    );
    riskFlags.push({ level: 'danger', tag: `全轮分词膨胀 ${overallTokenRatio}x` });
  } else if (overallTokenRatio > 1.25) {
    const pts = Math.round(10 + (overallTokenRatio - 1.25) * 28);
    deduct(pts, '全轮分词计费偏高', `全轮申报账单为本地精确分词基线的 ${overallTokenRatio}x`);
    riskFlags.push({ level: 'warn', tag: `分词计费偏高 ${overallTokenRatio}x` });
  } else if (overallTokenRatio > 1.12) {
    deduct(6, '分词计费轻度偏离', `全轮申报账单为本地精确分词基线的 ${overallTokenRatio}x`);
    riskFlags.push({ level: 'warn', tag: `分词略偏高 ${overallTokenRatio}x` });
  } else if (
    bill &&
    bill.status !== 'error' &&
    bill.promptInflationRatio &&
    bill.promptInflationRatio > 1.3 &&
    (bill.nonStreamUsage?.prompt_tokens ?? 0) -
      (bill.localExpectedPromptTokens ?? 0) -
      (bill.protocolBaselineTokens ?? 0) >
      16
  ) {
    deduct(10, '单轮输入分词膨胀', `单轮净输入分词计费膨胀 ${bill.promptInflationRatio}x`);
    riskFlags.push({ level: 'warn', tag: `输入分词膨胀 ${bill.promptInflationRatio}x` });
  }

  const qAudit = rawReport.ledger?.quotaDeltaAudit;
  if (qAudit?.supported && qAudit.effectiveMultiplier !== null) {
    if (qAudit.effectiveMultiplier > 1.5) {
      deduct(
        20,
        '账面扣费倍率',
        `网关额度实扣为官方目录价的 ${qAudit.effectiveMultiplier}x`
      );
      riskFlags.push({ level: 'danger', tag: `实测账单倍率 ${qAudit.effectiveMultiplier}x` });
    } else if (qAudit.effectiveMultiplier > 1.2) {
      deduct(
        10,
        '账面扣费倍率',
        `网关额度实扣为官方目录价的 ${qAudit.effectiveMultiplier}x`
      );
      riskFlags.push({ level: 'warn', tag: `实测账单倍率 ${qAudit.effectiveMultiplier}x` });
    } else if (qAudit.effectiveMultiplier < 0.9) {
      highlights.push(
        `超值实扣倍率 ${qAudit.effectiveMultiplier}x (约为官价 ${(qAudit.effectiveMultiplier * 10).toFixed(1)} 折)`
      );
    } else {
      highlights.push(`令牌余额实扣倍率 ${qAudit.effectiveMultiplier}x`);
    }
  }

  if (rawReport.clientProfile?.autoUpgraded) {
    highlights.push('已自动适配编程客户端门禁 (Codex CLI)');
  }

  // 4. 前缀缓存率审计
  const pc = r.prompt_cache;
  if (pc?.status === 'error' || pc?.missingRounds) {
    riskFlags.push({ level: 'warn', tag: '缓存样本不足，未据此扣分' });
  } else if (pc) {
    if (pc.status === 'pass') {
      const shownPct = pc.effectiveCacheHitPct ?? pc.activeHitAvgPct ?? pc.avgHitRatioPct;
      const steadyHits = pc.steadyHitRoundsCount ?? pc.hitRoundsCount;
      const steadyTotal = pc.steadyFollowUpCount ?? pc.followUpCount;
      const blockSuffix =
        pc.activeBlockEfficiencyPct && pc.activeBlockEfficiencyPct >= 95
          ? ` · 块命中 ${pc.activeBlockEfficiencyPct}%`
          : '';
      highlights.push(
        `缓存占比 ${shownPct}% (${steadyHits}/${steadyTotal} 轮稳态命中${blockSuffix})`
      );
    } else if (pc.hitRoundsCount > 0) {
      deduct(6, '前缀缓存', `多轮缓存仅低频命中 (${pc.hitRoundsCount}/${pc.followUpCount})，号池粘性不足`);
      riskFlags.push({ level: 'warn', tag: `缓存偶发命中 ${pc.avgHitRatioPct}%` });
    } else {
      deduct(12, '前缀缓存', '连续长前缀复读缓存命中率 0%（无粘性散池或剥离缓存折扣）');
      riskFlags.push({ level: 'warn', tag: '0% 缓存命中' });
    }
  }

  // One deduction per issue, even when multiple endpoints returned a lower model.
  const pool = r.pool_consistency;
  const check = rawReport.modelCheck;
  if (check?.downgraded || pool?.modelDowngradeDetected) {
    const mismatches = check?.samples.filter(s => s.downgraded).map(s => `${s.protocol} → ${s.model}`);
    deduct(25, '模型降级', `请求 ${rawReport.model}，检测到较低版本或档位（${mismatches?.join('、') || pool?.uniqueModels?.join(', ')}）`);
    riskFlags.push({ level: 'danger', tag: '检测到模型降级' });
  } else if (check && !check.matched) {
    const conflicting = check.samples.some(sample => sample.model && !sample.matched);
    const label = conflicting ? '返回型号与请求不一致' : '部分请求缺少型号回显';
    if (st?.status !== 'error') {
      deduct(6, '型号核对', label);
      riskFlags.push({ level: 'warn', tag: label });
    }
  } else if (pool?.uniqueModels?.length > 1) {
    deduct(5, '混池快照', `并发返回不同型号或快照（${pool.uniqueModels.join(', ')}）`);
    riskFlags.push({ level: 'warn', tag: '多快照混池' });
  }
  if (check?.unsupportedTier) {
    deduct(6, '服务档位', 'GPT-6.3 Astra 返回了官方未列为支持的 Flex 或 Ultrafast 档位，需向网关核对');
    riskFlags.push({ level: 'warn', tag: '服务档位异常' });
  } else if (pool?.flexTierDetected) {
    deduct(10, '队列降档', '检测到 Flex 低优先级队列');
    riskFlags.push({ level: 'warn', tag: 'Flex 慢速队列' });
  }
  if (r.capabilities?.audioInput?.passed === false) {
    riskFlags.push({ level: 'warn', tag: '音频未通过，单独提示' });
  }

  // 6. 模型动态微基准验真
  const auth = r.model_authenticity;
  if (auth && auth.status === 'fail') {
    deduct(18, '模型逻辑验真', '未通过实时随机生成的状态机精确校验题，疑似套壳弱模型降智');
    riskFlags.push({ level: 'danger', tag: '动态逻辑验真未通过' });
  }

  // 7. 多模态与双协议栈完备度
  const cap = r.capabilities;
  if (cap && cap.status !== 'error') {
    if (!cap.nativeToolCalling?.passed) {
      deduct(8, '函数调用', '不支持标准原生 tool_calls 结构');
      riskFlags.push({ level: 'warn', tag: 'Tool Calling 残缺' });
    }
    if (!cap.visionAntiDrop?.passed) {
      deduct(10, '真实识图', cap.visionAntiDrop?.diagnosis || '动态 PNG 识图失败或被静默吞图');
      riskFlags.push({ level: 'danger', tag: '识图失败 / 疑似静默吞图' });
    } else if (cap.nativeToolCalling?.passed) {
      highlights.push('动态真 PNG 识图与原生 Tool Calling 通过');
    } else {
      highlights.push('动态真 PNG 识图通过');
    }
    if (!cap.responsesEndpoint?.supported) {
      deduct(4, '双协议栈', '未实现 /v1/responses 端点（不支持 Codex 原生 Responses 协议）');
      riskFlags.push({ level: 'warn', tag: '不支持 /v1/responses' });
    } else {
      highlights.push('原生支持 /v1/responses 新协议');
    }
  }

  const verdictDetail = deriveVerdictAndChannel(rawReport, score);

  // 硬性一致性门禁：杜绝定性结论为“存疑掺水/假冒”或含高危红标时总分仍虚高为 S/A 级
  if (verdictDetail.authenticity === 'counterfeit') {
    score = Math.min(score, 48);
  } else if (verdictDetail.authenticity === 'suspicious') {
    score = Math.min(score, 78);
  } else if (riskFlags.some((f) => f.level === 'danger') || overallTokenRatio > 1.12) {
    score = Math.min(score, 93);
  }

  let grade = 'S';
  let gradeLabel = '纯净标杆级 · 原生直连或高水准粘性号池';
  if (score < 50) {
    grade = 'D';
    gradeLabel = '高危避坑级 · 检出假首字 / 暗桩注入 / 虚标或偷换模型';
  } else if (score < 70) {
    grade = 'C';
    gradeLabel = '水分存疑级 · 存在明显协议残缺、混池或计费偏差';
  } else if (score < 86) {
    grade = 'B';
    gradeLabel = '常规可用级 · 核心对话正常，但计费倍率、缓存粘性或协议有短板';
  } else if (score < 95) {
    grade = 'A';
    gradeLabel = '优质推荐级 · 流式真实、计费诚实、核心能力齐备';
  }

  // 汇总 6 大分类指示灯矩阵
  const atomicList = rawReport.atomicProbes || [];
  const categories = ATOMIC_CATEGORIES.map((cat) => {
    const items = atomicList.filter((p) => p.category === cat.id);
    if (items.length === 0) {
      return { id: cat.id, label: cat.label, status: 'pending', passedCount: 0, totalCount: 0 };
    }
    const hasFail = items.some((p) => p.status === 'fail');
    const hasWarn = items.some((p) => p.status === 'warn');
    const passedCount = items.filter((p) => p.status === 'pass').length;
    return {
      id: cat.id,
      label: cat.label,
      status: hasFail ? 'fail' : hasWarn ? 'warn' : 'pass',
      passedCount,
      totalCount: items.length,
    };
  }).filter((c) => c.totalCount > 0);

  return {
    score,
    grade,
    gradeLabel,
    verdictDetail,
    categories,
    riskFlags,
    highlights,
    deductions,
  };
}
