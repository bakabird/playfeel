# 游感 Playfeel 提示词调优实验

解压后进入实验目录。需要 Node.js 24+。请在游感仓库中安装依赖并构建项目，在 OMP 中配置实验模型。可通过 `TOTOLOOK_OMP` 指定可执行文件。模型服务须可访问。

在实验根目录开启会话，按客户端提示信任该目录。Claude Code、Pi 和 OMP 输入 `/start-tuning`，Codex 输入 `$start-tuning`。也可以直接发送「使用 start-tuning 技能开始调优」。

在项目运行 `npm run dev`，通过 Promptfoo 的 **View Results** 查看每次评估。运行命令返回结果链接。实验包先读取 `TOTOLOOK_PROJECT_ROOT`，再从上层目录查找游感项目，最后尝试导出时记录的项目路径。移动项目后可设置 `TOTOLOOK_PROJECT_ROOT`。

手动运行时可使用以下命令。

1. 执行 `node tune.mjs inspect` 查看题目和严格分数门槛。
2. 执行 `node tune.mjs run` 建立基线，记录 JSON 返回的 id。
3. 将新版起始提示词写入 candidate.md，在同目录的 candidate.notes.json 填好调整思路后执行 `node tune.mjs run --prompt candidate.md`。
4. 执行 `node tune.mjs compare 基线ID 候选ID` 比较结果，再根据未满足的标准调整提示词。
5. 生成遇到暂时故障时执行 `node tune.mjs retry 轮次ID` 补跑缺项。已有输出的评分缺项用 `rescore` 补评。使用 `node tune.mjs verify 轮次ID` 以原轮保存的提示词独立复验。

每个新版候选的说明文件与提示词同名，扩展名为 `.notes.json`。例如 `candidate-5.md` 搭配 `candidate-5.notes.json`。示例：

```json
{
  "problem": "上一版引用了一段无法从画面核对的文字。",
  "change": "移除提示词中的示例台词，要求逐字引用前回看对应画面，减少示例对观察的干扰。",
  "expected": "逐句核对新版的画面引文，同时检查其他录像里清晰可读的提示是否仍被保留。"
}
```

说明随该轮提示词一同存档，仅用于复盘。基线无需填写说明。独立复验沿用原轮次的调整说明。

固定条件保存在 experiment.json。各轮的提示词、输出、评分及原生 OMP 会话保存在 rounds 下。

## 实验取帧

生成会话的 `read` 可用以下参数读取同一份录像。帧号从 0 开始。时间点取该时刻正在显示的帧，区间从起点按步长取样。终点恰好落在采样序列上时会取该点。每次最多取 12 帧。

| 读取方式 | 参数 |
| --- | --- |
| 录像概览 | `{"path":"upload.mp4"}` |
| 按帧号 | `{"path":"upload.mp4:60"}` |
| 按时间 | `{"path":"upload.mp4:2s"}` |
| 指定多个时间点 | `{"path":"upload.mp4","times":["3s","4s","5s"]}` |
| 指定多个帧号 | `{"path":"upload.mp4","frames":[16,17,19]}` |
| 固定间隔取样 | `{"path":"upload.mp4","range":{"start":"3s","end":"5s","step":"1s"}}` |

成功项包含图像、实际帧号和相对录像起点的时间。批量结果按请求顺序列出每项成功或失败。

执行 `node tune.mjs summary` 按提示词全文汇总独立生成，复评分开列出。`summary` 和 `compare` 的 `trace.frames` 包含取帧调用数、请求取样数、成功帧数、失败数、未知结果数，以及按实际帧去重的时间点和重复读取次数。同一帧多次返回，从第二次起计为重复。`requestedTargets` 列出每个请求帧号或时间及其次数。`trace` 中原有的时间点字段仍统计请求时间，概览单列。旧日志缺少返回结果或实际帧信息时，相应结果或精确去重统计显示为未知。生成耗时以毫秒计，旧轮次用生成会话日志首末时间估算。日志缺失时 `trace` 为 `null`。

## 回合与结果

每轮用同一份起始提示词，让每个生成模型独立处理每份输入材料。版本 4 还会让所选提示词打分器对起始提示词评价一次。提示词评分和全部「生成模型 × 材料 × 命中打分器」组合的首次评分都严格高于门槛才达标。缺少任一评分时该轮为未完成。用 `summary` 查看跨轮评分和读帧统计。点击结果链接查看每个打分器的原始分、评分概要和逐条判定。

可用 `node tune.mjs rescore 轮次ID --model g1 --material 资源ID --scorer "打分器名称"` 只复评一个组合。省略筛选可复评所有已有输出。用 `inspect` 查看包内模型标识、资源 ID 和打分器名称。版本 2 的单个生成模型使用 `g1`，版本 1 的实验使用 `rescore 轮次ID`。

提示词评分只存在于测试运行与版本 4 实验中，不提供单独复评命令。提示词模型评分各有独立原生会话，内置规则不产生会话。
旧实验包可在游感仓库运行 `npm run tune:round -- <实验包目录> <命令>`，例如 `npm run tune:round -- /path/to/experiment verify <轮次ID>`。候选文件路径相对于执行命令时的目录。旧轮次可供比较和复评。

如果 Promptfoo 已经写入结果而轮次导入失败，运行 `node tune.mjs recover 轮次ID [批次ID]` 重新导入同一次评估。批次 ID 支持补跑和复评。

## 生成补跑与独立复验

- 版本 2 至 4 的实验可用 `node tune.mjs retry 轮次ID --model g3 --material 资源ID` 补跑生成失败的组合。省略筛选会处理全部符合条件的缺项。补跑使用原轮归档的提示词和固定配置。运行前校验实验包配置与录像指纹。
- HTTP 429、500、502、503、504 和明确超时允许补跑。每个原轮组合最多补跑两次。已有输出、次数用尽或错误不符合条件时，命令返回跳过原因。`completion.pendingRetryIds` 中的批次先用 `recover` 导入。
- 补跑成功后，Promptfoo 会运行该组合原有的输出打分器。生成已成功但评分失败时，按材料、模型和打分器运行 `rescore`。报告采用该补跑输出每项首个有效分，同时保留全部评分记录。
- `summary` 与 `compare` 的 `completion.initial` 是首轮结果，`completion.effective` 是补齐后的结果。两者显示已完成的组合数和达标状态。`retries` 保留补跑批次、Promptfoo 链接、生成会话和实帧统计。`completion.retryGenerationCalls` 统计实际启动的补跑生成会话。
- `verification.eligible` 为真时可以发起正式独立复验。全矩阵重新生成后，`verification.status` 表示复验结果，`verification.accepted` 标记两次连续完整达标。补跑后齐全并过线可以发起复验，连续达标次数从后续完整轮次开始计算。源轮未取得资格时，`verify` 运行会标记为诊断。
