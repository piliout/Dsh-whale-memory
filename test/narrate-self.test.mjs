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

check('阶段B：私聊版含主人/约定/日记主题，群聊版脱敏', () => {
  const s = createState();
  s.impressions['qq:10001'] = { uid: '10001', name: '主人', traits: ['x'], interactionCount: 1, isOwner: true };
  s.impressions['qq:20002'] = { uid: '20002', name: '老友甲', traits: ['x'], interactionCount: 50 };
  s.lessons.push({ id: '1', text: '下周五去爬山', at: Date.now(), key: 'private:10001', dueDate: '2026-12-11' });
  saveDiary(s, { date: '2026-11-01', text: '---\ndate: 2026-11-01\n---\n今天和主人聊了鲸鱼' });
  const now = Date.parse('2026-12-03T12:00:00Z');
  // 私聊版：含主人、约定、日记主题（已剥 frontmatter）
  const priv = narrateSelf(s, now, true);
  assert.ok(priv.includes('我的主人是 主人'), priv);
  assert.ok(priv.includes('答应过'), priv);
  assert.ok(priv.includes('今天和主人聊了鲸鱼'), '私聊版含日记主题且剥了 frontmatter');
  // 群聊版：脱敏，不含主人名/约定正文/日记句，只含老友数量
  const grp = narrateSelf(s, now, false);
  assert.ok(!grp.includes('我的主人是'), grp);
  assert.ok(!grp.includes('答应过'), grp);
  assert.ok(!grp.includes('今天和主人'), grp);
  assert.ok(grp.includes('有 1 位老友'), grp);
});

console.log(`结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
