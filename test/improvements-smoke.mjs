import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plugin from '../index.js';
import {
  createState, normalizeState, appendMemory, saveState,
  configureLimits, currentLimits, impressionStubCap,
  pruneExpiredThoughts, pruneConsolidated, formatMemorySnapshot,
  STATE_VERSION,
} from '../lib/memory.js';
import {
  openArchive, appendMessage, extractKeywords, searchArchive,
  linkAliases, getTopEdges, bumpEdge,
} from '../lib/archive.js';
import { selectGroupCandidates, dedupeFacts } from '../lib/consolidate.js';
import { buildGraphHTML } from '../lib/graph.js';

let pass = 0, fail = 0;
// 插件在 setup 里用 bot.onDispose 注册「关 SQLite 句柄 / 清定时器」。
// Windows 下句柄没关就删目录会直接 EBUSY，所以这里必须把回调收下来、结尾统一执行。
const cleanupFns = [];
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '->', e.message); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-imp-'));

console.log('=== whale-memory 改进项自测 ===');

// 1. 持久化与清理
check('normalizeState 清洗脏结构并保留 STATE_VERSION', () => {
  const s = normalizeState({
    version: 99,
    topics: { 'group:10001': [{ id: '1', text: 'ok' }], bad: 'not-array' },
    thoughts: { bad: 123 },
    impressions: ['not-object'],
  });
  assert.equal(s.version, STATE_VERSION);
  assert.equal(s.topics['group:10001'].length, 1);
  assert.equal(s.topics.bad, undefined);
  assert.equal(s.thoughts.bad, undefined);
  assert.deepEqual(s.impressions, {});
});

check('saveState 写盘后不残留 .tmp-* 临时文件', () => {
  const d = path.join(tmp, 'save-clean');
  saveState(d, createState());
  const files = fs.readdirSync(d);
  assert.ok(!files.some((f) => f.includes('.tmp-')), '不应残留临时文件');
});

check('pruneConsolidated 清理超过 180 天的蒸馏标记', () => {
  const now = Date.UTC(2026, 11, 13);
  const s = createState();
  s.consolidated = {
    '2025-01-01': { candidates: 5, facts: 1, written: 1, at: 1 },
    '2026-12-10': { candidates: 5, facts: 1, written: 1, at: 2 },
  };
  const n = pruneConsolidated(s, 180, now);
  assert.equal(n, 1);
  assert.ok(!s.consolidated['2025-01-01']);
  assert.ok(s.consolidated['2026-12-10']);
});

check('pruneExpiredThoughts 清理过期超宽限期的念头', () => {
  const now = Date.now();
  const day = 86400000;
  const s = createState();
  s.thoughts['private:10001'] = [
    { id: '1', text: '很久前过期', expiresAt: now - 10 * day },
    { id: '2', text: '刚过期', expiresAt: now - 2 * day },
    { id: '3', text: '未过期', expiresAt: now + day },
  ];
  const n = pruneExpiredThoughts(s, 7 * day, now);
  assert.equal(n, 1);
  assert.equal(s.thoughts['private:10001'].length, 2);
});

// 2. 重复 / 冲突 / 上限
check('appendMemory topic 与 lesson 相同文本去重刷新', () => {
  const s = createState();
  const r1 = appendMemory(s, { category: 'topic', chatKey: 'group:123456', content: '周末去爬山' }, 1000);
  const r2 = appendMemory(s, { category: 'topic', chatKey: 'group:123456', content: '周末去爬山', extra: { pendingQuestion: '带水吗' } }, 2000);
  assert.ok(r1.ok && r2.ok && r2.updated);
  assert.equal(s.topics['group:123456'].length, 1);
  assert.equal(s.topics['group:123456'][0].lastMentionAt, 2000);
  assert.equal(s.topics['group:123456'][0].pendingQuestion, '带水吗');

  const l1 = appendMemory(s, { category: 'lesson', chatKey: 'group:123456', content: '群里别刷屏' }, 1000);
  const l2 = appendMemory(s, { category: 'lesson', chatKey: 'group:123456', content: '群里别刷屏', extra: { scope: 'public', dueDate: '2026-12-20' } }, 3000);
  assert.ok(l1.ok && l2.ok && l2.updated);
  assert.equal(s.lessons.length, 1);
  assert.equal(s.lessons[0].scope, 'public');
  assert.equal(s.lessons[0].dueDate, '2026-12-20');
});

check('appendMemory impression 支持 replaces 冲突替换与 aliases 合并', () => {
  const s = createState();
  appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '住在上海', extra: { uid: '123456', name: '小明', aliases: ['阿明'] } }, 1000);
  appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '喜欢喝美式', extra: { uid: '123456' } }, 2000);
  appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '搬到北京了', extra: { uid: '123456', replaces: '住在上海', alias: '明明' } }, 3000);
  const im = s.impressions['qq:123456'];
  assert.ok(!im.traits.includes('住在上海'), '旧冲突标签应被替换');
  assert.ok(im.traits.includes('搬到北京了'), '新标签写入');
  assert.ok(im.traits.includes('喜欢喝美式'), '无关标签保留');
  assert.deepEqual(im.aliases, ['阿明', '明明']);
});

check('replaces 只做点杀：完全一致删 1 条，命中多条拒绝', () => {
  const s = createState();
  const uid = '777777';
  appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '喜欢猫', extra: { uid } });
  appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '喜欢狗', extra: { uid } });
  // 「喜欢」同时命中两条旧标签 → 必须拒绝，不能一次抹掉两条
  const amb = appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '养了只橘猫', extra: { uid, replaces: '喜欢' } });
  assert.ok(Array.isArray(amb.replacesAmbiguous) && amb.replacesAmbiguous.includes('喜欢'), '命中多条应回传 ambiguous');
  let traits = s.impressions[`qq:${uid}`].traits;
  assert.ok(traits.includes('喜欢猫') && traits.includes('喜欢狗'), '命中多条时不得删除任何标签');
  // 完全一致 → 只删这一条，其余不动
  const one = appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '现在喜欢狗了', extra: { uid, replaces: '喜欢猫' } });
  assert.equal(one.replacesRemoved, 1);
  traits = s.impressions[`qq:${uid}`].traits;
  assert.ok(!traits.includes('喜欢猫'), '被替换的旧标签应删除');
  assert.ok(traits.includes('喜欢狗'), '未点名的旧标签必须保留');
});

check('v1→v2 迁移：旧口径达标者授予 coreFlag，未达标者不动', () => {
  const s = normalizeState({
    version: 1,
    impressions: {
      'qq:111111': { uid: '111111', traits: ['老友'], interactionCount: 80 },
      'qq:222222': { uid: '222222', traits: ['新人'], interactionCount: 3 },
    },
  });
  assert.equal(s.version, STATE_VERSION, '迁移后版本应升到当前版本');
  assert.equal(s.impressions['qq:111111'].coreFlag, true, '旧口径达标者应被授予核心身份');
  assert.equal(s.impressions['qq:222222'].coreFlag, undefined, '未达标者不应被打标');
});

check('v1→v2 迁移只授核心池名额内的人，避免重启当天裁掉老友', () => {
  const prev = currentLimits().impressionCap;
  configureLimits({ impressionCap: 10 }); // 核心池上限 = max(5, min(20, 4)) = 5
  try {
    const impressions = {};
    for (let i = 0; i < 8; i += 1) {
      impressions[`qq:90000${i}`] = { uid: `90000${i}`, traits: ['老友'], interactionCount: 100 + i };
    }
    const s = normalizeState({ version: 1, impressions });
    const granted = Object.values(s.impressions).filter((im) => im.coreFlag === true).length;
    assert.equal(granted, 5, '只应授核心池上限（5）位');
    // 互动最高的 5 位胜出，最低的 3 位落选但**不被删除**
    assert.equal(s.impressions['qq:900007'].coreFlag, true);
    assert.equal(s.impressions['qq:900000'].coreFlag, undefined);
    assert.ok(s.impressions['qq:900000'], '落选者的印象必须保留');
    // 落选者被打上旧口径标记，老门槛（>=30）不再把它们判回核心池
    assert.equal(s.impressions['qq:900000'].countEpoch, 1);
    const coreNow = Object.values(s.impressions).filter((im) => im.coreFlag || im.isOwner
      || (im.countEpoch !== 1 && (im.interactionCount || 0) >= 30)).length;
    assert.equal(coreNow, 5, '核心池人数不应超过名额（否则重启当天会静默裁人）');
  } finally {
    configureLimits({ impressionCap: prev });
  }
});

check('impressionStubCap 小上限时不再严重超配', () => {
  const prev = currentLimits().impressionCap;
  try {
    configureLimits({ impressionCap: 10 });
    assert.equal(impressionStubCap(), 4);
    configureLimits({ impressionCap: 50 });
    assert.equal(impressionStubCap(), 20);
  } finally {
    configureLimits({ impressionCap: prev });
  }
});

check('dedupeFacts 同批次内部去重', () => {
  const s = createState();
  const res = dedupeFacts([
    { uid: '111111', fact: '小明周末喜欢去武汉吃热干面', evidence: '1' },
    { uid: '111111', fact: '小明周末喜欢去武汉吃热干面呀', evidence: '2' },
    { uid: '222222', fact: '小红明天要加班写代码', evidence: '3' },
  ], s);
  assert.equal(res.length, 2);
});

// 3. 分类与索引
check('extractKeywords 单次出现的 3~4 字实体词保留完整词组', () => {
  const kw = extractKeywords('去武汉吃热干面', 6);
  assert.ok(kw.includes('热干面'), `应完整保留「热干面」，实际：${kw.join(' ')}`);
});

check('selectGroupCandidates 按群均衡预筛，小群不被大群噪声淹没', () => {
  const rows = [];
  for (let i = 0; i < 20; i++) {
    rows.push({ id: i + 1, key: 'group:111111', t: 1000 + i, text: `大群约定明天 ${10 + i} 点见小鲸鱼`, salience: 3 });
  }
  rows.push({ id: 99, key: 'group:222222', t: 2000, text: '小群约定下周五去吃火锅小鲸鱼', salience: 0 });
  const picked = selectGroupCandidates(rows, { aliases: ['小鲸鱼'], minScore: 3, perGroupLimit: 6, totalLimit: 10 });
  assert.ok(picked.some((c) => c.key === 'group:222222' && c.id === 99), '小群高价值消息应进入候选池');
  assert.equal(picked.filter((c) => c.key === 'group:111111').length <= 6, true, '单个大群不超过 perGroupLimit');
});

check('linkAliases 与 getTopEdges 读写关系边', () => {
  const db = openArchive(path.join(tmp, 'edges'));
  const n = linkAliases(db, '123456', ['老王', '王哥']);
  assert.equal(n, 2);
  bumpEdge(db, 'qq:123456', 'qq:654321', 'co_occur', 1.5);
  const edges = getTopEdges(db, 10);
  assert.equal(edges.length, 3);
  assert.equal(edges[0].kind, 'co_occur');
  db.close();
});

// 4. 检索相关性
check('searchArchive FTS 主路融合 salience 与时间近因重排', () => {
  const db = openArchive(path.join(tmp, 'fts-rank'));
  const now = Date.now();
  const day = 86400000;
  // 老且低 salience
  appendMessage(db, { key: 'group:123456', t: now - 60 * day, self: 0, sender: '甲', text: '上次去吃热干面真不错', salience: 0 });
  // 老但高 salience
  appendMessage(db, { key: 'group:123456', t: now - 40 * day, self: 0, sender: '乙', text: '上次去吃热干面老板送了蛋酒', salience: 8 });
  const hits = searchArchive(db, 'group:123456', '热干面', 2);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].sender, '乙', '高 salience 记忆应在 FTS 命中中排前');
  db.close();
});

// 5. 上下文整合 & 图谱 & 权限 & 防刷屏
check('formatMemorySnapshot 空块盈余重分配 + focusText 相关性优先', () => {
  const s = createState();
  const now = Date.now();
  // 没有念头、没有群近况，但有大量印象与话题
  for (let i = 0; i < 40; i++) {
    for (let k = 0; k < 3; k++) {
      appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: `很长很长的印象标签内容第${k}条用于撑满预算测试${'哈'.repeat(20)}`, extra: { uid: String(10000 + i), name: `群友${i}` } }, now - i * 1000);
    }
  }
  for (let i = 0; i < 15; i++) {
    appendMemory(s, { category: 'topic', chatKey: 'group:10001', content: i === 3 ? '讨论热干面配方' : `日常闲聊话题${i}` }, now - (20 - i) * 1000);
  }
  const snap = formatMemorySnapshot(s, 'group:10001', '热干面怎么做', now);
  assert.ok(snap.includes('讨论热干面配方'), '与 focusText 相关的话题应优先保留');
  assert.ok(snap.length <= 6300, `总长度应受控，实际 ${snap.length}`);
  assert.ok(snap.length > 3500, '盈余预算应重分配给印象与话题，不应浪费');
});

check('buildGraphHTML 支持接入真实 mem_edge 边', () => {
  const s = createState();
  appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '爱聊天', extra: { uid: '111111', name: '甲' } });
  appendMemory(s, { category: 'impression', chatKey: 'group:10001', content: '爱摸鱼', extra: { uid: '222222', name: '乙' } });
  const html = buildGraphHTML(s, { edges: [{ src: 'qq:111111', dst: 'qq:222222', kind: 'co_occur', weight: 2.5 }] });
  assert.ok(html.includes('"memEdges":[{'), 'HTML 应内嵌真实 memEdges');
});

check('whale_memory_remove 跨会话权限校验 + touchImpression 防刷屏', () => {
  const tools = new Map();
  const stages = new Map();
  const dir = path.join(tmp, 'host-imp');
  const bot = {
    id: 'whale-memory',
    contractVersion: 1,
    cfg: { enabled: true, dir },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    core: { dataDir: dir },
    on(stage, fn) { if (!stages.has(stage)) stages.set(stage, []); stages.get(stage).push(fn); },
    onAfterSend() { return () => {}; },
    onDispose(fn) { if (typeof fn === 'function') cleanupFns.push(fn); },
    registerTool(name, def) { tools.set(name, def); },
    registerCommand() {},
    currentTurn: () => ({ chatKey: 'group:10001', isMaster: false }),
    deliver: async () => {},
  };
  plugin.setup(bot);

  // 非主人群聊里不能删别的会话话题
  const rem = tools.get('whale_memory_remove').execute({
    category: 'topic', target: 'group:999999', content: '秘密',
  });
  assert.equal(rem.ok, false);
  assert.ok(rem.error.includes('跨会话删除只允许主人'));

  // 60 秒内连发 5 条消息，防刷屏只算 1 次有效互动增量（占位建好后共 1 次额外计数）
  const tap = stages.get('passive-tap')[0];
  for (let i = 0; i < 6; i++) {
    tap({
      chatKey: 'group:10001', isGroup: true, groupId: '10001',
      time: Date.now() + i * 100, text: `刷屏${i}`,
      sender: { qq: 555666, name: '刷屏怪', isMaster: false },
      _scratch: {},
    });
  }
  const qRes = tools.get('whale_memory_query').execute({ q: '555666' });
  assert.equal(qRes.matched, 1);
  assert.ok(qRes.impressions[0].interactionCount <= 2, `60秒内刷屏应被节流，实际 ${qRes.impressions[0].interactionCount}`);
});

// 先跑 dispose（关 archive.db 句柄、清定时器），再删临时目录。
// Windows 上 SQLite 句柄未关时 rmSync 会 EBUSY，force 也压不住，所以还要兜一层。
for (const fn of cleanupFns.reverse()) { try { fn(); } catch { /* 清理失败不影响结果 */ } }
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
} catch {
  // 实在删不掉（别的实例仍占着库）就留着，临时目录在 os.tmpdir 下，不影响测试结论
}
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
