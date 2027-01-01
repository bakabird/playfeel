---
name: start-tuning
description: 在游感导出的实验目录中迭代画面阅读的起始提示词，用固定打分器评估候选并独立复验达标结果。
---

在含有 `tune.mjs` 和 `experiment.json` 的实验根目录运行命令。只修改候选起始提示词，保留输入材料、系统提示词、模型、题库和门槛。

1. 执行 `node tune.mjs inspect`，读取基线提示词、提示词打分器、输出评分标准、调用次数和门槛。运行 `node tune.mjs summary` 查看同一提示词的各次独立生成、提示词评分及输出复评，接着已有结果迭代。首次使用 `node tune.mjs run` 生成基线。
2. 阅读输出和逐条判定，围绕具体漏项调整观察方法。让提示词能用于同类录像，提炼多份输入共有的观察方法，把实际答案留给模型判断。每版另存为尚未使用的 `candidate-N.md`。定稿后、运行前，在同目录写 `candidate-N.notes.json`，三个字段都填写非空文本。
   - `problem`（观察到的问题）：写明参考轮次、材料、生成模型、输出中的问题，以及对应的评分判定或画面依据。
   - `change`（改动及理由）：说明具体改了哪条指令，以及这项改动如何解决上述问题。
   - `expected`（预期与验证）：写出要在哪份材料、哪条标准或哪段输出上检查什么变化，以及要留意的退步。

   运行 `node tune.mjs run --prompt candidate-N.md`。记录命令返回的轮次 ID 和 Promptfoo 结果链接。
3. 轮次有缺项时，按 `README.md` 的「生成补跑与独立复验」恢复。暂时故障用 `retry`，已有输出的缺项用 `rescore`，导入未完成用 `recover`。持续故障报告具体错误与受影响的组合。用 `node tune.mjs compare 基线ID 候选ID` 检查提示词评分与各输出的分差、改善项和退步项。
4. `verification.eligible` 为真时，执行 `node tune.mjs verify 轮次ID`。如果来源经过补跑，第一次全量复验通过后，用这次复验的轮次 ID 发起下一轮。`verification.accepted` 为真时完成验收。默认每次启动最多新增 6 轮完整生成，含基线和复验。用户指定预算时采用其预算。补跑使用每个组合的额度，单列 `retryGenerationCalls`。
5. 运行 `node tune.mjs summary`。对照同一提示词各轮的评分、耗时和 `trace.frames`，按 `README.md` 的「实验取帧」解释取样结果和未知值。报告推荐提示词全文、轮次 ID、Promptfoo 结果链接、提示词评分、各模型在各材料上的分数、相较基线的改善和退步，以及首次结果、补齐结果和独立复验状态。预算用尽时报告当前最佳结果。
