# bench — 评测数据与脚本

本目录存放三份验收所需的数据、脚本与原始结果。

数据集当前为 30 段中文对话 / 240 题（`v1.0`）；`v1.1` 在 v1.0 基础上调整了干扰项。

## 1. 目录

```
bench/
├── schema.md           数据格式（唯一权威，先读这个）
├── dataset/v1.0/       30 段对话 + 240 题
├── dataset/v1.1/       同上，干扰项调整版
├── scripts/            校验、版本生成、材料层统计
├── baselines/          定稿的聚合指标快照
└── results/            原始输出，不进版本库
```

## 2. 观测对象

| 实验 | 观测对象 | 关键指标 | 验收阈值 |
| --- | --- | --- | --- |
| A 成本–诚实三角 | 相同成本下的事实准确率与诚实表达率 | `Acc_core` `Acc_mut` `Hon` `Fab` `Slope` | `Acc_core≥95%` `Fab≤5%` `Hon≥70%` `Slope(Sx)≤0.3×Slope(S0)` |
| B 中文召回 | 无向量条件下的中文检索效果 | `Recall@5` `MRR`（分五类难点） | 不设统一阈值，按类型分别报告 |
| C 遗忘可验证 | 遗忘操作的实际生效范围 | 12 项清单通过数 | 12 项均须有结论，允许"未通过" |

## 3. 执行

```
npm install

npx tsx bench/scripts/validate.ts               # 校验数据结构与字段
npx tsx bench/scripts/make-v11.ts               # 由 v1.0 生成 v1.1
npx tsx bench/scripts/material-layer-report.ts  # 材料层统计
```

外部系统对照见 `scripts/external/`（Python，需自行准备虚拟环境与依赖，路径由 `HLE_EVAL_ENV` 指定）。

### 运行约束

- 写入与回答必须分开：先在会话中逐轮回放对话完成写入，再在新会话中提问；提问提示内不得含被测评对话的任何原始轮次（`history_turns_in_prompt` 必须为 0，全量上下文基线除外）。
- 评测外部系统时记录版本号与关键配置，否则结果不可复现。
- 需要模型判定的实验使用两个不同厂商的模型，并报告裁判一致率。
- 每次运行的结果写入 `results/`，包括失败的运行。
- 一个批次用哪个数据集，必须写在批次目录的 `dataset.txt` 里（内容为数据集路径）。不同数据集的 qid 同名（`d01-q1` 一类），`report` 不读这个文件就会用默认数据集的金标重打标签，明细里出现「问人数、答案写出发地」这种串题。

## 4. 引用格式

> HLE-Bench-CN-30 v1.0, in `bench/dataset/v1.0/`

## 5. 许可

- `dataset/` 与 `results/`：CC BY 4.0（见 `LICENSE`）
- `scripts/`：MIT（见仓库根 `LICENSE`）

## 6. 维护规则

- `results/` 中的数字不手工修改。需要更正时重新运行、新增一次结果，并在 commit message 中写明重跑原因。
- 数据仅使用合成对话，不包含真实对话记录。
- 实验结果摘要进 `reports/`，原始产物留在 `results/`。
