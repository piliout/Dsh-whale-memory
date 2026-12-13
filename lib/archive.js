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
import { formatDay, addDays, dayRange } from './diary.js';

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

  // busy_timeout 必须排第一：切 WAL 需要独占锁，若库正被别的进程（build-graph.mjs / 旧实例未退出）
  // 打开，会直接抛 SQLITE_BUSY，busy handler 还没装上就晚了。
  // 切模式单独 try：万一这次拿不到独占锁，也不能让整个归档不可用（沿用旧 journal_mode 即可，
  // 下次重启再切）。索引创建不依赖 journal_mode，失败才真该抛。
  // 两条复合索引覆盖全部高频查询：(key, t) 检索/按天取/写日记；(compacted, pinned, t) 压缩扫描。
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
    `);
  } catch { /* 拿不到独占锁：保持原有 journal_mode，不影响读写 */ }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_msg_key_t ON msg(key, t DESC);
    CREATE INDEX IF NOT EXISTS idx_msg_compact ON msg(compacted, pinned, t);
  `);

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
  invalidateSearchCache(String(key)); // 只失效本会话的检索缓存（原来全清，活跃群里缓存等于没有）
  return Number(r.lastInsertRowid);
}

/** 给某条消息加分（深刻度）并可选置顶保护；返回是否发生了变更。 */
export function boostMessage(db, id, { delta = 0, pinned = false } = {}) {
  const rid = Number(id);
  if (!rid) return false;
  const row = db.prepare('SELECT key, salience, pinned FROM msg WHERE id = ?').get(rid);
  if (!row) return false;
  const salience = Math.max(0, Math.min(10, (Number(row.salience) || 0) + (Number(delta) || 0)));
  const p = pinned || Number(row.pinned) === 1 ? 1 : 0;
  db.prepare('UPDATE msg SET salience = ?, pinned = ? WHERE id = ?').run(salience, p, rid);
  // salience 会参与打分（SALIENCE_BOOST），缓存里存的是旧分数 → 改完必须失效本会话
  invalidateSearchCache(String(row.key || ''));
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

  // ③ 单次出现的 3~4 字中文实体词补充：按常见虚词/连接字切分连续中文片段，
  //    把长度为 3~4 字的片段（或 5~8 字片段的前 3~4 字）纳入候选，确保单次出现的实体词在压缩后仍能被 trigram 命中。
  const STOP_CHARS = /[的了是在我你他她它和去来吃喝看说到这那有没都很人好把被让给从向跟对]/;
  const phrases = [];
  for (const seg of String(text || '').split(/[^\u4e00-\u9fff]+/)) {
    for (const chunk of seg.split(STOP_CHARS)) {
      if (chunk.length >= 3 && chunk.length <= 4) phrases.push(chunk);
      else if (chunk.length > 4) phrases.push(chunk.slice(0, 4));
    }
  }

  // ④ 输出：合并出的完整词组优先，其次单次 3~4 字实体片段，最后剩余高区分度 2-gram 兜底
  const out = [...merged.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  for (const ph of phrases) {
    if (out.length >= n) break;
    if (!out.some((x) => x.includes(ph) || ph.includes(x))) out.push(ph);
  }
  for (const [g] of sorted) {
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
  // 包事务：每条 UPDATE 都会触发 msg_au 做 FTS delete+insert，压缩几千条时逐条提交慢一个数量级
  db.exec('BEGIN');
  try {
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
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
    throw e;
  }
  if (n) invalidateSearchCache(); // 正文/关键词变了，跨会话检索结果也要作废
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
/**
 * 失效检索缓存。
 * @param {string} [key] 传入会话 key 时只删该会话的条目（appendMessage / boostMessage 走这条）；
 *                       不传 = 全清（压缩、迁移等整库变更用）。
 */
export function invalidateSearchCache(key) {
  if (!key) { _searchCache.clear(); return; }
  const prefix = `${String(key)}\u0000`;
  for (const ck of _searchCache.keys()) {
    if (ck.startsWith(prefix)) _searchCache.delete(ck);
  }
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
const RECENCY_BOOST = 0.6; // 温和的时间近因加成：半衰期 30 天，不压倒强相关与高 salience

function recencyBonus(t, now = Date.now()) {
  const ageDays = Math.max(0, (now - (Number(t) || 0)) / DAY);
  return RECENCY_BOOST / (1 + ageDays / 30);
}

// 统一融合重排：把 FTS5 主路与 2-gram 兜底放到同一尺度（相关度 + salience + recency），并去重刷屏
function mergeAndRankHits(ftsHits, gramRanked, limitN, now = Date.now()) {
  const byId = new Map();
  ftsHits.forEach((e, idx) => {
    const id = Number(e.id);
    const ftsScore = Math.max(0.5, 6 - idx * 0.25);
    const total = ftsScore + (Number(e.salience) || 0) * SALIENCE_BOOST + recencyBonus(e.t, now);
    byId.set(id, { e, score: total });
  });
  for (const item of gramRanked) {
    const id = Number(item.e.id);
    const total = item.score + recencyBonus(item.e.t, now);
    const prev = byId.get(id);
    if (!prev || total > prev.score) byId.set(id, { e: item.e, score: total });
  }
  const ranked = [...byId.values()].sort((a, b) => b.score - a.score || Number(b.e.t) - Number(a.e.t));
  const out = [];
  const seenSig = new Set();
  for (const { e } of ranked) {
    const sig = `${e.sender}|${(e.text || e.keywords || '').slice(0, 20)}`;
    if (seenSig.has(sig)) continue;
    seenSig.add(sig);
    out.push(e);
    if (out.length >= limitN) break;
  }
  return out;
}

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
  // excludeId 必须进键：_search 是「在 SQL 里先排除该 id 再 LIMIT」，不同 excludeId 的结果集
  // 本身就不一样。原来缺这一项，30 秒内同文本第二次检索会命中上一次的缓存 → skip 再排掉
  // 当前条 → 比 limit 少一条，且上一条明明不该被排除。
  const ck = `${key}\u0000${q}\u0000${limitN}\u0000${includeRecent ? 'all' : 'recent'}\u0000${selfOnly ? 'self0' : 'any'}\u0000${Number(excludeId) || 0}`;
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

  // ① FTS OR：≥3 字 token 走 trigram 倒排（多取候选供 salience + recency 统一重排）
  const ftsTokens = tokens.filter((t) => t.length >= 3);
  let ftsHits = [];
  const ftsLimit = Math.max(limitN * 3, 12);
  if (ftsTokens.length) {
    const match = ftsTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
    try {
      // 必须在这里就排掉 excludeId：整句查询往往只命中「刚说的这条」，一旦命中就 return，
      // 兜底压根不执行 —— 上层再过滤就只剩空结果，「刚才说的那个」永远想不起来。
      const sql = 'SELECT m.id, m.key, m.t, m.self, m.sender, m.text, m.keywords, m.compacted, m.salience, m.mood_tier FROM msg_fts f'
        + ' JOIN msg m ON m.id = f.rowid WHERE msg_fts MATCH ? AND m.key = ?'
        + (selfOnly ? ' AND m.self = 0' : '')
        + (excludeId ? ' AND m.id != ?' : '') + ' ORDER BY bm25(msg_fts) LIMIT ?';
      const params = excludeId ? [match, String(key), excludeId, ftsLimit] : [match, String(key), ftsLimit];
      ftsHits = db.prepare(sql).all(...params);
    } catch { /* 语法错误走兜底 */ }
  }

  // ② 2-gram IDF 打分兜底：整句 query 与每条消息做二元组重叠加权（keywords 也参与）。
  //    如果 FTS 已经命中足够且非模糊长尾（≥ limitN * 2），仍可跳过全池扫描以保性能；
  //    否则跑 2-gram 兜底补召回压缩行与短词，最后统一按相关度 + salience + recency 融合排序。
  let ranked = [];
  if (ftsHits.length < limitN * 2) {
    const all = db.prepare(
      'SELECT id, key, t, self, sender, text, keywords, compacted, salience, mood_tier FROM msg WHERE key = ? ORDER BY t DESC LIMIT ?',
    ).all(String(key), POOL_LIMIT);
    const withoutSelf = excludeId ? all.filter((e) => Number(e.id) !== Number(excludeId)) : all;
    const filteredSelf = selfOnly ? withoutSelf.filter((e) => Number(e.self) === 0) : withoutSelf;
    const pool = includeRecent
      ? filteredSelf
      : filteredSelf.slice(Math.min(SKIP_RECENT, Math.max(0, filteredSelf.length - 5)));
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
      const qWords = new Set(String(q).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
      ranked = gramRank(pool, q, qGrams, gramsCache, df, qWords);
    }
  }

  // ③ 统一重排融合（FTS + 2-gram 兜底，含 salience 与 recency，按 id 与内容签名去重）
  return mergeAndRankHits(ftsHits, ranked, limitN, Date.now());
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

// ── 跨会话检索（私聊翻群记录），与 _search 同一套「FTS → 2-gram 兜底 → 按 id 合并」──────
// 2026-12-08 对齐修复：原来 FTS 命中 1 条就 return（不足 limitN 也不补）、gramRank 漏传 qWords
// （跨会话搜英文词少 +3 加权）、SELECT 缺 mood_tier。现在与 _search 行为一致。
export function searchArchiveAny(db, query, limit = 3, excludeKey = '') {
  const q = String(query || '').trim();
  if (!q) return [];
  const limitN = Math.max(1, Math.min(20, limit));
  const tokens = tokenize(q);
  if (!tokens.length) return [];

  const ftsTokens = tokens.filter((t) => t.length >= 3);
  let ftsHits = [];
  const ftsLimit = Math.max(limitN * 3, 12);
  if (ftsTokens.length) {
    const match = ftsTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
    try {
      ftsHits = db.prepare(
        `SELECT m.id, m.key, m.t, m.self, m.sender, m.text, m.keywords, m.compacted, m.salience, m.mood_tier FROM msg_fts f
         JOIN msg m ON m.id = f.rowid WHERE msg_fts MATCH ? AND m.key != ?
         ORDER BY bm25(msg_fts) LIMIT ?`,
      ).all(match, excludeKey, ftsLimit);
    } catch { /* 语法错误走兜底 */ }
  }

  let ranked = [];
  if (ftsHits.length < limitN * 2) {
    const all = db.prepare(
      'SELECT id, key, t, self, sender, text, keywords, compacted, salience, mood_tier FROM msg WHERE key != ? ORDER BY t DESC LIMIT ?',
    ).all(excludeKey, POOL_LIMIT);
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
      const qWords = new Set(String(q).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
      ranked = gramRank(pool, q, qGrams, gramsCache, df, qWords);
    }
  }

  return mergeAndRankHits(ftsHits, ranked, limitN, Date.now());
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

/** 「昨天/前天/上周」或「X号」→ 距今天数（0 = 不按日期检索）。
 *  2026-12-08 从 index.js 的五层内联闭包里抽出：原来既没法单测，又用宿主系统时区算「今天」，
 *  跨月还用 `delta += 30` 硬凑（29/30/31 天的月份差 1~2 天）。现在按 timeZone 的日历日 +
 *  Date.UTC 精确算差，非法日期（如 2 月 30 号）返回 0。 */
export function dayOffsetOf(text, { now = Date.now(), timeZone = 'Asia/Shanghai' } = {}) {
  const t = String(text || '');
  const off = detectDayOffset(t);
  if (off) return off;
  const m = t.match(/(\d{1,2})号/);
  if (!m) return 0;
  const want = Number(m[1]);
  if (!Number.isFinite(want) || want < 1 || want > 31) return 0;
  const [ty, tm, td] = formatDay(now, timeZone).split('-').map(Number);
  const todayUtc = Date.UTC(ty, tm - 1, td);
  let ref = Date.UTC(ty, tm - 1, want);
  if (new Date(ref).getUTCDate() !== want || want > td) {
    // 本月没有这一天，或本月这天还没到 → 取上个月的同一天
    ref = Date.UTC(ty, tm - 2, want);
    if (new Date(ref).getUTCDate() !== want) return 0; // 上个月也没有这个日子
  }
  const delta = Math.round((todayUtc - ref) / 86400000);
  return delta >= 0 && delta <= 31 ? delta : 0;
}

// 按「昨天/前天/上周」取那一天的原话。
// 2026-12-08 修复三点：
//   ① 切天改用 diary.js 的 timeZone（原来依赖宿主 OS 时区，UTC 服务器上整体偏 8 小时）；
//   ② 改 ORDER BY t DESC 取「最近 N 条」再 reverse（原来 ASC 取的是当天最早 N 条，晚上问必踩空）；
//   ③ SELECT 补 salience / mood_tier（下游 recallTextOf 靠 salience 判「深刻记忆」档，
//      缺了会让 30~90 天的深刻回忆退化成 18 字「记不清细节了」）。
export function searchByDay(db, key, daysAgo = 1, limit = 15, timeZone = 'Asia/Shanghai', now = Date.now()) {
  const today = formatDay(now, timeZone);
  const targetDay = addDays(today, -Math.max(0, Number(daysAgo) || 1));
  const [start, end] = dayRange(targetDay, timeZone);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
  return db.prepare(
    `SELECT id, key, t, self, sender, text, keywords, compacted, salience, mood_tier FROM msg
     WHERE key = ? AND t >= ? AND t < ? AND text != '' ORDER BY t DESC LIMIT ?`,
  ).all(String(key), start, end, Math.max(1, limit)).reverse();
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

/** alias 边：人 ↔ 外号/别名，补齐关系网中别名索引。 */
export function linkAliases(db, uid, aliases = []) {
  if (!db || !/^\d{4,12}$/.test(String(uid || '').trim())) return 0;
  let n = 0;
  for (const a of Array.isArray(aliases) ? aliases : []) {
    const al = String(a || '').trim();
    if (al.length >= 2) {
      bumpEdge(db, `qq:${String(uid).trim()}`, `alias:${al}`, 'alias', 1);
      n += 1;
    }
  }
  return n;
}

/** 读取权重最高的关系边（供 3D 图谱等可视化消费，过滤极低权重噪声边）。 */
export function getTopEdges(db, limit = 200) {
  if (!db) return [];
  const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
  return db.prepare(
    'SELECT src, dst, kind, weight, updated_at FROM mem_edge WHERE weight >= 0.3 ORDER BY weight DESC LIMIT ?',
  ).all(lim);
}

/** 每日衰减：所有人↔人 co_occur 边乘以 0.98（缓慢自然衰减，保留常联系的人）。返回衰减条数。 */
export function decayCoOccurEdges(db, factor = 0.98) {
  if (!db) return 0;
  const info = db.prepare('UPDATE mem_edge SET weight = weight * ? WHERE kind = ?').run(Number(factor) || 0.98, 'co_occur');
  return Number(info?.changes) || 0;
}

