# Memory System Human-Like Evaluation

Human-Like Evaluation（HLE）评测 AI 在人机交互中表现出的类人特征。本仓库当前评测其中一层：记忆。

评测内容：知道、记不清、没听你说过——这三种回忆状态能否分开表达。

## 仓库内容

- `bench/dataset/` — 评测数据集（30 段对话 / 240 题；`v1.0` 与 `v1.1` 两版并存）
- `bench/scripts/` — 数据校验、版本生成、材料层统计脚本
- `bench/schema.md` — 数据集与产物的字段规范
- `bench/baselines/` — 定稿的聚合指标快照，一轮一个文件
- `reports/` — 每轮评测报告
- `bench/results/` — 跑批原始产物，不进版本库，可由脚本重算

## 怎么跑

需要 Node 22 及以上。

```
npm install
npm run validate        # 校验数据集结构与字段
npm run v11             # 由 v1.0 生成 v1.1
npm run material-report # 材料层统计
```

跑完一次评测之后：

```
npm run judge            # 对某批 records 判分（结束时会自动刷新结果页）
npm run report           # 扫全部批次：重打标签 + 重新生成 results/reader.html
npm run publish          # 把 reader.html 发布到线上阅读器，并等到发布生效
```

`reader.html` 是数据内嵌的静态页，不会自己发现新跑完的批次，只能靠 `report` 重新生成。
`judge` 结束时默认自动调一次 `report`；加 `-- --no-report` 可以跳过。

页面上的两个取数入口，作用范围不同：

- **读取本地结果**：选一次 `bench/results` 目录，页面直接读里面的 `judged/*/judged.jsonl` 与 `human-deltas.json` 重算。把新报告复制进这个目录，再点一次就能看到，不用 `report`、也不用发布。只在支持选择文件夹的浏览器里可用，且每次打开页面都要重新选一次。
- **取回线上版**：重新拉取已发布的那份快照，用于别人手上的页面停在旧版本时更新。它读不到本地未发布的产物。

`report` 会顺带在 `results/` 下写一份 `meta.json`（题目的金标与裁判模型的可读名），供页面在本地读取时补齐这两样信息。

### 结果目录的几条约定

- **批次目录名就是这批结果的 id**。改名不会改变任何分数——分数存在目录里的 `judged/*/judged.jsonl`，与目录名无关。但改名后要重跑一次 `npm run report`，否则页面上还是旧名字。
- **删掉批次目录，这批结果就从页面上消失**，且不可恢复（`bench/results/` 不进版本库）。`human-deltas.json` 也在目录里，会一起删。
- 需要长期留档的旧批次，挪到仓库外（如 `_backup/`），不要留在 `results/` 下——不同口径的产物混在同一页里无法横向比。

脚本只使用 Node 内置模块，没有运行时依赖。数据集不含任何外部服务调用。

## 被测系统怎么接进来

通过外部进程或接口接入，见 `bench/scripts/external/`（Python，调用被测系统的 API 或本地库）。评测装置不 import 任何被测系统的代码，也不链接其类型定义。

## 边界

HLE 覆盖多个维度，当前只做记忆这一层。上下文连续性、语气与分寸等其他维度尚未纳入。

## 已知局限

- 单轮实测，不重复跑，不报置信区间。
- 回答模型随期更换；跨期比较只在同一回答模型内成立。
- "类人"维度的分数来自人工判断，每个分数附理由，不与客观分合并。
- 数据集的对话为构造材料，不代表真实用户分布。
