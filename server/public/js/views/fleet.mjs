import { api } from '../api.mjs';
import { confirmAction, openOverlay, showToast } from '../components/modal.mjs';
import { clear, createIcon, el, triggerHaptic } from '../dom.mjs';
import {
  SQUAD_PRESETS,
  buildSquadAgents,
  formatRelativeTime,
  groupModels,
  mergeFleetsWithConversations,
} from '../state.mjs';

function populateModelSelect(select, models, currentValue) {
  clear(select);
  select.appendChild(el('option', { value: '', text: '默认模型' }));
  for (const grp of groupModels(models)) {
    const optgroup = el('optgroup', { label: grp.label });
    for (const m of grp.items) {
      const opt = el('option', { value: m.id, text: m.label || m.id });
      if (m.id === currentValue) opt.selected = true;
      optgroup.appendChild(opt);
    }
    select.appendChild(optgroup);
  }
  select.value = currentValue || '';
}

function populateProjectSelect(select, projects, currentValue) {
  clear(select);
  if (!projects || projects.length === 0) {
    select.appendChild(el('option', { value: '', text: '默认工作区' }));
    return;
  }
  for (const p of projects) {
    const opt = el('option', { value: p.id, text: p.name || p.id });
    if (p.id === currentValue) opt.selected = true;
    select.appendChild(opt);
  }
  if (currentValue) select.value = currentValue;
}

function buildModelSelect(models, currentValue) {
  const select = el('select', { className: 'select' });
  populateModelSelect(select, models, currentValue);
  return select;
}

function buildProjectSelect(projects, currentValue) {
  const select = el('select', { className: 'select' });
  populateProjectSelect(select, projects, currentValue);
  return select;
}

function openBroadcastModal(fleet, { store, actions }) {
  const st = store.getState();
  const selectedIds = new Set(fleet.agents.map((a) => a.conversationId).filter(Boolean));
  const promptInput = el('textarea', {
    className: 'textarea',
    rows: '3',
    placeholder: '输入要同时发给选中成员的新指令或纠偏要求…',
  });
  const modelSelect = buildModelSelect(st.models, fleet.defaultModel || '');
  let busy = false;
  let close = () => {};

  const membersBox = el('div', { className: 'pill-strip is-wrap' });
  for (const ag of fleet.agents) {
    if (!ag.conversationId) continue;
    const chip = el('button', {
      type: 'button',
      className: 'filter-pill is-active',
      text: ag.role || ag.liveTitle,
      onClick: () => {
        if (selectedIds.has(ag.conversationId)) {
          selectedIds.delete(ag.conversationId);
          chip.className = 'filter-pill';
        } else {
          selectedIds.add(ag.conversationId);
          chip.className = 'filter-pill is-active';
        }
      },
    });
    membersBox.appendChild(chip);
  }

  const sendBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn-primary',
      onClick: async () => {
        if (busy) return;
        const prompt = promptInput.value.trim();
        if (!prompt) {
          showToast('请输入广播指令', { type: 'error' });
          return;
        }
        if (selectedIds.size === 0) {
          showToast('请至少选择 1 位成员', { type: 'error' });
          return;
        }
        busy = true;
        sendBtn.disabled = true;
        try {
          const res = await api.broadcastFleet(fleet.id, {
            conversationIds: Array.from(selectedIds),
            prompt,
            model: modelSelect.value || undefined,
          });
          const okCount = (res.results || []).filter((r) => r.ok).length;
          close();
          triggerHaptic();
          showToast(`已向 ${okCount}/${selectedIds.size} 位成员广播指令`, { type: 'success' });
          actions.refreshConversations();
        } catch (err) {
          showToast(err?.message || '广播失败', { type: 'error' });
        } finally {
          busy = false;
          sendBtn.disabled = false;
        }
      },
    },
    createIcon('megaphone', 15),
    el('span', { text: '立即广播' })
  );

  const body = el(
    'div',
    { className: 'col-gap' },
    el('div', { className: 'field' }, el('label', { className: 'field-label', text: '接收成员（点击切换）' }), membersBox),
    el('div', { className: 'field' }, el('label', { className: 'field-label', text: '广播指令' }), promptInput),
    el('div', { className: 'field' }, el('label', { className: 'field-label', text: '可选切换模型' }), modelSelect)
  );

  close = openOverlay({
    kind: 'modal',
    title: `全体广播 · ${fleet.name}`,
    body,
    footer: [
      el('button', { type: 'button', className: 'btn btn-secondary', text: '取消', onClick: () => close() }),
      sendBtn,
    ],
  });
  setTimeout(() => promptInput.focus(), 60);
}

export function createFleetView({ store, actions }) {
  const root = el('div', { className: 'page-scroll' });
  const container = el('div', { className: 'page-container' });
  root.appendChild(container);

  // Persistent inline 1-sentence launcher state (survives live WS updates!)
  const launcher = {
    presetId: 'fullstack',
    customCount: 4,
    projectId: '',
    model: '',
    expanded: false,
    userEdited: false,
    busy: false,
    agents: buildSquadAgents('fullstack', '', { customCount: 4 }),
    lastModelsSig: '',
    lastProjectsSig: '',
  };

  const goalInput = el('textarea', {
    className: 'fleet-goal-input',
    rows: '2',
    placeholder: '一句话描述要并行推进的目标，例如：重构登录鉴权并补齐单测与前端界面…',
  });

  const presetStrip = el('div', { className: 'pill-strip' });
  const customCountRow = el('div', { className: 'pill-strip', style: { display: 'none' } });
  const projectSelect = el('select', { className: 'fleet-inline-select', 'aria-label': '目标项目' });
  const modelSelect = el('select', { className: 'fleet-inline-select', 'aria-label': '默认模型' });

  const expandBtn = el('button', {
    type: 'button',
    className: 'btn btn-ghost btn-sm',
  });

  const launchBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary btn-sm',
  });

  const membersDrawer = el('div', { className: 'fleet-members-drawer', style: { display: 'none' } });
  const fleetsBoardHost = el('div', { className: 'col-gap', style: { gap: '14px' } });

  function updateButtons() {
    clear(expandBtn);
    expandBtn.appendChild(el('span', { text: launcher.expanded ? `收起成员 (${launcher.agents.length})` : `展开微调 ${launcher.agents.length} 个成员` }));
    expandBtn.appendChild(createIcon(launcher.expanded ? 'chevronUp' : 'chevronDown', 14));

    clear(launchBtn);
    launchBtn.disabled = launcher.busy;
    launchBtn.appendChild(createIcon('fleet', 14));
    launchBtn.appendChild(el('span', { text: launcher.busy ? '发射中…' : `发射军团 (${launcher.agents.length})` }));
  }

  function regenerateAgents(force = false) {
    if (launcher.userEdited && !force) return;
    launcher.agents = buildSquadAgents(launcher.presetId, goalInput.value.trim(), {
      projectId: launcher.projectId,
      defaultModel: launcher.model,
      customCount: launcher.customCount,
    });
    updateButtons();
    if (launcher.expanded) renderMembersDrawer();
  }

  function renderPresetChips() {
    clear(presetStrip);
    for (const preset of SQUAD_PRESETS) {
      presetStrip.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: preset.id === launcher.presetId ? 'fleet-preset-chip is-active' : 'fleet-preset-chip',
            onClick: () => {
              launcher.presetId = preset.id;
              launcher.userEdited = false;
              renderPresetChips();
              regenerateAgents(true);
            },
          },
          el('span', { text: preset.name }),
          el('span', { style: { opacity: '0.72', fontSize: '11.5px' }, text: preset.badge })
        )
      );
    }

    clear(customCountRow);
    if (launcher.presetId === 'custom') {
      customCountRow.style.display = 'flex';
      for (const n of [2, 3, 4, 6, 8, 12]) {
        customCountRow.appendChild(
          el('button', {
            type: 'button',
            className: launcher.agents.length === n ? 'filter-pill is-active' : 'filter-pill',
            text: `${n} 并发`,
            onClick: () => {
              launcher.customCount = n;
              launcher.userEdited = false;
              renderPresetChips();
              regenerateAgents(true);
            },
          })
        );
      }
    } else {
      customCountRow.style.display = 'none';
    }
  }

  function renderMembersDrawer() {
    clear(membersDrawer);
    if (!launcher.expanded) {
      membersDrawer.style.display = 'none';
      return;
    }
    membersDrawer.style.display = 'flex';
    const st = store.getState();
    const models = st.models || [];
    const projects = st.projects || [];

    membersDrawer.appendChild(
      el(
        'div',
        { className: 'row-between' },
        el('span', { className: 'field-label', text: `成员分工配置（${launcher.agents.length} / 16）` }),
        el(
          'div',
          { className: 'row-gap' },
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            text: '按目标重生成',
            onClick: () => {
              launcher.userEdited = false;
              regenerateAgents(true);
            },
          }),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              disabled: launcher.agents.length >= 16,
              onClick: () => {
                if (launcher.agents.length >= 16) return;
                launcher.userEdited = true;
                const num = launcher.agents.length + 1;
                launcher.agents.push({
                  role: `专员 ${num}`,
                  title: `专员 ${num}`,
                  prompt: goalInput.value.trim()
                    ? `【总目标】${goalInput.value.trim()}\n\n请承担独立切片任务 ${num} 并给出简洁结论。`
                    : '请承担独立切片任务并给出简洁结论。',
                  model: launcher.model,
                  projectId: launcher.projectId,
                });
                updateButtons();
                renderMembersDrawer();
              },
            },
            createIcon('plus', 13),
            el('span', { text: '加成员' })
          )
        )
      )
    );

    launcher.agents.forEach((agent, idx) => {
      const roleInput = el('input', {
        type: 'text',
        className: 'input',
        value: agent.role || '',
        placeholder: '角色名（如：前端主力）',
        onInput: () => {
          launcher.userEdited = true;
          agent.role = roleInput.value;
          agent.title = roleInput.value;
        },
      });

      const aModelSelect = buildModelSelect(models, agent.model || '');
      aModelSelect.addEventListener('change', () => {
        launcher.userEdited = true;
        agent.model = aModelSelect.value;
      });

      const aProjectSelect = buildProjectSelect(projects, agent.projectId || launcher.projectId);
      aProjectSelect.addEventListener('change', () => {
        launcher.userEdited = true;
        agent.projectId = aProjectSelect.value;
      });

      const promptArea = el('textarea', {
        className: 'textarea',
        rows: '2',
        placeholder: '成员具体任务提示词',
        onInput: () => {
          launcher.userEdited = true;
          agent.prompt = promptArea.value;
        },
      });
      promptArea.value = agent.prompt || '';

      const removeBtn = el(
        'button',
        {
          type: 'button',
          className: 'icon-btn is-compact',
          'aria-label': '移除成员',
          disabled: launcher.agents.length <= 1,
          onClick: () => {
            if (launcher.agents.length <= 1) return;
            launcher.userEdited = true;
            launcher.agents.splice(idx, 1);
            updateButtons();
            renderMembersDrawer();
          },
        },
        createIcon('trash', 14)
      );

      membersDrawer.appendChild(
        el(
          'div',
          { className: 'agent-editor-card' },
          el('div', { className: 'row-between' }, el('span', { className: 'mini-tag is-accent', text: `#${idx + 1}` }), removeBtn),
          el('div', { className: 'grid-2' }, roleInput, aModelSelect),
          projects.length > 1 ? aProjectSelect : null,
          promptArea
        )
      );
    });
  }

  goalInput.addEventListener('input', () => regenerateAgents(false));

  projectSelect.addEventListener('change', () => {
    launcher.projectId = projectSelect.value;
    launcher.agents.forEach((a) => {
      if (!launcher.userEdited) a.projectId = launcher.projectId;
    });
    if (launcher.expanded) renderMembersDrawer();
  });

  modelSelect.addEventListener('change', () => {
    launcher.model = modelSelect.value;
    launcher.agents.forEach((a) => {
      if (!launcher.userEdited) a.model = launcher.model;
    });
    if (launcher.expanded) renderMembersDrawer();
  });

  expandBtn.addEventListener('click', () => {
    launcher.expanded = !launcher.expanded;
    updateButtons();
    renderMembersDrawer();
  });

  launchBtn.addEventListener('click', async () => {
    if (launcher.busy) return;
    const goal = goalInput.value.trim();
    if (!goal) {
      showToast('请先写一句话描述军团总目标', { type: 'error' });
      goalInput.focus();
      return;
    }
    const preset = SQUAD_PRESETS.find((p) => p.id === launcher.presetId);
    const fleetName = `${preset?.name || '多智能体军团'} · ${goal.slice(0, 14)}`;
    const payloadAgents = launcher.agents
      .filter((a) => a.prompt && a.prompt.trim())
      .map((a, i) => ({
        role: (a.role || `成员 ${i + 1}`).trim(),
        title: (a.title || a.role || `成员 ${i + 1}`).trim(),
        prompt: a.prompt.trim(),
        model: a.model || launcher.model || undefined,
        projectId: a.projectId || launcher.projectId || undefined,
      }));

    if (payloadAgents.length === 0) {
      showToast('请至少配置 1 个有效成员任务', { type: 'error' });
      return;
    }

    launcher.busy = true;
    updateButtons();
    try {
      await api.launchFleet({
        name: fleetName,
        goal,
        projectId: launcher.projectId,
        defaultModel: launcher.model || undefined,
        agents: payloadAgents,
      });
      triggerHaptic();
      goalInput.value = '';
      launcher.expanded = false;
      launcher.userEdited = false;
      regenerateAgents(true);
      renderMembersDrawer();
      showToast(`军团已发射，${payloadAgents.length} 个智能体并发执行中`, { type: 'success' });
      await Promise.all([actions.refreshFleets(), actions.refreshConversations()]);
    } catch (err) {
      showToast(err?.message || '发射军团失败', { type: 'error' });
    } finally {
      launcher.busy = false;
      updateButtons();
    }
  });

  // Assemble static shell once so input focus & drafts never reset on WS ticks
  container.appendChild(
    el('div', { className: 'section-head' }, el('h1', { className: 'section-title', text: '多智能体军团' }))
  );

  container.appendChild(
    el(
      'section',
      { className: 'card fleet-launcher-card' },
      goalInput,
      presetStrip,
      customCountRow,
      el(
        'div',
        { className: 'fleet-launcher-foot' },
        el('div', { className: 'fleet-launcher-opts' }, projectSelect, modelSelect, expandBtn),
        launchBtn
      ),
      membersDrawer
    )
  );

  container.appendChild(fleetsBoardHost);

  renderPresetChips();
  updateButtons();

  function render(state) {
    // Sync project & model dropdown options only when changed
    const projects = state.projects || [];
    const projSig = projects.map((p) => `${p.id}:${p.name}`).join('|');
    if (projSig !== launcher.lastProjectsSig) {
      launcher.lastProjectsSig = projSig;
      if (!launcher.projectId) {
        launcher.projectId = state.filterProjectId || projects[0]?.id || '';
      }
      populateProjectSelect(projectSelect, projects, launcher.projectId);
    }

    const models = state.models || [];
    const modelSig = models.map((m) => `${m.id}:${m.label}`).join('|');
    if (modelSig !== launcher.lastModelsSig) {
      launcher.lastModelsSig = modelSig;
      populateModelSelect(modelSelect, models, launcher.model);
    }

    // Render active/past fleets board
    const mergedFleets = mergeFleetsWithConversations(state.fleets, state.conversations);
    clear(fleetsBoardHost);

    if (mergedFleets.length === 0) {
      fleetsBoardHost.appendChild(
        el(
          'div',
          { className: 'empty-state' },
          el('div', { className: 'empty-icon' }, createIcon('fleet', 22)),
          el('p', { className: 'empty-title', text: '暂无进行中的军团' }),
          el('p', { className: 'empty-desc', text: '在上方写一句目标、选好编队即可秒发多路并行。' })
        )
      );
      return;
    }

    for (const fleet of mergedFleets) {
      const statusBadge =
        fleet.liveStatus === 'running'
          ? el(
              'span',
              { className: 'mini-tag is-live' },
              el('span', { className: 'status-dot is-pulse' }),
              el('span', { text: `运行中 ${fleet.runningCount}/${fleet.agents.length}` })
            )
          : fleet.liveStatus === 'error'
          ? el('span', { className: 'mini-tag is-danger', text: '异常' })
          : fleet.liveStatus === 'partial'
          ? el('span', { className: 'mini-tag is-warn', text: `部分异常 (${fleet.doneCount}/${fleet.agents.length})` })
          : el('span', { className: 'mini-tag is-live', text: `已完成 ${fleet.doneCount}/${fleet.agents.length}` });

      const membersGrid = el('div', { className: 'fleet-members-grid' });
      for (const ag of fleet.agents) {
        const dotCls =
          ag.liveStatus === 'running'
            ? 'status-dot is-pulse'
            : ag.liveStatus === 'error'
            ? 'status-dot is-danger'
            : 'status-dot is-live';
        const statusText =
          ag.liveStatus === 'running' ? '运行中' : ag.liveStatus === 'error' ? '失败' : '已完成';

        membersGrid.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: 'agent-tile',
              disabled: !ag.conversationId,
              onClick: () => {
                if (ag.conversationId) {
                  actions.jumpToConversation(ag.conversationId);
                }
              },
            },
            el(
              'div',
              { className: 'agent-tile-top' },
              el('span', { className: 'agent-tile-role', text: ag.role || '成员' }),
              el(
                'span',
                { className: 'row-gap', style: { gap: '5px', fontSize: '11.5px', color: 'var(--ink-muted)' } },
                el('span', { className: dotCls }),
                el('span', { text: statusText })
              )
            ),
            el('div', { className: 'agent-tile-title', text: ag.liveTitle || ag.role }),
            el('div', {
              className: 'agent-tile-summary',
              text: ag.error ? `错误：${ag.error}` : ag.summary || (ag.model ? ag.model : '点击查看实时进展'),
            })
          )
        );
      }

      const synthBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          onClick: async () => {
            synthBtn.disabled = true;
            try {
              const res = await api.synthesizeFleet(fleet.id, { model: state.composerModel || undefined });
              triggerHaptic();
              showToast('汇总指挥官已启动', { type: 'success' });
              await Promise.all([actions.refreshFleets(), actions.refreshConversations()]);
              if (res.conversation?.id) {
                actions.jumpToConversation(res.conversation.id);
              }
            } catch (err) {
              showToast(err?.message || '启动一键汇总失败', { type: 'error' });
            } finally {
              synthBtn.disabled = false;
            }
          },
        },
        createIcon('layers', 14),
        el('span', { text: '一键汇总' })
      );

      const leftActions = [
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            onClick: () => openBroadcastModal(fleet, { store, actions }),
          },
          createIcon('megaphone', 14),
          el('span', { text: '广播' })
        ),
        synthBtn,
      ];

      if (fleet.synthesizerConversationId) {
        leftActions.push(
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-ghost btn-sm',
              onClick: () => actions.jumpToConversation(fleet.synthesizerConversationId),
            },
            createIcon('file', 14),
            el('span', { text: '汇总报告' })
          )
        );
      }

      const delBtn = el(
        'button',
        {
          type: 'button',
          className: 'icon-btn is-compact',
          title: '移除军团记录',
          'aria-label': '移除军团记录',
          onClick: async () => {
            const ok = await confirmAction({
              title: '移除军团记录',
              message: `仅从看板移除「${fleet.name}」记录，不会删除已生成的对话。`,
              confirmLabel: '确认移除',
              danger: true,
            });
            if (!ok) return;
            try {
              await api.deleteFleet(fleet.id);
              showToast('军团记录已移除', { type: 'success' });
              actions.refreshFleets();
            } catch (err) {
              showToast(err?.message || '移除失败', { type: 'error' });
            }
          },
        },
        createIcon('trash', 15)
      );

      fleetsBoardHost.appendChild(
        el(
          'section',
          { className: 'card fleet-card' },
          el(
            'div',
            { className: 'fleet-card-head' },
            el(
              'div',
              { style: { minWidth: '0', flex: '1' } },
              el(
                'div',
                { className: 'row-gap', style: { flexWrap: 'wrap' } },
                el('strong', { style: { fontSize: '15px' }, text: fleet.name || '未命名军团' }),
                statusBadge,
                el('span', { className: 'muted-sm', text: formatRelativeTime(fleet.createdAt) })
              ),
              fleet.goal ? el('p', { className: 'fleet-goal', text: fleet.goal }) : null
            )
          ),
          membersGrid,
          el(
            'div',
            { className: 'fleet-actions-bar' },
            el('div', { className: 'fleet-actions-left' }, leftActions),
            delBtn
          )
        )
      );
    }
  }

  return { root, render };
}
