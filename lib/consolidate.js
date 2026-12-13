// lib/consolidate.js —— 记忆巩固（蒸馏）的纯逻辑层：信息价值打分 + 事件分段。
//
// 与 lib/archive.js 的职责边界：archive 管「存储 + 检索」，consolidate 管「把嘈杂群聊
// 提炼成值得长期记的事实」。两者都无宿主依赖、可单测，避免 archive.js 越写越臃肿。
//
// 三层漏斗第一层（零 token，纯规则）：scoreMessageValue 把全天几百条群聊砍到 5~15 条候选，
// 模型只处理这些候选，而不是把整段对话直接喂给模型「自由学习」。
//
// 关键区分（别混）：
//   · salience（archive.js 的 msg.salience）= 记忆强度，由情绪唤起驱动（杏仁核层，index.js salienceOf）。
//   · scoreMessageValue（本文件）= 值不值得蒸馏，由内容驱动（相关性 + 约定 + 信息密度）。
//   情绪唤起（salience）在打分里只作辅助 +2，不是主筛——群里吵架唤起高，但未必值得长期记。

// 约定词收窄：只保留真「约定/承诺」语义。去掉「记住/记着/别忘了/别忘」——
// 它们在群聊里常是「记账/记仇」（如「记住老五是蛆」），会把负面互怼误当约定捞进来。
const CONTRACT_WORDS = ['约定', '答应', '说好', '承诺', '保证', '答应我', '下次', '以后'];

/** 是不是纯噪声：纯链接 / 纯表情（CQ 码 / [图片] 占位）/ 少于 2 个中文。 */
function isNoise(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (/^https?:\/\/\S+$/.test(t)) return true;
  if (/^\[[^\]]+\]$/.test(t)) return true; // [图片] [表情] [CQ:record,...]
  const cjk = t.match(/[\u4e00-\u9fff]/g);
  return !cjk || cjk.length < 2;
}

/** 信息密度：长消息，或含数字/日期（具体、可查证的信息）。 */
function hasDenseInfo(text) {
  const t = String(text || '');
  if (t.length >= 40) return true;
  if (/\d{2,}/.test(t)) return true;                       // 数字：日期/时间/数量
  if (/[0-9]{1,2}[月号日]|周[一二三四五六日天]/.test(t)) return true; // 「3号」「周四」「12月」
  return false;
}

/**
 * 信息价值打分（三层漏斗第一层，零 token）。
 * @param {object} msg  { text, salience?, mentionedSelf? }
 * @param {object} ctx  { aliases?: string[] }  主人/她的别名（相关性判断用）
 * @returns {number} 0~11；≥4 进候选池（阈值由调用方定，这里只给分）
 */
export function scoreMessageValue(msg, ctx = {}) {
  const text = String(msg?.text || '').trim();
  if (!text || isNoise(text)) return 0;
  // 含链接（广告/资源分享）不是「事实/约定」，直接 0 分——真实群聊里这是最大的噪声源之一
  if (/https?:\/\/|www\./.test(text)) return 0;
  let score = 0;
  // 相关性 +3：提到主人/她的别名，或被 @（whale-memory 里的「跟她有关」）
  const aliases = Array.isArray(ctx?.aliases) ? ctx.aliases : [];
  const mentioned = !!msg?.mentionedSelf || aliases.some((a) => a && String(a).length >= 2 && text.includes(String(a)));
  if (mentioned) score += 3;
  // 约定信号 +3：命中约定/承诺类词（该长期记的事实/承诺）
  if (CONTRACT_WORDS.some((w) => text.includes(w))) score += 3;
  // 信息密度 +2
  if (hasDenseInfo(text)) score += 2;
  // 情绪唤起 +2（辅助，不是主筛；salience≥3 = 高唤起期间说的话）
  if ((Number(msg?.salience) || 0) >= 3) score += 2;
  // 问句不再加分：真实群聊里问句多为闲聊（「588就全收集了？」），不是事实/约定信号
  return score;
}

/**
 * 事件分段：把平铺消息流按「相邻间隔超过 gapMs」切成事件段。
 * 零模型调用，纯规则。用于给候选消息提供「事件内相邻消息」作语境。
 * @param {Array<{t:number}>} msgs 按时间升序的消息
 * @param {object} [opts] { gapMs = 10 * 60 * 1000 }
 * @returns {Array<{startIdx:number, endIdx:number, msgs:Array}>}
 */
export function segmentEvents(msgs, { gapMs = 10 * 60 * 1000 } = {}) {
  const list = Array.isArray(msgs) ? msgs : [];
  if (!list.length) return [];
  const gap = Math.max(1000, Number(gapMs) || 10 * 60 * 1000);
  const events = [];
  let start = 0;
  for (let i = 1; i <= list.length; i += 1) {
    const prev = list[i - 1];
    const cur = list[i];
    const boundary = i >= list.length || (Number(cur?.t || 0) - Number(prev?.t || 0)) > gap;
    if (boundary) {
      events.push({ startIdx: start, endIdx: i - 1, msgs: list.slice(start, i) });
      start = i;
    }
  }
  return events;
}

/**
 * 构造群聊蒸馏 prompt（三层漏斗第二层：限 ≤3 条、强制证据、可空）。
 * 不让模型自由「读对话自我学习」，而是从预筛后的候选里挑出有证据的新事实。
 * @param {Array} candidates [{ id, uid, name, text }]
 */
export function buildDistillPrompt(candidates) {
  // 单行化（2026-12-08）：昵称/正文里的换行能被用来伪造「一整行别人说的话」，
  // 与 index.js 的 flushImpressionDigest 同一口径，两处都必须压掉。
  const oneLine = (s, n) => String(s || '').replace(/[\r\n]+/g, ' ').replace(/[（）]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  const list = (Array.isArray(candidates) ? candidates : []).map((c, i) => {
    const who = oneLine(c.name || (c.uid ? `QQ ${c.uid}` : '对方') || '对方', 40);
    return `${i + 1}. [证据id:${c.id}] ${who}：${oneLine(c.text, 200)}`;
  });
  return [
    '下面是群聊里按信息价值预筛出的少量候选消息。',
    '只挑出**最多 3 条**值得长期记住的**新事实 / 约定 / 印象**；没有就输出空数组，不要硬凑。',
    '每条必须引用原消息的证据 id（evidence 字段），无证据的不要；不要脑补、不要复述整段。',
    '输出严格 JSON（只输出 JSON，别加解释）：',
    '[{"uid":"对方QQ号，未知填空字符串","fact":"一句事实，20字内","evidence":"证据id"}]',
    '',
    list.join('\n'),
  ].join('\n');
}

/**
 * 容错解析蒸馏结果（三层漏斗第二层的输出）。
 * 只接受「有 fact + 有 evidence」的条目——无证据的直接丢弃（堵死脑补）。
 * @returns {Array<{uid:string, fact:string, evidence:string}>}
 */
export function parseDistillResult(text) {
  const t = String(text || '').trim();
  if (!t || /^(ok|无|没有|空|null|\[\]|\{\})$/i.test(t)) return [];
  const body = t.replace(/^```[a-zA-Z]*\s*/i, '').replace(/```\s*$/, '').trim();
  const normalize = (arr) => (Array.isArray(arr) ? arr : [])
    .filter((f) => f && typeof f === 'object')
    .map((f) => ({
      uid: String(f.uid || f.person || f.qq || '').trim(),
      fact: String(f.fact || f.text || f.content || '').trim().slice(0, 60),
      evidence: String(f.evidence || f.id || '').trim(),
    }))
    .filter((f) => f.fact && f.evidence);
  try {
    return normalize(JSON.parse(body));
  } catch {
    // 模型可能输出带前后缀的 JSON：兜底提取第一个 [...] 片段
    const m = body.match(/\[[\s\S]*\]/);
    if (!m) return [];
    try { return normalize(JSON.parse(m[0])); } catch { return []; }
  }
}

/** 两个短句的 bigram Dice 相似度（0~1）。中文按 2-gram，不用字符集合——
 *  字符集口径对短句必然误伤：「她喜欢猫」/「她喜欢狗」=0.75、「老五爱吃辣」/「老五怕辣」=0.75，
 *  语义相反却会被判重丢掉。换 2-gram 后这三例降到 0.67 / 0.29 / 0.44。 */
function gramsOfText(s) {
  const t = String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  const set = new Set();
  if (t.length === 1) set.add(t);
  for (let i = 0; i + 1 < t.length; i += 1) set.add(t.slice(i, i + 2));
  return set;
}

function similarity(a, b) {
  const A = gramsOfText(a);
  const B = gramsOfText(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter += 1;
  return (2 * inter) / (A.size + B.size);
}

/**
 * 与已有印象/教训去重（三层漏斗第三层）：重叠率 ≥ 阈值的视为重复，不写。
 * @param {Array} facts parseDistillResult 的产物
 * @param {object} state whale-memory 状态（impressions / lessons）
 */
/**
 * 按群分组均衡预筛（防止大群噪声把小群高价值消息挤出候选池）。
 * @param {Array} rows 含 { key, text, salience, t } 的消息列表
 * @param {object} [opts] { aliases, minScore=3, perGroupLimit=6, totalLimit=15 }
 */
export function selectGroupCandidates(rows, { aliases = [], minScore = 3, perGroupLimit = 6, totalLimit = 15 } = {}) {
  const byGroup = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const value = scoreMessageValue({ text: r.text, salience: r.salience }, { aliases });
    if (value < minScore) continue;
    const gk = String(r.key || 'group:0');
    const arr = byGroup.get(gk) || [];
    arr.push({ ...r, value });
    byGroup.set(gk, arr);
  }
  const pooled = [];
  for (const arr of byGroup.values()) {
    arr.sort((x, y) => y.value - x.value || y.t - x.t);
    pooled.push(...arr.slice(0, Math.max(1, perGroupLimit)));
  }
  return pooled.sort((x, y) => y.value - x.value || y.t - x.t).slice(0, Math.max(1, totalLimit));
}

/**
 * 与已有印象/教训去重 + 同批次内部去重（三层漏斗第三层）：重叠率 ≥ 0.8 的视为重复，不写。
 * @param {Array} facts parseDistillResult 的产物
 * @param {object} state whale-memory 状态（impressions / lessons）
 */
export function dedupeFacts(facts, state) {
  const existing = [
    ...Object.values(state?.impressions || {}).flatMap((im) => (Array.isArray(im?.traits) ? im.traits : [])),
    ...(Array.isArray(state?.lessons) ? state.lessons.map((l) => l.text) : []),
  ].map((s) => String(s || '').trim()).filter(Boolean);
  const kept = [];
  for (const f of Array.isArray(facts) ? facts : []) {
    const fact = String(f?.fact || '').trim();
    if (!fact) continue;
    if (existing.some((e) => similarity(e, fact) >= 0.8)) continue;
    if (kept.some((k) => similarity(k.fact, fact) >= 0.8)) continue;
    kept.push(f);
  }
  return kept;
}
