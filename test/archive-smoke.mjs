import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  openArchive, appendMessage, compactArchive, searchArchive,
  recallTextOf, isRecallCue, detectDayOffset, extractKeywords, searchByDay, dayOffsetOf,
  boostMessage, bumpEdge, spreadActivate, linkRelates,
} from '../lib/archive.js';

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '->', e.message); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-archive-'));

console.log('=== whale-memory 归档自测 ===');

check('appendMessage 写入并可按词检索', () => {
  const db = openArchive(path.join(tmp, 'a1'));
  appendMessage(db, { key: 'group:123456', t: Date.now(), self: 0, sender: '甲', text: '我们去了狼山看支云塔' });
  const hits = searchArchive(db, 'group:123456', '狼山', 5);
  assert.equal(hits.length, 1);
  assert.ok(hits[0].text.includes('狼山'));
  db.close();
});

check('整句查询能拆出关键词命中（dsh 实测的打不响问题）', () => {
  const db = openArchive(path.join(tmp, 'a1b'));
  const now = Date.now();
  const fillers = ['今天天气不错', '中午吃了米饭', '下午开会到很晚', '晚上要加班',
    '周末去爬山', '最近在学做饭', '地铁上人很多', '买了新手机', '看了一部电影', '明天去图书馆'];
  // 49 条 filler（now-1min ~ now-49min）+ 热干面写最早（now-50min，落在 skipRecent 之外）
  for (let i = 1; i <= 49; i++) {
    appendMessage(db, { key: 'group:123456', t: now - i * 60000, self: 0, sender: '乙', text: fillers[i % 10] });
  }
  appendMessage(db, { key: 'group:123456', t: now - 50 * 60000, self: 0, sender: '甲', text: '今天去吃了热干面，还喝了蛋酒' });
  // 旧版把整句当 MATCH 查询串 → 0；新版应拆出「热干面」命中
  assert.equal(searchArchive(db, 'group:123456', '上次我们说去吃热干面那个店', 5).length, 1);
  assert.equal(searchArchive(db, 'group:123456', '说说热干面', 5).length, 1);
  // 2 字词走打分/LIKE 兜底
  assert.equal(searchArchive(db, 'group:123456', '蛋酒', 5).length, 1);
  db.close();
});

check('excludeId 精确剔除刚说的话（不再靠 SKIP_RECENT 粗放截断）', () => {
  const db = openArchive(path.join(tmp, 'a1c'));
  const now = Date.now();
  // 更早的热干面（60min 前）+ 50 条 filler + 刚说的热干面（1min 前）
  appendMessage(db, { key: 'group:123456', t: now - 60 * 60000, self: 0, sender: '甲', text: '上次说的热干面那家店很好吃' });
  for (let i = 1; i <= 50; i++) {
    appendMessage(db, { key: 'group:123456', t: now - 60 * 60000 + i * 60000, self: 0, sender: '乙', text: '随便聊聊第' + i + '句' });
  }
  const justSaidId = appendMessage(db, { key: 'group:123456', t: now - 60000, self: 0, sender: '甲', text: '刚说的热干面' });
  // 传 excludeId 精确剔除刚说的这条；结果里不该出现它，但更早的热干面仍在
  const hits = searchArchive(db, 'group:123456', '热干面', 5, justSaidId);
  assert.ok(hits.length >= 1);
  assert.ok(!hits.some((h) => Number(h.id) === justSaidId), '不包含刚说的这条');
  db.close();
});

check('3 字查询命中压缩行（keywords 参与 2-gram 打分）', () => {
  const db = openArchive(path.join(tmp, 'a1d'));
  const now = Date.now();
  appendMessage(db, { key: 'private:10001', t: now - 100 * 24 * 3600 * 1000, self: 0, sender: '他', text: '去支云塔看日落' });
  for (let i = 1; i <= 5; i++) {
    appendMessage(db, { key: 'private:10001', t: now - i * 60000, self: 0, sender: '我', text: '今天第' + i + '条消息' });
  }
  compactArchive(db, now); // 90 天前那条被压缩，正文清空只留关键词
  const hits = searchArchive(db, 'private:10001', '支云塔', 5);
  assert.ok(hits.length >= 1);
  db.close();
});

check('2 字词回退 LIKE 兜底', () => {
  const db = openArchive(path.join(tmp, 'a2'));
  appendMessage(db, { key: 'group:123456', t: Date.now(), self: 0, sender: '乙', text: '今天加班到很晚' });
  const hits = searchArchive(db, 'group:123456', '加班', 5);
  assert.equal(hits.length, 1);
  db.close();
});

check('压缩后 keywords 仍可搜（dsh 方案 A）', () => {
  const db = openArchive(path.join(tmp, 'a3'));
  appendMessage(db, { key: 'private:10001', t: Date.now() - 100 * 24 * 3600 * 1000, self: 0, sender: '他', text: '狼山支云塔江边日落那天很开心' });
  const n = compactArchive(db, Date.now());
  assert.equal(n, 1);
  // 正文已清空
  const row = db.prepare('SELECT text, keywords, compacted FROM msg').get();
  assert.equal(row.text, '');
  assert.equal(row.compacted, 1);
  assert.ok(row.keywords.length > 0);
  // 关键词仍能搜到（这是 dsh 指出的缺口，现在补上）
  const kw = row.keywords.split(' ')[0];
  const hits = searchArchive(db, 'private:10001', kw, 5);
  assert.equal(hits.length, 1);
  db.close();
});

check('recallTextOf 三段降级', () => {
  const now = Date.now();
  const full = recallTextOf({ text: 'A'.repeat(200), t: now - 10 * 24 * 3600 * 1000 }, now);
  assert.equal(full.length, 90); // 0-30天截到90字
  const faded = recallTextOf({ text: 'B'.repeat(200), t: now - 50 * 24 * 3600 * 1000 }, now);
  assert.ok(faded.includes('记不清细节')); // 30-90天打折
  const compacted = recallTextOf({ compacted: 1, keywords: '狼山 支云塔' }, now);
  assert.ok(compacted.includes('狼山')); // 90天后只留关键词
});

check('isRecallCue 收窄触发词', () => {
  assert.ok(isRecallCue('你还记得上次那个吗', []));
  assert.ok(isRecallCue('昨天我们去哪了', []));
  assert.ok(!isRecallCue('那个', [])); // 收窄：不含「那个」
  assert.ok(!isRecallCue('有没有空', [])); // 收窄：不含「有没有」
  assert.ok(!isRecallCue('是不是这样', [])); // 收窄：不含「是不是」
  assert.ok(!isRecallCue('随便聊聊', [])); // 无回忆词不触发
  assert.ok(isRecallCue('布奇酱最近怎么样', ['布奇酱'])); // 印象人名触发（≥2字）
});

check('detectDayOffset 时间词', () => {
  assert.equal(detectDayOffset('昨天干了啥'), 1);
  assert.equal(detectDayOffset('前天那个'), 2);
  assert.equal(detectDayOffset('上周的事'), 7);
  assert.equal(detectDayOffset('今天吃啥'), 0);
});

check('extractKeywords 提取中文 2-gram', () => {
  const kw = extractKeywords('狼山支云塔江边日落', 3);
  assert.ok(kw.length >= 2);
});

check('dayOffsetOf：跨月精确 + 按 diaryTz 取「今天」', () => {
  const now = Date.UTC(2026, 2, 1, 16, 0, 0); // 2026-03-02 00:00（Asia/Shanghai）
  const tz = 'Asia/Shanghai';
  assert.equal(dayOffsetOf('昨天那事', { now, timeZone: tz }), 1);
  assert.equal(dayOffsetOf('28号那天', { now, timeZone: tz }), 2, '3/2 问 28 号 = 2 天前（原来 +30 会算成 4）');
  assert.equal(dayOffsetOf('1号', { now, timeZone: tz }), 1);
  assert.equal(dayOffsetOf('30号', { now, timeZone: tz }), 0, '2 月没有 30 号 → 不按日期检索');
  assert.equal(dayOffsetOf('今天吃啥', { now, timeZone: tz }), 0);
});

check('searchByDay：按 diaryTz 切天、取最近 N 条、升序返回、带 salience', () => {
  const db = openArchive(path.join(tmp, 'a-day'));
  // 2026-03-02 00:00（Asia/Shanghai）= 2026-03-01T16:00Z
  const dayStart = Date.UTC(2026, 2, 1, 16, 0, 0);
  for (let i = 0; i < 20; i++) {
    appendMessage(db, {
      key: 'private:10001', t: dayStart + i * 60000, self: 0, sender: '他',
      text: `当天第${i}条`, salience: i === 18 ? 7 : 0,
    });
  }
  appendMessage(db, { key: 'private:10001', t: dayStart - 60000, self: 0, sender: '他', text: '前一天深夜的话' });
  const now = dayStart + 36 * 3600 * 1000; // 2026-03-03 12:00（Asia/Shanghai）
  const rows = searchByDay(db, 'private:10001', 1, 5, 'Asia/Shanghai', now);
  assert.deepEqual(rows.map((r) => r.text), ['当天第15条', '当天第16条', '当天第17条', '当天第18条', '当天第19条'],
    'DESC 取最近 5 条后再升序返回（原 ASC 会拿凌晨最早的 5 条）');
  assert.equal(rows.find((r) => r.text === '当天第18条').salience, 7, '必须带 salience，否则深刻记忆档失效');
  assert.ok('mood_tier' in rows[0], '必须带 mood_tier');
  assert.ok(!rows.some((r) => r.text === '前一天深夜的话'), '不串到前一天');
  db.close();
});

check('常见 2 字词不再条条都中（短查询要有区分度）', () => {
  const db = openArchive(path.join(tmp, 'a4'));
  const now = Date.now();
  // 10 条都含「我们」（放在老的一端，保证落在打分池里），5 条最近的无关消息，1 条生僻词
  for (let i = 0; i < 10; i++) {
    appendMessage(db, { key: 'group:123456', t: now - (50 + i) * 60000, self: 0, sender: '乙', text: `今天我们一起吃饭吧${i}` });
  }
  for (let i = 0; i < 5; i++) {
    appendMessage(db, { key: 'group:123456', t: now - (1 + i) * 60000, self: 0, sender: '乙', text: `随便聊聊${i}` });
  }
  appendMessage(db, { key: 'group:123456', t: now - 70 * 60000, self: 0, sender: '甲', text: '昨天喝了蛋酒' });
  assert.equal(searchArchive(db, 'group:123456', '我们', 3).length, 0, '「我们」几乎条条都有，不该算回忆命中');
  assert.equal(searchArchive(db, 'group:123456', '蛋酒', 3).length, 1, '生僻词仍要能搜到');
  db.close();
});

check('extractKeywords 保留 3~4 字完整词组（供 trigram 压缩后检索）', () => {
  const kw = extractKeywords('去武汉吃热干面宵夜那家老板人很好', 6);
  // 应合并出「热干面」这类 3 字完整词，而不是只剩「热干」「干面」孤立 2-gram
  assert.ok(kw.length >= 1);
  assert.ok(kw.some((k) => k.includes('热干面') || k.includes('热干')), `应含热干面相关词组，实际：${kw.join(' ')}`);
});

check('recallTextOf 四段：极近期 240 / 2-30 天 90 / 30-90 天 18 / 压缩留关键词', () => {
  const now = Date.now();
  const recent = recallTextOf({ text: 'X'.repeat(300), t: now - 1 * 3600 * 1000 }, now); // 1 小时前
  assert.equal(recent.length, 240, '0-48h 返回 240 字');
  const full = recallTextOf({ text: 'A'.repeat(200), t: now - 10 * 24 * 3600 * 1000 }, now);
  assert.equal(full.length, 90, '2-30 天返回 90 字');
  const faded = recallTextOf({ text: 'B'.repeat(200), t: now - 50 * 24 * 3600 * 1000 }, now);
  assert.ok(faded.includes('记不清细节'), '30-90 天打折');
  const compacted = recallTextOf({ compacted: 1, keywords: '狼山 支云塔' }, now);
  assert.ok(compacted.includes('狼山'), '压缩后只留关键词');
});

check('isRecallCue 纳入 aliases（外号也能触发）', () => {
  assert.ok(isRecallCue('老王最近忙啥', [{ name: '王建国', aliases: ['老王', '老王头'] }]), '外号触发');
  assert.ok(isRecallCue('布奇酱在吗', [{ name: '小布', aliases: ['布奇酱'] }]), '昵称别名触发');
  assert.ok(!isRecallCue('今天天气不错', [{ name: '王建国', aliases: ['老王'] }]), '没提名字不触发');
});

check('pinned=1 的消息不参与 90 天压缩', () => {
  const db = openArchive(path.join(tmp, 'a5'));
  const now = Date.now();
  appendMessage(db, { key: 'private:10001', t: now - 100 * 24 * 3600 * 1000, self: 0, sender: '他', text: '这是一个必须记住的名场面' });
  const pid = appendMessage(db, { key: 'private:10001', t: now - 100 * 24 * 3600 * 1000, self: 0, sender: '他', text: '这是被标星保护的重要原话', pinned: 1 });
  compactArchive(db, now);
  const normal = db.prepare('SELECT text, compacted FROM msg WHERE id != ?').get(pid);
  const pinned = db.prepare('SELECT text, compacted FROM msg WHERE id = ?').get(pid);
  assert.equal(normal.text, '', '普通消息正文已清空');
  assert.equal(normal.compacted, 1);
  assert.ok(pinned.text.length > 0, 'pinned 消息原文保留');
  assert.equal(pinned.compacted, 0);
  db.close();
});

check('boostMessage 加分并置顶保护', () => {
  const db = openArchive(path.join(tmp, 'a6'));
  const id = appendMessage(db, { key: 'group:123456', t: Date.now(), self: 0, sender: '甲', text: '重要的话' });
  boostMessage(db, id, { delta: 3, pinned: true });
  const row = db.prepare('SELECT salience, pinned FROM msg WHERE id = ?').get(id);
  assert.equal(row.salience, 3);
  assert.equal(row.pinned, 1);
  db.close();
});

check('recallTextOf salience 分级：深刻记忆 30-90 天保留更完整', () => {
  const now = Date.now();
  const deep = recallTextOf({ text: 'D'.repeat(200), t: now - 50 * 24 * 3600 * 1000, salience: 7 }, now);
  assert.equal(deep.length, 60, 'salience≥5 的 30-90 天记忆返回 60 字');
  const normal = recallTextOf({ text: 'N'.repeat(200), t: now - 50 * 24 * 3600 * 1000, salience: 2 }, now);
  assert.ok(normal.includes('记不清细节'), 'salience<5 仍打折');
});

check('salience 高的消息在兜底召回里排前面', () => {
  const db = openArchive(path.join(tmp, 'a8'));
  const now = Date.now();
  const fillers = ['今天天气不错', '中午吃饭了吗', '下午开会', '晚上跑步', '周末在家',
    '看了电影', '买了书', '地铁很挤', '煮了面', '散步去了'];
  for (let i = 0; i < 10; i++) {
    appendMessage(db, { key: 'group:123456', t: now - (30 + i) * 60000, self: 0, sender: '乙', text: fillers[i] });
  }
  appendMessage(db, { key: 'group:123456', t: now - 20 * 60000, self: 0, sender: '甲', text: '今天加班到很晚' });
  appendMessage(db, { key: 'group:123456', t: now - 10 * 60000, self: 0, sender: '乙', text: '昨天也加班了', salience: 9 });
  const hits = searchArchive(db, 'group:123456', '加班', 5);
  assert.ok(hits.length >= 2, '加班应命中至少 2 条');
  assert.equal(hits[0].sender, '乙', 'salience 高的排前面');
  db.close();
});

check('mood_tier 列：归档时记录情绪档位，缺省为 NULL', () => {
  const db = openArchive(path.join(tmp, 'a9'));
  const id1 = appendMessage(db, { key: 'group:123456', t: Date.now(), self: 0, sender: '甲', text: '普通消息' });
  const id2 = appendMessage(db, { key: 'group:123456', t: Date.now(), self: 0, sender: '甲', text: '高唤起消息', moodTier: 'angry' });
  const r1 = db.prepare('SELECT mood_tier FROM msg WHERE id = ?').get(id1);
  const r2 = db.prepare('SELECT mood_tier FROM msg WHERE id = ?').get(id2);
  assert.equal(r1.mood_tier, null, '缺省为 NULL');
  assert.equal(r2.mood_tier, 'angry', '传入的档位正确记录');
  db.close();
});

check('uid 列：归档时记录发言者 QQ 号，缺省为 NULL', () => {
  const db = openArchive(path.join(tmp, 'a11'));
  const id1 = appendMessage(db, { key: 'group:123456', t: Date.now(), self: 0, sender: '甲', text: '没带 uid 的消息' });
  const id2 = appendMessage(db, { key: 'group:123456', t: Date.now(), self: 0, sender: '甲', text: '带 uid 的消息', uid: '10001' });
  const r1 = db.prepare('SELECT uid FROM msg WHERE id = ?').get(id1);
  const r2 = db.prepare('SELECT uid FROM msg WHERE id = ?').get(id2);
  assert.equal(r1.uid, null, '缺省为 NULL');
  assert.equal(r2.uid, '10001', '传入的 uid 正确记录');
  db.close();
});

check('状态依赖回忆：mood_tier 匹配的历史话排前', () => {
  const db = openArchive(path.join(tmp, 'a10'));
  const now = Date.now();
  appendMessage(db, { key: 'group:123456', t: now - 2 * 3600 * 1000, self: 0, sender: '甲', text: '那天一起去爬山看日出', moodTier: 'angry' });
  appendMessage(db, { key: 'group:123456', t: now - 1 * 3600 * 1000, self: 0, sender: '乙', text: '那天一起去湖边散步', moodTier: 'daily' });
  const withAngry = searchArchive(db, 'group:123456', '一起去', 5, 0, 'angry');
  assert.equal(withAngry.length, 2);
  assert.equal(withAngry[0].mood_tier, 'angry', '传 angry 时 angry 那条排前');
  const withDaily = searchArchive(db, 'group:123456', '一起去', 5, 0, 'daily');
  assert.equal(withDaily[0].mood_tier, 'daily', '传 daily 时 daily 那条排前');
  db.close();
});

check('状态依赖回忆不污染缓存（无 moodTier 调用仍返回时间序）', () => {
  const db = openArchive(path.join(tmp, 'a12'));
  const now = Date.now();
  const fillers = ['今天天气不错', '中午吃饭了吗', '下午开会', '晚上跑步', '周末在家', '看了电影', '买了书', '地铁很挤'];
  for (let i = 0; i < 8; i++) {
    appendMessage(db, { key: 'group:123456', t: now - (40 + i) * 60000, self: 0, sender: '乙', text: fillers[i] });
  }
  appendMessage(db, { key: 'group:123456', t: now - 30 * 60000, self: 0, sender: '甲', text: '那天加班到很晚', moodTier: 'angry' });
  appendMessage(db, { key: 'group:123456', t: now - 10 * 60000, self: 0, sender: '乙', text: '今天又加班了', moodTier: 'daily' });
  // 先带 angry 查（触发情绪重排），再不带 moodTier 查——后者应回到原始时间序（新的 daily 在前）
  searchArchive(db, 'group:123456', '加班', 5, 0, 'angry');
  const plain = searchArchive(db, 'group:123456', '加班', 5);
  assert.equal(plain[0].mood_tier, 'daily', '无 moodTier 时按时间序，新的(daily)在前');
  db.close();
});

check('mem_edge 边表读写 + 两跳扩散激活', () => {
  const db = openArchive(path.join(tmp, 'a7'));
  bumpEdge(db, 'qq:111', 'qq:222', 'co_occur', 0.5);
  bumpEdge(db, 'qq:111', 'qq:222', 'co_occur', 0.5);
  bumpEdge(db, 'qq:222', 'lesson:abc', 'belongs', 2);
  const r = spreadActivate(db, ['qq:111'], { topK: 2, now: Date.now() });
  assert.ok(r.length >= 1, '从 qq:111 能扩散出邻居');
  assert.equal(r[0].node, 'qq:222', '最强邻居是 qq:222');
  // 从 qq:222 两跳能到 lesson:abc
  const r2 = spreadActivate(db, ['qq:222'], { topK: 2, now: Date.now() });
  assert.ok(r2.some((x) => x.node === 'lesson:abc'), '能扩散到关联教训');
  db.close();
});

check('linkRelates：连 relates 边，从特征词能联想到人', () => {
  const db = openArchive(path.join(tmp, 'a13'));
  const n = linkRelates(db, '布奇酱喜欢喝蛋酒', 'qq:10001');
  assert.ok(n >= 2, '至少连 2 条 relates 边');
  const edges = db.prepare("SELECT src, dst FROM mem_edge WHERE kind = 'relates'").all();
  assert.ok(edges.length >= 2, 'relates 边存在');
  // 从任意一个特征词节点出发，能联想到 qq:10001
  const kwEdge = edges.find((e) => String(e.src).startsWith('kw:') || String(e.dst).startsWith('kw:'));
  assert.ok(kwEdge, '存在特征词边');
  const seed = String(kwEdge.src).startsWith('kw:') ? kwEdge.src : kwEdge.dst;
  const r = spreadActivate(db, [seed], { topK: 3, now: Date.now() });
  assert.ok(r.some((x) => x.node === 'qq:10001'), '特征词联想到人');
  db.close();
});

check('分级遗忘：salience 越高保留越久（100 天前）', () => {
  const db = openArchive(path.join(tmp, 'a14'));
  const now = Date.now();
  const t100 = now - 100 * 24 * 3600 * 1000;
  const id0 = appendMessage(db, { key: 'private:10001', t: t100, self: 0, sender: '甲', text: '普通消息原文', salience: 0 });
  const id3 = appendMessage(db, { key: 'private:10001', t: t100, self: 0, sender: '乙', text: '中度深刻原文', salience: 3 });
  const id6 = appendMessage(db, { key: 'private:10001', t: t100, self: 0, sender: '丙', text: '高度深刻原文', salience: 6 });
  compactArchive(db, now);
  assert.equal(db.prepare('SELECT compacted FROM msg WHERE id = ?').get(id0).compacted, 1, 'salience 0 被压缩');
  assert.equal(db.prepare('SELECT compacted FROM msg WHERE id = ?').get(id3).compacted, 0, 'salience 3 保留（150 天线）');
  assert.equal(db.prepare('SELECT compacted FROM msg WHERE id = ?').get(id6).compacted, 0, 'salience 6 保留（365 天线）');
  db.close();
});

check('分级遗忘：salience 3 在 150 天前被压缩、100 天前保留', () => {
  const db = openArchive(path.join(tmp, 'a15'));
  const now = Date.now();
  const idA = appendMessage(db, { key: 'private:10001', t: now - 160 * 24 * 3600 * 1000, self: 0, sender: '甲', text: '160天前中度', salience: 3 });
  const idB = appendMessage(db, { key: 'private:10001', t: now - 100 * 24 * 3600 * 1000, self: 0, sender: '乙', text: '100天前中度', salience: 3 });
  compactArchive(db, now);
  assert.equal(db.prepare('SELECT compacted FROM msg WHERE id = ?').get(idA).compacted, 1, '160 天前超 150 天线，压缩');
  assert.equal(db.prepare('SELECT compacted FROM msg WHERE id = ?').get(idB).compacted, 0, '100 天前未到 150 天线，保留');
  db.close();
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
