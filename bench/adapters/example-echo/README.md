# example-echo

协议自检用的最小适配器。它按轮次累积用户原话，检索时按字符二元组重叠度返回最像的几条。

**它不是评测工具，也没有任何记忆能力**。用途只有一个：验证 `bench/scripts/run-eval.ts` 与适配器协议能跑通。

仿写自己的适配器时照这个目录的四个文件来：

| 文件 | 作用 |
| --- | --- |
| `adapter.json` | 声明 `name`、启动命令 `cmd`、是否自带 `answer`、`config` |
| `index.mjs` | 从 stdin 逐行读 JSON 命令，向 stdout 回一行 JSON |
| `README.md` | 这个系统怎么装、怎么配、有什么已知限制 |

需要实现的命令是 `init`、`write`、`retrieve`、`reset`、`close` 五条；自带回答能力的系统再加 `answer`。
