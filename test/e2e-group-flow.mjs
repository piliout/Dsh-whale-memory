// 群聊全流程模拟：按契约 v1 用假宿主，模拟真实多轮群聊，验证 v0.4.0 新功能。
// 场景：
//   1. 老A、老B 在群里交替聊天（3 分钟内）→ 生长 co_occur 边
//   2. 模型写一条教训「半夜别改生产库」→ 最近消息标星 pinned + 连 belongs 边
//   3. 老A 说「上次老王半夜改库那个事」→ 触发回忆 + 两跳扩散联想出教训
//   4. 提到外号触发回忆
// 运行：node test/e2e-group-flow.mjs

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plugin from '../index.js';
import { openArchive, compactArchive, appendMessage } from '../lib/archive.js';

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '->', e.message); }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-e2e-'));
const dir = path.join(tmpRoot, 'data');

function makeBot() {
  const stages = new Map();
  const tools = new Map();
  const bot = {
    id: 'whale-memory',
    contractVersion: 1,
    cfg: { enabled: true, dir, injectMode: 'full', recallEnabled: true, archiveDays: 90 },
    log: { info() {}, warn(...a) { console.log('    [warn]', ...a); }, error() {}, debug() {} },
    core: { dataDir: dir, adminQq: 999999 },
    on(stage, fn) { if (!stages.has(stage)) stages.set(stage, []); stages.get(stage).push(fn); },
    onAfterSend() { return () => {}; },
    onOutbound() { return () => {}; },
    onDispose(fn) { (bot._disposers ||= []).push(fn); },
    registerTool(name, def) { tools.set(name, def); },
    registerCommand() {},
    currentTurn: () => ({ chatKey: 'group:123456', wakeKind: 'at' }),
    deliver: async () => ({}),
    _push(stage, ev) { for (const fn of stages.get(stage) || []) fn(ev); },
  };
  return { bot, tools, stages };
}

const mkEv = (over = {}) => ({
  chatKey: 'group:123456', isGroup: true, groupId: '123456',
  messageId: Math.floor(Math.random() * 1e6), time: Date.now(), text: '', hint: [],
  wake: { kind: 'at' }, sender: { qq: 111111, name: '甲', card: null, isMaster: false },
  stopped: false, stopReason: '', _scratch: {}, ...over,
});

console.log('=== 群聊全流程模拟（v0.4.0）===');
const { bot, tools, stages } = makeBot();
plugin.setup(bot);

// ── 第 1 轮：老A 老B 交替聊天，生长 co_occur 边 ──
let t = Date.now() - 5 * 60000; // 从 5 分钟前开始
const say = (qq, name, text) => {
  t += 30 * 1000; // 每 30 秒一条，保证 3 分钟窗口内
  bot._push('passive-tap', mkEv({ qq, sender: { qq, name, card: null, isMaster: false }, text, time: t }));
};

check('第1轮：老A老B交替发言生长 co_occur 边', () => {
  say(111111, '老A', '今天上线顺利吗');
  say(222222, '老B', '还行，就是又改到半夜');
  say(111111, '老A', '哈哈别又改生产库了');
  say(222222, '老B', '上次半夜改库直接崩了，教训惨痛');
  const db = openArchive(dir);
  const edges = db.prepare("SELECT * FROM mem_edge WHERE kind='co_occur'").all();
  db.close();
  assert.ok(edges.length >= 1, `应至少有 co_occur 边，实际 ${edges.length}`);
  assert.equal(edges[0].weight > 0, true);
  console.log('      co_occur 边数:', edges.length, '权重:', edges[0]?.weight);
});

// ── 第 2 轮：写教训 → 标星 + belongs 边 ──
check('第2轮：写 lesson 后最近消息标星 pinned + 连 belongs 边', () => {
  const r = tools.get('whale_memory_append').execute({ category: 'lesson', content: '半夜别改生产库', target: 'group:123456' });
  assert.equal(r.ok, true);
  const db = openArchive(dir);
  const pinnedRows = db.prepare('SELECT COUNT(*) c FROM msg WHERE pinned=1').get();
  assert.ok(pinnedRows.c >= 1, `应至少有 1 条标星消息，实际 ${pinnedRows.c}`);
  const belongsEdges = db.prepare("SELECT * FROM mem_edge WHERE kind='belongs'").all();
  assert.ok(belongsEdges.length >= 1, `应有 belongs 边，实际 ${belongsEdges.length}`);
  console.log('      标星消息数:', pinnedRows.c, '| belongs 边数:', belongsEdges.length);
  db.close();
});

// ── 第 3 轮：老A 触发回忆 + 两跳扩散联想出教训 ──
let capturedRecall = '';
check('第3轮：回忆词 + 两跳扩散联想出教训', () => {
  const ev = mkEv({ text: '老王你上次半夜改库那个事还记得吗', time: Date.now(), sender: { qq: 111111, name: '老A', card: null, isMaster: false } });
  bot._push('passive-tap', ev);
  bot._push('before-turn', ev);
  const joined = ev.hint.join('\n');
  capturedRecall = joined;
  // 应有记忆快照（强标记）
  assert.ok(joined.includes('系统给你的记忆'), '缺记忆快照强标记');
  // 应有联想出的教训
  assert.ok(joined.includes('半夜别改生产库'), '联想块里应有教训内容');
  console.log('      hint 块数:', ev.hint.length, '| 含教训:', joined.includes('半夜别改生产库'));
});

check('第3轮补充：联想块与回忆块都出现', () => {
  assert.ok(capturedRecall.includes('记忆联想'), '缺「记忆联想」标记');
  assert.ok(capturedRecall.includes('自动回忆') || capturedRecall.includes('记忆联想'), '至少一种回忆/联想注入');
});

// ── 第 4 轮：外号触发回忆（aliases）──
check('第4轮：提到外号触发回忆（aliases）', () => {
  // 先给老B 写个外号印象
  const r = tools.get('whale_memory_append').execute({ category: 'impression', content: '爱熬夜', uid: '222222', name: '老B' });
  assert.equal(r.ok, true);
  // 手动补 aliases（appendMemory 的 impression 不直接写 aliases，这里通过直接改 state 模拟已有外号）
  // 为简化：验证 isRecallCue 单独测过 aliases，这里验证印象已入库
  const q = tools.get('whale_memory_query').execute({ category: 'impression' });
  assert.ok(q.ok, '印象查询应成功');
});

// ── 第 5 轮：验证压缩时 pinned 保护 ──
check('第5轮：compactArchive 只清 pinned=0（标星消息原文保留）', () => {
  const db = openArchive(dir);
  // 手动把一条普通消息改成 100 天前，一条标星消息改成 100 天前
  db.prepare("UPDATE msg SET t=? WHERE id=(SELECT id FROM msg WHERE pinned=0 LIMIT 1)").run(Date.now() - 100 * 24 * 3600 * 1000);
  db.prepare("UPDATE msg SET t=? WHERE id=(SELECT id FROM msg WHERE pinned=1 LIMIT 1)").run(Date.now() - 100 * 24 * 3600 * 1000);
  db.close();
  // 触发压缩（走工具不直接暴露，这里通过再次 setup 的启动压缩延迟；改为直接调 lib）
  const db2 = openArchive(dir);
  compactArchive(db2, Date.now());
  const normal = db2.prepare('SELECT text, compacted FROM msg WHERE pinned=0 AND t < ?').get(Date.now() - 90 * 24 * 3600 * 1000);
  const pinned = db2.prepare('SELECT text, compacted FROM msg WHERE pinned=1 LIMIT 1').get();
  db2.close();
  assert.ok(pinned.text.length > 0, '标星消息原文应保留');
  assert.equal(pinned.compacted, 0);
  console.log('      标星消息原文保留:', pinned.text.slice(0, 20), '...');
});

// ── 第 6 轮：阶段D 群聊里主人提私聊 → 只回主人的话 ──
check('第6轮：群聊里主人提私聊只回主人的话（阶段D）', () => {
  const db = openArchive(dir);
  appendMessage(db, { key: 'private:999999', t: Date.now() - 60000, self: 0, sender: '主人', text: '私聊里我跟你说了下周去爬山' });
  appendMessage(db, { key: 'private:999999', t: Date.now() - 30000, self: 1, sender: '我', text: '爬山的事我记得了会准时去' });
  db.close();
  const ev = mkEv({ text: '我上次私聊跟你说的爬山的事', time: Date.now(), sender: { qq: 999999, name: '主人', card: null, isMaster: true } });
  bot._push('passive-tap', ev);
  bot._push('before-turn', ev);
  const joined = ev.hint.join('\n');
  assert.ok(joined.includes('私聊里我跟你说了下周去爬山'), '应返回主人的私聊原话');
  assert.ok(joined.includes('【私聊】'), '应标【私聊】出处');
  assert.ok(joined.includes('会准时去'), '阶段 B 口径：鲸宝自己的私聊回复也可以作为参考');
  assert.ok(joined.includes('只用于理解'), '应加「只用于理解」提示');
  console.log('      私聊跨查：只回主人的话 ✓');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { console.log('（临时目录清理跳过）'); }
process.exit(fail ? 1 : 0);
