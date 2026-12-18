import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SQUAD_PRESETS,
  buildSquadAgents,
  countRunningConversations,
  createLruCache,
  createStore,
  dedupePendingMessages,
  extractClipboardFiles,
  filterConversations,
  findFleetForConversation,
  formatModelChipLabel,
  getGreetingByHour,
  groupModels,
  groupModelsByFamily,
  groupTimelineItems,
  isCancellingState,
  isLikelyChinese,
  isRasterImageName,
  mergeFleetsWithConversations,
  mergePaginatedSteps,
  normalizeServerDomainInput,
  parseUserMessageAttachments,
  pickPrimaryQuota,
} from '../public/js/state.mjs';

test('filterConversations filters by project, running state, archive flag, search text, and sorts pinned first', () => {
  const items = [
    {
      id: 'c1',
      projectId: 'p-demo',
      projectName: 'demo',
      title: '部署 AGY Nexus',
      summary: '云端中继搭建',
      runState: 'RUN_STATE_IDLE',
      updateTime: '2026-12-15T10:00:00Z',
      pinned: false,
      archived: false,
    },
    {
      id: 'c2',
      projectId: 'p-demo',
      projectName: 'demo',
      title: '前端 PWA 开发',
      summary: '极简暗黑界面',
      runState: 'RUN_STATE_RUNNING',
      updateTime: '2026-12-15T09:00:00Z',
      pinned: true,
      archived: false,
    },
    {
      id: 'c3',
      projectId: 'p-beta',
      projectName: 'beta',
      title: '数据爬取',
      summary: '抓取测试',
      runState: 'RUN_STATE_RUNNING',
      updateTime: '2026-12-15T11:00:00Z',
      pinned: false,
      archived: false,
    },
    {
      id: 'c4',
      projectId: 'p-demo',
      projectName: 'demo',
      title: '旧版归档任务',
      summary: '已归档',
      runState: 'RUN_STATE_IDLE',
      updateTime: '2026-12-14T08:00:00Z',
      pinned: false,
      archived: true,
    },
  ];

  const allActive = filterConversations(items, {});
  assert.deepEqual(
    allActive.map((c) => c.id),
    ['c2', 'c3', 'c1']
  );

  const byProject = filterConversations(items, { projectId: 'p-demo' });
  assert.deepEqual(
    byProject.map((c) => c.id),
    ['c2', 'c1']
  );

  const runningOnly = filterConversations(items, { runningOnly: true });
  assert.deepEqual(
    runningOnly.map((c) => c.id),
    ['c2', 'c3']
  );

  const bySearch = filterConversations(items, { search: '极简' });
  assert.deepEqual(
    bySearch.map((c) => c.id),
    ['c2']
  );

  const withArchived = filterConversations(items, { projectId: 'p-demo', includeArchived: true });
  assert.equal(withArchived.length, 3);
  assert.equal(countRunningConversations(items), 2);
});

test('mergeFleetsWithConversations enriches member status from live conversations and computes fleet rollup', () => {
  const fleets = [
    {
      id: 'flt-1',
      name: '全栈攻坚小队',
      goal: '开发移动端控制面板',
      projectId: 'p-demo',
      createdAt: '2026-12-15T10:00:00Z',
      agents: [
        { role: '架构师', title: '架构设计', model: 'gemini-4-pro', conversationId: 'conv-1', status: 'running' },
        { role: '前端主力', title: '界面实现', model: 'gemini-4-pro', conversationId: 'conv-2', status: 'running' },
        { role: '测试验收官', title: '自动化测试', model: 'claude-5.5', conversationId: 'conv-3', status: 'error', error: 'timeout' },
      ],
    },
  ];

  const conversations = [
    { id: 'conv-1', title: '架构设计完成', summary: '接口契约已输出', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-15T10:10:00Z' },
    { id: 'conv-2', title: '前端界面开发中', summary: '正在编写 CSS', runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-15T10:12:00Z' },
  ];

  const merged = mergeFleetsWithConversations(fleets, conversations);
  assert.equal(merged.length, 1);
  const f = merged[0];
  assert.equal(f.liveStatus, 'running');
  assert.equal(f.runningCount, 1);
  assert.equal(f.doneCount, 1);
  assert.equal(f.errorCount, 1);
  assert.equal(f.agents[0].liveStatus, 'completed');
  assert.equal(f.agents[0].summary, '接口契约已输出');
  assert.equal(f.agents[1].liveStatus, 'running');
  assert.equal(f.agents[2].liveStatus, 'error');
});

test('SQUAD_PRESETS and buildSquadAgents generate tailored prompts for preset and custom squads', () => {
  assert.equal(SQUAD_PRESETS.length, 5);
  const fullstack = buildSquadAgents('fullstack', '上线一个高安全远程终端', {
    projectId: 'p-demo',
    defaultModel: 'gemini-4-neon',
  });
  assert.equal(fullstack.length, 4);
  assert.ok(fullstack.every((a) => a.prompt.includes('上线一个高安全远程终端')));
  assert.ok(fullstack.every((a) => a.projectId === 'p-demo' && a.model === 'gemini-4-neon'));

  const research = buildSquadAgents('research', '对比方案 A 和 B', { projectId: 'p-demo' });
  assert.equal(research.length, 5);

  const custom = buildSquadAgents('custom', '多模块并发扫描', {
    projectId: 'p-demo',
    customCount: 6,
  });
  assert.equal(custom.length, 6);
  assert.equal(custom[5].role, '执行专员 6');
});

test('groupModels and pickPrimaryQuota normalize quota data gracefully', () => {
  const grouped = groupModels([
    { id: 'neon', label: 'Gemini 4 Neon', tier: 'pro' },
    { id: 'carbon', label: 'Gemini 4 Carbon', tier: 'pro' },
    { id: 'claude-5.5', label: 'Claude 5.5 Sonnet', tier: 'claude' },
    { id: 'other-x', label: 'Custom Model', tier: 'other' },
  ]);
  assert.equal(grouped[0].label, 'Gemini');
  assert.equal(grouped[0].items.length, 2);
  assert.equal(grouped[1].label, 'Claude');
  assert.equal(grouped[1].items.length, 1);

  const primary = pickPrimaryQuota([
    { group: 'claude', label: 'Claude 5h', remainingPercent: 40 },
    { group: 'gemini', label: 'Gemini 5h', remainingPercent: 88, resetAt: '2026-12-15T16:00:00Z' },
  ]);
  assert.equal(primary.remainingPercent, 88);
  assert.equal(primary.label, 'Gemini 5h');
});

test('createStore notifies subscribers on state updates', () => {
  const store = createStore({ tab: 'chat', count: 0 });
  let seen = 0;
  const unsub = store.subscribe((next) => {
    seen = next.count;
  });
  store.setState((prev) => ({ count: prev.count + 2 }));
  assert.equal(store.getState().count, 2);
  assert.equal(seen, 2);
  unsub();
  store.setState({ count: 5 });
  assert.equal(seen, 2);
});

test('groupTimelineItems collapses consecutive GENERIC and tool-only steps into execution spine groups', () => {
  const steps = [
    { stepIndex: 1, source: 'USER', type: 'USER_INPUT', content: '帮我跑一下测试' },
    { stepIndex: 2, type: 'GENERIC', content: '$ npm test', exitCode: 0 },
    { stepIndex: 3, type: 'GENERIC', content: 'PASS 12/12', exitCode: 0 },
    {
      stepIndex: 4,
      type: 'ASSISTANT',
      content: '',
      toolCalls: [
        { name: 'read_file', exitCode: 0 },
        { name: 'run_cmd', exitCode: 1 },
      ],
    },
    { stepIndex: 5, type: 'SYSTEM_MESSAGE', content: '工作区已同步' },
    { stepIndex: 6, type: 'ASSISTANT', content: '测试已全部检查完毕，发现 1 处异常。' },
  ];

  const grouped = groupTimelineItems(steps, { foldProcessDetails: false });
  assert.deepEqual(
    grouped.map((g) => g.kind),
    ['user', 'exec-group', 'system', 'assistant']
  );

  const execGroup = grouped[1];
  assert.equal(execGroup.steps.length, 3);
  assert.equal(execGroup.count, 4);
  assert.equal(execGroup.hasError, true);
  assert.equal(execGroup.hasRunning, false);

  // Default whole-conversation mode folds all thinking & tools into process-fold, leaving only user + fold + final prose
  const foldedByDefault = groupTimelineItems(steps);
  assert.deepEqual(
    foldedByDefault.map((g) => g.kind),
    ['user', 'process-fold', 'assistant']
  );
  assert.equal(foldedByDefault[2].hideProcessDetails, true);
});

test('dedupePendingMessages drops synced optimistic bubbles and preserves failed items for retry', () => {
  const steps = [
    { stepIndex: 1, source: 'USER', content: '修复暗黑模式对比度' },
    { stepIndex: 2, type: 'ASSISTANT', content: '好的，已完成修复。' },
  ];
  const pending = [
    { localId: 'p1', prompt: '修复暗黑模式对比度', status: 'sending' },
    { localId: 'p2', prompt: '顺便跑一下构建', status: 'sending' },
    { localId: 'p3', prompt: '修复暗黑模式对比度', status: 'error', errorMsg: 'timeout' },
  ];

  const remaining = dedupePendingMessages(steps, pending);
  assert.deepEqual(
    remaining.map((p) => p.localId),
    ['p2', 'p3']
  );
});

test('findFleetForConversation resolves fleet membership and getGreetingByHour returns Chinese greeting', () => {
  const fleets = [
    {
      id: 'flt-9',
      name: '全栈攻坚',
      synthesizerConversationId: 'c-synth',
      agents: [{ role: '前端', conversationId: 'c-fe' }],
    },
  ];

  assert.equal(findFleetForConversation(fleets, { id: 'c-fe' })?.id, 'flt-9');
  assert.equal(findFleetForConversation(fleets, { id: 'c-synth' })?.id, 'flt-9');
  assert.equal(findFleetForConversation(fleets, { id: 'c-other', fleetId: 'flt-9' })?.id, 'flt-9');
  assert.equal(findFleetForConversation(fleets, { id: 'c-solo' }), null);

  assert.equal(getGreetingByHour(9), '早上好，随时开始');
  assert.equal(getGreetingByHour(15), '下午好，随时开始');
  assert.equal(getGreetingByHour(22), '晚上好，随时开始');
});

test('groupTimelineItems collapses CHECKPOINT compaction into divider and hides internal SYSTEM_MESSAGE noise', () => {
  const steps = [
    { stepIndex: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '帮我修复问题' },
    {
      stepIndex: 2,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      content: '# Resuming from a compaction\n\nUser Requests\n1. ...',
    },
    {
      stepIndex: 3,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026',
    },
    { stepIndex: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '已经定位完成。' },
  ];

  const grouped = groupTimelineItems(steps, { foldProcessDetails: false });
  assert.deepEqual(
    grouped.map((g) => g.kind),
    ['user', 'checkpoint', 'assistant']
  );
});

test('parseUserMessageAttachments strips workspace attachment block and extracts raster images safely', () => {
  const raw = [
    '帮我看看这两张截图',
    '',
    '[已附加工作区文件]',
    '- 20261215_shot.jpg: C:/workspace/demo/.agy-nexus-uploads/20261215_shot.jpg',
    '- icon.svg: C:/workspace/demo/.agy-nexus-uploads/icon.svg',
    '- report.pdf: C:/workspace/demo/.agy-nexus-uploads/report.pdf',
  ].join('\n');

  const parsed = parseUserMessageAttachments(raw);
  assert.equal(parsed.text, '帮我看看这两张截图');
  assert.equal(parsed.attachments.length, 3);
  assert.equal(parsed.attachments[0].relPath, '.agy-nexus-uploads/20261215_shot.jpg');
  assert.equal(parsed.attachments[0].isImage, true);
  assert.equal(parsed.attachments[1].isImage, false);
  assert.equal(parsed.attachments[2].isImage, false);
  assert.equal(isRasterImageName('photo.webp'), true);
  assert.equal(isRasterImageName('evil.svg'), false);
});

test('groupModelsByFamily groups effort variants in ascending order while keeping Orchestrator standalone', () => {
  const models = [
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  ];

  const grouped = groupModelsByFamily(models);
  const gemini = grouped.find((g) => g.key === 'gemini');
  const claude = grouped.find((g) => g.key === 'claude');
  assert.equal(gemini.families.length, 2);
  assert.equal(gemini.families[0].baseName, 'Gemini 4 Neon');
  assert.deepEqual(
    gemini.families[0].variants.map((v) => v.effortLabel),
    ['低', '中', '高', '极高']
  );
  assert.equal(gemini.families[1].baseName, 'Orchestrator (Neon)');
  assert.equal(gemini.families[1].variants.length, 1);

  assert.equal(claude.families.length, 1);
  assert.deepEqual(
    claude.families[0].variants.map((v) => v.effortLabel),
    ['低', '高']
  );
  assert.equal(formatModelChipLabel(models[0]), 'Gemini 4 Neon · 极高');
  assert.equal(formatModelChipLabel(models[4]), 'Orchestrator (Neon)');
});

test('isCancellingState detects RUN_STATE_CANCELLING and CANCELLING', () => {
  assert.equal(isCancellingState('RUN_STATE_CANCELLING'), true);
  assert.equal(isCancellingState('cancelling'), true);
  assert.equal(isCancellingState('RUN_STATE_RUNNING'), false);
  assert.equal(isCancellingState('RUN_STATE_IDLE'), false);
  assert.equal(isCancellingState(''), false);
  assert.equal(isCancellingState(null), false);
});

test('isLikelyChinese identifies Chinese-dominant and mixed Chinese technical text accurately', () => {
  assert.equal(isLikelyChinese(''), false);
  assert.equal(isLikelyChinese(null), false);
  assert.equal(isLikelyChinese('Let me inspect the WebSocket connection and check error handling.'), false);
  assert.equal(isLikelyChinese('I should inspect the 思考过程 before replying.'), false);
  assert.equal(isLikelyChinese('这是中文思考过程，先检查 WebSocket 重连逻辑，再更新状态栏。'), true);
  assert.equal(isLikelyChinese('先检查 config.json 配置项，然后调用 api.polishVoice() 验证接口返回字段是否正确。'), true);
  assert.equal(isLikelyChinese('正在分析问题'), true);
});

test('mergePaginatedSteps deduplicates by stepIndex and sorts ascending while preserving translated thinking', () => {
  const older = [
    { stepIndex: 10, type: 'USER_INPUT', content: 'old question' },
    { stepIndex: 12, type: 'ASSISTANT', content: 'old reply', thinking: 'raw', thinkingZh: '旧译文' },
  ];
  const existing = [
    { stepIndex: 12, type: 'ASSISTANT', content: 'old reply', thinking: 'raw', thinkingZh: '最新译文' },
    { stepIndex: 15, type: 'ASSISTANT', content: 'newer reply' },
  ];
  const merged = mergePaginatedSteps(older, existing);
  assert.deepEqual(
    merged.map((s) => s.stepIndex),
    [10, 12, 15]
  );
  assert.equal(merged[1].thinkingZh, '最新译文');

  // If older had thinkingZh and existing didn't, retain it
  const merged2 = mergePaginatedSteps(
    [{ stepIndex: 5, thinking: 'abc', thinkingZh: '已有译文' }],
    [{ stepIndex: 5, thinking: 'abc' }]
  );
  assert.equal(merged2[0].thinkingZh, '已有译文');
});

test('createLruCache evicts least-recently-used entries beyond maxSize and refreshes on get', () => {
  const cache = createLruCache(2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // 'a' becomes most recently used
  cache.set('c', 3); // should evict 'b'
  assert.equal(cache.has('b'), false);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);
  assert.equal(cache.size(), 2);
  cache.delete('a');
  assert.equal(cache.size(), 1);
  cache.clear();
  assert.equal(cache.size(), 0);
});

test('groupTimelineItems with foldBeforeStepIndex exposes only user & model prose and nests thinking/tools into 3-level process-fold', () => {
  const steps = [
    // Older Turn 1 (steps 0..4, < foldBeforeStepIndex=10)
    { stepIndex: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '检查目录结构' },
    {
      stepIndex: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      thinking: 'Inspect directory first',
      thinkingZh: '先检查目录结构',
      content: '我先去看看根目录。',
      toolCalls: [{ name: 'list_dir', args: { path: '/app' }, output: 'ok', exitCode: 0 }],
    },
    { stepIndex: 2, type: 'GENERIC', source: 'MODEL', content: 'file1.js\nfile2.js', exitCode: 0 },
    {
      stepIndex: 3,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      thinking: 'Ready to summarize',
      thinkingZh: '整理最终答复',
      content: '我看完了，项目核心只有两个文件。',
      toolCalls: [],
    },
    // Older Turn 2 with final step carrying a trailing toolCall (steps 4..6, < 10)
    { stepIndex: 4, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '继续处理' },
    {
      stepIndex: 5,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      thinking: 'Ask clarifying option',
      thinkingZh: '准备给出总结方案',
      content: '方案已整理完成，请选择下一步：',
      toolCalls: [{ name: 'ask_question', args: { q: '确认？' }, exitCode: 0 }],
    },
    // Current window (>= 10): stays normal live behavior
    { stepIndex: 10, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '最新提问' },
    {
      stepIndex: 11,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      thinking: 'Live thinking',
      thinkingZh: '最新思考',
      content: '最新正文回复',
      toolCalls: [{ name: 'read_file', exitCode: 0 }],
    },
  ];

  const grouped = groupTimelineItems(steps);
  assert.deepEqual(
    grouped.map((g) => g.kind),
    ['user', 'process-fold', 'assistant', 'user', 'process-fold', 'assistant', 'user', 'process-fold', 'assistant']
  );

  // Turn 1 fold groups consecutive tool/exec into compact rows matching Picture-2 breakdown
  const fold1 = grouped[1];
  assert.equal(fold1.thinkingCount, 2);
  assert.equal(fold1.toolCount, 2); // list_dir tool + GENERIC exec
  assert.equal(fold1.noteCount, 1); // step #1 short narration
  assert.deepEqual(
    fold1.entries.map((e) => e.kind),
    ['thinking', 'step-note', 'exec-group', 'thinking']
  );
  assert.equal(grouped[2].kind, 'assistant');
  assert.equal(grouped[2].step.stepIndex, 3);
  assert.equal(grouped[2].hideProcessDetails, true);

  // Turn 2 fold keeps step 5's thinking & toolCall inside fold while exposing step 5's prose
  const fold2 = grouped[4];
  assert.equal(fold2.thinkingCount, 1);
  assert.equal(fold2.toolCount, 1);
  assert.equal(grouped[5].step.stepIndex, 5);
  assert.equal(grouped[5].hideProcessDetails, true);

  // Latest turn also folds thinking & tools by default so main chat only shows final prose until clicked
  assert.equal(grouped[7].kind, 'process-fold');
  assert.equal(grouped[8].hideProcessDetails, true);
});

test('extractClipboardFiles extracts deduplicated files and renames generic pasted screenshot blobs uniquely', () => {
  const shot = new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' });
  const doc = new File([new Uint8Array([4, 5])], 'notes.md', { type: 'text/markdown' });
  const fakeClipboard = {
    items: [
      { kind: 'string', type: 'text/plain', getAsFile: () => null },
      { kind: 'file', type: 'image/png', getAsFile: () => shot },
      { kind: 'file', type: 'text/markdown', getAsFile: () => doc },
    ],
    files: [shot, doc],
  };

  const extracted = extractClipboardFiles(fakeClipboard, { now: new Date(2026, 11, 18, 14, 20, 5) });
  assert.equal(extracted.length, 2);
  assert.match(extracted[0].name, /^paste-20261218-142005-1\.png$/);
  assert.equal(extracted[1].name, 'notes.md');
  assert.equal(extractClipboardFiles(null).length, 0);
});

test('normalizeServerDomainInput validates and normalizes HTTPS server domains and rejects unsafe URLs', () => {
  assert.deepEqual(normalizeServerDomainInput('agy.yourdomain.com'), {
    ok: true,
    url: 'https://agy.yourdomain.com/',
    host: 'agy.yourdomain.com',
  });
  assert.deepEqual(normalizeServerDomainInput('https://AGY.YourDomain.com/chat?x=1'), {
    ok: true,
    url: 'https://agy.yourdomain.com/',
    host: 'agy.yourdomain.com',
  });
  assert.deepEqual(normalizeServerDomainInput('agy.yourdomain.com:8443'), {
    ok: true,
    url: 'https://agy.yourdomain.com:8443/',
    host: 'agy.yourdomain.com',
  });
  assert.deepEqual(normalizeServerDomainInput('https://agy.yourdomain.com:443/'), {
    ok: true,
    url: 'https://agy.yourdomain.com/',
    host: 'agy.yourdomain.com',
  });

  for (const bad of [
    '',
    '   ',
    'http://agy.yourdomain.com',
    'javascript:alert(1)',
    'https://user:pass@agy.yourdomain.com',
    'agy yourdomain.com',
    'https://agy.yourdomain.com:99999',
    'localhost-only',
  ]) {
    const res = normalizeServerDomainInput(bad);
    assert.equal(res.ok, false, `Expected rejection for: ${bad}`);
  }
});
