// lib/diary.js —— 自动日记的纯逻辑层（无 I/O、无宿主依赖，可单测）。
//
// 为什么单独一层：线上 11-18 版把时区、取样、补写记账全写在 index.js 的闭包里，
// 结果留下三个只在真实部署里才暴露的问题：
//   ① 日界写死 +08:00 —— 改 diaryTz 只改了“现在几点”，没改“一天从哪切”；
//   ② 补写失败也只写 {ok:0, fail:19}，下次启动认定“跑过了”，永远不会重试；
//   ③ 60 秒定时器 + 最长 6 分钟的模型调用，同一天可能并发写 2~6 篇（重复烧 token）。
// 前两个在纯函数层就能钉死；第三个由 index.js 的 in-flight 表兜住。
//
// 这里只做三件事：时区日界、当天转录取样、补写计划与记账。

export const DIARY_KEYWORDS = [
  '约定', '答应', '说好', '以后', '别再', '不要', '记住', '记着', '喜欢', '讨厌',
  '生气', '难受', '委屈', '开心', '生日', '周末', '明天', '下次', '一起', '回来',
  '晚安', '想你', '陪我', '道歉', '对不起', '纠正', '改', '规则', '日记', '记忆',
  '名字', '答应我', '别忘了',
];

export const DIARY_MOODS = ['生气', '难受', '委屈', '开心', '闷', '累', '怕', '心疼', '高兴', '烦'];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 严格校验 YYYY-MM-DD（`2026-02-30` 这种会被 Date 滚成 3-02，必须拒掉） */
export function isDate(value) {
  const s = String(value ?? '').trim();
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 日期字符串 + N 天（纯 UTC 日历运算，不受进程本地时区影响） */
export function addDays(date, n = 1) {
  if (!isDate(date)) return '';
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d) + Number(n) * 86400000);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/**
 * 某时刻在目标时区的 UTC 偏移（毫秒，东八区 = +28800000）。
 * 用 formatToParts 反推，不依赖宿主进程的 TZ。
 */
export function tzOffsetMs(timeZone, at) {
  const tz = String(timeZone || 'Asia/Shanghai');
  const ts = Number(at);
  if (!Number.isFinite(ts)) return 0;
  const whole = ts - (ts % 1000);
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = {};
  for (const part of dtf.formatToParts(new Date(whole))) p[part.type] = part.value;
  const hour = Number(p.hour) % 24; // en-US 的午夜可能给 24
  const asUTC = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), hour, Number(p.minute), Number(p.second));
  return asUTC - whole;
}

/** 目标时区里某一天 00:00 的时间戳（两次逼近，DST 切换日也准） */
export function dayStartMs(date, timeZone = 'Asia/Shanghai') {
  if (!isDate(date)) return NaN;
  const midnightUTC = Date.parse(`${date}T00:00:00Z`);
  const first = midnightUTC - tzOffsetMs(timeZone, midnightUTC);
  return midnightUTC - tzOffsetMs(timeZone, first);
}

/** [当天 00:00, 次日 00:00) —— 按目标时区切，不是按 +08:00 */
export function dayRange(date, timeZone = 'Asia/Shanghai') {
  if (!isDate(date)) return [NaN, NaN];
  return [dayStartMs(date, timeZone), dayStartMs(addDays(date, 1), timeZone)];
}

/** 目标时区的 HH:mm */
export function formatHm(ts, timeZone = 'Asia/Shanghai') {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: String(timeZone || 'Asia/Shanghai'), hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(Number(ts) || Date.now()));
}

/** 目标时区的 YYYY-MM-DD */
export function formatDay(ts = Date.now(), timeZone = 'Asia/Shanghai') {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: String(timeZone || 'Asia/Shanghai'), year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ts));
}

const shorten = (s, clip) => (s.length <= clip ? s : `${s.slice(0, clip)}…`);

/**
 * 当天转录取样。
 * 总量 ≤ maxChars：全量；超了：关键词/情绪/问句/长消息打分 + 每小时首尾 + 最后 20 条锚点，
 * 再按分数补足。单条先裁到 clip 字，避免一条长粘贴吃光预算。
 *
 * @returns {{text: string, count: number, picked: number}} count=当天总条数，picked=实际保留条数
 */
export function selectTranscript(msgs, { maxChars = 8000, timeZone = 'Asia/Shanghai', clip = 300 } = {}) {
  const list = (Array.isArray(msgs) ? msgs : [])
    .map((m) => ({
      t: Number(m?.t) || 0,
      self: !!m?.self,
      text: String(m?.text ?? '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((m) => m.text);
  if (!list.length) return { text: '', count: 0, picked: 0 };

  const lineOf = (m) => `${formatHm(m.t, timeZone)} ${m.self ? '我' : '他'}：${shorten(m.text, clip)}`;
  const totalChars = list.reduce((n, m) => n + lineOf(m).length + 1, 0);
  if (totalChars <= maxChars) {
    return { text: list.map(lineOf).join('\n'), count: list.length, picked: list.length };
  }

  const score = list.map((m) => {
    let sc = 0;
    for (const k of DIARY_KEYWORDS) if (m.text.includes(k)) sc += 3;
    for (const k of DIARY_MOODS) if (m.text.includes(k)) sc += 2;
    if (/[？?]/.test(m.text)) sc += 2;
    if (m.text.length >= 40) sc += 1;
    if (!m.self) sc += 1; // 他说的话优先
    return sc;
  });

  const keep = new Set();
  // 每小时首尾：保证时间轴不断档
  const byHour = new Map();
  list.forEach((m, i) => {
    const h = formatHm(m.t, timeZone).slice(0, 2);
    if (!byHour.has(h)) byHour.set(h, []);
    byHour.get(h).push(i);
  });
  for (const idxs of byHour.values()) {
    if (!idxs.length) continue;
    keep.add(idxs[0]);
    keep.add(idxs[idxs.length - 1]);
  }
  // 最后 20 条：结尾最重要
  for (let i = Math.max(0, list.length - 20); i < list.length; i += 1) keep.add(i);

  let used = 0;
  const chosen = new Set();
  const add = (i) => {
    if (chosen.has(i)) return true;
    const len = lineOf(list[i]).length + 1;
    if (used + len > maxChars) return false;
    chosen.add(i);
    used += len;
    return true;
  };
  for (const i of keep) add(i);
  const ranked = list.map((_, i) => i).sort((a, b) => score[b] - score[a] || b - a);
  for (const i of ranked) {
    if (used >= maxChars) break;
    add(i);
  }

  const picked = [...chosen].sort((a, b) => a - b);
  const head = `（当天共 ${list.length} 条，按重要度筛选后保留 ${picked.length} 条）`;
  return { text: [head, ...picked.map((i) => lineOf(list[i]))].join('\n'), count: list.length, picked: picked.length };
}

/** 拼自动日记的提示词（保持线上已验证的措辞，别随手改） */
export function buildDiaryPrompt(date, transcript) {
  return [
    `下面是 ${date} 这一天你和主人的私聊原话（可能经过筛选，时间在每行开头）。`,
    '请用第一人称写这一天的日记。',
    '要求：180~260 字；只输出日记正文，不要标题、不要解释、不要逐条复述；',
    '按时间顺序写具体发生的事、当时的感受和记住的约定，语气就是平时的你。',
    '',
    transcript,
  ].join('\n');
}

/** 从 from 到「昨天」的日期列表（不含今天；最多 maxDays 天）
 *  2026-12-08 修：原来从 from 往后数、数满 cap 就停，等于只补「最早 cap 天」——
 *  from 设得早会把近期日期永远漏掉（且全成功时 done=true 之后永久 skip）。
 *  现在窗口取「最近 cap 天」，from 更晚时才从 from 起算。 */
export function planBackfillDates({ from, today, timeZone = 'Asia/Shanghai', maxDays = 60 } = {}) {
  void timeZone; // 日期是纯日历量，时区只影响“今天是哪天”，由调用方传 today
  if (!isDate(from) || !isDate(today)) return [];
  const cap = Math.max(1, Number(maxDays) || 60);
  const windowStart = addDays(today, -cap);
  let cur = from > windowStart ? from : windowStart;
  const out = [];
  for (let i = 0; i < cap && cur < today; i += 1) {
    out.push(cur);
    cur = addDays(cur, 1);
  }
  return out;
}

/**
 * 根据上次的 marker 决定这次补写怎么跑。
 * - skip      ：同一 from 已完成，直接不跑
 * - retry     ：上次有失败日，只重试这些（永远不 force，避免重复烧模型）
 * - full      ：新范围；已有日记跳过
 * - full-force：新范围且显式要求覆盖
 */
export function nextBackfillAction({ marker, from, today, timeZone = 'Asia/Shanghai', force = false, maxDays = 60 } = {}) {
  const planned = planBackfillDates({ from, today, timeZone, maxDays });
  if (!planned.length) return { mode: 'skip', dates: [], reason: 'no-range' };
  const m = marker && typeof marker === 'object' ? marker : null;
  if (m && String(m.from) === String(from)) {
    const pending = Array.isArray(m.pending)
      ? m.pending.map(String).filter((d) => isDate(d) && d < today)
      : [];
    if (pending.length) return { mode: 'retry', dates: pending, reason: 'pending' };
    if (m.done === true) return { mode: 'skip', dates: [], reason: 'done' };
    // 旧版 marker（只有 ok/fail）：ok>0 且 fail=0 视为完成；全线 fail 的旧账重跑，
    // 但走 full（不 force）——已有日记会跳过，不会重复生成。
    if (Number(m.fail) === 0 && Number(m.ok) > 0) return { mode: 'skip', dates: [], reason: 'legacy-done' };
    // 旧版 marker 只剩 ok/fail（没有 done/pending）：按 full 重跑，但**不 force** ——
    // 已有日记会被跳过，不会把“旧账”当成用户明确要求覆盖。
    return { mode: 'full', dates: planned, reason: 'legacy' };
  }
  return { mode: force ? 'full-force' : 'full', dates: planned, reason: 'new' };
}

/** 补写记账：失败的日期进 pending，done 只在零失败时为 true */
export function makeBackfillMarker({ from, at = Date.now(), ok = 0, skip = 0, fail = 0, pending = [], errors = [] } = {}) {
  const list = Array.isArray(pending) ? pending.map(String).filter(isDate) : [];
  return {
    from: String(from || ''),
    at: Number(at) || Date.now(),
    ok: Number(ok) || 0,
    skip: Number(skip) || 0,
    fail: Number(fail) || 0,
    pending: fail > 0 ? list.slice(0, 60) : [],
    done: fail === 0,
    ...(errors && errors.length ? { errors: errors.slice(0, 8) } : {}),
  };
}
