import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const loadStore = async () => import('../src/fleet-store.mjs');

test('FleetStore persists, lists, updates, and deletes fleet missions safely', async () => {
  const { FleetStore } = await loadStore();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fleet-'));
  try {
    const filePath = path.join(dir, 'fleets.json');
    const store = new FleetStore(filePath);
    assert.deepEqual(store.list(), []);

    const created = store.save({
      id: 'fleet-1',
      name: '全栈攻坚军团',
      goal: '重构鉴权并补测试',
      projectId: 'proj-admin',
      createdAt: '2026-12-15T11:00:00Z',
      agents: [
        { role: '架构师', title: '架构设计', model: 'gemini-4-neon-xhigh', conversationId: 'conv-1', status: 'running' },
        { role: '测试官', title: '测试验收', model: 'gemini-4-hydrogen-high', conversationId: 'conv-2', status: 'running' },
      ],
    });
    assert.equal(created.id, 'fleet-1');

    // Reload from disk to verify persistence
    const reloaded = new FleetStore(filePath);
    const list = reloaded.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].agents.length, 2);

    // Attach synthesizer conversation
    const updated = reloaded.setSynthesizer('fleet-1', 'conv-synth');
    assert.equal(updated.synthesizerConversationId, 'conv-synth');

    // Delete
    assert.equal(reloaded.remove('fleet-1'), true);
    assert.equal(reloaded.remove('fleet-1'), false);
    assert.deepEqual(reloaded.list(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FleetStore recovers gracefully from corrupted JSON file', async () => {
  const { FleetStore } = await loadStore();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fleet-corrupt-'));
  try {
    const filePath = path.join(dir, 'fleets.json');
    fs.writeFileSync(filePath, '{not valid json', 'utf8');
    const store = new FleetStore(filePath);
    assert.deepEqual(store.list(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
