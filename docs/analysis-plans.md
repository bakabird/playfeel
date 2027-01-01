# 分析方案与第八阶段接入

首页通过 `homePlanChoices` 合并速评（10 分钟）、深评（60 分钟）和测试台发布的方案。深评沿用原 60 分钟档的编号和八项研究。旧 30 分钟档不再接受新任务。测试台保留 Lite、常规和 Ultra 的原有编号。当前和旧版时间档的编号均由首页保留。测试台不能用这些编号创建版本。

发布模式无需实例化 Testbench 或开放测试台 API。数据库没有发布表时，首页仍提供速评和深评的 v1 版本。两档都通过 `src/server/published-plans.ts` 执行。以下代码演示读取测试台发布的版本。

```ts
import { runPublishedPlan } from './published-plans.js';

const choices = history.publishedPlans();
const snapshot = history.publishedPlan(planId);
if (!snapshot || snapshot.version !== version) throw new Error('方案发布版本已变更。');
const result = await runPublishedPlan({ snapshot, video, path, directory, signal });
const materials = result.materials;
```

- `listPublishedPlans(db: DatabaseSync)` 只返回每个方案当前发布版本的 `{planId, version, name, publishedAt}`。提交时按服务器端的 `readPublishedPlan(db, planId)` 取得完整 `PublishedPlan`，校验用户所选版本仍一致。将整个快照写进队列，执行时传回原快照，不重新解析别名或查询最新版本。客户端只选身份和版本，不能提交快照、路径或任意提示词。
- `runPublishedPlan({snapshot, video, path, directory, signal, onProgress?})` 接受可信的已发布快照、`TestbenchVideo`（id、fileName、alias、durationMs）、已暂存的 upload.mp4 绝对路径、该任务独占的归档根目录和 AbortSignal。无需资料库、模型设置或测试台数据库。调用方保留原片并管理归档生命周期。可选 `onProgress(stage: PlanStageRun)` 接收各阶段状态副本。
- 正常返回 `{id, snapshot, video, sourceSha256, startedAt, finishedAt, stages, materials}`。按 `materials[stageId]` 读取 `{id, version, type, text, model, effectiveThinkingLevel, prompts, dependencies, workspace, ...}`。阶段可重复，不能仅凭类型假定唯一。正式生成使用独立运行内版本和唯一物料 ID，不写入测试台货架。失败抛出 `PlanExecutionError`，其 `result` 保留成功物料和失败详情。取消等待已启动阶段清理后抛出 signal.reason。
- `sourceSha256` 是本轮实际暂存文件的 SHA-256。运行器复制一次调用方的暂存文件，后续各阶段共享只读副本，结束后清理。第八阶段入队时须持久化原片和快照，建议同时保存实际暂存文件的摘要。传入 video.sourceSha256 时，运行器在调用模型前核对它。资料库 ID 可能对应转码前的原始录像，不能代替该摘要。请保留原始文件直到执行结束。
- 每份正式物料附有 `origin: 'model'` 和 `independentlyVerified: false`。有逐帧归档的物料在 `evidence` 中列出 `{frame, timeUs, sha256}`，其中摘要对应 `<directory>/<物料 id>/workspace/evidence/<frame>.jpg`。这些字段可核对录像、时码与图片，不能证明模型描述准确。阅读阶段的自由文本未自动拆分为事实，评价时须将模型描述、逐帧观察和推论分别处理。结构化阶段保留原输出中的观察、推论与疑点字段。
- 录像专属固定物料仅用于测试台。首页发布要求该版本在测试台完整成功过，所有输入可从任意新录像生成。发布历史版本只移动该方案的发布指针，不修改已保存快照。首页负责选择哪些产出可交给正式评价。本阶段不执行正式评价。

## 八项研究的依赖

可依次添加分段、画面阅读、元素图鉴、界面与教学信息、关键事件、玩法说明书、玩家行为和视听反馈。唯一匹配的上游会被预选。画面阅读、图鉴和界面均可引用分段，关键事件必需分段和图鉴，可选界面。最后三项均须从同一版事件及其对应的分段和图鉴取证。说明书还必需界面，可选画面描述。行为与反馈的界面选择须与事件一致，事件未使用界面时留空。若固定复用事件，请同时选择该事件实际引用的上游版本。

事件编号只在所属物料版本内有效。使用 `dependencies` 及结构化物料的 `sources` 核对 ID、版本与原片，按事件条目的 `verification`、`titleStatus` 和观察的 `stateStatus` 解读。玩法说明书的规则、解释和证据分别核对。行为与反馈中的模型归类仅指采样帧，输入、因果、胜负或心理感受不能根据编号和帧校验直接确认。第八阶段使用这些资料时须保留原有标签和来源。模型原始回复仅供审查，不作为下游物料。

## 在测试台编排

Lite、常规和 Ultra 的阶段、依赖与输出货架固定。点击档位打开最新保存版本，未保存过时加载内置模板。可以为每个阶段修改提示词、模型和档位。v1 保留给内置模板，首次保存为 v2。验证发布后，首页按方案编号采用发布版本，同名自定义方案独立显示。已经排队的任务使用提交时的快照。

创建自定义方案时可以自由编排以下内容。

1. 打开 `/testbench#plans`，输入方案名。按需添加、上移、下移或删除阶段。每个阶段选择自己的模型、Thinking Level、提示词和输出货架。清空预设时禁止保存，如要手动配置模型请明确选择手动输入。默认采用该测试项的主模型与文本字段，不携带独立测试的批量模型或评分配置。
2. 所有阶段共享同一份只读录像。资料库 ID 相同的两个编码可能使用不同时间轴，重跑时必须匹配本轮的实际文件摘要。摘要不一致时需恢复原文件或新建运行，缺少摘要的历史运行仅供查看。其他输入按类型选择任意位置的上游阶段，也可先选择原始录像，再从同一录像对应的货架固定一个物料版本。新增阶段时若只有一个类型匹配的来源，编辑器会预选该阶段。可选输入可清空。
3. 保存版本后运行。展开阶段查看配置，在右侧查看每次尝试的开始偏移、耗时、来源、产出和错误。点击物料可查原文、实际提示词和工具读取记录。运行耗时按尝试的时间区间合并计算，空档和因进程中断而耗时未知的尝试不计入。对比要求录像 ID 与实际文件摘要均相同。
4. 失败后无关分支继续运行。等本轮结束，重跑失败阶段默认沿用原尝试的输入。若上游更新，可另选新版并确认。沿用原版生成的结果会标为待重新生成，等待它的阶段仍被阻塞。完成当前版本后才释放等待它的未执行阶段。重启时，未完成的阶段标记为中断，等待上游的阶段继续阻塞，需手动发起重跑。不会静默重发模型请求。
5. 重新生成已成功的阶段会新增尝试，成功后所有已完成的直接和间接下游标为待重新生成。手动按依赖顺序逐个生成，历史尝试始终保留原引用。展开「上游物料来源」可查看物料 ID、所属方案版本、运行、模型与输入关系。沿固定物料递归追溯其他方案的上游，提示新版和需要重做的中间物料及本轮阶段。历史输入或摘要不明时标为未知。若要改用固定新版，明确选择物料并保存新的方案版本。
6. 选择已验证的通用版本，点击「发布给首页」。再次保存只追加版本，发布操作单独确认。已验证表示至少完成一次整条流程，不代表内容准确或已通过正式评价。

## 管理接口

所有路径都位于测试台已有的 `/api/testbench` 路由之下，写操作使用同源 JSON。类型见 `src/analysis-plans.ts`。

| 请求 | 说明 |
| --- | --- |
| GET /plans | 全部历史版本及验证、发布状态 |
| POST /plans | 保存不可变快照。新方案传入新的 UUID 和 baseVersion 0，追加时传已知最新版本号，防止并发覆盖 |
| GET /plans/{planId}/{version} | 读取指定快照及固定模型、档位、文本与输入输出声明 |
| GET /plans/{planId}/{version}/runs | 该版本的全部运行 |
| PUT /plan-runs/{uuid} | 传入 planId、version、videoId，返回 202。同一编号和参数重复提交可安全取回原运行 |
| GET /plan-runs/{uuid} | 查询快照、阶段、历次尝试、来源 lineage、可用输入 nextInputs 和未采纳更新 updates |
| POST /plan-runs/{uuid}/retry | 提交 stageId、attempt、mode、inputIds。attempt 为当前尝试总数 |
| POST /plans/publish | 传入 planId、version，将该方案的一个已验证通用版本发布给首页 |

保存时传入 `{planId, baseVersion, name, stages, videoId?}`。阶段为 `{id, testId, model, values, outputShelf, sources}`，其中 id 为阶段内引用所用的唯一编号。sources 按输入 key 选择 `{stageId}` 或 `{materialId, shelfId}`，原始录像隐式传入。指定固定物料时还须提供 videoId。每个方案支持 1 至 32 个阶段，服务进程内方案运行共用两个执行名额。界面顺序用于展示和就绪任务排序，依赖满足后即可运行，无需等待同层无关分支。独立测试仍使用原队列。

### 重跑与审计

- 按当前上游重新生成时使用 `mode: 'current'`，`inputIds` 取页面读取的 `nextInputs[stageId]` 中各输入的物料 ID，形如 `{segments: '…'}`，没有物料输入时传 `{}`。若缺少该阶段的 nextInputs，需先完成上游。失败后沿用原输入时使用 `mode: 'original'`，从最后失败尝试的 `inputs` 提取同样的映射。
- 服务端在写入前核对尝试次数和输入 ID 集合。页面过期返回 400，须刷新并重新确认。202 只表示已受理，仍需轮询。后续如发现录像摘要不符，阶段会显示拒绝原因，不创建新尝试、不启动模型。所有成功和失败尝试保留当时的输入。
- `lineage` 包含历次尝试和固定物料的上游，`inputs` 按端口关联物料 ID，历史未知时为 null。更新仅对当前结果或最近一次失败的依赖提示。`updates[].through` 列出需重做的外部物料 ID，`affected` 为本轮阶段 ID。
- `attempt.recoveredAt` 表示重启恢复时间。存在该字段时，`finishedAt` 只记录最后可确认的执行边界，即尝试开始时间，实际耗时未知。对比时应排除这次尝试，不可用恢复时间估算执行时长。

## 模拟复验

在隔离项目副本执行 `npm run build && node --test test/analysis-plans.test.mjs`。测试会生成短片并使用模拟 OMP，验证真实取帧、读物料、子进程时间重叠、工作区、版本、发布、失败、取消和临时服务进程重启。测试保留阶段的原始校验逻辑。需要复验 190.949 秒样片时，可传入 `TOTOLOOK_PLAN_SAMPLE` 指向隔离副本，再按 `--test-name-pattern='two plans'` 运行对比用例，或按 `--test-name-pattern='all eight'` 检查完整物料链和发布运行器。诊断输出依次记录阶段编号、开始与结束偏移毫秒、产出类型和版本，并列出模拟进程的开始与结束时间。模拟回复只用于验收编排。
