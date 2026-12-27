# baselines

每轮评测定稿后，把该轮的聚合指标快照存成一个 json，文件名 `<轮次>.json`（如 `e23-vector-channel.json`）。

进 git：单个文件几百 KB，便于跨轮对比和外部核对。逐题原始产物不放这里，放 `bench/results/`（gitignore）。

每个快照至少含：轮次名、日期、数据版本、回答模型档位、裁判模型、各指标聚合值与样本量。
