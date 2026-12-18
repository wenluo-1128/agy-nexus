export const SQUAD_PRESETS = [
  {
    id: 'fullstack',
    name: '全栈攻坚小队',
    badge: '4 智能体',
    desc: '架构定契约，前后端并行开发，测试把关验收',
    members: [
      {
        role: '架构师',
        titleSuffix: '架构与契约设计',
        instruction: '梳理需求边界、数据协议与接口契约，输出清晰的实施方案与风险点，确保前后端与测试能够顺畅衔接。',
      },
      {
        role: '前端主力',
        titleSuffix: '前端交互与界面',
        instruction: '聚焦交互体验、响应式布局与界面实现，严格遵循安全编码规范并保证界面简洁舒适。',
      },
      {
        role: '后端主力',
        titleSuffix: '服务端与核心逻辑',
        instruction: '负责核心业务、接口路由、持久化与异常处理，确保逻辑健壮、边界清晰、无安全漏洞。',
      },
      {
        role: '测试验收官',
        titleSuffix: '测试与质量门禁',
        instruction: '编写自动化单测、边界测试与静态检查，独立验证功能与安全性并给出明确的验收结论。',
      },
    ],
  },
  {
    id: 'research',
    name: '深度调研军团',
    badge: '5 智能体',
    desc: '三路独立探索 + 风险反方质询 + 综合提炼',
    members: [
      {
        role: '方向一',
        titleSuffix: '主流方案深挖',
        instruction: '调研行业最成熟、落地成本最低的主流实现路径，列出关键证据、优势与实施要点。',
      },
      {
        role: '方向二',
        titleSuffix: '前沿替代方案',
        instruction: '探索更新、更轻量或体验更极致的技术与产品替代方案，对比体验上限与长期维护成本。',
      },
      {
        role: '方向三',
        titleSuffix: '工程实操与依赖',
        instruction: '盘点落地所需的环境、工具链、性能瓶颈与运维细节，给出可执行的最小可行路径。',
      },
      {
        role: '风险反方',
        titleSuffix: '红队质疑与排雷',
        instruction: '站在反对与挑刺角度，重点暴露安全隐患、隐藏成本、兼容性雷区及最可能失败的假设。',
      },
      {
        role: '综合提炼',
        titleSuffix: '决策矩阵与建议',
        instruction: '整合核心维度，形成清晰易懂的大白话对比表与最终推荐结论，方便直接拍板。',
      },
    ],
  },
  {
    id: 'audit',
    name: '审计修复双打',
    badge: '3 智能体',
    desc: '先查全量隐患，再精准修复，最后回归验收',
    members: [
      {
        role: '缺陷审计官',
        titleSuffix: '代码与安全审计',
        instruction: '系统排查潜在 Bug、边界异常、性能瓶颈与安全风险，按严重程度输出精确位置与复现方式。',
      },
      {
        role: '核心修复手',
        titleSuffix: '最小化精准修复',
        instruction: '针对高优先级问题给出干净、低侵入的修复实现，不破坏既有契约与对外行为。',
      },
      {
        role: '回归验证官',
        titleSuffix: '回归测试与复核',
        instruction: '补充针对性复现测试，执行全量测试套件与差异核查，确保修复彻底且无新回归。',
      },
    ],
  },
  {
    id: 'docs',
    name: '文档汇报流水线',
    badge: '3 智能体',
    desc: '资料盘点、通俗成文与精炼校对一条龙',
    members: [
      {
        role: '资料梳理',
        titleSuffix: '事实与素材整理',
        instruction: '从当前项目源码、配置和已有文档中提取准确事实、关键指标与核心亮点，避免臆造。',
      },
      {
        role: '正文撰写',
        titleSuffix: '结构化正文写作',
        instruction: '用清晰直白、层次分明的中文写出高质量文档或汇报稿，先给结论再展开细节。',
      },
      {
        role: '排版校对',
        titleSuffix: '润色与脱敏校核',
        instruction: '优化标题结构、精简冗余表述，并重点核对是否残留敏感信息、错别字或失效链接。',
      },
    ],
  },
  {
    id: 'custom',
    name: '自定义超级集群',
    badge: '2–16 智能体',
    desc: '自由编排人数、角色、项目与模型，全并发推进',
    members: [],
  },
];

export const DEFAULT_FALLBACK_MODELS = [
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', tier: 'gemini' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', tier: 'gemini' },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', tier: 'gemini' },
  { id: 'gemini-4-orchestrator', label: 'Gemini 4 Orchestrator', tier: 'gemini' },
  { id: 'claude-5.5-sonnet', label: 'Claude 5.5 Sonnet', tier: 'claude' },
];

export function isRunningState(runState) {
  const s = String(runState || '').toUpperCase();
  return s === 'RUN_STATE_RUNNING' || s === 'RUNNING' || s === 'IN_PROGRESS';
}

export function isCancellingState(runState) {
  const s = String(runState || '').toUpperCase();
  return s === 'RUN_STATE_CANCELLING' || s === 'CANCELLING';
}

const HAN_CHAR_RE = /[\u4e00-\u9fff]/g;
const NON_ASCII_RE = /[^\x00-\x7f]/g;

/**
 * Returns true if text already contains enough Chinese characters to skip translation.
 */
export function isLikelyChinese(text) {
  const clean = String(text || '').replace(/\s+/g, '');
  if (!clean) return false;
  const hanMatches = clean.match(HAN_CHAR_RE);
  const hanCount = hanMatches ? hanMatches.length : 0;
  if (hanCount === 0) return false;
  if (hanCount >= 6 && hanCount / clean.length >= 0.15) return true;
  const nonAsciiMatches = clean.match(NON_ASCII_RE);
  const nonAsciiCount = nonAsciiMatches ? nonAsciiMatches.length : 0;
  return hanCount >= 2 && nonAsciiCount > 0 && hanCount / nonAsciiCount >= 0.6 && hanCount / clean.length >= 0.3;
}

/**
 * Deduplicates and merges paginated steps in ascending stepIndex order.
 */
export function mergePaginatedSteps(olderSteps, existingSteps) {
  const map = new Map();
  const applyStep = (step) => {
    if (!step || step.stepIndex === undefined || step.stepIndex === null) return;
    const prev = map.get(step.stepIndex);
    if (!prev) {
      map.set(step.stepIndex, { ...step });
      return;
    }
    const merged = { ...prev, ...step };
    if (!step.thinkingZh && prev.thinkingZh) {
      merged.thinkingZh = prev.thinkingZh;
    }
    map.set(step.stepIndex, merged);
  };
  for (const s of olderSteps || []) applyStep(s);
  for (const s of existingSteps || []) applyStep(s);
  return Array.from(map.values()).sort((a, b) => (a.stepIndex ?? 0) - (b.stepIndex ?? 0));
}

/**
 * Lightweight Map-backed LRU cache with bounded capacity.
 */
export function createLruCache(maxSize = 20) {
  const cap = Math.max(1, Number(maxSize) || 20);
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const val = map.get(key);
      map.delete(key);
      map.set(key, val);
      return val;
    },
    set(key, val) {
      if (map.has(key)) map.delete(key);
      map.set(key, val);
      while (map.size > cap) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
      }
      return val;
    },
    has(key) {
      return map.has(key);
    },
    delete(key) {
      return map.delete(key);
    },
    clear() {
      map.clear();
    },
    size() {
      return map.size;
    },
  };
}

export function isUserStep(step) {
  if (!step || typeof step !== 'object') return false;
  const srcUpper = String(step.source || '').toUpperCase();
  const typeUpper = String(step.type || '').toUpperCase();
  return (
    srcUpper === 'USER' ||
    srcUpper === 'USER_EXPLICIT' ||
    typeUpper === 'USER' ||
    typeUpper === 'USER_INPUT'
  );
}

export function isExecutionToolStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (isUserStep(step)) return false;
  const typeUpper = String(step.type || '').toUpperCase();
  if (typeUpper === 'SYSTEM_MESSAGE') return false;
  if (typeUpper === 'GENERIC') {
    return Boolean(String(step.content || '').trim() || (Array.isArray(step.toolCalls) && step.toolCalls.length > 0));
  }
  const hasProse = Boolean(step.content && String(step.content).trim());
  const hasThinking = Boolean(
    (step.thinkingZh && String(step.thinkingZh).trim()) ||
      (step.thinking && String(step.thinking).trim())
  );
  const hasTools = Array.isArray(step.toolCalls) && step.toolCalls.length > 0;
  return hasTools && !hasProse && !hasThinking;
}

const RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;

export function isRasterImageName(name) {
  return RASTER_IMAGE_EXT_RE.test(String(name || '').trim());
}

export function isCompactionCheckpoint(step) {
  if (!step) return false;
  const typeUpper = String(step.type || '').toUpperCase();
  if (typeUpper === 'CHECKPOINT') return true;
  const content = String(step.content || '');
  return (
    content.includes('# Resuming from a compaction') ||
    content.includes('<CONTEXT_SUMMARY>') ||
    content.includes('The following were user requests from the truncated conversation')
  );
}

export function isInternalSystemNoise(step) {
  if (!step) return false;
  const typeUpper = String(step.type || '').toUpperCase();
  const sourceUpper = String(step.source || '').toUpperCase();
  if (typeUpper !== 'SYSTEM_MESSAGE' && sourceUpper !== 'SYSTEM') return false;
  const content = String(step.content || '');
  return (
    content.includes('<SYSTEM_MESSAGE>') ||
    content.includes('not actually sent by the user') ||
    content.includes('BROWSER_HOST_FACTS') ||
    content.includes('[Message] timestamp=')
  );
}

// Parses user prompts containing `[已附加工作区文件]` lines into clean text + attachment descriptors
export function parseUserMessageAttachments(rawContent) {
  const raw = String(rawContent || '');
  const marker = '[已附加工作区文件]';
  const idx = raw.indexOf(marker);
  if (idx < 0) {
    return { text: raw.trim(), attachments: [] };
  }
  const before = raw.slice(0, idx).trim();
  const after = raw.slice(idx + marker.length);
  const attachments = [];
  const trailingLines = [];
  let inList = true;

  for (const line of after.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = inList ? trimmed.match(/^-\s+([^:]+):\s*(.+)$/) : null;
    if (m) {
      const name = m[1].trim();
      const fullPath = m[2].trim();
      const norm = fullPath.replace(/\\/g, '/');
      let relPath = '';
      const uploadIdx = norm.indexOf('.agy-nexus-uploads/');
      if (uploadIdx >= 0) {
        relPath = norm.slice(uploadIdx);
      } else if (!/^[a-zA-Z]:/.test(norm) && !norm.startsWith('/')) {
        relPath = norm;
      }
      attachments.push({
        name,
        path: fullPath,
        relPath,
        isImage: isRasterImageName(name) || isRasterImageName(relPath),
      });
    } else {
      inList = false;
      trailingLines.push(trimmed);
    }
  }

  const text = [before, ...trailingLines].filter(Boolean).join('\n').trim();
  return { text, attachments };
}

// Groups consecutive GENERIC / tool-only execution steps into collapsible execution spine blocks
function hasStepText(step) {
  return Boolean(step && step.content && String(step.content).trim());
}

function hasStepThinking(step) {
  return Boolean(
    step &&
      ((step.thinkingZh && String(step.thinkingZh).trim()) ||
        (step.thinking && String(step.thinking).trim()))
  );
}

function stepHasToolError(step, tc = null) {
  const code = tc ? tc.exitCode ?? step.exitCode : step.exitCode;
  return typeof code === 'number' && code !== 0;
}

function makeProcessFoldItem(entries, key) {
  let thinkingCount = 0;
  let toolCount = 0;
  let noteCount = 0;
  let hasError = false;
  for (const e of entries) {
    if (e.kind === 'thinking') thinkingCount += 1;
    else if (e.kind === 'exec-group') toolCount += e.count || 1;
    else if (e.kind === 'tool' || e.kind === 'exec') toolCount += 1;
    else noteCount += 1;
    if (e.hasError) hasError = true;
  }
  return {
    kind: 'process-fold',
    key,
    entries,
    thinkingCount,
    toolCount,
    noteCount,
    hasError,
  };
}

function flushTurnToFoldItems(turnSegment, items) {
  if (!Array.isArray(turnSegment) || turnSegment.length === 0) return;

  // Expose ONLY the final model prose reply per turn on the main timeline;
  // all intermediate thinking, tool calls, exec logs, and pre-tool narrations collapse inside process-fold.
  let lastAssistantProsePos = -1;
  for (let i = 0; i < turnSegment.length; i += 1) {
    const s = turnSegment[i];
    const typeUpper = String(s.type || '').toUpperCase();
    if (typeUpper !== 'GENERIC' && typeUpper !== 'SYSTEM_MESSAGE' && hasStepText(s)) {
      lastAssistantProsePos = i;
    }
  }

  let processEntries = [];
  let pendingOps = [];
  let firstFoldIdx = turnSegment[0]?.stepIndex ?? items.length;

  const flushOpsGroup = () => {
    if (pendingOps.length === 0) return;
    const firstKey = pendingOps[0]?.step?.stepIndex ?? processEntries.length;
    const opCount = pendingOps.length;
    const hasErr = pendingOps.some((op) => op.hasError);
    processEntries.push({
      kind: 'exec-group',
      key: `pf-ops-${firstKey}-${processEntries.length}-${opCount}`,
      ops: pendingOps,
      count: opCount,
      hasError: hasErr,
    });
    pendingOps = [];
  };

  const pushThinkingEntry = (s, sIdx) => {
    if (!hasStepThinking(s)) return;
    flushOpsGroup();
    processEntries.push({
      kind: 'thinking',
      key: `pf-think-${sIdx}`,
      step: s,
      hasError: false,
    });
  };

  const queueToolOps = (s) => {
    if (!Array.isArray(s.toolCalls) || s.toolCalls.length === 0) return;
    s.toolCalls.forEach((tc, tIdx) => {
      pendingOps.push({
        kind: 'tool',
        step: s,
        tool: tc,
        toolIdx: tIdx,
        hasError: stepHasToolError(s, tc),
      });
    });
  };

  const flushFoldBefore = (suffix) => {
    flushOpsGroup();
    if (processEntries.length === 0) return;
    items.push(makeProcessFoldItem(processEntries, `pfold-${firstFoldIdx}-${suffix}`));
    processEntries = [];
  };

  for (let i = 0; i < turnSegment.length; i += 1) {
    const s = turnSegment[i];
    const sIdx = s.stepIndex ?? i;
    const typeUpper = String(s.type || '').toUpperCase();

    if (processEntries.length === 0 && pendingOps.length === 0) {
      firstFoldIdx = sIdx;
    }

    if (i === lastAssistantProsePos) {
      pushThinkingEntry(s, sIdx);
      queueToolOps(s);
      flushFoldBefore(sIdx);
      items.push({
        kind: 'assistant',
        key: `step-${sIdx}`,
        step: s,
        hideProcessDetails: true,
      });
      continue;
    }

    pushThinkingEntry(s, sIdx);
    if (typeUpper === 'SYSTEM_MESSAGE') {
      if (hasStepText(s)) {
        flushOpsGroup();
        processEntries.push({
          kind: 'system',
          key: `pf-sys-${sIdx}`,
          step: s,
          hasError: false,
        });
      }
    } else if (typeUpper !== 'GENERIC') {
      if (hasStepText(s)) {
        flushOpsGroup();
        processEntries.push({
          kind: 'step-note',
          key: `pf-note-${sIdx}`,
          step: s,
          hasError: stepHasToolError(s),
        });
      }
    } else if (hasStepText(s) || !(Array.isArray(s.toolCalls) && s.toolCalls.length > 0)) {
      pendingOps.push({
        kind: 'exec',
        step: s,
        hasError: stepHasToolError(s),
      });
    }
    queueToolOps(s);
  }

  flushFoldBefore('tail');
}

function groupLiveTimelineItems(list) {
  const items = [];
  let execBuffer = [];

  const flushExec = () => {
    if (execBuffer.length === 0) return;
    let totalOps = 0;
    let hasError = false;
    let hasRunning = false;
    for (const s of execBuffer) {
      const tools = Array.isArray(s.toolCalls) && s.toolCalls.length > 0 ? s.toolCalls : null;
      totalOps += tools ? tools.length : 1;
      if (typeof s.exitCode === 'number' && s.exitCode !== 0) hasError = true;
      if (tools) {
        for (const tc of tools) {
          const code = tc.exitCode ?? s.exitCode;
          if (typeof code === 'number' && code !== 0) hasError = true;
          if (tc.status === 'running') hasRunning = true;
        }
      }
    }
    const firstIdx = execBuffer[0]?.stepIndex ?? 0;
    items.push({
      kind: 'exec-group',
      key: `exec-${firstIdx}`,
      steps: execBuffer,
      count: totalOps,
      hasError,
      hasRunning,
    });
    execBuffer = [];
  };

  for (const step of list) {
    if (!step) continue;
    const typeUpper = String(step.type || '').toUpperCase();
    if (isCompactionCheckpoint(step)) {
      flushExec();
      items.push({ kind: 'checkpoint', key: `ckpt-${step.stepIndex ?? items.length}`, step });
      continue;
    }
    if (isInternalSystemNoise(step)) {
      continue;
    }
    if (typeUpper === 'GENERIC' && !String(step.content || '').trim() && !(step.toolCalls?.length > 0)) {
      continue;
    }
    if (isExecutionToolStep(step)) {
      execBuffer.push(step);
      continue;
    }
    flushExec();
    if (isUserStep(step)) {
      items.push({ kind: 'user', key: `step-${step.stepIndex ?? items.length}`, step });
    } else if (typeUpper === 'SYSTEM_MESSAGE') {
      if (String(step.content || '').trim()) {
        items.push({ kind: 'system', key: `step-${step.stepIndex ?? items.length}`, step });
      }
    } else {
      items.push({ kind: 'assistant', key: `step-${step.stepIndex ?? items.length}`, step });
    }
  }

  flushExec();
  return items;
}

export function groupTimelineItems(steps, options = {}) {
  const list = Array.isArray(steps) ? steps : [];
  if (options?.foldProcessDetails === false) {
    return groupLiveTimelineItems(list);
  }

  const items = [];
  let turnBuffer = [];

  const flushTurn = () => {
    if (turnBuffer.length > 0) {
      flushTurnToFoldItems(turnBuffer, items);
      turnBuffer = [];
    }
  };

  for (const step of list) {
    if (!step) continue;
    if (isInternalSystemNoise(step)) continue;
    const typeUpper = String(step.type || '').toUpperCase();
    if (typeUpper === 'GENERIC' && !hasStepText(step) && !(step.toolCalls?.length > 0)) {
      continue;
    }
    if (isCompactionCheckpoint(step)) {
      flushTurn();
      items.push({ kind: 'checkpoint', key: `ckpt-${step.stepIndex ?? items.length}`, step });
      continue;
    }
    if (isUserStep(step)) {
      flushTurn();
      items.push({ kind: 'user', key: `step-${step.stepIndex ?? items.length}`, step });
      continue;
    }
    turnBuffer.push(step);
  }
  flushTurn();

  return items;
}

const MIME_TO_PASTE_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
};

/**
 * Extracts deduplicated File objects from ClipboardData and assigns unique timestamped names
 * to unnamed or generic screenshot blobs (e.g. `image.png`).
 */
export function extractClipboardFiles(clipboardData, { now = new Date() } = {}) {
  if (!clipboardData) return [];
  const rawFiles = [];
  const seen = new Set();

  const addCandidate = (file) => {
    if (!file || typeof file.size !== 'number') return;
    const sig = `${file.name || ''}|${file.size}|${file.type || ''}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    rawFiles.push(file);
  };

  if (clipboardData.items && typeof clipboardData.items.length === 'number') {
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i];
      if (item && item.kind === 'file' && typeof item.getAsFile === 'function') {
        addCandidate(item.getAsFile());
      }
    }
  }
  if (clipboardData.files && typeof clipboardData.files.length === 'number') {
    for (let i = 0; i < clipboardData.files.length; i += 1) {
      addCandidate(clipboardData.files[i]);
    }
  }

  if (rawFiles.length === 0) return [];

  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

  return rawFiles.map((file, idx) => {
    const cleanName = String(file.name || '').trim();
    const mime = String(file.type || '').toLowerCase();
    const needsUniqueImageName =
      !cleanName || cleanName.toLowerCase() === 'image.png' || cleanName.toLowerCase() === 'blob';
    if (needsUniqueImageName && typeof File !== 'undefined') {
      const ext = MIME_TO_PASTE_EXT[mime] || (mime.startsWith('image/') ? 'png' : 'bin');
      const nextName = `paste-${stamp}-${idx + 1}.${ext}`;
      return new File([file], nextName, { type: file.type || 'application/octet-stream' });
    }
    return file;
  });
}

// Removes optimistic pending messages once matching user steps appear in synced transcript
export function dedupePendingMessages(steps, pendingMessages) {
  const pending = Array.isArray(pendingMessages) ? pendingMessages : [];
  if (pending.length === 0) return [];
  const userSteps = (Array.isArray(steps) ? steps : []).filter(isUserStep);
  const recentTexts = userSteps.slice(-6).map((s) => parseUserMessageAttachments(s.content).text);

  return pending.filter((pm) => {
    if (pm.status === 'error') return true;
    const target = parseUserMessageAttachments(pm.prompt).text;
    if (!target) return false;
    return !recentTexts.some((t) => t === target || (t.includes(target) && target.length >= 4));
  });
}

// Finds which Fleet a conversation belongs to (via fleetId or member/synthesizer match)
export function findFleetForConversation(fleets, conv) {
  if (!conv || !Array.isArray(fleets) || fleets.length === 0) return null;
  if (conv.fleetId) {
    const byId = fleets.find((f) => f && f.id === conv.fleetId);
    if (byId) return byId;
  }
  const cid = conv.id;
  if (!cid) return null;
  return (
    fleets.find(
      (f) =>
        f &&
        (f.synthesizerConversationId === cid ||
          (Array.isArray(f.agents) && f.agents.some((a) => a && a.conversationId === cid)))
    ) || null
  );
}

export function buildSquadAgents(presetId, goal, { projectId = '', defaultModel = '', customCount = 3 } = {}) {
  const cleanGoal = String(goal || '').trim() || '协同推进当前核心目标';
  const preset = SQUAD_PRESETS.find((p) => p.id === presetId) || SQUAD_PRESETS[0];

  if (preset.id === 'custom') {
    const count = Math.max(2, Math.min(16, Number(customCount) || 3));
    return Array.from({ length: count }, (_, idx) => {
      const num = idx + 1;
      return {
        role: `执行专员 ${num}`,
        title: `专员 ${num} · ${cleanGoal.slice(0, 18)}`,
        prompt: `【总目标】${cleanGoal}\n\n你担任「执行专员 ${num}」，请独立承担第 ${num}/${count} 个切片方向的深入执行，最后用清晰简洁的中文总结产物、关键发现与下一步建议。`,
        model: defaultModel,
        projectId,
      };
    });
  }

  return preset.members.map((m) => ({
    role: m.role,
    title: `${m.role} · ${m.titleSuffix}`,
    prompt: `【军团总目标】${cleanGoal}\n\n你的角色是「${m.role}（${m.titleSuffix}）」。\n任务重点：${m.instruction}\n\n请在完成后给出简洁明确的中文结论与关键文件/证据列表。`,
    model: defaultModel,
    projectId,
  }));
}

export function filterConversations(
  conversations,
  { projectId = '', runningOnly = false, search = '', includeArchived = false } = {}
) {
  const list = Array.isArray(conversations) ? conversations : [];
  const q = String(search || '').trim().toLowerCase();

  const filtered = list.filter((c) => {
    if (!c || !c.id) return false;
    if (!includeArchived && c.archived) return false;
    if (projectId && c.projectId !== projectId) return false;
    if (runningOnly && !isRunningState(c.runState)) return false;
    if (q) {
      const hay = [
        c.title,
        c.summary,
        c.projectName,
        c.role,
        ...(Array.isArray(c.tags) ? c.tags : []),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return filtered.sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const tA = Date.parse(a.updateTime || a.createTime || 0) || 0;
    const tB = Date.parse(b.updateTime || b.createTime || 0) || 0;
    return tB - tA;
  });
}

export function countRunningConversations(conversations) {
  if (!Array.isArray(conversations)) return 0;
  return conversations.filter((c) => c && !c.archived && isRunningState(c.runState)).length;
}

export function mergeFleetsWithConversations(fleets, conversations) {
  const convMap = new Map();
  if (Array.isArray(conversations)) {
    for (const c of conversations) {
      if (c && c.id) convMap.set(c.id, c);
    }
  }

  return (Array.isArray(fleets) ? fleets : []).map((fleet) => {
    let runningCount = 0;
    let doneCount = 0;
    let errorCount = 0;

    const agents = (Array.isArray(fleet.agents) ? fleet.agents : []).map((agent) => {
      const conv = agent.conversationId ? convMap.get(agent.conversationId) : null;
      let liveStatus = 'idle';
      if (agent.status === 'error' || agent.error) {
        liveStatus = 'error';
        errorCount += 1;
      } else if (conv) {
        if (isRunningState(conv.runState)) {
          liveStatus = 'running';
          runningCount += 1;
        } else {
          liveStatus = 'completed';
          doneCount += 1;
        }
      } else if (isRunningState(agent.status)) {
        liveStatus = 'running';
        runningCount += 1;
      } else {
        liveStatus = agent.status || 'completed';
        doneCount += 1;
      }

      return {
        ...agent,
        liveStatus,
        liveTitle: conv?.title || agent.title || agent.role,
        summary: conv?.summary || '',
        updateTime: conv?.updateTime || fleet.updatedAt || fleet.createdAt || '',
      };
    });

    let liveStatus = 'completed';
    if (runningCount > 0) liveStatus = 'running';
    else if (errorCount > 0 && doneCount === 0) liveStatus = 'error';
    else if (errorCount > 0) liveStatus = 'partial';

    const synthConv = fleet.synthesizerConversationId ? convMap.get(fleet.synthesizerConversationId) : null;

    return {
      ...fleet,
      agents,
      liveStatus,
      runningCount,
      doneCount,
      errorCount,
      synthesizerRunState: synthConv?.runState || '',
    };
  });
}

const EFFORT_CATALOG = {
  minimal: { key: 'minimal', label: '极简', rank: 0 },
  low: { key: 'low', label: '低', rank: 1 },
  medium: { key: 'medium', label: '中', rank: 2 },
  med: { key: 'medium', label: '中', rank: 2 },
  high: { key: 'high', label: '高', rank: 3 },
  xhigh: { key: 'xhigh', label: '极高', rank: 4 },
  'extra high': { key: 'xhigh', label: '极高', rank: 4 },
  max: { key: 'max', label: '最高', rank: 5 },
};

export function parseModelEffort(model) {
  const rawLabel = String(model?.label || model?.id || '').trim();
  const m = rawLabel.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
  if (m) {
    const token = m[2].trim().toLowerCase();
    const effort = EFFORT_CATALOG[token];
    if (effort) {
      return {
        baseName: m[1].trim(),
        effortKey: effort.key,
        effortLabel: effort.label,
        effortRank: effort.rank,
      };
    }
  }
  return {
    baseName: rawLabel,
    effortKey: '',
    effortLabel: '',
    effortRank: -1,
  };
}

export function formatModelChipLabel(model, fallbackId = '') {
  if (!model) return fallbackId || '默认模型';
  const parsed = parseModelEffort(model);
  if (parsed.effortLabel) {
    return `${parsed.baseName} · ${parsed.effortLabel}`;
  }
  return model.label || model.id || fallbackId || '默认模型';
}

export function groupModelsByFamily(models) {
  const grouped = groupModels(models);
  return grouped.map((bucket) => {
    const familyMap = new Map();
    const families = [];
    for (const m of bucket.items) {
      const parsed = parseModelEffort(m);
      const key = parsed.effortKey ? `fam:${parsed.baseName.toLowerCase()}` : `solo:${m.id}`;
      let fam = familyMap.get(key);
      if (!fam) {
        fam = {
          key,
          baseName: parsed.baseName,
          variants: [],
        };
        familyMap.set(key, fam);
        families.push(fam);
      }
      fam.variants.push({
        id: m.id,
        label: m.label || m.id,
        effortKey: parsed.effortKey,
        effortLabel: parsed.effortLabel,
        effortRank: parsed.effortRank,
      });
    }
    for (const fam of families) {
      if (fam.variants.length > 1) {
        fam.variants.sort((a, b) => a.effortRank - b.effortRank);
      }
    }
    return {
      key: bucket.key,
      label: bucket.label,
      families,
    };
  });
}

export function groupModels(models) {
  const source = Array.isArray(models) && models.length > 0 ? models : DEFAULT_FALLBACK_MODELS;
  const buckets = [
    { key: 'gemini', label: 'Gemini', items: [] },
    { key: 'claude', label: 'Claude', items: [] },
    { key: 'other', label: '其他模型', items: [] },
  ];

  for (const m of source) {
    if (!m || !m.id) continue;
    const text = `${m.id} ${m.label || ''} ${m.tier || ''}`.toLowerCase();
    if (
      text.includes('gemini') ||
      text.includes('neon') ||
      text.includes('carbon') ||
      text.includes('hydrogen') ||
      text.includes('orchestrator')
    ) {
      buckets[0].items.push(m);
    } else if (text.includes('claude')) {
      buckets[1].items.push(m);
    } else {
      buckets[2].items.push(m);
    }
  }

  return buckets.filter((b) => b.items.length > 0);
}

export function pickPrimaryQuota(quotas) {
  if (!Array.isArray(quotas) || quotas.length === 0) return null;
  const gemini = quotas.find((q) => `${q.group || ''} ${q.label || ''}`.toLowerCase().includes('gemini'));
  return gemini || quotas[0];
}

export function formatRelativeTime(isoOrMs, nowMs = Date.now()) {
  if (!isoOrMs) return '';
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function getGreetingByHour(hour = new Date().getHours()) {
  if (hour >= 5 && hour < 12) return '早上好，随时开始';
  if (hour >= 12 && hour < 18) return '下午好，随时开始';
  return '晚上好，随时开始';
}

const HOST_LABEL_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/i;

export function normalizeServerDomainInput(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return { ok: false, error: '请输入有效的服务器域名' };
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('http://') || lower === 'http:') {
    return { ok: false, error: '出于安全要求，仅支持 https:// 域名' };
  }
  if (/^(?:javascript|data|vbscript|file|about|blob|intent):/i.test(trimmed)) {
    return { ok: false, error: '仅支持 HTTPS 服务器地址' };
  }
  if (trimmed.includes('://') && !lower.startsWith('https://')) {
    return { ok: false, error: '仅支持 HTTPS 服务器地址' };
  }
  const candidate = lower.startsWith('https://') ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: '服务器域名格式不正确' };
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return { ok: false, error: '不支持包含账号信息的 URL' };
  }
  const host = String(parsed.hostname || '').toLowerCase();
  if (!HOST_LABEL_RE.test(host)) {
    return { ok: false, error: '请输入完整域名（例如 agy.yourdomain.com）' };
  }
  const port = parsed.port ? Number(parsed.port) : null;
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    return { ok: false, error: '端口号必须在 1 到 65535 之间' };
  }
  const portSuffix = port && port !== 443 ? `:${port}` : '';
  return {
    ok: true,
    url: `https://${host}${portSuffix}/`,
    host,
  };
}

export function createStore(initialState) {
  let state = { ...initialState };
  const listeners = new Set();

  return {
    getState() {
      return state;
    },
    setState(updater) {
      const patch = typeof updater === 'function' ? updater(state) : updater;
      if (!patch || typeof patch !== 'object') return state;
      state = { ...state, ...patch };
      for (const listener of listeners) {
        listener(state);
      }
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
