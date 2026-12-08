# whale-memory

给 **dsh-onebot-qq** 的记忆子插件：复刻 qq-bridge socialV2 的记忆模型，让 DSH 摆脱 qq-bridge、直接把记忆注入 DSH。v0.5.0 起按**类脑三系统**（杏仁核·情绪门控 / 海马体·巩固蒸馏 / 皮层·语义网络）升级，把记忆从「扁平归档」变成「情绪贯穿的巩固流水线」。

## 宿主要求（先看这条，装错宿主等于没装）

| 项 | 要求 |
|---|---|
| 宿主插件 | [`YUsaltyfish/dsh-onebot-qq`](https://github.com/YUsaltyfish/dsh-onebot-qq)（微内核 + 子插件，契约 `CONTRACT_VERSION = 1`） |
| **不是** | npm 上的同名包 `dsh-onebot-qq@0.10.x`（那是 `mario841859784/dsh-onebot`，单体 `lib/` 架构：**没有** `plugins/` 目录，也没有 `passive-tap` / `before-turn` / `bot.registerTool`，本插件不会被发现和加载） |
| DSH | `>= 0.2.1-rc.2 < 0.3.0`（实测 0.2.2-rc.3 可用） |
| Node | `>= 22.5`（`node:sqlite` 从 22.5 才有）；FTS5 需 `trigram`（SQLite 3.34+；实测 Node 24.20 自带 3.53 通过）。**低于 22.5 也能装**：归档/检索会自动停用，结构化记忆照常，日志里会说明原因 |
| 操作系统 | Windows / Linux / macOS 均可（实测 Windows 通过） |
| 协议端 | 任意 OneBot v11 实现（SnowLuma / NapCat / Lagrange / LLOneBot…），需开正向 WebSocket + HTTP API |

**所需 dsh 插件**：
- **必备**：`dsh-onebot-qq`（上面的 fork，0.1.2）—— whale-memory 挂在它的微内核上，靠它收发 QQ，缺了它本插件不会被发现。
- **可选**：`dsh-onebot-qq-opsgate` —— 把 `ops_*` / agent-team / MCP 资源类工具从 QQ 会话摘掉，减小 token 消耗、降低群聊误调工具的风险。
- **可选（情绪门控信号源）**：`mood`（心情/fish-heart 情绪状态机）。whale-memory 的情绪门控**只读**它写到 `bot.shared.moodState` 的情绪快照，不自己感知情绪；不装 mood 则情绪门控退化为「全 0」，记忆照常工作。

## 分发 / 上架

这是 **dsh-onebot-qq 的子插件**（不是独立 DSH 插件，不能 `dsh plugin add` 直接装），分发方式：

1. `git clone` 本仓库到本地；
2. 把整个 `whale-memory/` 目录复制（或软链）进 dsh-onebot-qq 源码仓库的 `plugins/` 下（目录名必须等于 `id`，即 `whale-memory`）；
3. 重载 dsh-onebot-qq 或重启 DSH。

> ⚠️ 别把 `whale-memory.json` / `archive.db` 提交进仓库——它们是运行时数据，含真实聊天记录与群友 QQ 号（`.gitignore` 已排除）。

## 安装

1. **装宿主 fork**（两者同名，先移除 npm 那个再装 GitHub 的，避免 pnpm 版本冲突）：
   - GUI：设置 → 插件 → 填 `github:YUsaltyfish/dsh-onebot-qq`
   - CLI：`dsh plugin --profile desktop add github:YUsaltyfish/dsh-onebot-qq`
   - ⚠️ profile 要选**当前在用的那个**（本机 `DSH_PROFILE=desktop`）。装到别的 profile 里，界面里既看不到也不生效。
2. **放子插件**：把整个 `whale-memory/` 目录放进宿主包的 `plugins/` 下（`plugins/<id>/index.js` 自动发现，`id` 必须等于目录名）。
3. **迁移旧数据**（只读 qq-bridge，不写回）：
   ```bash
   node migrate.mjs "D:/AI-deepseek/qq-bridge/state" "<DSH_HOME>/dsh-onebot-qq/whale-memory/whale-memory.json"
   ```
   归档（`chat-archive.jsonl`）会一并迁进同目录的 `archive.db`（FTS5 索引同时建好；7.7 万条约 22 MB / 2 秒）。
4. 在宿主里重载插件或重启 DSH，控制台「QQ 控制台 → 模块」里应出现「鲸鱼记忆」。

> 与 qq-bridge **不能同时接同一个 OneBot 端口**：两个客户端抢一条 WS，会重复回复或握手失败。切换前先停 `node src/bridge.js`。

## 类脑记忆升级（v0.5.0）—— 三根筋总览

参照人脑三系统 + 互补学习系统（CLS，McClelland 1995），把记忆拆成三层协同：

| 根筋 | 对应脑区 | 做什么 | 落地 |
|---|---|---|---|
| 第一根 | **杏仁核**（情绪门控） | 情绪自动给消息打深刻度（salience）、深刻度参与召回排序与分级遗忘、状态依赖回忆（难过时优先想起难过的记忆） | `lib/archive.js` + `index.js` |
| 第二根 | **海马体**（巩固蒸馏） | 群聊夜间蒸馏：信息价值打分 → 模型精炼 → 写回印象（把「嘈杂群聊」沉淀成「长期事实」） | `lib/consolidate.js`（新）+ `index.js` |
| 第三根 | **皮层**（语义网络） | relates 边（特征词↔人/教训）+ 印象去重 + 分级遗忘（越深刻忘得越慢） | `lib/archive.js` + `lib/memory.js` |

核心心智模型：**mood 是「调制器」不是「写入者」**——它从不直接写任何记忆，只通过 `bot.shared.moodState` 提供情绪信号，写不写、写多牢由 whale-memory 决定。情绪对三根筋的影响递减：杏仁核 S（唯一信号源）＞ 海马体 B（辅助信号）＞ 皮层 C（间接传导）。

记忆权重分**两条腿**（防止情绪抖动污染记忆库）：

- **持久权重（salience）**：只在「越过显著性门限」的高唤起情绪事件时单调累积（封顶 10），决定「记多牢、压不压、遗忘多快」。
- **临时权重（状态依赖回忆）**：检索时按当前情绪给「情绪一致的历史记忆」临时加分，**只在当次检索内生效、不落库不进缓存**。

详见下文「情绪门控」和「群聊夜间蒸馏」两节。

## 记忆分类与作用域

| 类别 | 作用域 | 遗忘机制 |
|---|---|---|
| 话题 topic | 会话级（`group:群号` / `private:QQ号`） | 超 N 天不注入（默认 3，控制台可调），数据保留 |
| 念头 thought | 会话级 | 带 `expiresAt`，过期不注入 |
| 群友印象 impression | **全局跨会话**（按 QQ 号归档） | 拆「核心老友池 + 活跃池」双轨淘汰（见下）；占位单独一本账，不挤真实名额 |
| 教训 lesson | **跨群共用** | 上限 50 条；含可选 `milestone`（群大事记）、`dueDate`（约定到期日）与 `recalledCount`（被回忆次数）字段 |
| 日记 diary | **只私聊** | 最近 30 篇进注入 |
| 蒸馏标记 consolidated | 进程持久状态 | 记「某天已蒸馏过」，防夜间蒸馏重复触发（内部键，不对模型暴露） |

## 群印象怎么长出来的

两段，都不碰主对话上下文：

- **实时触点**（`impressionRealtime`）：每条群消息只做加法——已知的人 `interactionCount+1`、`lastSeenAt` 刷新；新面孔先攒着，**发满 2 条**才建一条「新面孔，待观察」占位，避免一次性路人把名额挤爆。
- **定时整理**（`impressionDigest`）：攒够 `impressionEveryMessages` 条、或超过 `impressionEveryMinutes` 分钟（谁先到算谁），把这段群聊喂给后台模型，只让它给**有明确新信息**的人写印象，一次最多 5 个。整理期间群里还在说话也不会误删——只清真正喂进模型的那一段。
- **空壳优先补写**：整理时会把这些还挂着「待观察」的人列给模型，这段聊天里真提到他们就优先写，不用等他们下次再说话。

### 名额与淘汰（v0.4.0 起：核心 + 活跃双轨）

印象分三本账，互不挤占：

| 池子 | 上限 | 谁在里面 | 淘汰规则 |
|---|---|---|---|
| 核心老友池 | `maxImpressions × 40%`（默认 20，最少 5） | 互动 ≥30 次，或主人显式 `coreFlag`/`isOwner` 标记的人 | **不看时间**：只按「历史互动次数 + 被回忆次数」末位淘汰，潜水再久也不被踢 |
| 活跃池 | `maxImpressions − 核心池`（默认 30，最少 10） | 写过具体内容、但互动还不够核心门槛的人 | 按价值分（见下）末位淘汰，对新群友保持敏感 |
| 占位 | `maxImpressions × 40%`，最少 10 | 只有「新面孔，待观察」的人 | 21 天没写出内容就清掉 |

活跃池淘汰按价值分，不按「来没来过」：

```
score = (互动次数 + 1) × 1/(1 + 未露面天数/14) × (占位 ? 0.5 : 1)
```

- **半衰期 14 天**：两周不露面权重减半，一个月剩三分之一。
- **占位打对折**：没内容的空壳优先给有内容的人让位，但互动特别多的活跃新人仍留得住。
- **核心老友不被潜水挤走**：互动上百次的老友即使几个月没露面，也不会被刚来的水群新人挤出名额——这是 v0.4.0 从单池改双池的核心动机。

> 旧规则是「只见过一面且 7 天未出现」优先淘汰、其余按 `lastSeenAt` 排。它会把「互动 200 次但 5 天没来」的人排在「互动 3 次、3 天前来过」的人前面删掉，也拦不住空壳占满名额。

## 消息归档 + 自动回忆

- **归档**：每条入站消息正文截断 300 字进 SQLite `msg` 表 + FTS5（`text` + `keywords` 双列，`trigram`）。**机器人自己说的话也归档**（`bot.onAfterSend`，`self:1`），否则「我上次说过什么」永远想不起来。每条消息还带 `salience`（深刻度）、`pinned`（免压缩）、`mood_tier`（入站情绪档位快照）、`uid`（发言人 QQ 号）四个附列。
- **检索四段式**：token 切分 → FTS `OR`（≥3 字）→ **2-gram IDF 打分**（`excludeId` 精确剔除刚说的话、`POOL_LIMIT=2000` 限量、30 秒进程内缓存）→ 合并去重。**FTS 命中不足时继续走兜底补召回**，避免近期 1 条普通消息遮蔽远古记忆。
- **四级降级展示**（`recallTextOf`）：
  - 0–48 小时：原文前 240 字（极近期，接话不断片）
  - 2–30 天：原文前 90 字
  - 30–90 天：打折到 18 字 +「记不清细节了」；**salience ≥5 的深刻记忆保留 60 字**（越重要记得越完整）
  - >90 天（`archiveDays` 默认 90）：正文清空、只留关键词（关键词仍参与打分与 FTS，仍可搜）
- **90 天压缩不伤检索**（v0.4.0 修复）：压缩时用「邻接重叠合并」保留 3~4 字完整词组（如「热干面」而非「热干 干面」），实体词压缩后仍能被 `trigram` FTS5 索引召回。
- **深刻记忆免压缩**：`pinned=1` 的高光消息永久保留原文；写 `lesson` 时自动把本会话最近 5 条原文标 `pinned=1`。
- **分级遗忘**（v0.5.0）：压缩线按 salience 分档——salience 0~2 走 `archiveDays`（90 天）；3~5 保留 150 天；≥6 保留 365 天。**越深刻忘得越慢**。
- **自动回忆触发词（已收窄）**：`上次/之前/那次/以前/记得/回忆/说过/聊过/提到/问过/昨天/昨晚/昨夜/前天/上周/上个星期` + 印象里的人名/**外号**（≥2 字，`aliases` 也认）。**不含**「那个/有没有/是不是」，避免每句都触发检索。
- **跨会话回忆（2026-11-19）**：私聊里问「上次群里说的…」时，本会话搜完再跨会话补一轮（`searchArchiveAny`，最多 2 条），行首标 `【群里】` / `【别的会话】`；群聊不做反向跨查，避免把私聊内容带进群。

## 情绪门控（杏仁核，v0.5.0）

whale-memory **只读** `bot.shared.moodState`（mood/fish-heart 情绪状态机的 7 维情绪 + 档位），不自己写情绪感知，零重复代码：

- **高唤起打点**：mood 档位命中 `angry` / `afraid` / `wronged` / `avoidant` 时，归档该条消息自动 `salience=3`（`salienceOf`）。「生气/难过时说的话」记得更牢。
- **状态依赖回忆**：检索时把「当前情绪档位」作为上下文，历史里「情绪一致时编码的记忆」临时加分排前（`searchArchive` 的 `moodTier` 参数）。**只排序、不落库、不进缓存**，情绪回落即消失。
- **深刻度参与召回排序**：`salience` 过相关性门槛后作排序加成（`SALIENCE_BOOST=0.4`），重要记忆排前面，但不参与「能不能进」的门槛判定。

> 情绪信号是「上一轮」快照（mood 的 `passive-tap` 刷新共享槽后，whale-memory 归档读的是最新一次感知的结果），对「状态依赖回忆」这种慢变量够用。

## 群聊夜间蒸馏（海马体，v0.5.0）

每天到 `diaryTime`（默认 23:55）把当天群聊「巩固」成印象——这是从「会忘」到「会成长」的质变。**三层漏斗**，噪声在进模型之前就被规则砍掉：

1. **① 规则预筛（零 token）**：`scoreMessageValue` 给每条群聊打「信息价值分」——相关性（提到她/被 @，+3）+ 约定信号（约定/答应/说好/承诺/保证/下次/以后，+3）+ 信息密度（长消息/含数字日期，+2）+ 情绪唤起（salience≥3，+2，只作辅助）。**广告链接直接 0 分、纯表情/单字/打招呼是噪声、问句不加分**。全天几百条 → 阈值 ≥3 取 top ≤15 条候选。
2. **② 模型精炼**：`buildDistillPrompt` 把候选 + 每条上文喂给后台模型（`runIsolatedTask`，name「群聊蒸馏」），任务钉死成「最多挑 3 条值得长期记的**新事实**，每条必须带证据 id，没有就输出空数组，不许硬凑」。**不自由学习、不脑补**。
3. **③ 写回去重**：`parseDistillResult` 容错解析（无证据丢弃）→ `dedupeFacts` 与已有印象/教训去重（字符重叠 ≥0.6 判重复，方向是「宁可少记不可记错」）→ `appendMemory` 写印象 + `linkRelates` 连特征词边。

关键约束：

- **候选排除机器人自己的话**（`self=0`），她回复里的「大肥鱼/鲸宝」不会占名额。
- **写回靠证据反查**：模型给不出 uid 时，用 evidence（消息 id）正则抽数字反查候选消息的 `uid`/`sender` 补全——模型输出「证据id:123」也能对上。
- **一天只跑一次**：`state.consolidated[date]` 判重（照日记 `state.diary[date]` 模式），成功（含 0 条）就记标记并落盘；否则定时器每 60 秒一跳、模型 4 秒返回，会在 23:55~23:59 重复烧 2~5 次。
- **候选不足不烧 token**：当天候选 <3 条直接跳过。
- **历史消息 uid 为 NULL**（数据迁移）：新装/升级后当天旧消息无法写回印象，新归档的消息带上 uid 后自然恢复。

配置：`consolidateEnabled`（默认**关**）+ `selfAliases`（她的别名，逗号分隔）。

## 关系网络与两跳联想（v0.4.0 起）

在 `archive.db` 里多了一张 `mem_edge` 边表，记录真实关系（**零大模型调用，纯规则生长**）：

| 边类型 | 含义 | 生长规则 |
|---|---|---|
| `co_occur` | 人 ↔ 人 | 同群 3 分钟内两人交替发言，双向边 +0.5；每日 ×0.98 缓慢衰减 |
| `belongs` | 人 ↔ 话题/教训 | 写 `lesson` 时，把最近发言的群友与该教训连边 +2 |
| `relates` | 特征词 ↔ 人/教训 | 印象 `traits` 词、教训关键词与所属对象连边（`linkRelates`，v0.5.0 落地） |

收到消息时，`before-turn` 做**两跳扩散激活**（`spreadActivate`）：从「发言人 + 提到的人 + 特征词」出发，沿边找权重最高的关联节点，按 `边权重 × 14 天半衰期衰减 × (1 + 被回忆加成)` 打分，联想出相关教训/群友，以「记忆联想」块注入（**严格 ≤2 条**，避免正常聊天被频繁插嘴）。

这是「提一件事联想到相关的人和事」的类人能力，与关键词检索互补：检索负责「原话」，联想负责「关系」。

## 自动日记（生成 / 补写 / 落 md）

- **每天一篇**：到 `diaryTime`（默认 `23:55`，按 `diaryTz`）让后台模型按**当天私聊原话**写一篇 180–260 字的第一人称日记；当天不足 8 条互动不写。
- **取料**：`archive.db` 里 `private:<adminQq>` 当天的全部消息。≤8000 字全量喂；超了按「关键词 / 情绪 / 问句 / 长消息」打分，再补每小时首尾与最后 20 条锚点，单条先裁到 300 字，避免一条长粘贴吃光预算。
- **不并发**：同一日期在进程内只有一次生成（`inflight` 表）。定时器 60 秒一跳、模型最长 6 分钟，没有这张表会在同一晚重复烧 2–6 次 token。
- **补写**：`diaryBackfillFrom` 填 `YYYY-MM-DD`，启动 15 秒后从这天补到**昨天**（最多 60 天）。记账分 `ok / skip / fail` 三账：失败日期写进 `pending`，下次启动**只补那几天**；全部成功才写 `done`。旧版把「已有日记」也记成 fail，写出 `{ok:0,fail:19}` 后永久不再重试，这个坑已修。
- **重跑**：删数据目录下的 `.diary-backfill-done.json`，或换一个 `from`。
- **落 md**：`diaryDir` 填了就把每篇另存 `<目录>/YYYY-MM/YYYY-MM-DD-私聊.md`；留空只进库。
- **换模型**：`diaryProvider` + `diaryModel` 必须成对填；指定模型失败会自动回退默认模型，不会漏写当天。

## 注入方式（`injectMode`）

| 值 | 行为 |
|---|---|
| `full`（默认） | 每轮回话把记忆快照正文注入上下文，强标记「系统记忆，非群友发言」 |
| `pointer` | 只给一行提示，由模型调 `whale_memory_query` 读 |
| `off` | 不注入，只靠工具手动查 |

> 若发现模型把记忆误当成群友刚说的话，把 `injectMode` 切到 `pointer`（宿主内置的群记忆也是同样的「只给指针」思路）。

## 工具

宿主会统一加 `mcp__qq__` 前缀，模型实际看到的名字是右列。

| 注册名 | 模型看到 | 作用 |
|---|---|---|
| `whale_memory_append` | `mcp__qq__whale_memory_append` | 记话题/念头/印象/教训（印象需给 `uid`=QQ号） |
| `whale_memory_query` | `mcp__qq__whale_memory_query` | 查本会话记忆快照 + 最近日记 |
| `whale_memory_remove` | `mcp__qq__whale_memory_remove` | 按 id 或原文删除 |
| `whale_diary_save` | `mcp__qq__whale_diary_save` | 写私聊日记 |
| `whale_search_history` | `mcp__qq__whale_search_history` | 按关键词翻历史原话（全文检索）；默认本会话，传 `target` 可翻别的会话 |

> **为什么不叫 `memory_append`**：内核把它留给「群记忆积累后台任务」，并用 `MAINT_ALLOWED_TOOLS` 守卫——普通 QQ 会话调用同名工具会直接抛错（「这个工具只能由后台任务调用」）。所以本插件工具一律 `whale_` 前缀。

## 命令

| 命令 | 权限 | 作用 |
|---|---|---|
| `/memory` | 主人（`master`） | 回一条本会话记忆快照；零 token（不叫模型） |
| `/memory-graph` | 主人（`master`） | 生成 3D 记忆网络 HTML，落到数据目录并回路径 |

## 配置项（控制台「鲸鱼记忆」页）

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关：关=不注入、不记录，数据保留 |
| `dir` | `''` | 数据目录；留空 = `<实例数据目录>/whale-memory`。**改了要重载插件** |
| `injectMode` | `full` | 见上表 |
| `topicInjectDays` | `3` | 话题超期不再注入 |
| `maxImpressions` | `50` | 真实群友印象上限。占位（「新面孔，待观察」）另占一本账，上限 = 本例 × 40%（最少 10），互不挤占 |
| `topicCap` | `12` | 每个会话保留多少条进行中的话题 |
| `thoughtCap` | `20` | 每个会话保留多少条未过期的念头 |
| `lessonCap` | `50` | 跨群共享的教训条数 |
| `traitCap` | `8` | 单个群友最多保留几条印象标签 |
| `impressionRealtime` | `true` | 群印象实时触点：每条群消息更新「最近出现 / 互动次数」；新面孔发满 2 条才建占位 |
| `impressionDigest` | `true` | 群印象定时整理：攒够条数或到点，让后台模型只读群聊、只写有变化的人 |
| `impressionEveryMessages` | `120` | 攒够多少条群消息触发整理。**喂给模型的行数与缓冲上限都跟这个数走** |
| `impressionEveryMinutes` | `90` | 兜底间隔：攒不到条数时，超过这么多分钟也整理一次（定时器 5 分钟一跳） |
| `impressionQuietStart` / `End` | `23` / `8` | 静默时段，到点不跑、攒着，过了时段再补 |
| `recallEnabled` | `true` | 自动回忆开关 |
| `archiveDays` | `90` | 原文保留天数（超期只留关键词；深刻记忆按 salience 分级延长，见「分级遗忘」） |
| `consolidateEnabled` | `false` | **群聊夜间蒸馏开关**（v0.5.0 新增，默认关）。每天到 `diaryTime` 把当天群聊按信息价值筛候选，让后台模型提炼成新印象（限 3 条、带证据、去重） |
| `selfAliases` | `小鲸鱼,鲸宝,大肥鱼` | 她的别名（逗号分隔）。群聊里提到这些名字的消息，蒸馏预筛时加分（「跟她有关」更值得记）；建议与 mood 插件的别名一致 |
| `diaryDir` | `''` | 日记另存 md 目录；留空只进库 |
| `diaryAuto` | `true` | 每天自动写日记 |
| `diaryTime` | `23:55` | 自动日记时间 `HH:mm`（按 `diaryTz`）；**群聊蒸馏也复用这个时间** |
| `diaryTz` | `Asia/Shanghai` | 自动日记时区；**切天也用它**，不是写死 +08:00 |
| `diaryProvider` | `''` | 自动日记模型提供商；留空用默认。要和 `diaryModel` 成对填 |
| `diaryModel` | `''` | 自动日记模型名；与 `diaryProvider` 成对 |
| `diaryBackfillFrom` | `''` | 补写起点 `YYYY-MM-DD`；启动后补到昨天，最多 60 天 |
| `diaryBackfillForce` | `true` | 新范围首批是否覆盖已有日记；**失败重试永远不覆盖** |

除 `dir` 外的配置**热改即生效**（代码里每次回调现读 `bot.cfg`，不在 `setup` 顶部解构）。

数据目录里除 `whale-memory.json` / `archive.db` 外，还会有一个 `whale-memory.json.bak`：
每次写盘前留的上一版（最多 10 分钟刷一次），用来救「读得出来但内容是错的」——
比如上限调小后把一批印象裁掉了，可以直接拿 `.bak` 回滚。

## 三条纪律

1. 记忆正文注入必须强标记「系统记忆，非群友发言」。
2. 写盘只有一处（`saveState` 原子写；归档走 SQLite 触发器同步）。
3. 认人只看 QQ 号（昵称常换，号码不变）。

## 可视化记忆网络

内置生成器，把记忆数据渲染成一张**三维神经元网络**面板（自包含 HTML，双击即看，无需服务器）：

![群聊记忆网络](docs/group-network.png)

- **三色分类**：群友（金黄）/ 话题（青蓝）/ 重要事件（橙红），主人单独**绿色**高亮，核心「鲸」青色
- **3D 立体**：节点分布球壳、透视投影（近大远小）、自动旋转 + 鼠标拖拽 + 滚轮缩放
- **神经元动效**：中心放电波纹、信号沿突触传播、胞体脉动、星云背景

![折叠式群友记忆](docs/memory-list.png)

- **折叠式列表**：按「群友」分组，点击展开看该人的**印象**与**关联话题**；教训单独「★重要事件」区块

**两种用法**（生成逻辑同一份，在 `lib/graph.js`）：

1. **插件内（推荐，已打通）**：QQ 里给主人发 `/memory-graph` → 插件直接用内存里的 state 生成，落在数据目录并回路径；模型也可调工具 `whale_memory_graph`。数据是实时的，不用等写盘。
2. **离线手动**：
```bash
node build-graph.mjs "<数据目录>/whale-memory.json" "<数据目录>/memory-graph.html"
```

⚠️ 生成物 `memory-graph.html` 内嵌真实记忆数据，已被 `.gitignore` 排除，别提交进仓库（README 里这两张图是用 `examples/sample-data.json` 脱敏示例数据生成的）。

> 漏迁的日记可用 `backfill-diary.mjs` 单独补迁（只补日记、不碰归档/其他字段、自动备份）：
> ```bash
> node backfill-diary.mjs "<whale-memory.json路径>" "D:/工作区/鲸宝日记"
> ```

## 已知限制

- **打分池只看最近 2000 条**（`POOL_LIMIT`）：单会话消息超过 2000 条后，更早的内容只能靠 FTS（≥3 字原话子串）命中，2-gram 打分扫不到。
- 单字查询返回空（与 qq-bridge 一致；请用 ≥2 字）。
- **2 字查询要求有区分度**：「我们」「那个」这类几乎条条都有的词不会触发回忆（以前会命中一大把）；生僻词照常命中。
- 检索是进程内同步 SQLite 调用；2 万条单会话实测 214–255 ms、堆峰值 +81 MB（有 30 秒缓存 + `excludeId` 挡掉高频重复）。消息量特别大的群，可调大 `archiveDays` 或调小 `POOL_LIMIT` 前的窗口。
- **关系边需要「喂养」才长出来**：`mem_edge` 刚启用时是空的，要等群里出现交替发言（`co_occur`）或写教训（`belongs`）后才会生长，「记忆联想」也才有内容可联想——这是预期行为，不是没生效。
- **3D 可视化尚未接入真边**：`lib/graph.js` 的图谱仍用前端现算的放射/环状装饰连线，`mem_edge` 还没反哺到图形渲染（属下一阶段，不影响记忆检索与联想逻辑本身）。
- **情绪门控依赖 mood 插件**：不装 mood 或 mood 未刷新共享槽时，`mood_tier`/`salience` 为空（退化为「无情绪加权」），记忆照常工作。
- **蒸馏写回依赖 uid**：`uid` 列是 v0.5.0 新增，历史归档消息为 NULL，升级当天无法写回印象，新消息带上 uid 后自然恢复。
- **`relates` 边靠 `extractKeywords` 2-gram**：短印象（如「爱发图」）会抽出「爱发」「发图」碎片词，特征词质量受限于不精确分词（固有局限）。

## 测试

```bash
npm test                           # 跑全部 9 个文件（等价于 node test/run.mjs）
node test/smoke.mjs                # 记忆核心（27 项）
node test/archive-smoke.mjs        # 归档检索 + 分级遗忘 + 按天取 + relates 边（27 项）
node test/consolidate-smoke.mjs    # 蒸馏纯逻辑：信息价值打分 / 事件分段 / prompt / 解析 / 去重（17 项）
node test/diary-gen-smoke.mjs      # 自动日记纯逻辑：时区日界 / 取样 / 补写记账（15 项）
node test/diary-mirror-smoke.mjs   # 日记落 md（10 项）
node test/due-date.test.mjs        # 教训到期日（5 项）
node test/host-contract-smoke.mjs  # 接线层：假宿主按契约 v1 跑（18 项）
node test/narrate-self.test.mjs    # 自我叙事（6 项）
node test/e2e-group-flow.mjs       # 群聊全流程模拟：关系边生长 / 标星 / 两跳联想（7 项）
```

合计 **132 项**（`npm test` 在 CI 里跑 Node 22 / 24 双版本）。时区用例覆盖 `Asia/Shanghai`、`UTC`、`America/New_York` 的 23h/25h 夏令时日。

## 文件

```
whale-memory/
├── index.js                    # 子插件入口（契约 v1：passive-tap / before-turn / registerTool / onAfterSend；情绪门控 + 蒸馏接线）
├── lib/memory.js               # 结构化记忆核心（无依赖，可单测；含 consolidated 判重键）
├── lib/archive.js              # 消息归档 + FTS5 检索 + 分级降级/遗忘 + 触发词 + 关系边 + 两跳联想 + 状态依赖回忆
├── lib/consolidate.js          # 群聊蒸馏纯逻辑：信息价值打分 / 事件分段 / 蒸馏 prompt / 容错解析 / 去重
├── lib/diary.js                # 自动日记纯逻辑：时区日界 / 转录取样 / 补写计划与记账
├── lib/graph.js                # 记忆网络 HTML 生成（纯函数，插件与 CLI 共用）
├── migrate.mjs                 # 从 qq-bridge state/ 迁移（含归档）
├── backfill-diary.mjs          # 补迁漏迁的日记（只补日记、自动备份）
├── build-graph.mjs             # 生成可视化记忆网络 HTML（3D 神经元）
├── examples/sample-data.json   # 脱敏示例数据（生成 README 说明图用）
├── docs/                       # README 说明图（脱敏）+ 真机验证指南
├── test/                       # 9 个测试文件，合计 132 项
├── package.json / README.md / LICENSE / .gitignore
```

## 变更记录

### v0.5.0（2026-12-04）—— 类脑记忆升级（三根筋）+ DSH 审查修复

按「杏仁核 / 海马体 / 皮层」三系统把记忆从扁平归档升级为情绪贯穿的巩固流水线：

- **杏仁核·情绪门控**：只读 `bot.shared.moodState`（零重复感知）——`salienceOf` 高唤起档位（angry/afraid/wronged/avoidant）自动打 `salience=3`；`msg` 表加 `mood_tier`/`uid` 两列（平滑迁移）；`searchArchive` 支持状态依赖回忆（`moodTier` 参数，临时权重不落库不进缓存）；`SALIENCE_BOOST` 0.15→0.4（排序权重，不参与门槛）。
- **海马体·巩固蒸馏**：新增 `lib/consolidate.js`（信息价值打分 / 事件分段 / 蒸馏 prompt / 容错解析 / 去重 5 个纯函数）；三层漏斗取料——规则预筛（零 token，广告链接/纯表情/问句噪声过滤，阈值 ≥3 取 ≤15 候选）→ 模型精炼（限 3 条、强制证据、可空）→ 写回去重 + `linkRelates` 连边；`state.consolidated[date]` 判重防重复触发。
- **皮层·语义网络**：`relates` 边落地（`linkRelates`，`spreadActivate` 种子纳入特征词）；印象完全重复去重；分级遗忘（salience 3~5 保留 150 天、≥6 保留 365 天）+ 深刻记忆 30~90 天保留 60 字。
- **DSH 审查修复**：① 蒸馏重复触发（判重 + `memory.js` consolidated 白名单）；② mood 静默期空槽（由 mood 插件 `passive-tap` 刷新共享槽解决，属 mood 侧改动）；③ 候选排除 `self=0`、evidence 正则抽数字、写回补 `extra.name`。
- 测试从 87 项扩到 **132 项**（新增 consolidate 16 + due-date 5 + narrate-self 5 + 其余增量）。

### v0.4.0（2026-11-30）

按《类人记忆系统升级改造方案》落地第一阶段 + 核心机制，目标是「短期记忆清晰、长期留住深刻记忆、关键词多跳联想」：

- **修 >90 天压缩检索断层（P0）**：`extractKeywords` 从「孤立 2-gram」改为「邻接重叠合并」，压缩后保留 3~4 字完整词组（如「热干面」而非「热干 干面」），让实体词在 `compacted=1` 后仍能被 `trigram` FTS5 索引召回；`searchArchive` 不再「FTS 命中即 return」，命中不足时继续走 2-gram 兜底补召回再合并去重，避免近期 1 条普通消息遮蔽远古记忆。
- **短期记忆中间层**：`recallTextOf` 从三段升级为四段，新增 `0~48h` 档（`RECENT_CHARS=240`），近期接话尽量完整不断片。
- **触发词纳入外号**：`isRecallCue` 认 `aliases`（外号/昵称 ≥2 字），提到外号也能触发回忆，不再只认 `name`。
- **长期深刻记忆保护**：`msg` 表平滑加 `salience`（深刻度）/ `pinned`（免压缩）两列（`PRAGMA table_info` 检查 + `ALTER TABLE` 兼容旧库）；写 `lesson` 时自动把本会话最近 5 条原文标星 `pinned=1`，`compactArchive` 只清 `pinned=0` 的行，高光名场面不再被 90 天一锅端。
- **群友印象双轨淘汰**：50 人上限拆成「核心老友池（20，互动 ≥30 或 coreFlag/isOwner，按历史互动+被回忆次数末位淘汰，不被短期潜水挤走）」+「活跃池（30，沿用互动 × 时间衰减评分）」，老友不再被水群新人挤掉。
- **真实关系网络 + 两跳联想**：新增 `mem_edge` 边表（`co_occur` 人↔人 / `belongs` 人↔话题/教训 / `relates` 特征词↔节点）；`passive-tap` 按「同群 3 分钟交替发言」自动生长 co_occur 边，写 lesson 连 belongs 边；`before-turn` 做两跳扩散激活（`spreadActivate`，边权重 × 14 天半衰期衰减 × 被回忆加成），联想出的教训/群友以「记忆联想」块注入，严格 ≤2 条；co_occur 边每日 ×0.98 自然衰减。
- 测试从 69 项扩到 **87 项**，覆盖穿透检索、免压缩、双轨淘汰、扩散激活、群聊全流程。

> 说明：`graph.js` 的 3D 可视化仍用前端现算的放射/环状连线，`mem_edge` 尚未反哺图谱渲染（属下一阶段）。

### v0.3.0（2026-11-23）

群印象淘汰重构：占位与真实印象分池淘汰，占位打对折 + 21 天 TTL；互动量 × 时间衰减的末位淘汰打分，替代旧的「只见过一面且 7 天」二值判定。

### v0.2.0（2026-11-22）

把 11-18/19 在线上长出来、但没回仓的「自动日记 + 跨会话回忆」并回来，同时修掉部署里真踩到的三个坑：

- **自动日记**：每天到点按当天私聊原话生成，支持补写、指定模型、落 md；同一日期 in-flight 去重。
- **跨会话回忆**：私聊问「群里那次」时能翻群归档，行首标出处；群聊不反向查私聊。
- **修时区**：日界与「现在几点」统一走 `diaryTz`，不再写死 `+08:00`；补写日期列表也按时区算，DST 日 23h/25h 正确。
- **修补写记账**：`ok/skip/fail` 三账，失败进 `pending`，下次只补失败日；旧版 `{ok:0,fail:19}` 的「假完成」不会再挡住重试。
- **修并发**：60 秒定时器遇到最长 6 分钟的生成，同一天可能并发写多篇；加 `inflight` 表后只烧一次模型。
- **日记走 `saveDiary`**：自动生成也走同一条写入路径（校验日期、带 `key`），md frontmatter 不再缺字段。
- 新增 `lib/diary.js` 与 `test/diary-gen-smoke.mjs`（15 项），README 补自动日记章节与配置。

### v0.1.0

首个可用版本：结构化记忆（话题/念头/印象/教训/日记）+ SQLite FTS5 归档 + 自动回忆 + 3D 记忆网络。

## License

MIT
