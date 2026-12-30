const MODEL_CONTEXT_LIMITS = [
  { match: /gemini/i, limit: 1_000_000 },
  { match: /claude/i, limit: 200_000 },
  { match: /gpt-5|o3|codex/i, limit: 256_000 },
  { match: /gpt-4/i, limit: 128_000 },
];

export function inferContextLimit(modelName, defaultLimit = 200_000) {
  if (!modelName) return defaultLimit;
  for (const rule of MODEL_CONTEXT_LIMITS) {
    if (rule.match.test(modelName)) return rule.limit;
  }
  return defaultLimit;
}

export function toTimestampMs(raw) {
  if (!raw) return null;
  if (typeof raw === 'number') {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof raw === 'object' && typeof raw.seconds === 'number') {
    return raw.seconds * 1000 + Math.round((raw.nanos || 0) / 1e6);
  }
  return null;
}

function toSafeNum(val) {
  const n = Number(val ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function normalizeUsageObject(u) {
  if (!u || typeof u !== 'object') return null;
  const inputTokens = toSafeNum(u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? u.prompt_tokens);
  const cacheReadTokens = toSafeNum(
    u.cacheReadTokens ?? u.cache_read_tokens ?? u.cachedContentTokenCount ?? u.cacheReadInputTokens,
  );
  const cacheWriteTokens = toSafeNum(
    u.cacheWriteTokens ?? u.cache_write_tokens ?? u.cacheCreationInputTokens ?? u.cache_creation_input_tokens,
  );
  const outputTokens = toSafeNum(
    u.outputTokens ?? u.output_tokens ?? u.candidatesTokenCount ?? u.responseOutputTokens,
  );
  const thinkingTokens = toSafeNum(u.thinkingOutputTokens ?? u.thinking_output_tokens ?? u.thinkingTokens);
  const totalContext = inputTokens + cacheReadTokens + cacheWriteTokens;
  if (totalContext > 0 || outputTokens > 0) {
    return { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, thinkingTokens, totalContext };
  }
  return null;
}

function extractStepUsage(step) {
  const candidates = [
    step?.metadata?.usage,
    step?.plannerResponse?.usage,
    step?.usage,
    step?.genMetadata?.usage,
    step?.llmUsage,
  ].filter(Boolean);

  for (const u of candidates) {
    const norm = normalizeUsageObject(u);
    if (norm) return norm;
  }
  return null;
}

function extractGeneratorEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const cm = entry.chatModel || entry.chat_model || entry;
  const usage =
    normalizeUsageObject(cm?.usage) ||
    normalizeUsageObject(cm?.retryInfos?.[cm.retryInfos.length - 1]?.usage) ||
    normalizeUsageObject(entry?.usage);
  const cwMeta =
    cm?.chatStartMetadata?.contextWindowMetadata ||
    cm?.chat_start_metadata?.context_window_metadata ||
    null;
  const maxContextTokens = toSafeNum(cwMeta?.maxContextTokens ?? cwMeta?.max_context_tokens);
  const estimatedTokensUsed = toSafeNum(cwMeta?.estimatedTokensUsed ?? cwMeta?.estimated_tokens_used);
  const model =
    cm?.responseModel ||
    cm?.response_model ||
    cm?.model ||
    cm?.usage?.model ||
    '';
  const ts =
    toTimestampMs(cm?.completedAt) ||
    toTimestampMs(cm?.createdAt) ||
    toTimestampMs(entry?.completedAt) ||
    toTimestampMs(entry?.createdAt) ||
    toTimestampMs(entry?.timestamp);
  const stepIndices = Array.isArray(entry.stepIndices)
    ? entry.stepIndices.map(Number).filter(Number.isFinite)
    : [];
  const lastStepIndex = stepIndices.length > 0 ? stepIndices[stepIndices.length - 1] : null;
  return { usage, maxContextTokens, estimatedTokensUsed, model, ts, lastStepIndex };
}

/**
 * Resolve the active conversation ID from iframe query or GetAllCascadeTrajectories.
 */
export function resolveActiveConversationId(requestedId, trajectoriesRes) {
  if (requestedId && requestedId !== '_new') {
    return { conversationId: requestedId, isNewConversation: false };
  }
  if (requestedId === '_new') {
    return { conversationId: '', isNewConversation: true };
  }

  const summaries =
    trajectoriesRes?.trajectorySummaries ||
    trajectoriesRes?.trajectories ||
    {};

  const entries = Array.isArray(summaries)
    ? summaries.map((item) => [item.cascadeId || item.id, item])
    : Object.entries(summaries);

  if (entries.length === 0) {
    return { conversationId: '', isNewConversation: false };
  }

  entries.sort((a, b) => {
    const ta = toTimestampMs(a[1]?.lastModifiedTime || a[1]?.lastUserViewTime || a[1]?.updatedAt) || 0;
    const tb = toTimestampMs(b[1]?.lastModifiedTime || b[1]?.lastUserViewTime || b[1]?.updatedAt) || 0;
    return tb - ta;
  });

  return { conversationId: entries[0][0] || '', isNewConversation: false };
}

export function extractTrajectoryLastModifiedMs(conversationId, trajectoriesRes) {
  if (!conversationId || !trajectoriesRes) return null;
  const summaries =
    trajectoriesRes?.trajectorySummaries ||
    trajectoriesRes?.trajectories ||
    {};
  let summary = null;
  if (Array.isArray(summaries)) {
    summary = summaries.find((item) => (item?.cascadeId || item?.id) === conversationId);
  } else if (summaries && typeof summaries === 'object') {
    summary = summaries[conversationId];
  }
  if (!summary) return null;
  return toTimestampMs(summary.lastModifiedTime || summary.updatedAt || summary.lastUserViewTime);
}

function classifyRunState(rawStatus, notFullyIdle = false) {
  const s = String(rawStatus || '').trim().toUpperCase();
  if (s) {
    if (/(RUNNING|CANCELLING|EXECUTING|IN_PROGRESS|STREAMING)/.test(s)) {
      return 'running';
    }
    if (/(WAITING|APPROVAL|PERMISSION|CONFIRM|USER_INPUT|NEEDS_USER)/.test(s)) {
      return 'waiting';
    }
    if (/(IDLE|COMPLETED|DONE|STOPPED|FAILED|ERROR|CANCELLED)/.test(s)) {
      return 'idle';
    }
  }
  return notFullyIdle ? 'running' : 'idle';
}

const RUN_STATE_PRIORITY = { idle: 0, waiting: 1, running: 2 };

/**
 * Extract currently running or waiting-for-user tasks by merging
 * GetAllCascadeTrajectories and product.v1.ConversationService/ListConversations.
 */
export function extractRunningTasks(trajectoriesRes, conversationsRes = null) {
  const byId = new Map();

  const upsert = (id, { title = '', summary = '', state = 'idle', rawStatus = '', updatedAtMs = 0 }) => {
    const cleanId = String(id || '').trim();
    if (!cleanId) return;
    const prev = byId.get(cleanId);
    const cleanTitle = String(title || '').trim();
    const cleanSummary = String(summary || '').trim();
    const ts = Number.isFinite(updatedAtMs) ? updatedAtMs : 0;

    if (!prev) {
      byId.set(cleanId, {
        id: cleanId,
        title: cleanTitle,
        summary: cleanSummary,
        state,
        rawStatus: String(rawStatus || ''),
        updatedAtMs: ts,
      });
      return;
    }

    if ((RUN_STATE_PRIORITY[state] ?? 0) > (RUN_STATE_PRIORITY[prev.state] ?? 0)) {
      prev.state = state;
      if (rawStatus) prev.rawStatus = String(rawStatus);
    }
    if (cleanTitle && !prev.title) prev.title = cleanTitle;
    if (cleanSummary && !prev.summary) prev.summary = cleanSummary;
    if (ts > prev.updatedAtMs) prev.updatedAtMs = ts;
  };

  // 1. ConversationService/ListConversations (explicit runState & annotations.title)
  const convList = Array.isArray(conversationsRes?.conversations)
    ? conversationsRes.conversations
    : [];
  for (const conv of convList) {
    if (!conv || typeof conv !== 'object') continue;
    const id = conv.id || conv.conversationId || '';
    const rawState = conv.state?.runState || conv.runState || '';
    const state = classifyRunState(rawState, false);
    const title = conv.annotations?.title || conv.title || '';
    const summary = conv.state?.summary || conv.summary || '';
    const updatedAtMs =
      toTimestampMs(conv.state?.updateTime || conv.updateTime || conv.metadata?.createTime) || 0;
    upsert(id, { title, summary, state, rawStatus: rawState, updatedAtMs });
  }

  // 2. GetAllCascadeTrajectories (in-memory active trajectories, including waiting states)
  const summaries =
    trajectoriesRes?.trajectorySummaries ||
    trajectoriesRes?.trajectories ||
    {};
  const entries = Array.isArray(summaries)
    ? summaries.map((item) => [item?.cascadeId || item?.id || item?.trajectoryId, item])
    : Object.entries(summaries || {});

  for (const [id, item] of entries) {
    if (!item || typeof item !== 'object') continue;
    const rawStatus = item.status || item.runStatus || item.runState || '';
    const state = classifyRunState(rawStatus, Boolean(item.notFullyIdle));
    const title = item.annotations?.title || item.title || '';
    const summary = item.summary || '';
    const updatedAtMs =
      toTimestampMs(item.lastModifiedTime || item.updatedAt || item.lastUserViewTime) || 0;
    upsert(id, { title, summary, state, rawStatus, updatedAtMs });
  }

  return Array.from(byId.values())
    .filter((item) => item.state === 'running' || item.state === 'waiting')
    .sort((a, b) => (RUN_STATE_PRIORITY[b.state] - RUN_STATE_PRIORITY[a.state]) || (b.updatedAtMs - a.updatedAtMs))
    .map(({ id, title, summary, state, rawStatus, updatedAtMs }) => ({
      id,
      title: title || summary || '',
      summary,
      state,
      rawStatus,
      updatedAt: updatedAtMs > 0 ? new Date(updatedAtMs).toISOString() : null,
    }));
}

export function buildMockRunningTasks() {
  const now = new Date().toISOString();
  return [
    {
      id: 'preview-task-1',
      title: 'Task Loading State Preview',
      summary: '正在分析左侧栏 DOM 并渲染方案 B 旋转加载态',
      state: 'running',
      rawStatus: 'CASCADE_RUN_STATUS_RUNNING',
      updatedAt: now,
    },
    {
      id: 'preview-task-2',
      title: 'Antigravity 插件本地化修改',
      summary: '正在运行单元测试与构建检查',
      state: 'running',
      rawStatus: 'RUN_STATE_RUNNING',
      updatedAt: now,
    },
    {
      id: 'preview-task-3',
      title: 'Codex KB 远端定时任务',
      summary: '等待用户确认执行计划',
      state: 'waiting',
      rawStatus: 'CASCADE_RUN_STATUS_WAITING_FOR_USER',
      updatedAt: now,
    },
  ];
}

/**
 * Parse GetCascadeTrajectoryGeneratorMetadata + GetCascadeTrajectorySteps
 * into real-time context watermark, cache hit rate, and Prompt Cache countdown state.
 */
export function parseContextAndCache(
  stepsRes,
  settings,
  conversationId,
  { generatorMetadataRes = null, fallbackLastTurnTsMs = null } = {},
) {
  const steps = Array.isArray(stepsRes?.steps) ? stepsRes.steps : [];
  const gmList = Array.isArray(generatorMetadataRes?.generatorMetadata)
    ? generatorMetadataRes.generatorMetadata
    : Array.isArray(generatorMetadataRes?.generator_metadata)
      ? generatorMetadataRes.generator_metadata
      : [];

  let latestUsage = null;
  let latestModel = '';
  let latestMaxContext = 0;
  let latestEstimatedTokens = 0;
  let latestStepIndex = null;
  let lastTurnTs = null;
  let totalCacheRead = 0;
  let totalInput = 0;
  let turnCount = 0;

  // 1. Prefer GetCascadeTrajectoryGeneratorMetadata (real Antigravity token + cache usage source)
  if (gmList.length > 0) {
    for (const rawEntry of gmList) {
      const parsed = extractGeneratorEntry(rawEntry);
      if (!parsed) continue;
      if (parsed.model) latestModel = parsed.model;
      if (parsed.maxContextTokens > 0) latestMaxContext = parsed.maxContextTokens;
      if (parsed.estimatedTokensUsed > 0) latestEstimatedTokens = parsed.estimatedTokensUsed;
      if (parsed.lastStepIndex !== null) latestStepIndex = parsed.lastStepIndex;
      if (parsed.usage) {
        turnCount += 1;
        latestUsage = parsed.usage;
        totalCacheRead += parsed.usage.cacheReadTokens;
        totalInput += parsed.usage.totalContext;
      }
      if (parsed.ts) {
        lastTurnTs = Math.max(lastTurnTs || 0, parsed.ts);
      }
    }
  }

  // 2. Scan steps for timestamps (and legacy step-level usage if generatorMetadata is absent)
  let latestModelStepTs = null;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const ts =
      toTimestampMs(step?.metadata?.completedAt) ||
      toTimestampMs(step?.metadata?.finishedGeneratingAt) ||
      toTimestampMs(step?.metadata?.createdAt) ||
      toTimestampMs(step?.timestamp);

    if (ts) {
      if (latestStepIndex !== null && i === latestStepIndex) {
        lastTurnTs = Math.max(lastTurnTs || 0, ts);
      }
      if (step?.metadata?.source === 'CORTEX_STEP_SOURCE_MODEL' || step?.metadata?.generatorModel) {
        latestModelStepTs = Math.max(latestModelStepTs || 0, ts);
      }
    }

    if (gmList.length === 0) {
      const usage = extractStepUsage(step);
      const model =
        step?.metadata?.model ||
        step?.plannerResponse?.model ||
        step?.metadata?.generatorModel ||
        step?.model ||
        '';
      if (model) latestModel = model;
      if (usage) {
        turnCount += 1;
        latestUsage = usage;
        totalCacheRead += usage.cacheReadTokens;
        totalInput += usage.totalContext;
        if (ts) lastTurnTs = Math.max(lastTurnTs || 0, ts);
      }
    } else if (!latestModel && step?.metadata?.generatorModel) {
      latestModel = step.metadata.generatorModel;
    }
  }

  if (!lastTurnTs && latestModelStepTs) {
    lastTurnTs = latestModelStepTs;
  }
  if (!lastTurnTs && fallbackLastTurnTsMs) {
    lastTurnTs = fallbackLastTurnTsMs;
  }

  const contextLimit =
    latestMaxContext > 0
      ? latestMaxContext
      : inferContextLimit(latestModel, settings.modelContextWindowDefault);
  const currentTokens =
    latestUsage && latestUsage.totalContext > 0
      ? latestUsage.totalContext
      : latestEstimatedTokens;
  const fillPercent = contextLimit > 0 ? Number(((currentTokens / contextLimit) * 100).toFixed(1)) : 0;

  let alertLevel = 'healthy';
  let alertReason = '正常水位';
  if (fillPercent >= settings.compactionLinePercent) {
    alertLevel = 'critical';
    alertReason = `已逼近 ${settings.compactionLinePercent}% 自动压缩线`;
  } else if (
    currentTokens >= settings.contextDangerTokens ||
    fillPercent >= settings.contextDangerPercent
  ) {
    alertLevel = 'danger';
    alertReason = `超过危险阈值 (${Math.round(settings.contextDangerTokens / 1000)}K / ${settings.contextDangerPercent}%)`;
  } else if (
    currentTokens >= settings.contextWarnTokens ||
    fillPercent >= settings.contextWarnPercent
  ) {
    alertLevel = 'warning';
    alertReason = `超过预警阈值 (${Math.round(settings.contextWarnTokens / 1000)}K / ${settings.contextWarnPercent}%)`;
  }

  const cacheTtlSec = settings.cacheTtlSeconds || 300;
  let cacheRemainingSec = 0;
  let cacheStatus = 'cold';
  if (lastTurnTs) {
    const elapsedSec = Math.max(0, Math.floor((Date.now() - lastTurnTs) / 1000));
    cacheRemainingSec = Math.max(0, cacheTtlSec - elapsedSec);
    if (cacheRemainingSec > 90) cacheStatus = 'warm';
    else if (cacheRemainingSec > 0) cacheStatus = 'expiring';
    else cacheStatus = 'cold';
  }

  const latestCacheHitRate =
    latestUsage && latestUsage.totalContext > 0
      ? Number(((latestUsage.cacheReadTokens / latestUsage.totalContext) * 100).toFixed(1))
      : null;
  const cumulativeCacheHitRate =
    totalInput > 0 ? Number(((totalCacheRead / totalInput) * 100).toFixed(1)) : null;

  return {
    source: gmList.length > 0 ? 'ls-generator-metadata' : 'ls-rpc',
    conversationId,
    stepCount: steps.length,
    turnCount,
    model: latestModel || 'Active Model',
    contextLimit,
    currentTokens,
    fillPercent,
    inputTokens: latestUsage?.inputTokens ?? 0,
    cacheReadTokens: latestUsage?.cacheReadTokens ?? 0,
    cacheWriteTokens: latestUsage?.cacheWriteTokens ?? 0,
    outputTokens: latestUsage?.outputTokens ?? 0,
    totalCacheReadTokens: totalCacheRead,
    totalInputTokens: totalInput,
    cacheHitRate: latestCacheHitRate ?? cumulativeCacheHitRate,
    latestCacheHitRate,
    cumulativeCacheHitRate,
    alertLevel,
    alertReason,
    promptCache: {
      ttlSeconds: cacheTtlSec,
      lastTurnTimestampMs: lastTurnTs,
      remainingSeconds: cacheRemainingSec,
      status: cacheStatus,
    },
    updatedAt: new Date().toISOString(),
  };
}

export function buildMockContextData(settings, mockTurnTsMs) {
  const currentTokens = 94_500;
  const contextLimit = 200_000;
  const fillPercent = Number(((currentTokens / contextLimit) * 100).toFixed(1));
  const ttlSeconds = settings.cacheTtlSeconds || 300;
  const elapsedSec = Math.max(0, Math.floor((Date.now() - mockTurnTsMs) / 1000));
  const remainingSeconds = Math.max(0, ttlSeconds - elapsedSec);

  let alertLevel = 'healthy';
  let alertReason = '正常水位';
  if (fillPercent >= settings.compactionLinePercent) {
    alertLevel = 'critical';
    alertReason = `已逼近 ${settings.compactionLinePercent}% 自动压缩线`;
  } else if (
    currentTokens >= settings.contextDangerTokens ||
    fillPercent >= settings.contextDangerPercent
  ) {
    alertLevel = 'danger';
    alertReason = `超过危险阈值 (${Math.round(settings.contextDangerTokens / 1000)}K / ${settings.contextDangerPercent}%)`;
  } else if (
    currentTokens >= settings.contextWarnTokens ||
    fillPercent >= settings.contextWarnPercent
  ) {
    alertLevel = 'warning';
    alertReason = `超过预警阈值 (${Math.round(settings.contextWarnTokens / 1000)}K / ${settings.contextWarnPercent}%)`;
  }

  return {
    source: 'mock',
    conversationId: 'preview-session',
    stepCount: 18,
    turnCount: 6,
    model: 'Gemini Pro (Preview)',
    contextLimit,
    currentTokens,
    fillPercent,
    inputTokens: 12_300,
    cacheReadTokens: 78_200,
    cacheWriteTokens: 4_000,
    outputTokens: 1_850,
    totalCacheReadTokens: 320_000,
    totalInputTokens: 390_000,
    cacheHitRate: 82.8,
    latestCacheHitRate: 82.8,
    cumulativeCacheHitRate: 82.1,
    alertLevel,
    alertReason,
    promptCache: {
      ttlSeconds,
      lastTurnTimestampMs: mockTurnTsMs,
      remainingSeconds,
      status: remainingSeconds > 90 ? 'warm' : remainingSeconds > 0 ? 'expiring' : 'cold',
    },
    updatedAt: new Date().toISOString(),
  };
}
