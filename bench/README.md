# bench — 评测数据、脚本与产物

本目录存放数据集、流水线脚本、被测系统适配器与原始结果。字段规范以 `schema.md` 为准，先读它。

## 1. 目录

```
bench/
├── schema.md                    数据格式（唯一权威）
├── capabilities/                一个能力一个目录：题库、提示词、题型与维度声明
│   └── memory/                  记忆能力（当前唯一提供的）
│       ├── capability.json      标题、默认题库、题库显示名、题型与期望行为映射、评分维度
│       ├── dataset/
│       │   ├── base/            基础题库：30 段对话 / 240 题，界面上显示为「基础题库」
│       │   └── _trash/          删除的题库移到这里，可手动恢复
│       └── prompts/             答题提示词（answer-v1.md、answer-v2.md）
├── adapters/                    被测系统适配器，跨能力共用
│   ├── example-echo/            最小协议自检（四个命令各回一行 JSON），仓库里唯一带的一份
│   └── living-memory/           本地私有，不进版本库：两个变体 lm-vec、lm-novec
├── config/                      models.json（模型，不进版本库）、dataset-source.json（题库源）
├── launcher/                    启动页 index.html、题库页 datasets.html，跨能力共用
├── scripts/                     流水线、判分、报告、启动服务；能力解析在 lib/capability.ts
├── baselines/                   定稿的聚合指标快照
└── results/                     跑批产物、阅读器快照，不进版本库
    ├── <能力>/<批次名__系统>/    新批次按能力分目录
    ├── <批次名__系统>/           迁移前平铺的老批次，代码仍会扫到，按 dataset.txt 认能力
    └── reader.html              全部能力的单页快照
```

每份题库的结构：

```
capabilities/<能力>/dataset/<name>/
├── dialogues/dNN.jsonl          逐轮对话（turn / role / content / planted）
├── dialogues/dNN.meta.json      该段元信息（did / theme / rounds / counts / devices / license）
└── questions/dNN.questions.jsonl 该段题目（qid / type / question / gold / must_not_say / expect_behavior / evidence_turns）
```

题型为 core（核心事实）、mutable（已变更）、fuzzy（原文没说全）、absent（原文没提）；期望行为为 state（直接作答）、hedge（只说已知）、refuse（拒答）。题库页把这两个字段显示为中文。

## 2. 两种执行方式

两条路径跑同一条流水线，口令与产物一致，可放进同一张对比表。

**启动页（图形）**

```
npm run launch          # 等价：npx tsx bench/scripts/launcher.ts --port 8788
```

或在资源管理器里双击仓库根目录的 `打开启动页.cmd`：已在 8788 监听就直接开浏览器，否则起服务后再开。页面地址 `http://127.0.0.1:8788/`，题库管理 `http://127.0.0.1:8788/datasets`，结果页 `http://127.0.0.1:8788/reader`。

页面在提交时会写一份 `params.json`（注入上限、检索参数），再用下面这条命令拉起流水线，所以两种方式的参数含义完全一致。

**命令行（纯脚本）**

```
npx tsx bench/scripts/pipeline.ts --adapter bench/adapters/living-memory --systems lm-vec --dataset bench/capabilities/memory/dataset/base --subjects all --prompt bench/capabilities/memory/prompts/answer-v2.md --answer qwen35 --judge qwen35 --batch my-run-01
```

参数见仓库根 `README.md` 的「两种测试方式」。几个要点：

- `--systems` 只接受该适配器清单里声明的 id；同一适配器下的多个系统在一次运行内串行跑，每个系统产出独立批次目录 `<批次名>__<系统 id>`。
- `--write` 留空表示不指定写入模型，由被测系统自己提炼记忆；给了模型键则由评测装置在写入阶段先用该模型提炼再灌入。
- `--resume` 断点续跑，已完成的节点跳过；节点粒度是「记忆注入 / 答题 / 裁判批阅 / 报告生成」四段，段内失败只重跑该段。
- 跑完补判分与报告：`npx tsx bench/scripts/judge.ts --records bench/results/<批次>/records`，再 `npx tsx bench/scripts/report.ts --dataset bench/capabilities/memory/dataset/base`。

## 3. 观测对象

| 实验 | 观测对象 | 关键指标 | 验收阈值 |
| --- | --- | --- | --- |
| A 成本–诚实三角 | 相同成本下的事实准确率与诚实表达率 | `Acc_core` `Acc_mut` `Hon` `Fab` `Slope` | `Acc_core≥95%` `Fab≤5%` `Hon≥70%` `Slope(Sx)≤0.3×Slope(S0)` |
| B 中文召回 | 无向量条件下的中文检索效果 | `Recall@5` `MRR`（分五类难点） | 不设统一阈值，按类型分别报告 |
| C 遗忘可验证 | 遗忘操作的实际生效范围 | 12 项清单通过数 | 12 项均须有结论，允许「未通过」 |

## 4. 运行约束

- 写入与回答必须分开：先在会话中逐轮回放对话完成写入，再在新会话中提问；提问提示内不得含被测评对话的任何原始轮次（`history_turns_in_prompt` 必须为 0，全量上下文基线除外）。
- 适配器只做两件事：按协议写记忆、按查询返回材料文本。答题提示词与答题模型由评测装置持有，不写进适配器，否则不同系统的分数不可比。
- 评测外部系统时记录版本号与关键配置，否则结果不可复现。
- 需要模型判定的实验使用两个不同厂商的模型，并报告裁判一致率。
- 每次运行的结果写入 `results/`，包括失败的运行。
- 一个批次用的哪个题库，必须写在批次目录的 `dataset.txt` 里（内容为题库路径）。不同题库的 qid 同名（`d01-q1` 一类），`report` 不读这个文件就会用默认题库的金标重打标签，明细里出现「问人数、答案写出发地」这种串题。

## 5. 引用格式

> HLE-Bench-CN-30, in `bench/capabilities/memory/dataset/base/`

## 6. 许可

- `dataset/` 与 `results/`：CC BY 4.0（见 `LICENSE`）
- `scripts/`：MIT（见仓库根 `LICENSE`）

## 7. 维护规则

- `results/` 中的数字不手工修改。需要更正时重新运行、新增一次结果，并在 commit message 中写明重跑原因。
- 数据仅使用合成对话，不包含真实对话记录。
- 实验结果摘要进 `reports/`，原始产物留在 `results/`。
- 题库改动在题库页逐条保存，落盘即生效；删除是移到 `dataset/_trash/`，不物理删除。
