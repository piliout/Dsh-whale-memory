// whale-memory 记忆核心 —— 纯逻辑，无 dsh-onebot-qq 依赖，便于单测与移植。
//
// 复刻 qq-bridge socialV2 的记忆模型，落到单个 JSON 文件（原子写）：
//   话题（会话级，3 天不注入）、念头（会话级，过期）、
//   群友印象（全局跨会话，核心老友池 + 活跃池双轨淘汰）、教训（跨群）、日记（私聊）。
//
// 会话标识 chatKey：group:<群号> / private:<QQ号>，与 dsh-onebot-qq 一致。

import fs from 'node:fs';
import path from 'node:path';

// ── 常量 ────────────────────────────────────────────────────────────
const DAY_MS = 24 * 60 * 60 * 1000;
// 印象淘汰：打分排序（互动量 × 时间衰减），不再用「只见过一面且 7 天」的二值判定。
// 半衰期 14 天：两周不露面权重减半，一个月剩三分之一。
const IMPRESSION_HALF_LIFE_DAYS = 14;
const IMPRESSION_STUB_DISCOUNT = 0.5; // 「新面孔，待观察」占位没有任何内容，分数打对折
const IMPRESSION_STUB_TTL_MS = 21 * DAY_MS; // 占了 21 天还没写出内容的占位，直接清

// 可调上限：默认值即旧行为；由宿主（子插件 setup / 热改）通过 configureLimits 覆盖，
// 这样控制台里「话题注入天数」「群友印象上限」不再是点了没反应的假开关。
// 后四个以前硬编码在各函数里（话题 12 / 念头 20 / 教训 50 / 每人标签 8），
// 想调只能改代码——现在一起走配置，默认值不变。
const LIMITS = {
  topicDays: 3, impressionCap: 50,
  topicCap: 12, thoughtCap: 20, lessonCap: 50, traitCap: 8,
};

/** 覆盖可调上限（幂等，返回生效值）。非法值忽略，保持上一次的有效值。 */
export function configureLimits(next = {}) {
  const td = Number(next.topicDays);
  if (Number.isFinite(td) && td >= 1) LIMITS.topicDays = Math.min(30, Math.round(td));
  const cap = Number(next.impressionCap);
  if (Number.isFinite(cap) && cap >= 10) LIMITS.impressionCap = Math.min(200, Math.round(cap));
  const tc = Number(next.topicCap);
  if (Number.isFinite(tc) && tc >= 1) LIMITS.topicCap = Math.min(50, Math.round(tc));
  const thc = Number(next.thoughtCap);
  if (Number.isFinite(thc) && thc >= 1) LIMITS.thoughtCap = Math.min(50, Math.round(thc));
  const lc = Number(next.lessonCap);
  if (Number.isFinite(lc) && lc >= 5) LIMITS.lessonCap = Math.min(200, Math.round(lc));
  const trc = Number(next.traitCap);
  if (Number.isFinite(trc) && trc >= 1) LIMITS.traitCap = Math.min(20, Math.round(trc));
  return { ...LIMITS };
}

export function currentLimits() {
  return { ...LIMITS };
}

const topicWindowMs = () => LIMITS.topicDays * DAY_MS;

const CHATKEY_RE = /^(group|private):\d{4,12}$/;
const newId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);

// ── 状态工厂 ────────────────────────────────────────────────────────
// 状态文件结构/语义版本。v2（2026-12-13）：印象互动计数从「每条消息 +1」改为
// 「同一人 60 秒内只计 1 次」（防刷屏灌水）。口径变了，旧计数不能直接比较，
// 所以 v1 → v2 迁移会把「按旧口径已达核心门槛」的人一次性授予 coreFlag，永久保留核心身份。
export const STATE_VERSION = 2;

export function createState() {
  return {
    version: STATE_VERSION,
    topics: {}, // chatKey -> [{id,text,lastMentionAt,pendingQuestion}]
    thoughts: {}, // chatKey -> [{id,text,motivation,createdAt,expiresAt}]
    impressions: {}, // qq:<uid> -> {uid,name,aliases,traits,interactionCount,lastSeenAt}
    lessons: [], // [{id,text,at,key}]
    diary: {}, // 'YYYY-MM-DD' -> {text,savedAt}
    consolidated: {}, // 'YYYY-MM-DD' -> {candidates,facts,written,at} 群聊蒸馏「今天已跑过」标记（防重复触发）
  };
}

export function normalizeState(raw) {
  const s = createState();
  if (!raw || typeof raw !== 'object') return s;
  const ver = Number(raw.version);
  if (Number.isFinite(ver) && ver > STATE_VERSION) {
    console.warn(`[鲸鱼记忆] 状态文件版本 v${ver} 高于当前支持版本 v${STATE_VERSION}，按兼容模式读取`);
  }
  if (raw.topics && typeof raw.topics === 'object' && !Array.isArray(raw.topics)) {
    for (const [k, v] of Object.entries(raw.topics)) {
      if (Array.isArray(v)) s.topics[k] = v;
    }
  }
  if (raw.thoughts && typeof raw.thoughts === 'object' && !Array.isArray(raw.thoughts)) {
    for (const [k, v] of Object.entries(raw.thoughts)) {
      if (Array.isArray(v)) s.thoughts[k] = v;
    }
  }
  if (raw.impressions && typeof raw.impressions === 'object' && !Array.isArray(raw.impressions)) {
    s.impressions = raw.impressions;
  }
  if (Array.isArray(raw.lessons)) s.lessons = raw.lessons;
  if (raw.diary && typeof raw.diary === 'object' && !Array.isArray(raw.diary)) s.diary = raw.diary;
  if (raw.consolidated && typeof raw.consolidated === 'object' && !Array.isArray(raw.consolidated)) {
    s.consolidated = raw.consolidated;
  }
  // ── v1 → v2 迁移：计数口径变了，旧计数不可直接比较 ──────────────────
  // v1 的 interactionCount = 每条消息 +1（刷屏可灌水）；v2 起改为 60 秒节流。
  // 直接沿用会让「按旧口径已进核心池」的人掉回活跃池（README 承诺核心老友不被潜水挤走），
  // 所以这里一次性把旧口径下达标的人授为 coreFlag —— 永久核心身份，之后不再参与准入判定。
  if (!Number.isFinite(ver) || ver < STATE_VERSION) {
    // 只授「按旧口径互动次数排前 N 位」的人（N = 核心池上限），不能全授：
    // 核心池满了会由 capImpressions 按互动升序末位淘汰，而淘汰是**整条印象删除**。
    // 若把 12 位超额老友全授成 coreFlag，重启当天就有 2 位被静默删掉；
    // 只授前 N 位，落选的仍留在活跃池按价值分排队（不删数据，只是不再受核心保护）。
    const quota = coreImpressionCap();
    const legacyCore = Object.values(s.impressions)
      .filter((im) => im && typeof im === 'object'
        && im.coreFlag !== true && im.isOwner !== true
        && Number(im.interactionCount) >= CORE_INTERACTION_THRESHOLD)
      .sort((a, b) => (Number(b.interactionCount) || 0) - (Number(a.interactionCount) || 0));
    const already = Object.values(s.impressions)
      .filter((im) => im && typeof im === 'object' && (im.coreFlag === true || im.isOwner === true)).length;
    const room = Math.max(0, quota - already);
    let grandfathered = 0;
    for (const im of legacyCore.slice(0, room)) {
      im.coreFlag = true;
      grandfathered += 1;
    }
    // 名额外的旧口径达标者：保留数据，但给计数打「旧口径」标记（countEpoch=1），
    // 否则 interactionCount>=30 这条老门槛会立刻把它们又判回核心池，名额白算。
    for (const im of legacyCore.slice(room)) {
      im.countEpoch = 1;
    }
    s.version = STATE_VERSION;
    if (grandfathered) {
      console.info(`[鲸鱼记忆] 状态迁移 v${Number.isFinite(ver) ? ver : 0} → v${STATE_VERSION}：`
        + `${grandfathered} 位旧口径老友已授予核心身份（coreFlag，核心池上限 ${quota}）`);
    }
  }
  return s;
}

// ── 持久化（原子写：临时文件 + rename）───────────────────────────────
export function stateFile(dataDir) {
  return path.join(dataDir, 'whale-memory.json');
}

export function loadState(dataDir) {
  const file = stateFile(dataDir);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return createState(); // 文件不存在 = 首次运行，正常从空态开始
  }
  try {
    return normalizeState(JSON.parse(text));
  } catch (e) {
    // 解析失败不能静默清零：下一次 persist() 会把整份记忆覆盖成空，且没有第二份拷贝。
    // 先把坏文件改名留档（whale-memory.json.corrupt-<时间戳>），再以空态启动。
    try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* 改名失败就维持原样 */ }
    console.warn(`[鲸鱼记忆] 状态文件解析失败，已留档为 .corrupt-*，本次从空态启动：${e?.message ?? e}`);
    return createState();
  }
}

export function saveState(dataDir, state) {
  const file = stateFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    // 覆盖前留一份上一版（whale-memory.json.bak）：
    // loadState 的 .corrupt-* 只能救「读不出来」，救不了「读出来但是错的」——
    // 比如裁剪误删了一批印象、进程里拿着空态又写回去，原子写照样把好数据盖掉。
    // 每 10 分钟最多刷一次，这样连续写坏时 .bak 停在坏掉之前，而不是跟着一起烂。
    try {
      const bak = file + '.bak';
      let due = true;
      try { due = Date.now() - fs.statSync(bak).mtimeMs > 10 * 60 * 1000; } catch { due = true; }
      if (due && fs.existsSync(file)) fs.copyFileSync(file, bak);
    } catch { /* 备份失败不能挡住主写入 */ }
    fs.renameSync(tmp, file);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

// ── 会话标识工具 ────────────────────────────────────────────────────
export function validChatKey(key) {
  return CHATKEY_RE.test(String(key || ''));
}
export function isPrivateKey(key) {
  return String(key || '').startsWith('private:');
}

// ── 记忆 CRUD ───────────────────────────────────────────────────────
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Number(n) || 0));

// 严格校验 YYYY-MM-DD（拒绝 2026-02-30 / 2026-13-99 这类会被 Date 滚动的非法日期）
const validDueDate = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
};

/** 印象来源合并：unknown → private/group → 交叉出现 → both（升级，不覆盖） */
export function mergeImpressionSource(oldSrc, newSrc) {
  if (oldSrc === 'both') return 'both';
  if (newSrc === 'unknown') return oldSrc || 'unknown';
  if (oldSrc === newSrc) return newSrc;
  if (oldSrc === 'private' || oldSrc === 'group') return 'both';
  return newSrc; // oldSrc 是 undefined / unknown
}

export function appendMemory(state, { category, chatKey, content, extra = {} }, now = Date.now()) {
  const text = String(content || '').trim();
  if (!text) return { ok: false, error: '内容为空' };

  if (category === 'topic') {
    const key = String(chatKey || '');
    if (!validChatKey(key)) return { ok: false, error: '会话标识无效' };
    const arr = state.topics[key] || (state.topics[key] = []);
    const body = text.slice(0, 400);
    const pq = extra.pendingQuestion ? String(extra.pendingQuestion).slice(0, 200) : undefined;
    // 同会话相同话题去重：刷新时间与待追问，避免重复条目占满上限
    const dup = arr.find((t) => String(t?.text || '').trim() === body);
    if (dup) {
      dup.lastMentionAt = now;
      if (pq !== undefined) dup.pendingQuestion = pq;
      return { ok: true, category, chatKey: key, updated: true, id: dup.id };
    }
    arr.push({
      id: newId(),
      text: body,
      lastMentionAt: now,
      pendingQuestion: pq,
    });
    // 上限走配置（默认 12）：超了按 lastMentionAt 升序淘汰最旧的
    if (arr.length > LIMITS.topicCap) arr.sort((a, b) => (a.lastMentionAt || 0) - (b.lastMentionAt || 0)).splice(0, arr.length - LIMITS.topicCap);
    return { ok: true, category, chatKey: key };
  }

  if (category === 'thought') {
    const key = String(chatKey || '');
    if (!validChatKey(key)) return { ok: false, error: '会话标识无效' };
    const arr = state.thoughts[key] || (state.thoughts[key] = []);
    // ttlMs 非法（NaN / ≤0）回默认 24h：以前会被 clamp 压成下限 1 分钟，念头立刻过期
    const ttlRaw = Number(extra.ttlMs);
    const ttl = Number.isFinite(ttlRaw) && ttlRaw > 0
      ? clamp(ttlRaw, 60 * 1000, 30 * 24 * 60 * 60 * 1000)
      : 24 * 60 * 60 * 1000;
    arr.push({
      id: newId(),
      text: text.slice(0, 400),
      motivation: extra.motivation ? String(extra.motivation).slice(0, 80) : undefined,
      createdAt: now,
      expiresAt: now + ttl,
    });
    if (arr.length > LIMITS.thoughtCap) arr.splice(0, arr.length - LIMITS.thoughtCap);
    return { ok: true, category, chatKey: key };
  }

  if (category === 'impression') {
    // 印象全局：按 QQ 号归档，键 qq:<uid>
    const uid = String(extra.uid || '').trim();
    if (!/^\d{4,12}$/.test(uid)) return { ok: false, error: '印象需要有效 QQ 号（extra.uid）' };
    const key = `qq:${uid}`;
    const old = state.impressions[key] || {};
    const STUB_TRAIT = '新面孔，待观察';
    let traits = Array.isArray(old.traits) ? old.traits.slice() : [];
    const body = text.slice(0, 200);
    let replaced = 0;           // 实际被 replaces 删掉的标签数
    const ambiguous = [];       // 命中多条、拒绝删除的 keywords（交回调用方改用整句重试）
    // 一旦有了真实印象，就清掉「新面孔，待观察」占位；占位自己在写时保留
    if (body !== STUB_TRAIT) {
      traits = traits.filter((t) => String(t) !== STUB_TRAIT);
      // 显式冲突替换：支持 extra.replaces（字符串或数组）。
      // 只允许「点杀」，不允许「扫射」——旧实现用 `!t.includes(target)` 无条件遍历删除，
      // 传一个「爱」字就能抹掉所有含「爱」的标签（工具描述还教模型填「关键词」，等于开了批量删除口子）。
      // 现行规则：① 与某条现有标签完全一致 → 删它；② 只有**唯一一条**标签包含它时才删（模型常给关键词）；
      //          ③ 命中多条 → 不删，回传 ambiguous 让调用方改用整句。
      const replacesList = Array.isArray(extra.replaces)
        ? extra.replaces
        : (extra.replaces ? [extra.replaces] : []);
      for (const rep of replacesList) {
        const target = String(rep || '').trim().slice(0, 200);
        if (!target) continue;
        if (traits.some((t) => String(t) === target)) {
          traits = traits.filter((t) => String(t) !== target);
          replaced += 1;
          continue;
        }
        const hits = traits.filter((t) => String(t).includes(target));
        if (hits.length === 1) {
          traits = traits.filter((t) => String(t) !== hits[0]);
          replaced += 1;
        } else if (hits.length > 1) {
          ambiguous.push(target);
        }
      }
      // 完全重复去重：同样的 trait 不重复加（模型可能反复写同一印象，避免重复标签挤满上限）。
      // 不做「语义纠正」——字符重叠判相似会误伤「标签0/标签1」这类仅数字不同的 trait；
      // 矛盾旧印象的替换需语义理解，留给模型侧（replaces 参数）显式处理。
      if (!traits.includes(body)) {
        if (traits.length >= LIMITS.traitCap) traits.splice(0, traits.length - (LIMITS.traitCap - 1)); // 每人最多 traitCap 条标签
        traits.push(body);
      }
    } else if (traits.some((t) => String(t) !== STUB_TRAIT)) {
      return { ok: false, error: '已有真实印象，不再写占位' };
    }
    // 来源：私聊/群里，交叉出现升级为 both（供快照标注，见 formatMemorySnapshot）
    const sceneOfKey = String(chatKey || '').startsWith('private:')
      ? 'private'
      : String(chatKey || '').startsWith('group:') ? 'group' : 'unknown';
    const source = sceneOfKey === 'unknown'
      ? (old.source || 'unknown')
      : mergeImpressionSource(old.source, sceneOfKey);
    // 合并外号/别名（去重，上限 10 个，单条 ≤20 字）
    const mergedAliases = Array.isArray(old.aliases) ? old.aliases.slice() : [];
    const incomingAliases = [
      ...(Array.isArray(extra.aliases) ? extra.aliases : []),
      ...(extra.alias ? [extra.alias] : []),
    ];
    for (const a of incomingAliases) {
      const al = String(a || '').trim().slice(0, 20);
      if (al && al !== (extra.name || old.name) && !mergedAliases.includes(al)) {
        if (mergedAliases.length >= 10) mergedAliases.shift();
        mergedAliases.push(al);
      }
    }
    state.impressions[key] = {
      uid,
      name: extra.name ? String(extra.name).slice(0, 40) : (old.name || ''),
      aliases: mergedAliases,
      traits,
      interactionCount: (Number(old.interactionCount) || 0) + 1,
      lastSeenAt: now,
      source,
      // 核心老友标记：保留旧值并允许显式更新
      ...((extra.coreFlag !== undefined ? extra.coreFlag : old.coreFlag) !== undefined
        ? { coreFlag: !!(extra.coreFlag !== undefined ? extra.coreFlag : old.coreFlag) }
        : {}),
      ...((extra.isOwner !== undefined ? extra.isOwner : old.isOwner) !== undefined
        ? { isOwner: !!(extra.isOwner !== undefined ? extra.isOwner : old.isOwner) }
        : {}),
      ...((extra.recalledCount !== undefined ? extra.recalledCount : old.recalledCount) !== undefined
        ? { recalledCount: Math.max(0, Number(extra.recalledCount !== undefined ? extra.recalledCount : old.recalledCount) || 0) }
        : {}),
    };
    capImpressions(state, now);
    return {
      ok: true, category, key,
      ...(replaced ? { replacesRemoved: replaced } : {}),
      ...(ambiguous.length ? { replacesAmbiguous: ambiguous, hint: 'replaces 命中多条标签、已拒绝删除：请改用整句旧标签' } : {}),
    };
  }

  if (category === 'lesson') {
    const due = String(extra.dueDate || '').trim();
    const body = text.slice(0, 400);
    // 相同教训去重：刷新时间与到期日/可见范围，不重复堆积
    const dup = state.lessons.find((l) => String(l?.text || '').trim() === body);
    if (dup) {
      dup.at = now;
      if (extra?.scope === 'private' || extra?.scope === 'public') dup.scope = extra.scope;
      if (validDueDate(due)) dup.dueDate = due;
      return { ok: true, category, updated: true, id: dup.id };
    }
    const lesson = { id: newId(), text: body, at: now, key: String(chatKey || '') };
    if (extra?.scope === 'private' || extra?.scope === 'public') lesson.scope = extra.scope;
    if (validDueDate(due)) lesson.dueDate = due; // 约定/承诺可带到期日（线6）
    state.lessons.push(lesson);
    if (state.lessons.length > LIMITS.lessonCap) state.lessons.splice(0, state.lessons.length - LIMITS.lessonCap);
    return { ok: true, category, id: lesson.id };
  }

  return { ok: false, error: `未知类别：${category}` };
}

export function removeMemory(state, { category, chatKey, content, id }) {
  const findAndRemove = (list) => {
    if (!Array.isArray(list)) return { removed: 0, candidates: [] };
    const before = list.length;
    let after = list;
    if (id) {
      after = list.filter((x) => String(x?.id || '') !== String(id));
    } else if (content) {
      const t = String(content).trim();
      after = list.filter((x) => String(x?.text || '') !== t);
    }
    return { removed: before - after.length, candidates: after };
  };

  if (category === 'topic' || category === 'thought') {
    const key = String(chatKey || '');
    if (!validChatKey(key)) return { ok: false, error: '会话标识无效' };
    const bucket = category === 'topic' ? state.topics : state.thoughts;
    const arr = bucket[key];
    if (!arr) return { ok: true, removed: 0 };
    const r = findAndRemove(arr);
    if (!id && !content) return { ok: false, error: '需要 content 或 id' };
    if (r.removed === 0 && content) {
      // 文本没精确匹配时返回候选，不删
      const candidates = arr.filter((x) => String(x?.text || '').includes(String(content).trim()));
      return { ok: false, error: '没找到完全匹配的条目，可传 id 再删', candidates: candidates.map((x) => ({ id: x.id, text: x.text })) };
    }
    bucket[key] = r.candidates;
    return { ok: true, removed: r.removed };
  }

  if (category === 'impression') {
    // 整条印象只按 id（qq:uid）删；content 只删“完全一致的单条 trait”，
    // 不再把 QQ/昵称当删除键——传个 QQ 号就把整条记录带走太危险。
    if (!id && !content) return { ok: false, error: '需要 id 或 content' };
    const keys = Object.keys(state.impressions);
    let removed = 0;
    if (id) {
      const target = String(id).trim();
      const hitKey = keys.find((k) => k === target || k === `qq:${target}`);
      if (!hitKey) return { ok: false, error: `没找到「${target}」这条印象` };
      delete state.impressions[hitKey];
      removed = 1;
    } else {
      const target = String(content).trim();
      const candidates = [];
      for (const k of keys) {
        const traits = Array.isArray(state.impressions[k]?.traits) ? state.impressions[k].traits : [];
        const idx = traits.findIndex((t) => String(t) === target);
        if (idx >= 0) {
          traits.splice(idx, 1);
          removed += 1;
        } else {
          for (const t of traits) if (String(t).includes(target)) candidates.push({ id: k, text: t });
        }
      }
      if (!removed && candidates.length) {
        return { ok: false, error: '没有完全一致的 trait，可传 id 删整条，或从候选里复制整句再删', candidates };
      }
      if (!removed) return { ok: false, error: `没找到完全一致的 trait「${target}」` };
    }
    return { ok: true, removed };
  }

  if (category === 'lesson') {
    const before = state.lessons.length;
    if (id) state.lessons = state.lessons.filter((x) => x.id !== id);
    else if (content) state.lessons = state.lessons.filter((x) => x.text !== String(content).trim());
    else return { ok: false, error: '需要 content 或 id' };
    return { ok: true, removed: before - state.lessons.length };
  }

  return { ok: false, error: `未知类别：${category}` };
}

// ── 日记 ────────────────────────────────────────────────────────────
export function saveDiary(state, { date, text, key = '', topics = '' }, now = Date.now()) {
  const d = String(date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return { ok: false, error: '日期需为 YYYY-MM-DD' };
  const body = String(text || '').trim();
  if (!body) return { ok: false, error: '日记内容为空' };
  state.diary[d] = {
    text: body.slice(0, 4000),
    savedAt: now,
    // 键与话题只用于「另存 md」时的 frontmatter，查库/注入不依赖它们
    ...(key ? { key: String(key) } : {}),
    ...(topics ? { topics: String(topics) } : {}),
  };
  return { ok: true, date: d };
}

// ── 日记另存 md（2026-11-16）：新系统只写 JSON，旧 qq-bridge 会落 md。
//    这里补回文件镜像：<dir>/<YYYY-MM>/<YYYY-MM-DD>-私聊.md，正文与库内一致。 ──

/** 12~14 号那批日记正文自带 YAML frontmatter，落 md 时要剥掉，避免出现两份 */
export function stripDiaryFrontmatter(text) {
  const s = String(text ?? '').replace(/^\uFEFF/, '');
  return /^---\r?\n[\s\S]*?\r?\n---/.test(s)
    ? s.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
    : s.trim();
}

/** 从正文里读回旧的 frontmatter（date/key/topics/writtenAt） */
export function diaryFrontmatterOf(text) {
  const m = String(text ?? '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/** 拼出与旧目录同规格的 md 文本 */
export function diaryMarkdown(date, entry = {}) {
  const fm = diaryFrontmatterOf(entry.text);
  const body = stripDiaryFrontmatter(entry.text);
  const key = String(entry.key || fm.key || '').trim();
  const topics = String(entry.topics || fm.topics || '').trim();
  // 老条目正文里的 writtenAt 是写作时间（回填时 savedAt 只是入库时间），优先用它
  const writtenAt = Number(fm.writtenAt) || Number(entry.savedAt) || 0;
  const head = ['---', `date: ${date}`];
  if (key) head.push(`key: ${key}`);
  if (topics) head.push(`topics: ${topics}`);
  if (writtenAt) head.push(`writtenAt: ${writtenAt}`);
  head.push('---', '');
  return `${head.join('\n')}\n${body}\n`;
}

/** 文件路径：<dir>/2026-11/2026-11-16-私聊.md */
export function diaryMirrorPath(dir, date) {
  const m = String(date || '').match(/^(\d{4})-(\d{2})-\d{2}$/);
  const base = String(dir || '').trim();
  if (!m || !base) return '';
  return path.join(base, `${m[1]}-${m[2]}`, `${date}-私聊.md`);
}

export function mirrorDiaryFile(dir, date, entry) {
  const file = diaryMirrorPath(dir, date);
  if (!file || !entry) return { ok: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, diaryMarkdown(date, entry), 'utf8');
  return { ok: true, file };
}

/** 补齐历史：只写还缺的那几天，不覆盖已有文件 */
export function mirrorDiaryFiles(dir, state, { onlyMissing = true } = {}) {
  const out = { written: 0, skipped: 0, failed: 0 };
  if (!String(dir || '').trim()) return out;
  for (const [date, entry] of Object.entries(state?.diary || {})) {
    try {
      const file = diaryMirrorPath(dir, date);
      if (!file) { out.failed += 1; continue; }
      if (onlyMissing && fs.existsSync(file)) { out.skipped += 1; continue; }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, diaryMarkdown(date, entry), 'utf8');
      out.written += 1;
    } catch { out.failed += 1; }
  }
  return out;
}

export function recentDiary(state, now = Date.now()) {
  const dates = Object.keys(state.diary).sort().slice(-30); // 最近 30 篇（线上口径，别回退成 7）
  return dates.map((d) => {
    const it = state.diary[d] || {};
    const savedAt = Number(it.savedAt) || 0;
    return { date: d, savedAt: savedAt ? new Date(savedAt).toISOString() : null, text: it.text };
  }).reverse();
}

// ── 遗忘机制 ────────────────────────────────────────────────────────
//
// 旧规则只认「只见过一面且 7 天未出现」，其余一律按 lastSeenAt 排。两个毛病：
//   ① 互动 200 次但 5 天没露面的人，会排在互动 3 次、3 天前露过面的人前面被删；
//   ② 「新面孔，待观察」占位没任何内容，却因为互动多、最近出现过而永远留得住，
//      60 个名额被这些空记录占满，真新人反而进不来。
//
// 改成「互动量 × 时间衰减」，占位再打对折。分数单调可解释：谁低先删谁。

/** 是不是只有占位、没写出真实印象。 */
export function isStubImpression(im) {
  const traits = Array.isArray(im?.traits) ? im.traits : [];
  if (!traits.length) return true;
  return traits.every((t) => String(t) === '新面孔，待观察');
}

/**
 * 标记主人：`isOwner` / `coreFlag` 之前全仓没有写入点（只有单测手工塞过），
 * 导致 narrateSelf 永远找不到主人、群聊版还把主人算进「老友」计数。
 * 现在由 index.js 在装配时补一次（老数据也能修好）、写印象时按 adminQq 打标。
 * @returns {boolean} 是否真的改了东西
 */
export function markOwnerImpression(state, uid) {
  const u = String(uid || '').trim();
  if (!/^\d{4,12}$/.test(u)) return false;
  const im = state?.impressions?.[`qq:${u}`];
  if (!im) return false;
  const changed = im.isOwner !== true || im.coreFlag !== true;
  im.isOwner = true;
  im.coreFlag = true;
  return changed;
}

/** 教训跨场景可见性：群聊不见私聊来源；private 只留私聊；public 群里也生效。
 *  （原来 index.js 两处 + lib/memory.js 一处各写一遍，规则漂移风险高，统一到这里） */
export function isLessonVisible(lesson, chatKey) {
  if (isPrivateKey(chatKey)) return true;
  if (lesson?.scope === 'private') return false;
  if (lesson?.scope === 'public') return true;
  return !String(lesson?.key || '').startsWith('private:');
}

/**
 * 印象价值分（越高越该留）。
 *   score = (互动次数 + 1) × 1/(1 + 未露面天数/14) × (占位 ? 0.5 : 1)
 * 没有 lastSeenAt 的记录按一年没露面算，几乎必定先出局。
 */
export function impressionScore(im, now = Date.now()) {
  const count = Math.max(0, Number(im?.interactionCount) || 0);
  const seen = Number(im?.lastSeenAt) || 0;
  const ageDays = seen ? Math.max(0, (now - seen) / DAY_MS) : 365;
  const recency = 1 / (1 + ageDays / IMPRESSION_HALF_LIFE_DAYS);
  const stub = isStubImpression(im) ? IMPRESSION_STUB_DISCOUNT : 1;
  return (count + 1) * recency * stub;
}

/**
 * 是否属于「核心老友池」：有效互动 ≥ 30 次，或主人显式标记（coreFlag/isOwner）。
 * 核心老友不因短期潜水被踢，只在核心池超限时按「历史总互动 + 被回忆次数」末位淘汰。
 * v2：`countEpoch === 1` 表示这笔 interactionCount 是**旧口径**（每条消息 +1，含刷屏灌水），
 * 不可与节流后计数比较，一律不参与核心准入——迁移时已按核心池名额给其中达标者授了 coreFlag，
 * 落选者留在活跃池按价值分排队（不删数据）。
 */
export function isCoreImpression(im) {
  if (!im) return false;
  if (im.coreFlag === true || im.isOwner === true) return true;
  if (Number(im.countEpoch) === 1) return false;
  return Number(im.interactionCount) >= CORE_INTERACTION_THRESHOLD;
}

// 核心老友池准入门槛：有效互动 ≥ 30 次。
// 注意「有效」的口径：v2 起 interactionCount 由 touchImpression 按「同一人 60 秒内只计 1 次」
// 累加（防刷屏灌水），所以这里的 30 次 ≈ 30 个独立活跃分钟，而不是 30 条消息。
// 旧口径（每条 +1）下达标的人已在 normalizeState 的 v1→v2 迁移里一次性授为 coreFlag。
const CORE_INTERACTION_THRESHOLD = 30;
// 核心池 / 活跃池 槽位：默认按总上限 50 拆成 20 + 30。
const CORE_CAP = 20;
const ACTIVE_CAP = 30;

/** 核心池上限（可配，默认 20；不低于 5、不超过总上限的一半）。 */
export function coreImpressionCap(totalCap = LIMITS.impressionCap) {
  return Math.max(5, Math.min(20, Math.round((totalCap || 50) * 0.4)));
}

/** 活跃池上限 = 总上限 − 核心池上限（2026-12-08 修：去掉 max(10,…) 保底，
 *  否则 totalCap=10 时核心 5 + 活跃 10 = 15，配置的上限形同虚设）。 */
export function activeImpressionCap(totalCap = LIMITS.impressionCap) {
  const total = Math.max(1, Number(totalCap) || 50);
  return Math.max(0, total - coreImpressionCap(total));
}

/** 清掉「占了位置却一直没写出内容」的占位：超过 21 天没露面就腾名额。 */
export function pruneStubs(state, now = Date.now()) {
  let n = 0;
  for (const [k, im] of Object.entries(state.impressions || {})) {
    if (!isStubImpression(im)) continue;
    const seen = Number(im?.lastSeenAt) || 0;
    if (seen && now - seen < IMPRESSION_STUB_TTL_MS) continue;
    delete state.impressions[k];
    n += 1;
  }
  return n;
}

/** 占位名额：按真实上限的 4 成另算（最少 4 个、不超过总上限；默认 50 时为 20）。 */
export function impressionStubCap() {
  return Math.min(LIMITS.impressionCap, Math.max(4, Math.round(LIMITS.impressionCap * 0.4)));
}

/** 清理已过期超过宽限期（默认 7 天）的念头，防止状态文件长期积压。 */
export function pruneExpiredThoughts(state, graceMs = 7 * DAY_MS, now = Date.now()) {
  let n = 0;
  for (const [k, arr] of Object.entries(state?.thoughts || {})) {
    if (!Array.isArray(arr)) continue;
    const kept = arr.filter((t) => !t?.expiresAt || now - Number(t.expiresAt) <= graceMs);
    n += arr.length - kept.length;
    if (kept.length) state.thoughts[k] = kept;
    else delete state.thoughts[k];
  }
  return n;
}

/** 清理超过 maxAgeDays（默认 180 天）的蒸馏日期标记，避免 consolidated 无界增长。 */
export function pruneConsolidated(state, maxAgeDays = 180, now = Date.now()) {
  let n = 0;
  const cutoff = now - Math.max(7, Number(maxAgeDays) || 180) * DAY_MS;
  for (const d of Object.keys(state?.consolidated || {})) {
    const ts = Date.parse(`${d}T00:00:00Z`);
    if (Number.isFinite(ts) && ts < cutoff) {
      delete state.consolidated[d];
      n += 1;
    }
  }
  return n;
}

export function capImpressions(state, now = Date.now()) {
  const entries = Object.entries(state.impressions);
  // 三个池子分开淘汰：
  //   「核心老友池」按历史总互动 + 被回忆次数末位淘汰，不被短期潜水踢走；
  //   「活跃池」按时效评分（互动 × 时间衰减），对新群友保持敏感；
  //   「待观察」占位只跟占位比。
  // 合在一起算的话，一个刚冒头的新人占位会挤掉一个聊过几次的老群友，
  // 而十个没写出任何内容的空壳仍稳稳占着名额 —— 这就是 60 条被占满的成因。
  const reals = [];
  const stubs = [];
  for (const e of entries) (isStubImpression(e[1]) ? stubs : reals).push(e);

  // 真实印象再按「核心 / 活跃」切
  const core = [];
  const active = [];
  for (const e of reals) (isCoreImpression(e[1]) ? core : active).push(e);

  const byScore = (a, b) => {
    const d = impressionScore(a[1], now) - impressionScore(b[1], now);
    if (Math.abs(d) > 1e-9) return d;
    return (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0);
  };
  // 核心池末位淘汰：历史总互动次数为主，被回忆次数（recalledCount）为辅，跟时间无关
  const byCore = (a, b) => {
    const ia = Number(a[1]?.interactionCount) || 0;
    const ib = Number(b[1]?.interactionCount) || 0;
    if (ia !== ib) return ia - ib;
    const ra = Number(a[1]?.recalledCount) || 0;
    const rb = Number(b[1]?.recalledCount) || 0;
    if (ra !== rb) return ra - rb;
    return (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0);
  };

  let dropped = 0;
  const coreCap = coreImpressionCap();
  const activeCap = activeImpressionCap();
  for (const [list, cap, sortFn] of [[core, coreCap, byCore], [active, activeCap, byScore], [stubs, impressionStubCap(), byScore]]) {
    if (list.length <= cap) continue;
    list.sort(sortFn);
    const n = list.length - cap;
    for (const [k] of list.slice(0, n)) delete state.impressions[k];
    dropped += n;
  }
  return dropped;
}

// ── 记忆快照（复刻 socialV2 formatMemoryV2 的四块分块注入）──────────
export function formatMemorySnapshot(state, chatKey, focusText = '', now = Date.now()) {
  if (!state) return '';
  const blocks = [];
  const focus = String(focusText || '');
  const key = String(chatKey || '');

  const mentioned = (name, im) => {
    if (!focus) return false;
    const uid = String(im?.uid || '').trim();
    if (uid.length >= 5 && new RegExp(`(^|\\D)${uid}(\\D|$)`).test(focus)) return true;
    const names = [im?.name, name].filter(Boolean).map(String);
    if (names.some((n) => n.length >= 2 && focus.includes(n))) return true;
    const aliases = Array.isArray(im?.aliases) ? im.aliases : [];
    return aliases.some((a) => String(a).length >= 2 && focus.includes(String(a)));
  };

  // ① 群友印象（全局，55%）
  const impNames = Object.keys(state.impressions).sort((a, b) => {
    const ma = mentioned(a, state.impressions[a]) ? 1 : 0;
    const mb = mentioned(b, state.impressions[b]) ? 1 : 0;
    if (ma !== mb) return mb - ma;
    const ia = Number(state.impressions[a]?.interactionCount) || 0;
    const ib = Number(state.impressions[b]?.interactionCount) || 0;
    if (ia !== ib) return ib - ia;
    return (Number(state.impressions[b]?.lastSeenAt) || 0) - (Number(state.impressions[a]?.lastSeenAt) || 0);
  });
  if (impNames.length) {
    const shown = impNames.slice(0, 40);
    // 迁移进来的印象是**整段描述**（不是短标签），一条就能吃掉 300 字 → 快照里必须裁剪，
    // 否则 3300 字预算只装得下六七个人（线上实测就是这么被截断的）。存储本身不动。
    const clipTrait = (s, n) => {
      const t = String(s || '').replace(/\s+/g, ' ').trim();
      return t.length > n ? t.slice(0, n) + '…' : t;
    };
    // 来源标注：只标「跨场景」的（当前场景之外认识的人），提醒鲸宝这人在别处认识；
    // 同场景不标（默认），unknown（旧数据）不标（=来源未记，不误标成私聊）。
    const currentScene = isPrivateKey(key) ? 'private' : 'group';
    const crossTag = (src) => {
      if (src === 'both') return currentScene === 'private' ? '·群里也认识' : '·私聊也认识';
      if (src === 'private' && currentScene === 'group') return '·私聊认识';
      if (src === 'group' && currentScene === 'private') return '·群里认识';
      return '';
    };
    const lines = shown.map((name) => {
      const im = state.impressions[name] || {};
      const raw = Array.isArray(im.traits) ? im.traits : [];
      const traits = raw.slice(-3).map((t) => clipTrait(t, 36)); // 只取最近 3 条标签，每条 36 字
      const label = im.name ? (im.uid ? `${im.name}（QQ ${im.uid}）` : im.name) : (im.uid ? `QQ ${im.uid}` : name);
      return `- ${label}${crossTag(im.source)}：${traits.length ? traits.join('、') : '暂无记录'}`;
    });
    // 标题里带上**总人数**：否则模型只能数到"被截断的那几个"，回答"总共多少人"永远差一截。
    const head = `【对群友的印象（跨会话共享｜共 ${impNames.length} 人`
      + (impNames.length > shown.length ? `，此处按相关度排前 ${shown.length}` : '')
      + '；每条只留最近 3 条短标签）】';
    // 截断时把"还有多少人没显示"说清楚，并指条查全的路（工具名由上层保证存在）
    const more = impNames.length > shown.length
      ? `\n…（其余 ${impNames.length - shown.length} 人未显示：用 mcp__qq__whale_memory_query 的 q 参数按昵称/QQ/标签查，或 impressions="all" 列全）`
      : '';
    blocks.push({ weight: 100, text: `${head}\n${lines.join('\n')}${more}` });
  }

  // 上下文相关性辅助：提取 focusText 的 2-gram，用于让与当前对话相关的话题/教训排前
  const focusGrams = (() => {
    const clean = focus.replace(/[^\u4e00-\u9fffa-zA-Z0-9]/g, '').toLowerCase();
    const s = new Set();
    for (let i = 0; i + 2 <= clean.length; i += 1) s.add(clean.slice(i, i + 2));
    return s;
  })();
  const focusOverlap = (txt) => {
    if (!focusGrams.size || !txt) return 0;
    const clean = String(txt).replace(/[^\u4e00-\u9fffa-zA-Z0-9]/g, '').toLowerCase();
    let hit = 0;
    for (let i = 0; i + 2 <= clean.length; i += 1) {
      if (focusGrams.has(clean.slice(i, i + 2))) hit += 1;
    }
    return hit;
  };

  // ② 话题（会话级，3 天内，最近 10 条，25%）
  const allTopics = Array.isArray(state.topics[key]) ? state.topics[key].filter((t) => t?.text) : [];
  const topics = allTopics.filter((t) => !t.lastMentionAt || now - Number(t.lastMentionAt) <= topicWindowMs());
  if (topics.length) {
    const pickedTopics = focusGrams.size && topics.length > 10
      ? topics.slice().sort((a, b) => focusOverlap(b.text) - focusOverlap(a.text) || (Number(b.lastMentionAt) || 0) - (Number(a.lastMentionAt) || 0)).slice(0, 10)
      : topics.slice(-10);
    const lines = pickedTopics.map((t) => `- ${t.text}${t.pendingQuestion ? `；待追问：${t.pendingQuestion}` : ''}`);
    blocks.push({ weight: 80, text: `【进行中的话题】\n${lines.join('\n')}` });
  }

  // ③ 念头（未过期，5%）
  const thoughts = Array.isArray(state.thoughts[key]) ? state.thoughts[key].filter((t) => t?.text && (!t.expiresAt || now < t.expiresAt)) : [];
  if (thoughts.length) {
    const lines = thoughts.slice(-10).map((t) => `- ${t.text}${t.motivation ? `（${t.motivation}）` : ''}`);
    blocks.push({ weight: 40, text: `【你想说但还没说的】\n${lines.join('\n')}` });
  }

  // ④ 教训（跨群，全局）；私聊来源（key 以 private: 开头）不进群——私密约定不贴公共群
  // 教训分两档：scope=public 的规则群里也生效；scope=private 的只留私聊。
  // 没标 scope 的按来源兜底（private: 来源不进群），可以显式 scope=public 放行。
  const lessonVisible = (l) => isLessonVisible(l, key);
  const visLessons = state.lessons.filter(lessonVisible);
  if (visLessons.length) {
    const pickedLessons = focusGrams.size && visLessons.length > 15
      ? visLessons.slice().sort((a, b) => focusOverlap(b.text) - focusOverlap(a.text) || (Number(b.at) || 0) - (Number(a.at) || 0)).slice(0, 15)
      : visLessons.slice(-15);
    const lines = pickedLessons.map((l) => {
      // 私聊快照里，私聊来源的教训标「·私聊」；群里/空 key 不标（群聊快照已过滤 private:）
      const tag = isPrivateKey(key) && isPrivateKey(String(l?.key || '')) ? '·私聊' : '';
      return `- ${l.text}${tag}${l.dueDate ? `（约定·${l.dueDate}）` : ''}`;
    });
    blocks.push({ weight: 60, text: `【主人的教训（跨群通用）】\n${lines.join('\n')}` });
  }

  // ⑤ 群近况（仅私聊，10%）
  if (isPrivateKey(key)) {
    const groupLines = [];
    for (const [gk, arr] of Object.entries(state.topics)) {
      if (!String(gk).startsWith('group:') || !Array.isArray(arr)) continue;
      const live = arr.filter((t) => t?.text && (!t.lastMentionAt || now - Number(t.lastMentionAt) <= topicWindowMs()));
      if (!live.length) continue;
      groupLines.push(`- ${String(gk).replace('group:', '群')}：${live.slice(-3).map((t) => String(t.text).slice(0, 40)).join('；')}`);
    }
    if (groupLines.length) blocks.push({ weight: 20, text: `【群里的近况】\n${groupLines.join('\n')}` });
  }

  // 分块动态预算：基础比例 55% / 25% / 10% / 5% / 5%，总预算 6000 字。
  // 空块或未用完的盈余额度按权重重分配给仍超限的块，避免「念头/群近况为空却浪费配额」。
  const share = { 100: 0.55, 80: 0.25, 60: 0.1, 40: 0.05, 20: 0.05 };
  const budget = 6000;
  const order = [100, 80, 60, 40, 20];
  const sorted = blocks.slice().sort((a, b) => order.indexOf(a.weight) - order.indexOf(b.weight));
  const totalShare = sorted.reduce((s, b) => s + (share[b.weight] || 0.1), 0) || 1;
  const limits = new Map(sorted.map((b) => [b, Math.floor(budget * ((share[b.weight] || 0.1) / totalShare))]));
  let surplus = 0;
  const hungry = [];
  for (const b of sorted) {
    const lim = limits.get(b);
    if (b.text.length <= lim) surplus += lim - b.text.length;
    else hungry.push(b);
  }
  if (surplus > 0 && hungry.length) {
    const hungryShare = hungry.reduce((s, b) => s + (share[b.weight] || 0.1), 0) || 1;
    for (const b of hungry) {
      limits.set(b, limits.get(b) + Math.floor(surplus * ((share[b.weight] || 0.1) / hungryShare)));
    }
  }
  // 按**行**截断：历史上是字符硬切，会把某条印象/话题切成半句（模型看到「第 7 条只到『隐』」就是这么来的）。
  const trim = (b) => {
    const limit = limits.get(b) || Math.floor(budget * 0.1);
    if (b.text.length <= limit) return b.text;
    const cut = b.text.slice(0, limit);
    const nl = cut.lastIndexOf('\n');
    const kept = nl > 0 ? cut.slice(0, nl) : cut;
    const dropped = b.text.slice(kept.length).split('\n').filter((l) => l.trim()).length;
    return kept + `\n…（本块还有约 ${dropped} 行未显示，属条目级截断：用 mcp__qq__whale_memory_query 查全）`;
  };
  return sorted
    .map((b) => trim(b))
    .filter(Boolean)
    .join('\n\n');
}

/**
 * 自我叙事摘要（线5）：从记忆蒸馏「认识多久 + 经历了什么」，
 * 供注入时把握身份连续性。纯函数，可单测。
 */
export function narrateSelf(state, now = Date.now(), privateMode = false) {
  if (!state) return '';
  const parts = [];
  const imps = Object.values(state.impressions || {});
  const owner = imps.find((im) => im.isOwner === true);
  const core = imps.filter((im) => isCoreImpression(im));

  // ① 身份与关系：私聊版报主人名 + 老友名；群聊版只报老友数量（防泄露主人身份）
  const coreMates = core.filter((im) => im.uid !== owner?.uid); // 老友 = 核心成员里除主人外
  if (privateMode) {
    if (owner?.name) parts.push(`我的主人是 ${String(owner.name).slice(0, 20)}`);
    const mates = coreMates.map((im) => im.name).filter(Boolean).slice(0, 3);
    if (mates.length) parts.push(`老友有 ${mates.join('、')}`);
  } else if (coreMates.length) {
    parts.push(`有 ${coreMates.length} 位老友`);
  }

  // ② 长期约定：仅私聊版（群聊版不贴约定正文，防私密约定进公共群）
  if (privateMode) {
    const dues = (Array.isArray(state.lessons) ? state.lessons : []).filter((l) => l?.dueDate).slice(-3);
    for (const l of dues) parts.push(`答应过「${String(l.text).slice(0, 20)}」${l.dueDate ? `（${l.dueDate}）` : ''}`);
  }

  // ③ 最近经历：仅私聊版，取最近日记第一句（先剥 frontmatter，避免取到「---」）
  if (privateMode) {
    const dates = Object.keys(state.diary || {}).sort().slice(-3);
    const themes = dates.map((d) => {
      const body = stripDiaryFrontmatter(String(state.diary?.[d]?.text || ''));
      const line = body.split(/\n+/).find((s) => String(s).trim());
      return line ? String(line).trim().slice(0, 18) : '';
    }).filter(Boolean);
    if (themes.length) parts.push(`最近在聊 ${themes.join('；')}`);
  }

  // ④ 连续性数字：两个场景都有（只报数量，不泄露具体内容）
  const diaryDates = Object.keys(state.diary || {}).sort();
  const first = diaryDates[0];
  if (first) {
    const days = Math.max(1, Math.floor((now - Date.parse(`${first}T00:00:00Z`)) / 86400000));
    parts.push(`从 ${first} 开始记日记（约 ${days} 天）`);
  }
  if (diaryDates.length) parts.push(`记了 ${diaryDates.length} 篇日记`);
  const lessonCount = Array.isArray(state.lessons) ? state.lessons.length : 0;
  if (lessonCount) parts.push(`记着 ${lessonCount} 条教训`);
  const impCount = Object.keys(state.impressions || {}).length;
  if (impCount) parts.push(`认识 ${impCount} 位群友`);

  return parts.length ? `【关于我自己】${parts.join('，')}。` : '';
}
