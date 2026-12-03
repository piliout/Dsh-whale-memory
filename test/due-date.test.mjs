import assert from 'node:assert';
import { createState, appendMemory, formatMemorySnapshot } from '../lib/memory.js';

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '->', e.message); }
}

console.log('=== whale-memory 约定 dueDate 单测（线6）===');

check('lesson 带合法 dueDate → 存储', () => {
  const s = createState();
  const r = appendMemory(s, { category: 'lesson', chatKey: 'group:123', content: '周六要一起打游戏', extra: { dueDate: '2026-12-06' } });
  assert.equal(r.ok, true);
  assert.equal(s.lessons[0].dueDate, '2026-12-06');
});

check('lesson 带非法 dueDate → 忽略不存储', () => {
  const s = createState();
  appendMemory(s, { category: 'lesson', chatKey: 'group:123', content: 'x', extra: { dueDate: '2026-13-99' } });
  assert.equal(s.lessons[0].dueDate, undefined);
});

check('lesson 无 dueDate → 不存储（向后兼容）', () => {
  const s = createState();
  appendMemory(s, { category: 'lesson', chatKey: 'group:123', content: '别熬夜' });
  assert.equal(s.lessons[0].dueDate, undefined);
});

check('快照里带 dueDate 的约定显示日期', () => {
  const s = createState();
  appendMemory(s, { category: 'lesson', chatKey: 'group:123', content: '周六打游戏', extra: { dueDate: '2026-12-06' } });
  const snap = formatMemorySnapshot(s, 'group:123', '', Date.now());
  assert.ok(snap.includes('（约定·2026-12-06）'), '快照应含约定日期');
});

check('快照里无 dueDate 的教训不带约定标记', () => {
  const s = createState();
  appendMemory(s, { category: 'lesson', chatKey: 'group:123', content: '别熬夜' });
  const snap = formatMemorySnapshot(s, 'group:123', '', Date.now());
  assert.ok(!snap.includes('（约定·'), '无 dueDate 不应带约定标记');
});

console.log(`结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
