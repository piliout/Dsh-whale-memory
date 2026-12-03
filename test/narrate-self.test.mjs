import assert from 'node:assert';
import { createState, narrateSelf, saveDiary } from '../lib/memory.js';

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '->', e.message); }
}

console.log('=== whale-memory 自我叙事单测（线5）===');

check('空 state → 空字符串', () => {
  assert.equal(narrateSelf(createState()), '');
});

check('有日记 → 含「从 X 开始记日记」', () => {
  const s = createState();
  saveDiary(s, { date: '2026-11-01', text: '第一天' });
  const out = narrateSelf(s, Date.parse('2026-12-03T12:00:00Z'));
  assert.ok(out.includes('从 2026-11-01 开始记日记（约 32 天）'), out);
});

check('有教训 → 含「条教训」', () => {
  const s = createState();
  s.lessons.push({ id: '1', text: '别熬夜', at: Date.now(), key: '' });
  assert.ok(narrateSelf(s, Date.now()).includes('1 条教训'));
});

check('有印象 → 含「位群友」', () => {
  const s = createState();
  s.impressions['qq:123'] = { uid: '123', name: 'x', traits: ['a'], interactionCount: 1 };
  assert.ok(narrateSelf(s, Date.now()).includes('1 位群友'));
});

check('多维度 → 同时出现', () => {
  const s = createState();
  saveDiary(s, { date: '2026-11-01', text: '第一天' });
  s.lessons.push({ id: '1', text: '别熬夜', at: Date.now(), key: '' });
  const out = narrateSelf(s, Date.parse('2026-12-03T12:00:00Z'));
  assert.ok(out.includes('开始记日记') && out.includes('1 条教训'), out);
});

console.log(`结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
