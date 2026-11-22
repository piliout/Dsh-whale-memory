// test/diary-gen-smoke.mjs —— 自动日记纯逻辑自测（时区日界 / 转录取样 / 补写计划与记账）。
//
// 这三块以前都藏在 index.js 的闭包里，线上踩过的坑没法钉：
//   · diaryTz 改了，切天仍按 +08:00（跨时区部署会把晚上的消息算到第二天）
//   · 补写失败写出 {ok:0,fail:19}，下次启动认定跑过、永不重试
//   · 单条长粘贴能把 8000 字预算一次吃光，当天其余消息全被挤掉

import assert from 'node:assert';
import {
  isDate, addDays, tzOffsetMs, dayStartMs, dayRange, formatHm, formatDay,
  selectTranscript, buildDiaryPrompt, planBackfillDates, nextBackfillAction, makeBackfillMarker,
} from '../lib/diary.js';

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '->', e.message); }
}

console.log('=== whale-memory 自动日记纯逻辑自测 ===');

check('isDate 严格校验（2026-02-30 不被 Date 滚成 3-02）', () => {
  assert.equal(isDate('2026-11-22'), true);
  assert.equal(isDate('2024-02-29'), true);
  assert.equal(isDate('2026-02-29'), false);
  assert.equal(isDate('2026-02-30'), false);
  assert.equal(isDate('2026-13-01'), false);
  assert.equal(isDate('26-11-22'), false);
  assert.equal(isDate(''), false);
});

check('addDays 跨月/跨年/闰日', () => {
  assert.equal(addDays('2026-11-22', 1), '2026-11-23');
  assert.equal(addDays('2026-11-30', 1), '2026-12-01');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addDays('2026-02-28', 1), '2026-03-01');
  assert.equal(addDays('2026-01-01', -1), '2025-12-31');
});

check('tzOffsetMs：东八区 +8h、UTC 0', () => {
  const t = Date.parse('2026-11-22T00:00:00Z');
  assert.equal(tzOffsetMs('Asia/Shanghai', t), 8 * 3600 * 1000);
  assert.equal(tzOffsetMs('UTC', t), 0);
});

check('dayRange 按 diaryTz 切天（上海 = 前一天 16:00Z 起，24h）', () => {
  const [a, b] = dayRange('2026-11-22', 'Asia/Shanghai');
  assert.equal(a, Date.parse('2026-11-21T16:00:00Z'));
  assert.equal(b, Date.parse('2026-11-22T16:00:00Z'));
  assert.equal(b - a, 24 * 3600 * 1000);
});

check('dayRange 尊重夏令时（纽约 3 月 23h / 11 月 25h）', () => {
  const spring = dayRange('2026-03-08', 'America/New_York');
  assert.equal(spring[0], Date.parse('2026-03-08T05:00:00Z'));
  assert.equal(spring[1], Date.parse('2026-03-09T04:00:00Z'));
  assert.equal(spring[1] - spring[0], 23 * 3600 * 1000);
  const fall = dayRange('2026-11-01', 'America/New_York');
  assert.equal(fall[0], Date.parse('2026-11-01T04:00:00Z'));
  assert.equal(fall[1], Date.parse('2026-11-02T05:00:00Z'));
  assert.equal(fall[1] - fall[0], 25 * 3600 * 1000);
});

check('formatDay / formatHm 都按目标时区（UTC 16:30 = 上海次日 00:30）', () => {
  const t = Date.parse('2026-11-21T16:30:00Z');
  assert.equal(formatDay(t, 'Asia/Shanghai'), '2026-11-22');
  assert.equal(formatHm(t, 'Asia/Shanghai'), '00:30');
  assert.equal(formatDay(t, 'UTC'), '2026-11-21');
  assert.equal(formatHm(t, 'UTC'), '16:30');
});

check('selectTranscript：不超预算时全量返回', () => {
  const msgs = [
    { t: Date.parse('2026-11-22T01:00:00Z'), self: 0, text: '早' },
    { t: Date.parse('2026-11-22T02:00:00Z'), self: 1, text: '早呀' },
  ];
  const r = selectTranscript(msgs, { maxChars: 8000, timeZone: 'Asia/Shanghai' });
  assert.equal(r.count, 2);
  assert.equal(r.picked, 2);
  assert.ok(r.text.includes('09:00 他：早'));
  assert.ok(r.text.includes('10:00 我：早呀'));
});

check('selectTranscript：超预算时裁剪，但保留最后一条与时间轴', () => {
  const base = Date.parse('2026-11-22T00:00:00Z');
  const msgs = Array.from({ length: 200 }, (_, i) => ({
    t: base + i * 60 * 1000,
    self: i % 2,
    text: `第${i}条 ` + '闲聊内容'.repeat(20),
  }));
  const r = selectTranscript(msgs, { maxChars: 1500, timeZone: 'Asia/Shanghai' });
  assert.equal(r.count, 200);
  assert.ok(r.picked > 0 && r.picked < 200, `picked=${r.picked}`);
  assert.ok(r.text.length < 1600, `len=${r.text.length}`);
  assert.ok(r.text.includes('第199条'), '最后一条必须在');
  assert.ok(r.text.includes('当天共 200 条'));
});

check('selectTranscript：单条长粘贴先裁到 300 字，不吃光预算', () => {
  const r = selectTranscript([{ t: Date.now(), self: 0, text: '啊'.repeat(2000) }], { maxChars: 8000 });
  assert.ok(r.text.includes('…'));
  assert.ok(r.text.length < 400, `len=${r.text.length}`);
});

check('buildDiaryPrompt 带日期与转写正文', () => {
  const p = buildDiaryPrompt('2026-11-22', '09:00 他：早');
  assert.ok(p.includes('2026-11-22'));
  assert.ok(p.includes('09:00 他：早'));
  assert.ok(p.includes('第一人称'));
});

check('planBackfillDates：from → 昨天，最多 60 天', () => {
  const dates = planBackfillDates({ from: '2026-10-31', today: '2026-11-22', timeZone: 'Asia/Shanghai' });
  assert.equal(dates.length, 22);
  assert.equal(dates[0], '2026-10-31');
  assert.equal(dates[dates.length - 1], '2026-11-21');
  const capped = planBackfillDates({ from: '2020-01-01', today: '2026-11-22', maxDays: 60 });
  assert.equal(capped.length, 60);
  assert.equal(planBackfillDates({ from: '2026-11-22', today: '2026-11-22' }).length, 0);
  assert.deepEqual(planBackfillDates({ from: 'bad', today: '2026-11-22' }), []);
});

check('nextBackfillAction：done 跳过 / pending 只重试那几天', () => {
  const today = '2026-11-22';
  const done = nextBackfillAction({
    marker: { from: '2026-10-31', done: true, ok: 22, fail: 0, pending: [] }, from: '2026-10-31', today,
  });
  assert.equal(done.mode, 'skip');

  const retry = nextBackfillAction({
    marker: { from: '2026-10-31', done: false, ok: 20, fail: 2, pending: ['2026-11-03', '2026-11-07'] },
    from: '2026-10-31', today, force: true,
  });
  assert.equal(retry.mode, 'retry');
  assert.deepEqual(retry.dates, ['2026-11-03', '2026-11-07']);

  const filtered = nextBackfillAction({
    marker: { from: '2026-10-31', pending: ['2026-11-03', '2026-11-22', '垃圾'] }, from: '2026-10-31', today,
  });
  assert.deepEqual(filtered.dates, ['2026-11-03'], '今天/非法值要滤掉');
});

check('nextBackfillAction：旧版 {ok:0,fail:19} 会重跑，且不 force', () => {
  const plan = nextBackfillAction({
    marker: { from: '2026-10-31', at: 1, ok: 0, fail: 19 },
    from: '2026-10-31', today: '2026-11-22', force: true,
  });
  assert.equal(plan.mode, 'full');
  assert.equal(plan.dates.length, 22);
});

check('nextBackfillAction：新 from + force → full-force', () => {
  const plan = nextBackfillAction({ marker: null, from: '2026-11-01', today: '2026-11-22', force: true });
  assert.equal(plan.mode, 'full-force');
  assert.equal(plan.dates.length, 21);
});

check('makeBackfillMarker：零失败才 done，失败进 pending', () => {
  const ok = makeBackfillMarker({ from: '2026-11-01', ok: 5, skip: 1, fail: 0 });
  assert.equal(ok.done, true);
  assert.deepEqual(ok.pending, []);
  const bad = makeBackfillMarker({ from: '2026-11-01', ok: 2, fail: 2, pending: ['2026-11-03', '2026-11-04'], errors: ['x'] });
  assert.equal(bad.done, false);
  assert.deepEqual(bad.pending, ['2026-11-03', '2026-11-04']);
  assert.deepEqual(bad.errors, ['x']);
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
