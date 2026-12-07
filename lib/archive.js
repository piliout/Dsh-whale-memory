// lib/archive.js —— 消息归档 + FTS5 全文检索 + 分级降级 + 自动回忆触发 + 关系边 + 两跳联想。
//
// 复刻 qq-bridge 的 chat-archive + archive.db 检索，但把 dsh 指出的两个坑从设计上规避：
//   ① keywords 与 text 一起进 FTS5 索引 —— 90 天后正文清空，关键词仍能搜到；
//   ② 触发词收窄 —— 不用「那个/有没有/是不是」这类日常词，避免每句都触发检索。
//
// v0.4.0 起另加三块：
//   · salience/pinned 列 —— 深刻度评分 + 免压缩保护，高光名场面不被 90 天一锅端；
//   · extractKeywords 邻接合并 —— 压缩后保留 3~4 字完整词组，trigram 仍可召回；
//   · mem_edge 边表 + spreadActivate —— 真实关系网络 + 两跳扩散联想。

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// node:sqlite 是 Node 22.5 才有的实验特性。写成静态 import 的话，老 Node 在**模块加载期**
// 就抛错，index.js 那圈「归档库打不开也不影响记忆」的 try/catch 根本轮不到，整个插件都装不上。
// 改成惰性 require：拿不到就把 DatabaseSync 留空，openArchive 抛一条能看懂的错。
let DatabaseSync = null;
try { ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite')); } catch { DatabaseSync = null; }

const DAY = 24 * 60 * 60 * 1000;
const TEXT_MAX = 300;          // 每条消息正文截断
const RECENT_HOURS = 48;       // 0–48 小时：极近期，回忆尽量完整
const RECENT_CHARS = 240;      // 极近期返回前 240 字，接话不断片
const FULL_CHARS = 90;         // 2–30 天：回忆最多 90 字
const FADED_CHARS = 18;        // 30–90 天：回忆打折到 18 字
const DEEP_SALIENCE = 5;       // salience ≥ 此值视为「深刻记忆」，降级展示保留更完整
const DEEP_CHARS = 60;         // 深刻记忆 30–90 天档保留 60 字
const FADE_DAYS = 30;          // 30 天后回忆打折
const COMPACT_DAYS = 90;       // 90 天后正文清空，只留关键词（pinned=1 除外）
const SALIENCE_KEEP_MID = 150; // 分级遗忘：salience 3~5 保留 150 天
const SALIENCE_KEEP_HIGH = 365; // 分级遗忘：salience ≥6 保留 365 天

// 收窄后的回忆触发词（不含「那个/有没有/是不是」）
const RECALL_CUE_RE = /上次|之前|那次|以前|记得|回忆|说过|聊过|提到|问过|昨天|昨晚|昨夜|前天|上周|上个星期/;
const DAY_OFFSET_RE = { 前天: 2, 上周: 7, 上个星期: 7 };

export function openArchive(dataDir) {
  if (!DatabaseSync) throw new Error('当前 Node 不支持 node:sqlite（需 ≥22.5），归档与检索功能不可用');
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'archive.db'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS msg (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL,
      t INTEGER NOT NULL,
      self INTEGER DEFAULT 0,
      sender TEXT,
      text TEXT,
      keywords TEXT,
      compacted INTEGER DEFAULT 0
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(
      text, keywords, content='msg', content_rowid='id', tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS msg_ai AFTER INSERT ON msg BEGIN
      INSERT INTO msg_fts(rowid, text, keywords) VALUES (new.id, new.text, new.keywords);
    END;
    CREATE TRIGGER IF NOT EXISTS msg_ad AFTER DELETE ON msg BEGIN
      INSERT INTO msg_fts(msg_fts, rowid, text, keywords) VALUES('delete', old.id, old.text, old.keywords);
    END;
    CREATE TRIGGER IF NOT EXISTS msg_au AFTER UPDATE ON msg BEGIN
      INSERT INTO msg_fts(msg_fts, rowid, text, keywords) VALUES('delete', old.id, old.text, old.keywords);
      INSERT INTO msg_fts(rowid, text, keywords) VALUES (new.id, new.text, new.keywords);
    END;
  `);

  // ── 平滑迁移：给 msg 表补 salience / pinned 两列（兼容旧库，不会重建表）────
  // salience=深刻度评分（0=普通，1~10=重要），pinned=1 则永久免于 90 天正文清空。
  // 用 PRAGMA table_info 检查，缺哪列补哪列；旧库的 FTS 触发器不依赖这两列，无需重建。
  const cols = new Set(db.prepare('PRAGMA table_info(msg)').all().map((c) => c.name));
  if (!cols.has('salience')) db.exec('ALTER TABLE msg ADD COLUMN salience INTEGER DEFAULT 0');
  if (!cols.has('pinned')) db.exec('ALTER TABLE msg ADD COLUMN pinned INTEGER DEFAULT 0');
  // mood_tier：消息入站时的情绪档位快照（fish-heart 的 tier，如 angry/wronged/daily），
  // 供状态依赖回忆做加权。可空——读不到情绪信号或旧消息为 NULL。
  if (!cols.has('mood_tier')) db.exec('ALTER TABLE msg ADD COLUMN mood_tier TEXT DEFAULT NULL');
  // uid：发言者 QQ 号（昵称常换、号码不变）。蒸馏写回印象/关系边需要按 uid 归档；可空。
  if (!cols.has('uid')) db.exec('ALTER TABLE msg ADD COLUMN uid TEXT DEFAULT NULL');

  // ── 关系边表：真实记忆网络（人↔人 / 人↔话题 / 人↔教训 / 特征词↔节点）────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS mem_edge (
      src TEXT NOT NULL,
      dst TEXT NOT NULL,
      kind TEXT NOT NULL,
      weight REAL DEFAULT 1.0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (src, dst, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_edge_src ON mem_edge(src, weight DESC);
    CREATE INDEX IF NOT EXISTS idx_edge_dst ON mem_edge(dst, weight DESC);
  `);
  return db;
}

// ── 写入：每条消息正文截断 300 字，同步进 FTS 索引（text + keywords）────────
export function appendMessage(db, { key, t, self, sender, text, salience = 0, pinned = 0, moodTier = null, uid = null }) {
  const body = String(text || '').replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX);
  if (!body) return null;
  const r = db.prepare('INSERT INTO msg (key, t, self, sender, text, salience, pinned, mood_tier, uid) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(String(key), Number(t) || Date.now(), self ? 1 : 0, String(sender || ''), body,
      Math.max(0, Math.min(10, Number(salience) || 0)), pinned ? 1 : 0,
      moodTier ? String(moodTier) : null, uid ? String(uid) : null);
  invalidateSearchCache(); // 新消息入库，清掉旧检索缓存
  return Number(r.lastInsertRowid);
}

/** 给某条消息加分（深刻度）并可选置顶保护；返回是否发生了变更。 */
export function boostMessage(db, id, { delta = 0, pinned = false } = {}) {
  const rid = Number(id);
  if (!rid) return false;
  const row = db.prepare('SELECT salience, pinned FROM msg WHERE id = ?').get(rid);
  if (!row) return false;
  const salience = Math.max(0, Math.min(10, (Number(row.salience) || 0) + (Number(delta) || 0)));
  const p = pinned || Number(row.pinned) === 1 ? 1 : 0;
  db.prepare('UPDATE msg SET salience = ?, pinned = ? WHERE id = ?').run(salience, p, rid);
  return true;
}

// ── 关键词提取（压缩时用）──────────────────────────────────────────────
// 旧版只切孤立 2-gram：>90 天压缩后 keywords 存的是「热干 干面」，而 msg_fts 用
// tokenize='trigram'（要求连续 ≥3 字符），MATCH "热干面" 就再也搜不到这条远古记录。
// 改成「邻接 2-gram 合并」：连续重叠的 2-gram（如「热干」+「干面」共享「干」）沿滑动窗口
// 合并回 3~4 字完整词组，让实体词在压缩后仍能被 trigram 索引召回；剩余高区分度 2-gram
// 作为补充保留（最多 6 个词）。不追求分词精度，够存档检索用。
export function extractKeywords(text, n = 6) {
  const t = String(text || '').replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '');
  if (!t) return [];

  // ① 只收「纯中文」2-gram，统计频次（英文按整词另算）
  const freq = new Map();
  for (let i = 0; i + 1 < t.length; i++) {
    const g = t.slice(i, i + 2);
    if (/^[\u4e00-\u9fff]{2}$/.test(g)) freq.set(g, (freq.get(g) || 0) + 1);
  }
  // 英文连续词也纳入（≥3 字母的 token），保留可检索的英文关键词
  for (const w of t.match(/[a-zA-Z]{3,}/g) || []) {
    const key = w.toLowerCase();
    freq.set(key, (freq.get(key) || 0) + 1);
  }
  if (!freq.size) return [];

  // ② 按频次降序，把「邻接重叠」的 2-gram 合并成 3~4 字完整词组
  const sorted = [...freq.entries()].sort((a, b) => b[1] - a[1]);
  const merged = new Map(); // 合并结果 -> 频次
  const used = new Set();   // 已并入词组的 2-gram，不再单独输出
  const MAX_GROUP = 4;      // 最长合并到 4 字（trigram 覆盖 3 字即够，4 字更稳）
  const MERGE_MIN_FREQ = 2; // 频次 ≥2 才有「连续出现」的合并价值，孤立 1 次的词别硬拼

  for (const [g, f] of sorted) {
    if (used.has(g)) continue;
    if (f < MERGE_MIN_FREQ) continue;
    // 向左/右延展：找与当前片段首/尾字重叠的其它高频 2-gram
    let seq = g;
    let changed = true;
    while (changed && seq.length < MAX_GROUP) {
      changed = false;
      for (const [g2, f2] of sorted) {
        if (used.has(g2)) continue;
        if (f2 < MERGE_MIN_FREQ) continue;
        // 右延：seq 尾字 == g2 首字
        if (g2[0] === seq[seq.length - 1] && !seq.includes(g2[1])) {
          seq = seq + g2[1];
          used.add(g2);
          changed = true;
        }
        // 左延：g2 尾字 == seq 首字
        else if (g2[1] === seq[0] && !seq.includes(g2[0])) {
          seq = g2[0] + seq;
          used.add(g2);
          changed = true;
        }
      }
    }
    used.add(g);
    merged.set(seq, (merged.get(seq) || 0) + f);
  }

  // ③ 输出：合并出的完整词组优先，频次降序；剩余未合并的高区分度 2-gram 兜底
  const out = [...merged.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  for (const [g, f] of sorted) {
    if (out.length >= n) break;
    if (used.has(g)) continue;
    out.push(g);
  }
  return out.slice(0, n);
}

// ── 压缩：超过 N 天（默认 90）的**普通**消息正文清空，只留关键词（关键词仍进 FTS，可搜）──
// pinned=1 的高光/重要消息**永久保留原文**；salience 分级遗忘：3~5 保留 150 天、≥6 保留 365 天。
export function compactArchive(db, now = Date.now(), compactDays = COMPACT_DAYS) {
  const days = Math.max(1, Math.min(3650, Number(compactDays) || COMPACT_DAYS));
  const baseCutoff = now - days * DAY;
  const rows = db.prepare('SELECT id, t, text, salience FROM msg WHERE compacted = 0 AND pinned = 0 AND t < ?').all(baseCutoff);
  const upd = db.prepare('UPDATE msg SET text = ?, keywords = ?, compacted = 1 WHERE id = ?');
  let n = 0;
  for (const r of rows) {
    // 分级遗忘：salience 越高保留越久（配合 recallTextOf 的深刻记忆降级展示）。
    const s = Number(r.salience) || 0;
    const keepDays = s >= 6 ? SALIENCE_KEEP_HIGH : s >= 3 ? SALIENCE_KEEP_MID : days;
    if (Number(r.t) >= now - keepDays * DAY) continue; // 未到它的压缩线，跳过
    const kw = extractKeywords(r.text, 6);
    // 抽不出关键词（纯标点 / 表情 / 单个字母）也要标 compacted=1：
    // 否则它每天都被重新选中、正文永远压不掉，全表扫描也永远省不下。
    upd.run('', kw.join(' '), r.id);
    n++;
  }
  return n;
}

// ── 检索：FTS5（≥3 字）→ 2-gram IDF 打分兜底（2 字）──────────────────
// ── 检索辅助：2-gram 提取（复刻 qq-bridge，含英文词）──────────────────
function toGrams(text) {
  const t = String(text || '').toLowerCase().replace(/[\s\p{P}]/gu, '');
  const set = new Set();
  for (let i = 0; i < t.length - 1; i += 1) set.add(t.slice(i, i + 2));
  for (const w of String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []) set.add(w);
  return set;
}

// 把用户整句消息切成可检索 token（≥2 字，长词优先）
function tokenize(query) {
  return [...new Set(
    String(query || '').split(/[^\u4e00-\u9fffa-zA-Z0-9]+/).filter((x) => x.length >= 2),
  )].sort((a, b) => b.length - a.length).slice(0, 8);
}

// text 与 keywords 各自独立 2-gram，避免 keywords 空格拼接后产生跨边界伪 gram
function gramsOf(e) {
  const set = toGrams(e.text || '');
  if (e.keywords) {
    for (const kw of String(e.keywords).split(/\s+/)) {
      if (!kw) continue;
      for (const g of toGrams(kw)) set.add(g);
    }
  }
  return set;
}

// 进程内检索缓存（30 秒 TTL）：同会话高频触发时避免重复全量打分
const _searchCache = new Map();
function cacheGet(ck) {
  const h = _searchCache.get(ck);
  if (h && Date.now() - h.t < 30000) return h.hits;
  return null;
}
function cacheSet(ck, hits) {
  _searchCache.set(ck, { t: Date.now(), hits });
  if (_searchCache.size > 300) _searchCache.delete(_searchCache.keys().next().value);
}
export function invalidateSearchCache() {
  _searchCache.clear();
}

// 打分兜底：排除最近 N 条（避免把刚说的话当旧话注入），并按 t 倒序限量（避免全量扫描堵 DSH 主进程）
// 曾为 40：兜底池把最近 40 条整段排除，而 FTS 整句查询又只命中「自己」，
// 两个效果叠加 = 「你刚才说的那个」永远搜不到。自引改由调用方按 entry.id 精确剔除
// （whale-memory/index.js 把当前条 id 记在 ev._scratch['whale-memory:selfMsg']），这里不再粗放截断。
const SKIP_RECENT = 0;
const POOL_LIMIT = 2000;

// 深刻度排序加成（线4）：只做排序权重，不参与门槛判定
// （相关性决定「能不能进」，深刻度决定「进了排前面」）。
// 0.4 = salience 满 10 时 +4，约等于一个高区分度词命中，让深刻记忆在同相关度下明显靠前，
// 但不会压过「多个 gram 命中的强相关」。
const SALIENCE_BOOST = 0.4;

// 2-gram IDF 打分（同会话检索与跨群检索共用一份，避免两处阈值漂移）
function gramRank(pool, q, qGrams, gramsCache, df, qWords = new Set()) {
  const idf = (x) => Math.log(1 + pool.length / (1 + (df.get(x) || 0)));
  const fuzzy = /上次|之前|那次|以前/.test(q); // 收窄：不含「那个」
  // 分数门槛不能是绝对值：IDF 随候选池大小缩水，池子里只有 1 条消息时
  // 单个 gram 最高只能得 ln2≈0.69，固定门槛 0.6 会把它判死（以前靠字面 LIKE 兜着）。
  // 取「理论最高分的一半」与基础门槛的较小值，小池子自动放宽，大池子不变。
  const maxScore = [...qGrams].reduce((s) => s + Math.log(1 + pool.length), 0);
  const need = Math.min(
    Math.min((fuzzy ? 1 : 2) * 1.2, qGrams.size * 0.6),
    maxScore * 0.5,
  );
  // 以前的毛病：2 字查询只有 1 个 bigram，门槛 min(2.4, 0.6)=0.6，
  // 比「这个 bigram 条条消息都有」时的 idf 下限 ln2≈0.69 还低 —— 于是命中任何一条，
  // 「我们」「那个」这种词能把一堆不相干的旧话拖进回忆。
  // 这里不按覆盖率卡（长句查询往往只有一两个片段能对上，卡覆盖率会误杀），
  // 而是要求至少有一个匹配到的 gram 是**有区分度**的：出现 ≥3 次且覆盖不超过半个候选池；
  // 2 字查询再严到 30%——它只有这一个 gram，全靠它撑。
  const shortQuery = qGrams.size === 1;
  const isInformative = (x) => {
    const n = df.get(x) || 0;
    if (n < 3) return true; // 只出现过一两次，谈不上「常见」
    const ratio = n / pool.length;
    if (ratio > 0.5) return false;
    return !(shortQuery && ratio > 0.3);
  };
  const scored = [];
  for (const e of pool) {
    const g = gramsCache.get(e);
    if (!g) continue;
    let score = 0;
    let useful = 0;
    for (const x of qGrams) {
      if (!g.has(x)) continue;
      score += idf(x);
      if (isInformative(x)) useful += 1;
    }
    if (!useful) continue;
    if (qWords.size) {
      const lower = `${e.text || ''} ${e.keywords || ''}`.toLowerCase();
      for (const w of qWords) if (lower.includes(w)) score += 3;
    }
    if (score >= need) scored.push({ e, score: score + (Number(e.salience) || 0) * SALIENCE_BOOST });
  }
  return scored;
}

// ── 检索：token 切分 → FTS OR（≥3字）→ 2-gram IDF 打分（唯一兜底）────
export function searchArchive(db, key, query, limit = 3, excludeId = 0, moodTier = null, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const limitN = Math.max(1, Math.min(20, limit));
  // includeRecent：跨场景翻旧账时不能排除「最近 40 条」，否则昨天刚说的话会搜不到。
  // 缓存键必须带上，否则一次带 recent 的结果会污染普通检索。
  const includeRecent = opts?.includeRecent === true;
  // selfOnly：严格口径（只回对方原话）的备用过滤，当前生产链路无任何调用（2026-12-07 定宽松口径）。
  // 保留原因：将来若要切回严格口径，调用处传 { selfOnly: true } 即可，无需重写 SQL 与 JS 双层过滤。
  const selfOnly = opts?.selfOnly === true;
  const ck = `${key}\u0000${q}\u0000${limitN}\u0000${includeRecent ? 'all' : 'recent'}\u0000${selfOnly ? 'self0' : 'any'}`;
  const skip = (list) => (excludeId ? list.filter((e) => Number(e.id) !== Number(excludeId)) : list);
  const cached = cacheGet(ck);
  const hits = cached || _search(db, key, q, limitN, Number(excludeId) || 0, includeRecent, selfOnly);
  if (!cached) cacheSet(ck, hits);
  let out = skip(hits);
  // 状态依赖回忆：当前情绪档位与消息记录档位一致的历史话，稳定排前（临时权重，不落库、不进缓存）。
  // 必须先 slice 复制再排：无 excludeId 时 skip 返回的是缓存里的同一数组，原地 sort 会把
  // 「按当前情绪排过」的顺序写回缓存，污染下一次不带 moodTier 的调用（如 whale_search_history）。
  if (moodTier && out.length > 1) {
    out = out.slice().sort((a, b) => (b.mood_tier === moodTier ? 1 : 0) - (a.mood_tier === moodTier ? 1 : 0));
  }
  return out;
}

function _search(db, key, q, limitN, excludeId = 0, includeRecent = false, selfOnly = false) {
  const tokens = tokenize(q);
  if (!tokens.length) return [];

  // ① FTS OR：≥3 字 token 走 trigram 倒排（整句「上次我们去吃热干面那个店」能拆出「热干面」命中）
  const ftsTokens = tokens.filter((t) => t.length >= 3);
  let ftsHits = [];
  if (ftsTokens.length) {
    const match = ftsTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
    try {
      // 必须在这里就排掉 excludeId：整句查询往往只命中「刚说的这条」，一旦命中就 return，
      // 兜底压根不执行 —— 上层再过滤就只剩空结果，「刚才说的那个」永远想不起来。
      const sql = 'SELECT m.id, m.key, m.t, m.self, m.sender, m.text, m.keywords, m.compacted, m.salience, m.mood_tier FROM msg_fts f'
        + ' JOIN msg m ON m.id = f.rowid WHERE msg_fts MATCH ? AND m.key = ?'
        + (selfOnly ? ' AND m.self = 0' : '')
        + (excludeId ? ' AND m.id != ?' : '') + ' ORDER BY bm25(msg_fts) LIMIT ?';
      const params = excludeId ? [match, String(key), excludeId, limitN] : [match, String(key), limitN];
      ftsHits = db.prepare(sql).all(...params);
      if (ftsHits.length >= limitN) return ftsHits;
    } catch { /* 语法错误走兜底 */ }
  }

  // ② 2-gram IDF 打分兜底：整句 query 与每条消息做二元组重叠加权（keywords 也参与）。
  //    不因 FTS 主路已命中就跳过 —— 否则「30 天内 1 条普通命中」会遮蔽「90 天前被压缩成
  //    2-gram 关键词、FTS trigram 搜不到 3 字词」的远古记忆。兜底池含 compacted 行。
  const all = db.prepare(
    'SELECT id, key, t, self, sender, text, keywords, compacted, salience, mood_tier FROM msg WHERE key = ? ORDER BY t DESC LIMIT ?',
  ).all(String(key), POOL_LIMIT);
  const withoutSelf = excludeId ? all.filter((e) => Number(e.id) !== Number(excludeId)) : all;
  const filteredSelf = selfOnly ? withoutSelf.filter((e) => Number(e.self) === 0) : withoutSelf;
  const pool = includeRecent
    ? filteredSelf
    : filteredSelf.slice(Math.min(SKIP_RECENT, Math.max(0, filteredSelf.length - 5)));
  const qGrams = toGrams(q);
  const scored = [];
  if (qGrams.size >= 1 && pool.length) {
    const df = new Map();
    const gramsCache = new Map();
    for (const e of pool) {
      const g = gramsOf(e);
      if (g.size < 1) continue;
      gramsCache.set(e, g);
      for (const x of qGrams) if (g.has(x)) df.set(x, (df.get(x) || 0) + 1);
    }
    const qWords = new Set(String(q).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
    const ranked = gramRank(pool, q, qGrams, gramsCache, df, qWords);
    ranked.sort((a, b) => b.score - a.score || b.e.t - a.e.t);
    const seen = new Set();
    for (const { e } of ranked) {
      const sig = `${e.sender}|${(e.text || e.keywords || '').slice(0, 20)}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      scored.push(e);
      if (scored.length >= limitN) break;
    }
  }

  // ③ 合并：FTS 命中在前，兜底补召回在后，按 id 去重。
  const merged = [];
  const seenIds = new Set();
  for (const e of [...ftsHits, ...scored]) {
    if (seenIds.has(Number(e.id))) continue;
    seenIds.add(Number(e.id));
    merged.push(e);
    if (merged.length >= limitN) break;
  }
  return merged;
}

// ── 最近消息：给「私聊里刚提了一嘴群里」用，不靠关键词匹配 ──────────
export function recentMessages(db, key, limit = 10, since = 0) {
  if (!db) return [];
  const n = Math.max(1, Math.min(50, Number(limit) || 10));
  return db.prepare(
    `SELECT id, key, t, self, sender, text, keywords, compacted FROM msg
     WHERE key = ? AND t >= ? AND text != '' ORDER BY t DESC LIMIT ?`,
  ).all(String(key), Number(since) || 0, n).reverse();
}

// ── 跨会话检索（私聊翻群记录），同样走 token 切分 + 打分兜底 ──────────
export function searchArchiveAny(db, query, limit = 3, excludeKey = '') {
  const q = String(query || '').trim();
  if (!q) return [];
  const limitN = Math.max(1, Math.min(20, limit));
  const tokens = tokenize(q);
  if (!tokens.length) return [];

  const ftsTokens = tokens.filter((t) => t.length >= 3);
  if (ftsTokens.length) {
    const match = ftsTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
    try {
      const rows = db.prepare(
        `SELECT m.id, m.key, m.t, m.self, m.sender, m.text, m.keywords, m.compacted, m.salience FROM msg_fts f
         JOIN msg m ON m.id = f.rowid WHERE msg_fts MATCH ? AND m.key != ?
         ORDER BY bm25(msg_fts) LIMIT ?`,
      ).all(match, excludeKey, limitN);
      if (rows.length) return rows;
    } catch { /* ignore */ }
  }

  const all = db.prepare('SELECT id, key, t, self, sender, text, keywords, compacted, salience FROM msg WHERE key != ? ORDER BY t DESC LIMIT ?').all(excludeKey, POOL_LIMIT);
  const pool = all.slice(Math.min(SKIP_RECENT, Math.max(0, all.length - 5)));
  const qGrams = toGrams(q);
  if (qGrams.size >= 1 && pool.length) {
    const df = new Map();
    const gramsCache = new Map();
    for (const e of pool) {
      const g = gramsOf(e);
      if (g.size < 1) continue;
      gramsCache.set(e, g);
      for (const x of qGrams) if (g.has(x)) df.set(x, (df.get(x) || 0) + 1);
    }
    const scored = gramRank(pool, q, qGrams, gramsCache, df);
    scored.sort((a, b) => b.score - a.score || b.e.t - a.e.t);
    return scored.slice(0, limitN).map((s) => s.e);
  }

  // 与 searchArchive 同理：字面 LIKE 覆盖的仍是同一批消息，跑它只会把
  // 「命中但太常见」的短查询原样捞回来，还会带出 SKIP_RECENT 排除的最近几条。
  return [];
}

// ── 回忆时的降级展示（复刻 dsh 的三段 → 升级为四段：加「极近期」；salience 分级）────
export function recallTextOf(e, now = Date.now()) {
  if (e.compacted) {
    return e.keywords ? `（只记得这些关键词：${e.keywords}）` : '';
  }
  const age = now - Number(e.t);
  const body = String(e.text || '');
  const deep = (Number(e.salience) || 0) >= DEEP_SALIENCE;
  // 0–48 小时：极近期，尽量完整，接话不断片
  if (age <= RECENT_HOURS * 60 * 60 * 1000) {
    return body.slice(0, RECENT_CHARS);
  }
  // 2–30 天：90 字
  if (age <= FADE_DAYS * DAY) {
    return body.slice(0, FULL_CHARS);
  }
  // 30–90 天：普通 18 字 + 打折提示；深刻记忆（salience≥5）仍保留 60 字
  if (age <= COMPACT_DAYS * DAY) {
    if (deep) return body.slice(0, DEEP_CHARS);
    const short = body.slice(0, FADED_CHARS);
    return short + '（记不清细节了）';
  }
  // >90 天但 pinned 没被压缩（理论上不该到这，除非时间被人为调大）：仍给 90 字
  return body.slice(0, FULL_CHARS);
}

// ── 触发词判断（收窄版）───────────────────────────────────────────────
// 参数第二项是「可识别的人名」数组；元素可以是字符串，也可以是印象对象 {name, aliases}。
// 纳入 aliases（外号/昵称，≥2 字）后，提到外号也能触发联想，不再只认 name。
export function isRecallCue(text, impressionNames = []) {
  const t = String(text || '');
  if (RECALL_CUE_RE.test(t)) return true;
  // 提到印象里的人名/外号（≥2 字）也算「在说某个人」
  return impressionNames.some((n) => {
    if (!n) return false;
    if (typeof n === 'string') return n.length >= 2 && t.includes(n);
    const names = [n.name, ...(Array.isArray(n.aliases) ? n.aliases : [])].filter(Boolean).map(String);
    return names.some((x) => x.length >= 2 && t.includes(x));
  });
}

export function detectDayOffset(text) {
  const t = String(text || '');
  if (/前天/.test(t)) return 2;
  if (/昨天|昨晚|昨夜/.test(t)) return 1;
  if (/上周|上个星期/.test(t)) return 7;
  return 0;
}

// 按「昨天/前天/上周」取那一天的原话
export function searchByDay(db, key, daysAgo = 1, limit = 15) {
  const target = new Date();
  target.setHours(0, 0, 0, 0);
  target.setDate(target.getDate() - Math.max(0, Number(daysAgo) || 1));
  const start = target.getTime();
  const end = start + DAY;
  return db.prepare(
    `SELECT id, key, t, self, sender, text, keywords, compacted FROM msg
     WHERE key = ? AND t >= ? AND t < ? AND text != '' ORDER BY t ASC LIMIT ?`,
  ).all(String(key), start, end, Math.max(1, limit));
}

// ── 关系边表 mem_edge：真实记忆网络（零大模型调用，纯规则生长）────────────────
// src/dst 是节点 id：'qq:<uid>'（人）、'topic:<id>'（话题）、'lesson:<id>'（教训）、
// 'kw:<特征词>'（特征词）。kind：co_occur(人↔人) | belongs(人↔话题/教训) |
// relates(特征词↔人/教训) | alias(人↔外号)。

/** 无向边读写：保证 (src,dst) 与 (dst,src) 视为同一条，按 kind 主键唯一。 */
function edgeKey(a, b) { return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`; }

/** 给一条边加权重（幂等，不存在则插入）。weight 可为负（衰减）。 */
export function bumpEdge(db, src, dst, kind, delta = 1.0) {
  if (!db || !src || !dst) return;
  const now = Date.now();
  const [a, b] = src <= dst ? [src, dst] : [dst, src];
  const row = db.prepare('SELECT weight FROM mem_edge WHERE src = ? AND dst = ? AND kind = ?').get(a, b, kind);
  if (row) {
    db.prepare('UPDATE mem_edge SET weight = ?, updated_at = ? WHERE src = ? AND dst = ? AND kind = ?')
      .run(Math.max(0, Number(row.weight) + delta), now, a, b, kind);
  } else {
    db.prepare('INSERT INTO mem_edge (src, dst, kind, weight, updated_at) VALUES (?,?,?,?,?)')
      .run(a, b, kind, Math.max(0, delta), now);
  }
}

/** relates 边：特征词 ↔ 人/教训。写印象/教训时，把文本里的特征词与所属对象连边，
 *  让「提到某特征词 → 联想到人/教训」的语义联想腿落地（spreadActivate 种子可含 kw:*）。
 *  复用 extractKeywords 抽词，零额外模型调用；返回连边条数。 */
export function linkRelates(db, text, node) {
  if (!db || !node || !String(text || '').trim()) return 0;
  const kws = extractKeywords(text, 6);
  let n = 0;
  for (const kw of kws) {
    if (String(kw).length >= 2) {
      bumpEdge(db, `kw:${kw}`, node, 'relates', 1);
      n += 1;
    }
  }
  return n;
}

/** 两跳扩散激活：从一组种子节点出发，沿 mem_edge 找权重最高的邻居，返回联想节点。
 *  timeDecay：边越旧越弱（14 天半衰期）；recallBonus：邻居的 recalledCount 加成（>0 表示常被想起）。
 *  返回 [{ node, kind, weight, score }] 按 score 降序。 */
export function spreadActivate(db, seeds, { topK = 2, minScore = 0, now = Date.now(), recallBonusOf } = {}) {
  if (!db || !seeds || !seeds.length) return [];
  const HALF_LIFE = 14 * DAY;
  const acc = new Map(); // node -> { kind, weight, score }
  for (const seed of seeds) {
    const rows = db.prepare(
      'SELECT src, dst, kind, weight, updated_at FROM mem_edge WHERE src = ? OR dst = ? ORDER BY weight DESC',
    ).all(seed, seed);
    for (const r of rows) {
      const neighbor = r.src === seed ? r.dst : r.src;
      const age = Math.max(0, now - Number(r.updated_at));
      const decay = 1 / (1 + age / HALF_LIFE);
      const bonus = recallBonusOf ? (Number(recallBonusOf(neighbor)) || 0) : 0;
      const score = Number(r.weight) * decay * (1 + bonus * 0.5);
      if (score < minScore) continue;
      const prev = acc.get(neighbor);
      if (!prev || score > prev.score) acc.set(neighbor, { node: neighbor, kind: r.kind, weight: Number(r.weight), score });
    }
  }
  return [...acc.values()].sort((a, b) => b.score - a.score).slice(0, topK);
}

/** 每日衰减：所有人↔人 co_occur 边乘以 0.98（缓慢自然衰减，保留常联系的人）。返回衰减条数。 */
export function decayCoOccurEdges(db, factor = 0.98) {
  if (!db) return 0;
  const info = db.prepare('UPDATE mem_edge SET weight = weight * ? WHERE kind = ?').run(Number(factor) || 0.98, 'co_occur');
  return Number(info?.changes) || 0;
}

