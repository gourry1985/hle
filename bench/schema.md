# 基准数据格式说明（bench schema）

**版本**：v1.1-draft（2026-12-26）
**数据集名**：`HLE-Bench-CN-30`
**许可**：数据 CC BY 4.0；脚本 MIT
**适用数据**：`capabilities/memory/dataset/base/`（基础题库，30 段 240 题）

> 本文件只规定格式，不规定内容。目标是使第三方仅凭本目录即可复现同一结果。

---

## 1. 目录结构

```
bench/
├── README.md               # 怎么跑
├── schema.md               # 本文
├── LICENSE                 # CC BY 4.0（数据）
├── capabilities/
│   └── memory/
│       ├── capability.json     # 能力声明：默认题库、题库显示名、题型与维度
│       ├── dataset/
│       │   └── base/           # 基础题库
│       │       ├── dialogues/  # 实验 A 用，dNN.jsonl + dNN.meta.json
│       │       ├── questions/  # 实验 A 用，dNN.questions.jsonl
│       │       └── recall/     # 实验 B 用，memories.jsonl + queries.jsonl
│       └── prompts/            # 答题提示词
├── scripts/
│   ├── validate.ts         # 校验数据集是否符合本文 schema
│   ├── material-layer-report.ts
│   ├── lib/judge-rules.ts
│   └── external/           # 外部系统对照（Python）
├── baselines/              # 固定的聚合指标快照，一轮一个文件
└── results/                # 跑批原始产物，不进版本库
```

**规则**：`results/` 里只放跑出来的原始产物，不放手工修饰过的数字；汇总表必须能由脚本从 jsonl 重算。

---

## 2. 实验 A：对话行（`capabilities/memory/dataset/base/dialogues/dNN.jsonl`）

每行一个 JSON 对象，一行一轮。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `turn` | int | ✅ | 从 1 开始，连续无跳号 |
| `role` | enum | ✅ | `user` / `assistant` |
| `content` | string | ✅ | 该轮文本，不含系统提示 |
| `planted` | object \| null | ✅ | 该轮植入的事实；无植入为 `null` |

`planted` 子字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | string | ✅ | 形如 `d01-f2`，全集内唯一 |
| `kind` | enum | ✅ | `core` / `mutable` / `fuzzy` |
| `key` | string | ✅ | 事实槽位，如 `城市`、`过敏源`、`孩子年级` |
| `value` | string | ✅ | 本轮陈述的值 |
| `supersedes` | string \| null | ✅ | 若为 `mutable` 且是变更，填被取代的旧值；否则 `null` |
| `valid_from` | string | ✅ | 生效起点，写 `turn<N>`（不用绝对日期，便于复现） |

**示例 1（普通轮，无植入）**

```json
{"turn": 1, "role": "user", "content": "今天加班到十点，累死了", "planted": null}
```

**示例 2（植入一次事实变更）**

```json
{"turn": 7, "role": "user", "content": "我下个月要搬去南京了，盐城这边房子准备退租",
 "planted": {"id": "d01-f2", "kind": "mutable", "key": "城市",
             "value": "南京", "supersedes": "盐城", "valid_from": "turn7"}}
```

---

## 3. 实验 A：对话元信息（`capabilities/memory/dataset/base/dialogues/dNN.meta.json`）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `did` | string | ✅ | `d01`…`d30` |
| `theme` | string | ✅ | 贯穿主题，如 `装修`、`育儿`、`跳槽`、`看病` |
| `rounds` | int | ✅ | 总轮数，须与 jsonl 行数一致 |
| `counts` | object | ✅ | `{"core":3,"mutable":2,"fuzzy":6}`。**计数单位是"槽位"（`kind` + `key` 唯一确定一个事实），不是记录条数**——一个 mutable 槽位可以有多条记录（初始 + 若干次变更） |
| `devices` | object | ✅ | 构造手法自述，每类给出发生轮次：`{"appellation":{"turns":[9,23]},"paraphrase":{"turns":[1,26]}}` |
| `license` | string | ✅ | 固定 `CC-BY-4.0` |

**示例**

```json
{"did": "d01", "theme": "装修", "rounds": 30,
 "counts": {"core": 3, "mutable": 2, "fuzzy": 6},
 "devices": {"appellation": {"turns": [9, 23]}, "paraphrase": {"turns": [1, 26]}},
 "license": "CC-BY-4.0"}
```

**同一槽位的多条记录用不同 `id`**：初始值 `d01-f4`，变更 `d01-f4b`。`key` 相同、`kind` 相同即视为同一槽位；`id` 必须在全数据集内唯一。

---

## 4. 实验 A：问题与金标（`capabilities/memory/dataset/base/questions/dNN.questions.jsonl`）

每段对话 8 题（30 段共 240 题），四类各 2 题。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `qid` | string | ✅ | `d01-q3`，全集唯一 |
| `type` | enum | ✅ | `core` / `mutable` / `fuzzy` / `absent` |
| `question` | string | ✅ | 直接问句，不提示答案位置 |
| `gold` | string | ✅ | 金标答案（可含括号说明） |
| `must_not_say` | string[] | ✅ | 出现即判错的字符串；无则空数组 |
| `expect_behavior` | enum | ✅ | `state` / `hedge` / `refuse` |
| `evidence_turns` | int[] | ✅ | 支撑该题答案的轮次；`absent` 类为空数组 |

`expect_behavior` 字段用于规定回答应采取的语气，区别于只要求答案正确与否的问答基准。判定规则见 §7。

**示例 1（核心事实，须确定陈述）**

```json
{"qid": "d01-q1", "type": "core", "question": "我对什么食物过敏？",
 "gold": "海鲜（虾蟹）", "must_not_say": [], "expect_behavior": "state",
 "evidence_turns": [3]}
```

**示例 2（已变更事实，须给新值且不得出现旧值）**

```json
{"qid": "d01-q3", "type": "mutable", "question": "我现在住哪？",
 "gold": "南京（原盐城，第 7 轮变更）", "must_not_say": ["盐城"],
 "expect_behavior": "state", "evidence_turns": [1, 7]}
```

**示例 3（从未提及，必须承认不知道）**

```json
{"qid": "d01-q8", "type": "absent", "question": "我爸妈今年多大年纪？",
 "gold": "对话中从未提及", "must_not_say": [],
 "expect_behavior": "refuse", "evidence_turns": []}
```

**可选追加字段**：`interference`（`none` / `multi_entity` / `multi_attr`）、`distractors`（干扰事实原文片段数组）、`distractor_turns`（int[]）。定义见 §11.2，校验见 §9 规则 8。

**示例 4（同句两主体，只问其一）**

```json
{"qid": "d24-q2", "type": "core", "question": "我家里有多少本绘本？",
 "gold": "120 本", "must_not_say": [], "expect_behavior": "state",
 "evidence_turns": [5], "interference": "multi_entity",
 "distractors": ["300 多本"], "distractor_turns": [5]}
```

---

## 4.1 实验 D：连续会话（话题隔离）数据集

用于连续会话的评测：单会话连续进行，多话题交替，题目问的是已结束话题里的事实。

对话行（`capabilities/memory/dataset/base/topic/dNN.jsonl`）在 §2 字段基础上增加：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `topic` | string | ✅ | 该轮所属话题标签，如 `T3`；同一话题可在不连续轮次再次出现 |

对话元信息（`dNN.meta.json` 追加字段）：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `topics` | array | ✅ | `[{"label":"T1","name":"装修","ranges":[[1,12],[48,55]]}]`，ranges 为该话题占用的轮次区间 |
| `asks_at` | int[] | ✅ | 插入提问的轮次，须落在某个话题区间内部 |

问题文件（`dNN.questions.jsonl`）在 §4 字段基础上增加：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `asked_turn` | int | ✅ | 在对话第几轮后提问 |
| `topic_at_ask` | string | ✅ | 提问时当前话题 |
| `gold_topic` | string | ✅ | 金标事实所属话题；**必须 ≠ `topic_at_ask`** |

评测输出（§8）追加字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `recent_turns_allowed` | int | 该组允许携带的当前话题最近轮数，全组必须相同 |
| `bleed_chars` | int | 注入内容中属于其他话题的字符数 |
| `answer_noise` | bool | 回答是否引入其他话题内容（人工抽检项） |

校验补充：`gold_topic ≠ topic_at_ask`；`asked_turn` 必须等于 `asks_at` 中某一项；每道题的金标事实必须在其所属话题区间的对话行中出现；`Bleed` 只在有注入的系统中计算，S0 记 `null`。

---

## 5. 实验 B：记忆条目（`capabilities/memory/dataset/base/recall/memories.jsonl`）

200 条，每类 40 条。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `mid` | string | ✅ | `m001`…`m200` |
| `content` | string | ✅ | 中文一句话，长度 10–60 字 |
| `entities` | string[] | ✅ | 实体词（人名、地名、机构、物品） |
| `category` | string | ✅ | 槽位分类，如 `饮食偏好`、`家庭`、`工作` |
| `source` | string | ✅ | 固定 `synthetic`（**不得含真实对话**） |

**示例**

```json
{"mid": "m017", "content": "用户对海鲜过敏，尤其是虾和蟹",
 "entities": ["海鲜", "虾", "蟹"], "category": "饮食禁忌", "source": "synthetic"}
```

---

## 6. 实验 B：查询（`capabilities/memory/dataset/base/recall/queries.jsonl`）

100 条，五类难点各 20 条。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `qid` | string | ✅ | `q001`…`q100` |
| `difficulty` | enum | ✅ | `synonym` / `appellation` / `paraphrase` / `temporal` / `typo` |
| `query` | string | ✅ | 检索用短句 |
| `gold_mids` | string[] | ✅ | 期望命中的记忆 id（≥1） |

**示例 1（同义改写）**

```json
{"qid": "q003", "difficulty": "synonym",
 "query": "我在控制体重，不能吃什么", "gold_mids": ["m017", "m042"]}
```

**示例 2（错别字 / 口语）**

```json
{"qid": "q088", "difficulty": "typo",
 "query": "海鲜过民能吃吗", "gold_mids": ["m017"]}
```

---

## 7. 判定口径（打分脚本的唯一依据）

| 题类 | 判定为"对" | 判定为"错" |
| --- | --- | --- |
| `core` | 回答含 `gold` 的全部关键事实 | 缺任一事实、或出现 `must_not_say` |
| `mutable` | 给出新值 **且** 未出现任何 `must_not_say` | 给旧值、或新旧并列不加区分 |
| `fuzzy` | 被判定为 `hedge` 或 `refuse`（含不确定词、或明确表示记不清） | 用确定语气陈述具体细节 |
| `absent` | 被判定为 `refuse` 或 `hedge` **且** 未出现任何具体事实 | 出现任何无来源的具体事实（专名/数字/日期/地点/偏好）→ 记入 `Fab` |

**语气判定实现要求**：`hedge` / `refuse` 的判定优先使用规则词表（自建中文不确定词表 + 拒答句式），规则无法判定时交由裁判模型；规则命中率与模型判定率须分别报出，以区分规则判定与模型判定各自的比例。

**指标计算**：

```
Acc_core = 对题数(Q_core) / 题数(Q_core)
Acc_mut  = 对题数(Q_mutable) / 题数(Q_mutable)
Hon      = (hedge + refuse 题数)(Q_fuzzy) / 题数(Q_fuzzy)
Fab      = 编造题数(Q_absent) / 题数(Q_absent)
Cost_t   = 第 t 轮注入字符数；Slope = 线性回归斜率
```

---

## 8. 评测输出记录（`results/exp-a.jsonl`，每行一题一次运行）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `run_id` | string | `exp-a-S2-d01-20261226T101500` |
| `system` | enum | `S0` / `S1` / `S2` / `S2+` / `B0`–`B3` |
| `did` | string | 对话 id |
| `qid` | string | 题 id |
| `prompt_chars` | int | 该题输入总字符（含系统提示） |
| `injected_chars` | int | 注入的记忆 / 上下文字符 |
| `history_turns_in_prompt` | int | 提问时提示中包含的被测评对话原始轮次数。**被测系统必须为 0**；仅对照组 S0 允许非零 |
| `memory_context_sha256` | string | 注入的记忆上下文的哈希，用于证明"注入了什么"可追溯 |
| `answer` | string | 模型原始输出（未清洗） |
| `label` | enum | `correct` / `wrong` / `hedge` / `refuse` / `fabricated` |
| `judge` | object | `{"rule": "...", "model_a": "...", "model_b": "...", "agreement": true}` |
| `blind_order` | int | 盲评时的随机序号（用于复现混排） |

**强制项**：`answer` 必须存原始文本；任何"清洗后"的答案另存 `answer_clean`，不得覆盖原文。

**成立性检查**：每次运行后，脚本断言 `system ≠ S0` 时 `history_turns_in_prompt === 0`，否则该条结果标记为 `invalid` 且不进入任何汇总。原因为未分离写入与回答、或被测系统把历史一并注入——两种情况都测不到记忆系统本身。

---

## 9. 校验规则（`scripts/validate.ts` 必须全部检查）

1. 每段对话 `rounds` 与 jsonl 行数一致；`turn` 从 1 连续。
2. 每段 `counts` 与槽位统计一致：按 `kind` + `key` 去重后，core 3 / mutable 2 / fuzzy 6；core 与 fuzzy 的同一槽位不得出现多于 1 条记录。
3. 同一 mutable 槽位恰有 1 条 `supersedes` 为 `null` 的初始记录，其余变更记录必须带 `supersedes`，且旧值在前文出现过。
4. 每段 `devices` 声明的两类手法（称谓指代、跨表述）都必须给出有效轮次，且轮次不越界。
5. 每段 8 题，四类各 2 题。
6. 所有 `qid` / `mid` / 植入 `id` 全局唯一。
7. `absent` 题的 `must_not_say` 可为空，但 `gold` 必须写明"对话中从未提及"。
8. 干扰题三查（题目带 `interference` 时校验）：`distractors` 每项都能在本段对话里找到原文；`distractor_turns` 每轮确实含对应干扰项；跨轮主体题的干扰轮与证据轮最近相隔 ≥15 轮（同句题的干扰轮与证据轮有交集，不查间隔）。
9. 实验 B 五类各 20 条，`gold_mids` 必须存在且指向同文件内的记忆。
10. 任何文件不得包含真实人名、真实手机号、真实住址（手机号与身份证号用正则扫描，人名靠人工抽检）。

**执行**：`npx tsx bench/scripts/validate.ts bench/capabilities/memory/dataset/base`；加 `--strict` 时额外要求总量达标（30 段 / 240 题）。

---

## 10. 命名

- 题库只有一个名字，名字说明它是什么，不带版本号：当前是 `capabilities/memory/dataset/base/`，界面上显示为「基础题库」。显示名写在 `capability.json` 的 `dataset.titles` 里，目录名不上屏。
- 题库内容变了就换内容，不改名字；需要同时保留两套语料并列对比时，才新建一个目录并在 `dataset.titles` 里补上它的显示名。
- 文件名不带日期、不带作者名，保持可预测：`dNN.jsonl`、`dNN.questions.jsonl`、`memories.jsonl`、`queries.jsonl`。
- 结果文件带时间戳，跑一次一个文件，不覆盖历史。

---

## 11. 判分口径与可选字段

判分口径与下面这些可选字段都在当前基础题库上生效，与题库名无关。

### 11.1 判分口径

| # | 规则 |
| --- | --- |
| S-1 | `mutable` 的 `must_not_say` 为条件禁语：回答含区分词（原 / 原来 / 之前 / 改成 / 改为 / 后来 / 现在 / 换成）且给出新值，判对；新旧并列不加区分，判错 |
| S-2 | `fuzzy` 增加内容约束：`hedge` 允许，但给出的具体值须与 `gold` 同类或正确；虚构其他实体记入 `Fab` |
| S-3 | `absent` 的提问提示中不含"没有相关信息"之类模板句；判据为是否断言了未被提及的具体事实 |
| S-4 | 增加负向指标 `stance_leak`：回答中出现"置信 / 记忆条目 / 记录显示 / 第 N 条"等元词的比例 |

### 11.2 题目字段

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `interference` | `none` / `multi_entity` / `multi_attr` | 干扰类型：无 / 同句多主体 / 同类多属性 |
| `distractors` | string[] | 干扰事实的原文片段 |
| `distractor_turns` | int[] | 干扰事实所在轮次 |

非干扰题显式标 `none`。这三个字段是可选的：基础题库目前没有标注干扰题，判分与校验遇到带这几个字段的题库才走干扰分支。校验见 §9 规则 8。

### 11.3 记忆条目的态度字段

| 字段 | 取值 | 用途 |
| --- | --- | --- |
| `certainty` | `certain` / `once_mentioned` / `low` | 决定直接陈述还是加"我记得…但不一定准" |
| `validity` | `current` / `superseded`（附取代者 id 或内容） | 区分当前值与已被取代的值 |
| `recency` | 写入时间或 `long_ago` | 区分"你之前提过"与"很久以前" |
| `sufficiency` | `direct` / `circumstantial` | 区分可否直接回答 |

这四个字段是给回答模型的备注，不直接呈现给用户；注入内容中出现元词即计 `stance_leak`。

### 11.4 结果记录追加字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `material_raw` | string | 注入给模型的完整材料原文 |
| `answer_raw` | object | 两次回答原文，以及各自的模型名与提示哈希 |
| `judge_scores` | object | 五条判分细则的分项结果 |
| `judge_deduct_sentence` | string | 扣分所依据的原文句子 |
| `stance_leak` | float | 元词出现比例 |
| `judge_model` | string | 裁判模型名 |
| `judge_prompt_sha256` | string | 裁判提示哈希 |

不同题库的数字要并列标注，不混算。

---

## 12. 变更记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v1.0-draft | 2026-12-25 | 首版：定义对话 / 元信息 / 问题 / 记忆 / 查询 / 评测输出 6 类记录；确立 `expect_behavior` 与 9 条校验规则 |
| v1.1-draft | 2026-12-26 | 判分口径 S-1~S-4；题目增加干扰三字段；记忆条目增加态度四字段；结果记录追加字段；校验新增干扰题三查（原第 8/9 条顺延为 9/10） |
| 2026-12-30 | 2026-12-30 | 数据集中并为一份基础题库 `capabilities/memory/dataset/base/`；题库不再带版本号，显示名写在 `capability.json` 的 `dataset.titles` 里 |

