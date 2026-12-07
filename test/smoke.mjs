import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createState, normalizeState, appendMemory, removeMemory,
  saveDiary, recentDiary, formatMemorySnapshot, capImpressions, validChatKey,
  mergeImpressionSource,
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
  assert.ok(s.topics && s.thoughts && s.impressions && s.lessons && s.diary && s.consolidated);
});

check('normalizeState 保留 consolidated 判重标记（防重复蒸馏）', () => {
  const s = normalizeState({ consolidated: { '2026-12-04': { written: 2, at: 1 } } });
  assert.equal(s.consolidated['2026-12-04'].written, 2, '跨加载不丢 consolidated 键');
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

check('appendMemory 印象完全重复去重（同样的 trait 不重复加）', () => {
  const s = createState();
  appendMemory(s, { category: 'impression', chatKey: 'group:123456', content: '爱发图', extra: { uid: '123456' } }, 1000);
  appendMemory(s, { category: 'impression', chatKey: 'group:123456', content: '爱发图', extra: { uid: '123456' } }, 2000);
  appendMemory(s, { category: 'impression', chatKey: 'group:123456', content: '嘴很皮', extra: { uid: '123456' } }, 3000);
  assert.equal(s.impressions['qq:123456'].traits.length, 2, '重复的「爱发图」只算 1 条');
  assert.equal(s.impressions['qq:123456'].interactionCount, 3, '互动次数仍累计');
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

check('阶段A：私聊来源的教训不进群', () => {
  const s = createState();
  appendMemory(s, { category: 'lesson', chatKey: 'group:10001', content: '群里立的规矩' });
  appendMemory(s, { category: 'lesson', chatKey: 'private:20002', content: '私下说的秘密' });
  // 群聊快照：只含群聊教训，不含私聊教训
  const gsnap = formatMemorySnapshot(s, 'group:10001', '', Date.now());
  assert.ok(gsnap.includes('群里立的规矩'), '群聊教训保留');
  assert.ok(!gsnap.includes('私下说的秘密'), '私聊教训不进群');
  // 私聊快照：全量（含私聊 + 群聊，跨群通用）
  const psnap = formatMemorySnapshot(s, 'private:20002', '', Date.now());
  assert.ok(psnap.includes('私下说的秘密'), '私聊快照含私聊教训');
  assert.ok(psnap.includes('群里立的规矩'), '私聊快照含群聊教训（跨群通用）');
});

check('mergeImpressionSource 状态机', () => {
  assert.equal(mergeImpressionSource(undefined, 'group'), 'group');
  assert.equal(mergeImpressionSource('unknown', 'private'), 'private');
  assert.equal(mergeImpressionSource('private', 'group'), 'both');
  assert.equal(mergeImpressionSource('group', 'private'), 'both');
  assert.equal(mergeImpressionSource('both', 'group'), 'both');
  assert.equal(mergeImpressionSource('group', 'group'), 'group');
});

check('阶段C：印象 source 写入 + 交叉升级 both', () => {
  const s = createState();
  appendMemory(s, { category: 'impression', chatKey: 'private:10001', content: '甲', extra: { uid: '111111', name: '甲' } }, 1000);
  assert.equal(s.impressions['qq:111111'].source, 'private', '私聊认识 → private');
  appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '乙', extra: { uid: '111111', name: '甲' } }, 2000);
  assert.equal(s.impressions['qq:111111'].source, 'both', '群里再出现 → both');
  appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '丙', extra: { uid: '222222', name: '乙' } }, 3000);
  assert.equal(s.impressions['qq:222222'].source, 'group', '群里认识 → group');
});

check('阶段C：快照只标跨场景来源', () => {
  const s = createState();
  appendMemory(s, { category: 'impression', chatKey: 'private:10001', content: '私下认识', extra: { uid: '111111', name: '私友' } });
  appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '群里认识', extra: { uid: '222222', name: '群友' } });
  const gsnap = formatMemorySnapshot(s, 'group:10001', '', Date.now());
  assert.ok(gsnap.includes('私友') && gsnap.includes('·私聊认识'), '群聊快照标私聊来源');
  assert.ok(!gsnap.includes('·群里认识'), '群聊快照不标同场景（群里）');
  const psnap = formatMemorySnapshot(s, 'private:10001', '', Date.now());
  assert.ok(psnap.includes('·群里认识'), '私聊快照标群里来源');
});

check('capImpressions 淘汰只见过一面且7天未出现', () => {
  const s = createState();
  const now = Date.now();
  // 活跃池（互动<30）默认上限 30：塞 31 个低互动，其中 1 个互动 5 的近期、30 个互动 1 的久远
  for (let i = 1; i <= 31; i++) {
    const interactionCount = i === 31 ? 5 : 1;
    const lastSeenAt = i === 31 ? now : now - 8 * 24 * 3600 * 1000;
    s.impressions[`qq:${1000 + i}`] = { uid: String(1000 + i), traits: ['x'], interactionCount, lastSeenAt };
  }
  capImpressions(s, now);
  assert.equal(Object.keys(s.impressions).length, 30);
  assert.ok(s.impressions['qq:1031']); // 互动5次的保留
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

check('capImpressions：核心老友不被短期潜水挤掉，活跃池内低互动久远先出局', () => {
  const before = currentLimits().impressionCap;
  try {
    configureLimits({ impressionCap: 50 }); // 核心池 20 + 活跃池 30
    const s = createState();
    // 10 个核心老友：互动 200 但 180 天没露面（远超潜水阈值）
    for (let i = 0; i < 10; i++) {
      s.impressions[`qq:1000${i}`] = { uid: `1000${i}`, name: `老友${i}`, traits: ['天天冒泡'], interactionCount: 200, lastSeenAt: NOW - 180 * DAY };
    }
    // 活跃池塞 30 个近期活跃的新人（互动 3、最近 1 天），正好占满活跃池
    for (let i = 0; i < 30; i++) {
      s.impressions[`qq:2000${i}`] = { uid: `2000${i}`, name: `新人${i}`, traits: ['偶尔冒泡'], interactionCount: 3, lastSeenAt: NOW - DAY };
    }
    // 再来一个低频老号：互动 3、60 天没来 → 该在活跃池里被挤掉
    s.impressions['qq:30001'] = { uid: '30001', name: '低频老号', traits: ['偶尔冒泡'], interactionCount: 3, lastSeenAt: NOW - 60 * DAY };
    const dropped = capImpressions(s, NOW);
    assert.equal(dropped, 1, '活跃池超 1 条，裁掉分最低的');
    assert.ok(!s.impressions['qq:30001'], '低频久远的活跃池成员先走');
    // 10 个核心老友一个都不能动（哪怕 180 天没露面）
    for (let i = 0; i < 10; i++) assert.ok(s.impressions[`qq:1000${i}`], `老友 ${i} 不能被挤掉`);
  } finally { configureLimits({ impressionCap: before }); }
});

check('capImpressions：核心池超 20 时按互动+回忆末位淘汰，不看时间', () => {
  const before = currentLimits().impressionCap;
  try {
    configureLimits({ impressionCap: 50 }); // 核心池 20
    const s = createState();
    // 21 个核心老友（互动 ≥30）：互动 200 的一批 + 互动 50 的末位
    for (let i = 0; i < 20; i++) {
      s.impressions[`qq:1000${i}`] = { uid: `1000${i}`, name: `老友${i}`, traits: ['x'], interactionCount: 200, lastSeenAt: NOW - 180 * DAY };
    }
    // 第 21 个：互动 50、最近才来（时间最新）但互动最低 → 核心池末位，被裁
    s.impressions['qq:30001'] = { uid: '30001', name: '互动最低', traits: ['x'], interactionCount: 50, lastSeenAt: NOW - DAY };
    const dropped = capImpressions(s, NOW);
    assert.equal(dropped, 1, '核心池超 1 条');
    assert.ok(!s.impressions['qq:30001'], '核心池按互动量末位淘汰，即使它最近才来');
    assert.equal(Object.keys(s.impressions).length, 20);
  } finally { configureLimits({ impressionCap: before }); }
});

check('capImpressions：占位不占真实名额，空壳挤不掉群友', () => {
  const before = currentLimits().impressionCap;
  try {
    configureLimits({ impressionCap: 50 }); // 占位上限 = max(10, 20) = 20
    const s = createState();
    // 10 个核心老友
    for (let i = 0; i < 10; i++) {
      s.impressions[`qq:5000${i}`] = { uid: `5000${i}`, name: `老友${i}`, traits: ['天天冒泡'], interactionCount: 120, lastSeenAt: NOW - DAY };
    }
    // 21 个空壳：全在占位池，占位上限 20 → 淘汰分数最低那个
    for (let i = 0; i < 21; i++) {
      s.impressions[`qq:6000${i}`] = { uid: `6000${i}`, name: `空壳${i}`, traits: ['新面孔，待观察'], interactionCount: 2 + i, lastSeenAt: NOW - (21 - i) * DAY };
    }
    const dropped = capImpressions(s, NOW);
    assert.equal(dropped, 1, '只该在占位池里淘汰 1 个');
    assert.ok(!s.impressions['qq:60000'], '占位池里分最低的先走（互动 2、最久没来）');
    assert.equal(Object.keys(s.impressions).filter((k) => k.startsWith('qq:5')).length, 10, '10 个真实老友一个不动');
    assert.equal(Object.keys(s.impressions).filter((k) => k.startsWith('qq:6')).length, 20, '占位裁到 20');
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
