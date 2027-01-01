# 游戏评论与游戏设计资料

游感采用 IGN 式的编辑口吻。每节评测从一个具体画面、动作或声音切入，判断相关设计如何改变玩家的选择、理解或期待。下面的资料可以用来选角度、核对证据和打磨措辞。

## 游戏设计资料

| 想判断什么 | 原始资料和读法 | 看录像时怎么用 |
| --- | --- | --- |
| 机制怎样带来体验 | Hunicke、LeBlanc 与 Zubek 的 MDA 从机制、运行时动态和玩家体验三个角度分析游戏。第三项涵盖挑战、探索等体验。 [MDA 原论文（PDF）](https://www.cs.northwestern.edu/~hunicke/pubs/MDA.pdf) | 找出眼前一条规则怎样改变选择。例如，只能带走一个道具时，看看回复道具和任务物品分别能解决什么问题。 |
| 玩家能否预判，能否读懂结果 | Doug Church 从形成行动意图和感知行动结果两个方面分析互动。 [Formal Abstract Design Tools](https://www.gamedeveloper.com/design/formal-abstract-design-tools) | 看行动前有何线索，行动后有何反馈。失败时，可以分别检查威胁是否看得见、后果是否说得清。 |
| 教程有没有让人学会 | Celia Hodent 记录了《Fortnite》早期测试中的一个例子。一名玩家在教程里做过合成，到了下一关却想不起怎么打开合成界面。 [UX of Onboarding and Player Engagement](https://celiahodent.com/gamers-brain-ux-onboarding/) | 顺着首次提示、练习和再次遇到同类问题的顺序看。片段只覆盖第一次操作时，可以具体评论提示的时机和清晰度。 |
| 动作手感和反馈 | Steve Swink 讨论输入、响应、动画与声音怎样共同构成手感。Maddy Thorson 用《蔚蓝》展示容错设计，例如角色离开平台边缘后还有短暂的起跳机会。 [Game Feel](https://www.gamedeveloper.com/design/game-feel-the-secret-ingredient) · [Celeste & Forgiveness](https://maddymakesgames.com/articles/celeste_and_forgiveness/index.html) | 录像可以支持对动作表现的评价，例如命中闪光是否被特效淹没。起跳宽限、按键响应和输入延迟需要可核对的输入记录与合适的测试。 |
| 关卡怎样安排学习和战斗节奏 | Maddy Thorson 在 GDC 介绍《蔚蓝》的关卡制作和区域编排。张樊钧的中文《旺达与巨像》分析用弱点、可攻击时机和路径拆解战斗。 [Designing Celeste（GDC 演讲）](https://www.youtube.com/watch?v=4RlpMhBKNr0) · [《旺达与巨像》的关卡设计分析](https://solingames.com/zh/writing/colossus-level-design) | 看哪里先让人安全观察，哪里再要求执行，失败后要从哪一步重来。评价一个 Boss 回合时，可以具体指出观察提示和发起进攻之间的关系。 |
| 关键信息是否容易察觉 | Microsoft 的 XAG 103 讨论用视觉、音频等多个通道传达同一条关键信息。 [XAG 103](https://learn.microsoft.com/en-us/xbox/accessibility/xbox-accessibility-guidelines/103) | 看警告是否还有图形、文字或可辨认的声音辅助。只描述片段所示的提示，改键、字幕开关或其他辅助选项需要另查。 |

## 游戏评论范例

- **Alex Wiltshire 写《陷阵之志》**。从列车和建筑几乎同时遇险的一回合写起，把攻击预告、推移敌人和改变攻击目标串成一个具体抉择。可以学他先讲眼前发生的事，再说战术张力从哪来。对照开发者复盘的 *Telegraphed Attacks* 部分，可以看同一条规则在设计过程中怎样改变威胁来源。 [PC Gamer 原评](https://www.pcgamer.com/into-the-breach-review/) · [GDC 开发者复盘（PDF）](https://media.gdcvault.com/gdc2019/presentations/Into%20the%20Breach%20Postmortem%20Final.pdf)
- **Suriel Vazquez 写《哈迪斯》**。从第一次打过最终 Boss 的感受切入，再解释死亡后回到冥府、同伴对话和后续出逃怎样交织。可以学他把「我还想玩」写具体，交代下一轮能期待什么。 [GameSpot 原评](https://www.gamespot.com/reviews/hades-review-the-long-hard-road-out-of-hell/1900-6417568/)
- **Clint Hocking 写《生化奇兵》**。将玩法给出的利益选择与推进主线所需的行动并列，从中提出自己的主题解读。和《哈迪斯》原评放在一起读，可以比较玩法怎样强化叙事，也可以观察作者怎样从奖励和选择推导出主题上的张力。两篇都有剧情细节。 [Ludonarrative Dissonance in Bioshock](https://clicknothing.com/2007/10/07/ludonarrative-d/)

## 从片段到评论

1. **先定位片段。** 找到一个能回看的画面或一小段时序，记下对象、变化和结果。DiGAP 提议记录版本、平台、游玩方式和采集材料。用于短录屏时，可以把结论限定在画面所示的模式、设置和过程。 [DiGAP 原论文](https://orbi.uliege.be/handle/2268/290129)
2. **说清它影响了什么。** 按「当时能知道什么 → 有什么行动空间 → 结果怎么呈现」找出最有信息量的一处。录像里的人反复开关菜单，只能直接说明发生了这些操作。想确认他为什么反复打开，可以在试玩时问「你刚才在找什么？」 [Doug Church 原文](https://www.gamedeveloper.com/design/formal-abstract-design-tools) · [Steve Bromley 的试玩观察方法](https://gamesuserresearch.com/find-usability-issues-in-games-with-playtests/)
3. **给出限定在片段内的判断。** 可以从不同角度评价同一条线索，每节应说明一个具体的体验影响。录屏证据来自抽帧后的文字观察、对白转写和估计性的声音标签。精确输入时机、机制持续时间和音源归属需要对应的证据。 [评论生成流程](../src/server/analysis.ts) · [抽帧与音频说明](../README.md#分析过程)

### 同一段录像的两种评测角度

一段虚构的回合制战斗在 `00:42` 显示从敌人指向补给车的红线。`00:47` 敌人被推到旁边一格，红线随之转向空格。`00:50` 攻击落在空格，补给车完好。

- **玩法机制**　「把敌人推开一格就能保住补给车，站位本身成了一种防御手段。这一回合的关键选择是改变攻击落点。」
- **上手与引导**　「敌人被推走时，红线立刻转向空格。画面在攻击落下前就交代了这一推的结果，玩家有机会当场理解预告线怎么读。」
