import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createState, normalizeState, appendMemory, removeMemory,
  saveDiary, recentDiary, formatMemorySnapshot, capImpressions, validChatKey,
  configureLimits, currentLimits, saveState, loadState, stateFile,
  isStubImpression, impressionScore, pruneStubs,
} from '../lib/memory.js';

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '->', e.message); }
}

console.log('=== whale-memory 自测 ===');

check('createState 结构完整', () => {
  const s = createState();
  assert.ok(s.topics && s.thoughts && s.impressions && s.lessons && s.diary);
});

check('normalizeState 容错脏数据', () => {
  const s = normalizeState(null);
  assert.ok(s.topics);
  const s2 = normalizeState({ topics: { 'group:123456': [{ text: 'x' }] } });
  assert.equal(s2.topics['group:123456'].length, 1);
});

check('validChatKey 校验', () => {
  assert.ok(validChatKey('group:123456'));
  assert.ok(validChatKey('private:123456789'));
  assert.ok(!validChatKey('bad:123'));
  assert.ok(!validChatKey('../etc'));
});

check('appendMemory 话题（会话级 + 上限12）', () => {
  const s = createState();
  for (let i = 0; i < 15; i++) appendMemory(s, { category: 'topic', chatKey: 'group:123456', content: `话题${i}` }, 1000 + i);
  assert.equal(s.topics['group:123456'].length, 12);
});

check('appendMemory 印象（全局 + 按QQ归档）', () => {
  const s = createState();
  appendMemory(s, { category: 'impression', chatKey: 'group:123456', content: '爱发图', extra: { uid: '123456', name: '五' } }, 1000);
  assert.ok(s.impressions['qq:123456']);
  assert.equal(s.impressions['qq:123456'].name, '五');
  appendMemory(s, { category: 'impression', chatKey: 'private:999999', content: '嘴很皮', extra: { uid: '123456', name: '五改' } }, 2000);
  assert.equal(s.impressions['qq:123456'].traits.length, 2);
  assert.equal(s.impressions['qq:123456'].interactionCount, 2);
});

check('appendMemory 教训（跨群）', () => {
  const s = createState();
  appendMemory(s, { category: 'lesson', chatKey: 'group:10001', content: '别学坏' });
  appendMemory(s, { category: 'lesson', chatKey: 'private:20002', content: '要说清' });
  assert.equal(s.lessons.length, 2);
});

check('念头过期不注入', () => {
  const s = createState();
  appendMemory(s, { category: 'thought', chatKey: 'private:10001', content: '想说' }, 0);
  s.thoughts['private:10001'][0].expiresAt = 1000; // 手动改成已过期
  const snap = formatMemorySnapshot(s, 'private:10001', '', 5000);
  assert.ok(!snap.includes('想说'));
});

check('话题超过3天不注入但保留', () => {
  const s = createState();
  appendMemory(s, { category: 'topic', chatKey: 'group:10001', content: '老话题' }, Date.now() - 4 * 24 * 3600 * 1000);
  const snap = formatMemorySnapshot(s, 'group:10001', '', Date.now());
  assert.ok(!snap.includes('老话题'));
  assert.equal(s.topics['group:10001'].length, 1); // 数据还在
});

check('formatMemorySnapshot 含四块标记', () => {
  const s = createState();
  appendMemory(s, { category: 'topic', chatKey: 'group:10001', content: '新话题' }, Date.now());
  appendMemory(s, { category: 'lesson', chatKey: 'group:10001', content: '教训一条' });
  appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '印象', extra: { uid: '111111', name: '甲' } });
  const snap = formatMemorySnapshot(s, 'group:10001', '甲', Date.now());
  assert.ok(snap.includes('对群友的印象'));
  assert.ok(snap.includes('进行中的话题'));
  assert.ok(snap.includes('主人的教训'));
  // 提到的人排最前
  assert.ok(snap.indexOf('甲') < snap.indexOf('进行中的话题') || snap.includes('甲（QQ 111）'));
});

check('私聊注入群近况', () => {
  const s = createState();
  appendMemory(s, { category: 'topic', chatKey: 'group:888888', content: '群里在聊梗' }, Date.now());
  const snap = formatMemorySnapshot(s, 'private:10001', '', Date.now());
  assert.ok(snap.includes('群里的近况'));
});

check('capImpressions 淘汰只见过一面且7天未出现', () => {
  const s = createState();
  const now = Date.now();
  for (let i = 1; i <= 51; i++) {
    const interactionCount = i === 51 ? 5 : 1;
    const lastSeenAt = i === 51 ? now : now - 8 * 24 * 3600 * 1000;
    s.impressions[`qq:${1000 + i}`] = { uid: String(1000 + i), traits: ['x'], interactionCount, lastSeenAt };
  }
  capImpressions(s, now);
  assert.equal(Object.keys(s.impressions).length, 50);
  assert.ok(s.impressions['qq:1051']); // 互动5次的保留
});

check('日记 saveDiary + recentDiary', () => {
  const s = createState();
  saveDiary(s, { date: '2026-11-15', text: '今天很好' });
  const recent = recentDiary(s);
  assert.equal(recent[0].date, '2026-11-15');
});

check('removeMemory 按内容删除', () => {
  const s = createState();
  appendMemory(s, { category: 'topic', chatKey: 'group:10001', content: '要删的' });
  const r = removeMemory(s, { category: 'topic', chatKey: 'group:10001', content: '要删的' });
  assert.equal(r.removed, 1);
  assert.equal(s.topics['group:10001'].length, 0);
});

check('上限可配（话题/念头/教训/标签）', () => {
  const def = configureLimits({});
  assert.equal(def.topicCap, 12);
  assert.equal(def.traitCap, 8);
  configureLimits({ topicCap: 5, thoughtCap: 3, lessonCap: 6, traitCap: 2 });
  const s = createState();
  for (let i = 0; i < 8; i++) appendMemory(s, { category: 'topic', chatKey: 'group:123456', content: '话题' + i }, 1000 + i);
  for (let i = 0; i < 6; i++) appendMemory(s, { category: 'thought', chatKey: 'group:123456', content: '念头' + i }, 1000 + i);
  for (let i = 0; i < 9; i++) appendMemory(s, { category: 'lesson', chatKey: 'group:1', content: '教训' + i }, 1000 + i);
  for (let i = 0; i < 5; i++) appendMemory(s, { category: 'impression', chatKey: 'group:123456', content: '标签' + i, extra: { uid: '123456' } }, 1000 + i);
  assert.equal(s.topics['group:123456'].length, 5);
  assert.equal(s.thoughts['group:123456'].length, 3);
  assert.equal(s.lessons.length, 6);
  assert.equal(s.impressions['qq:123456'].traits.length, 2);
  configureLimits({ topicCap: 12, thoughtCap: 20, lessonCap: 50, traitCap: 8 }); // 复位，不影响后续用例
});

check('写盘前留 .bak（且不被连续写冲掉）', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-state-'));
  const s = createState();
  s.lessons.push({ id: '1', text: '第一版' });
  saveState(d, s);
  assert.ok(!fs.existsSync(stateFile(d) + '.bak'), '首次写没有上一版，不该有 .bak');
  s.lessons.push({ id: '2', text: '第二版' });
  saveState(d, s);
  const bak = JSON.parse(fs.readFileSync(stateFile(d) + '.bak', 'utf8'));
  assert.equal(bak.lessons.length, 1, '.bak 应是上一版（1 条）');
  s.lessons.push({ id: '3', text: '第三版' });
  saveState(d, s); // 10 分钟内再写：.bak 不刷新，避免连续写把好版本冲掉
  const bak2 = JSON.parse(fs.readFileSync(stateFile(d) + '.bak', 'utf8'));
  assert.equal(bak2.lessons.length, 1);
  assert.equal(loadState(d).lessons.length, 3);
  fs.rmSync(d, { recursive: true, force: true });
});

// ── 印象末位淘汰：互动量 × 时间衰减 ──────────────────────────────────
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 25, 2, 0, 0);

check('isStubImpression 只认「全是占位」', () => {
  assert.ok(isStubImpression({ traits: ['新面孔，待观察'] }));
  assert.ok(isStubImpression({ traits: [] }));
  assert.ok(!isStubImpression({ traits: ['新面孔，待观察', '爱聊硬件'] }));
  assert.ok(!isStubImpression({ traits: ['爱聊硬件'] }));
});

check('impressionScore：越近越高、越多越高、占位打对折', () => {
  const base = { traits: ['爱聊'], interactionCount: 10, lastSeenAt: NOW };
  assert.ok(impressionScore(base, NOW) > impressionScore({ ...base, lastSeenAt: NOW - 30 * DAY }, NOW));
  assert.ok(impressionScore(base, NOW) > impressionScore({ ...base, interactionCount: 3 }, NOW));
  const stub = { traits: ['新面孔，待观察'], interactionCount: 10, lastSeenAt: NOW };
  const real = { traits: ['爱聊'], interactionCount: 10, lastSeenAt: NOW };
  assert.ok(impressionScore(real, NOW) > impressionScore(stub, NOW));
  // 无 lastSeenAt 的脏数据按一年没露面算，几乎必先出局
  assert.ok(impressionScore({ traits: ['爱聊'], interactionCount: 5 }, NOW) < impressionScore({ traits: ['爱聊'], interactionCount: 5, lastSeenAt: NOW - 90 * DAY }, NOW));
});

check('capImpressions：真实印象池内，低互动 + 久远的先出局', () => {
  const before = currentLimits().impressionCap;
  try {
    configureLimits({ impressionCap: 10 });
    const s = createState();
    for (let i = 0; i < 10; i++) {
      s.impressions[`qq:1000${i}`] = { uid: `1000${i}`, name: `常客${i}`, traits: ['天天冒泡'], interactionCount: 200, lastSeenAt: NOW - DAY };
    }
    // 低频老号：只来 3 次、两个月没露面
    s.impressions['qq:20001'] = { uid: '20001', name: '低频老号', traits: ['偶尔冒泡'], interactionCount: 3, lastSeenAt: NOW - 60 * DAY };
    const dropped = capImpressions(s, NOW);
    assert.equal(dropped, 1);
    assert.ok(!s.impressions['qq:20001'], '低频久远的必须走');
    assert.equal(Object.keys(s.impressions).length, 10);
    assert.ok(s.impressions['qq:10000'], '常客一个都不能误杀');
  } finally { configureLimits({ impressionCap: before }); }
});

check('capImpressions：占位不占真实名额，空壳挤不掉群友', () => {
  const before = currentLimits().impressionCap;
  try {
    configureLimits({ impressionCap: 10 }); // 占位上限同源 = max(10, 4) = 10
    const s = createState();
    for (let i = 0; i < 10; i++) {
      s.impressions[`qq:5000${i}`] = { uid: `5000${i}`, name: `常客${i}`, traits: ['天天冒泡'], interactionCount: 120, lastSeenAt: NOW - DAY };
    }
    // 11 个空壳：全在占位池，占位上限 10 → 只淘汰分数最低那个
    for (let i = 0; i < 11; i++) {
      s.impressions[`qq:6000${i}`] = { uid: `6000${i}`, name: `空壳${i}`, traits: ['新面孔，待观察'], interactionCount: 2 + i, lastSeenAt: NOW - (11 - i) * DAY };
    }
    const dropped = capImpressions(s, NOW);
    assert.equal(dropped, 1, '只该在占位池里淘汰 1 个');
    assert.ok(!s.impressions['qq:60000'], '占位池里分最低的先走（互动 2、最久没来）');
    assert.equal(Object.keys(s.impressions).filter((k) => k.startsWith('qq:5')).length, 10, '10 个真实印象一个不动');
    assert.equal(Object.keys(s.impressions).filter((k) => k.startsWith('qq:6')).length, 10, '占位裁到 10');
  } finally { configureLimits({ impressionCap: before }); }
});

check('capImpressions：真实池满时，新来的低频老号让位而不是空壳', () => {
  const before = currentLimits().impressionCap;
  try {
    configureLimits({ impressionCap: 10 });
    const s = createState();
    for (let i = 0; i < 7; i++) {
      s.impressions[`qq:4000${i}`] = { uid: `4000${i}`, name: `常客${i}`, traits: ['天天冒泡'], interactionCount: 150, lastSeenAt: NOW - DAY };
    }
    // 空壳 80 次（分数 ~40）vs 三条低频久远的真实印象（分数 <2）
    s.impressions['qq:20002'] = { uid: '20002', name: '空壳常客', traits: ['新面孔，待观察'], interactionCount: 80, lastSeenAt: NOW - DAY };
    const lows = [[1, 90], [2, 60], [3, 45], [5, 30]];
    lows.forEach(([cnt, days], i) => {
      s.impressions[`qq:2001${i}`] = { uid: `2001${i}`, name: `低频${i}`, traits: ['聊过一次'], interactionCount: cnt, lastSeenAt: NOW - days * DAY };
    });
    const dropped = capImpressions(s, NOW);
    assert.equal(dropped, 1, '真实池 11 条裁到 10');
    assert.ok(!s.impressions['qq:20010'], '90 天没来的先走');
    assert.ok(s.impressions['qq:20002'], '空壳在另一个池子，半点没被牵连');
    assert.ok(s.impressions['qq:20011'], '60 天没来的这次还在（只超 1 条）');
  } finally { configureLimits({ impressionCap: before }); }
});

check('pruneStubs：占位超 21 天腾名额，有内容的和新鲜的不动', () => {
  const s = createState();
  s.impressions['qq:30001'] = { uid: '30001', name: '老空壳', traits: ['新面孔，待观察'], interactionCount: 4, lastSeenAt: NOW - 22 * DAY };
  s.impressions['qq:30002'] = { uid: '30002', name: '新空壳', traits: ['新面孔，待观察'], interactionCount: 2, lastSeenAt: NOW - 3 * DAY };
  s.impressions['qq:30003'] = { uid: '30003', name: '有内容', traits: ['爱聊硬件'], interactionCount: 1, lastSeenAt: NOW - 90 * DAY };
  const n = pruneStubs(s, NOW);
  assert.equal(n, 1);
  assert.ok(!s.impressions['qq:30001'], '22 天没露面的占位该清');
  assert.ok(s.impressions['qq:30002'], '3 天前的占位留着');
  assert.ok(s.impressions['qq:30003'], '有真实印象的不归 pruneStubs 管');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
