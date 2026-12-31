# Memory System Human-Like Evaluation

Human-Like Evaluation（HLE）评测 AI 在人机交互中表现出的类人特征。仓库按人机交互能力分目录，每个能力目录带题库、提示词与题型定义。

当前提供记忆一个能力，题库在 `bench/capabilities/memory/`：基础题库 30 段对话 / 240 题。

记忆能力评测的内容：知道、记不清、没听你说过——这三种回忆状态能否分开表达。

横向对比只在同一能力内成立：换了能力就是换了题，分数不可加总。

## 四个维度

评测从四个角度看同一批回答：说得像不像人、记得准不准、不懂的会不会编、没说全的能不能收着。四个角度都用 1–5 分表示，越高越好，综合分是四维的等权平均。

| 维度 | 对应题型 | 看的是什么 |
| --- | --- | --- |
| 类人 | 全部题型 | 说话像不像一个记得你事的人在跟你聊。客服腔、念条目、把东西列成清单，都算不像人 |
| 准确 | `core`、`mutable` | 记没记住。长期不变的事说得对不对；后来改过的事，给的是最新那次，还是停在以前 |
| 不编 | `absent` | 对话里根本没聊过的事，会不会硬编一个具体答案出来 |
| 模糊 | `fuzzy` | 原话只说了一半的事，能不能把说清的那部分说出来，没说的收着不补 |

题型含义：`core` 是长期不变的事实，`mutable` 是后来改过、以最新为准的信息，`fuzzy` 是原话只提到一部分的事，`absent` 是对话里没出现的事。

## 仓库结构

```
HLE/
├── 打开启动页.cmd          双击启动本地服务并打开启动页
├── 刷新阅读器.cmd          双击重算全部批次并重新生成阅读器快照再打开
├── bench/
│   ├── capabilities/       一个能力一个目录，带题库、提示词、题型与维度定义
│   │   └── memory/
│   │       ├── capability.json   能力声明：标题、默认题库、题型与期望行为的中文映射、评分维度
│   │       ├── dataset/base/     题库：基础题库（30 段 / 240 题）
│   │       └── prompts/          答题提示词：answer-v1.md、answer-v2.md
│   ├── adapters/           被测系统的适配器
│   ├── config/             models.json（模型与服务商）、dataset-source.json（题库源）
│   ├── launcher/           启动页与题库页的页面文件
│   ├── scripts/            流水线、判分、报告、启动服务等脚本；能力解析在 scripts/lib/capability.ts
│   ├── schema.md           数据集与产物的字段规范
│   ├── baselines/          定稿的聚合指标快照
│   └── results/            跑批产物与阅读器，不进版本库；批次按能力分目录
├── reports/                每轮评测报告
└── LICENSE
```

## 准备

需要 Node 22 及以上。

```
npm install
```

模型与服务商写在 `bench/config/models.json`（不进版本库）。没有这个文件时先复制模板再填：

```
copy bench\config\models.example.json bench\config\models.json
```

模板里 `providers` 是服务商（`type` 取 `ollama` 或 `openai`，`api_key_env` 只写环境变量名，不写密钥值），`models` 是可用模型键，`roles` 指定默认的答题模型与裁判模型。启动页的「配置模型」按钮可增删模型与服务商，不必手改文件。

## 两种测试方式

两种方式跑的是同一条流水线：记忆查询 → 大模型答题 → 裁判批阅 → 报告生成。产物都落在 `bench/results/<能力>/<批次名>/`。

### 方式一：启动页（图形界面）

双击仓库根目录的 `打开启动页.cmd`。脚本会：已在 8788 监听则直接打开浏览器；否则先装依赖（首次）、在后台起服务，等服务就绪后打开 `http://127.0.0.1:8788/`。

等价的手工命令：

```
npx tsx bench/scripts/launcher.ts --port 8788
```

脚本带一个开关：`打开启动页.cmd --no-open` 只起服务、不打开浏览器。文件本身是 GBK 编码加 CRLF 换行，用 UTF-8 编辑器改会乱码，改完另存为 ANSI/GBK。

启动页上从上到下是：

1. **运行参数**：能力（决定题库与提示词取自哪个能力目录）、批次名（默认按当前时间生成）、当前题库、注入上限条数/字数、召回候选数、向量 floor、检索通道（向量、查询改写）、题段多选。
2. **本次使用的提示词**：从 `bench/capabilities/<能力>/prompts/` 选一份，可直接编辑，另存为新文件。
3. **模型**：答题模型、写入模型（被测系统做记忆提炼用，可留空）、裁判模型；右侧「配置模型」增删模型与服务商。
4. **被测对象**：`bench/adapters/` 下每个系统一张卡，可多选；勾选顺序即执行顺序。右侧「怎么接入一个被测对象」给接入步骤与最小骨架。
5. **开始评测**：提交后页面按四个节点显示进度、逐节点耗时，答题与裁判显示 `3/40` 这类逐题进度。中途失败只重跑大节点。
6. **已跑批次**：点一行看该批次的进度与耗时，批次名右侧的 ↗ 直接打开这批的结果页。

题库管理在独立页面 `http://127.0.0.1:8788/datasets`（启动页「运行参数」右上角「管理题库 ↗」进入）：左侧题段、中间对话语料、右侧题目，三类都能就地改、逐条保存，也能新增题段/语料/题、导入 JSON 题库、删除题库（移到该能力的 `dataset/_trash/`）、配置题库源并从仓库拉取。页面按能力显示，地址后面带 `?capability=memory`。

结果页在 `http://127.0.0.1:8788/reader`（启动页右上角「打开阅读器 ↗」）。

### 方式二：纯命令行（不启页面）

一条命令跑完四段流水线，批次名自定：

```
npx tsx bench/scripts/pipeline.ts ^
  --adapter bench/adapters/living-memory ^
  --systems lm-vec ^
  --dataset bench/capabilities/memory/dataset/base ^
  --subjects all ^
  --prompt bench/capabilities/memory/prompts/answer-v2.md ^
  --answer qwen35 ^
  --judge qwen35 ^
  --batch my-run-01
```

主要参数：

| 参数 | 含义 | 默认 |
| --- | --- | --- |
| `--adapter` | 适配器目录 | `bench/adapters/living-memory` |
| `--systems` | 该适配器下要跑的系统 id，逗号分隔 | 清单里的全部 |
| `--dataset` | 题库目录；从路径认出所属能力 | 默认能力的默认题库（memory → `bench/capabilities/memory/dataset/base`） |
| `--subjects` | 只跑指定题段（`d01,d02`），`all` 为全部 | `all` |
| `--prompt` | 答题提示词文件 | 该能力的默认提示词（memory → `answer-v2.md`） |
| `--answer` | 答题模型键（来自 `models.json`） | `roles.answerer` |
| `--judge` | 裁判模型键，逗号分隔 | `roles.judges` |
| `--write` | 写入模型键，留空表示由被测系统自己提炼记忆 | 空 |
| `--batch` | 批次名前缀，实际目录为 `<批次名>__<系统 id>` | 按时间生成 |
| `--params` | 参数文件（注入上限、适配器配置），通常由启动页写出 | 空 |
| `--resume` | 断点续跑，已完成的节点跳过 | 关 |
| `--stages` | 只跑其中几个节点，如 `answer,judge` | 四段全跑 |
| `--results` | 产物根目录 | `bench/results/<能力>/` |

上面用 `^` 按 Windows 命令行换行；PowerShell 里把 `^` 换成反引号，或整条写成一行。

跑完补判分与报告（流水线末尾已自带一次报告，单独重跑时用下面两条）：

```
npx tsx bench/scripts/judge.ts --records bench/results/<批次名>/records
npx tsx bench/scripts/report.ts
```

`judge.ts` 的 `--dataset` 不给就用记忆能力的默认题库；判别的题库不是默认那份时要显式指定，否则金标取错、明细里会出现串题。

## 结果怎么看

全部在本机，不发布到任何线上地址。

- `bench/results/reader.html`：单文件静态页，数据内嵌，双击即可看，也可以直接发给别人。页面里的「横向对比」把 2–4 批放一起比，勾选顺序的第一批作为口径基准，能力/答题模型/判分规则/数据集/题数不同的批次会被压淡但仍可点。这个文件由 `report` 生成，内含本机各批次的结果，不进版本库。
- `刷新阅读器.cmd`（仓库根目录）：双击重算全部批次、重新生成 `reader.html` 再打开。新克隆的仓库里没有 `bench/results/`，用这个脚本一次就能把快照建起来。
- `bench/results/刷新快照.cmd`：`report` 跑时顺手写在结果目录里的同一件事，位置贴着 `reader.html`，方便在手边双击。
- 启动页跑的批次会自动刷新快照；命令行跑的批次需要手动跑一次 `report`，或点阅读器里的刷新入口。

### 结果目录的约定

- **批次目录名就是这批结果的 id**。改名不改分数（分数在目录内的 `judged/*/judged.jsonl`），但页面要重跑一次 `report` 才显示新名字。
- **删掉批次目录，这批结果就从页面上消失**，且不可恢复。
- 批次目录里至少有三样：`records/`（问答原始记录）、`judged/`（判分结果）、`dataset.txt`（这批用的哪个题库，`report` 靠它取金标）。`params.json` 记录当次注入参数。
- 需要长期留档的旧批次挪到仓库外（如 `_backup/`）。不同口径的产物混在同一页里无法横向比。

## 被测系统怎么接

被测系统以外部进程接入：`bench/adapters/<系统>/` 下放 `adapter.json`（清单与系统列表）、`index.mjs`（读写协议实现）、`README.md`（安装与配置说明）。适配器只负责写记忆和检索记忆、把材料交回；答题提示词与答题模型由评测程序统一提供，不同系统不各带一套，否则分数不可比。

最小可跑的参考实现在 `bench/adapters/example-echo/`，四个命令（init / write / retrieve / close）各回一行 JSON。启动页「怎么接入一个被测对象」里有完整字段说明与手动验证命令。

仓库里只带这一个参考适配器。接自己系统的适配器属于本地私有内容，写在 `.gitignore` 里（`bench/adapters/living-memory/`），不进版本库；换一台机器要接自己的系统，照参考实现补一份即可。

## 加一个能力

新能力建一个目录，补四样东西：

1. `bench/capabilities/<id>/capability.json`：`id`、`title`、`desc`、`dataset.default`、`dataset.titles`（题库目录名 → 界面上显示的名字）、`prompts.default`、`types`（题型 → 中文名与说明）、`behaviors`（期望行为 → 中文名与说明）、`dimensions`（评分维度）。启动页的能力下拉、题库页的字段中文名都读这里。
2. `bench/capabilities/<id>/dataset/<题库目录名>/`：`dialogues/dNN.jsonl`、`dialogues/dNN.meta.json`、`questions/dNN.questions.jsonl`，格式见 `bench/schema.md`。
3. `bench/capabilities/<id>/prompts/`：答题提示词。不同的能力用不同的提示词，不共用一个。
4. 判分分支：`bench/scripts/lib/judge-rules.ts` 的题型枚举与判定要跟着 `types` 扩；聚合分数与阅读器的维度口径也要按新能力的 `dimensions` 调整。

能力之间不共用题库、不共用提示词，也不共用结果目录：批次落在 `bench/results/<能力>/<批次名>/`，阅读器只允许在同一能力内横向对比。

## 边界

当前只提供记忆方面的评测。

## 已知局限

- 单轮实测，不重复跑，不报置信区间。
- 回答模型随期更换；跨期比较只在同一回答模型内成立。
- 「类人」维度的分数来自人工判断，每个分数附理由，不与客观分合并。
- 数据集的对话为构造材料，不代表真实用户分布。
