export const commentaryStyle = 'ste-zh-bullets' as const;
export type CommentaryStyle = 'ste-zh' | typeof commentaryStyle;

export const writingInstructions = [
  '概述短评和体验问题采用简化技术中文（STE）。保留自然的游戏评论语气。直接写游戏，不写工作状态、审查过程或规则名称。',
  'overview 和每条 description 必须使用项目符号列表。每项独占一行，以半角短横线和空格「- 」开头。只写一级列表，不得夹入段落、序号或小标题。JSON 中用 \\n 分隔各项。每项只写一句，只说一件事。',
  '每句最多 40 字。一个汉字、一个英文单词、一个数字或一个标识符各计一字，标点不计。用具体动词，条件放在结果前。同一对象始终用同一名称。界面原文用「」标明，数字和按键名保持原样。',
  '体验问题的 title 直接点明对象和具体困难。type 用简短的中文词组。description 先分项写看见或听见的事实，另列一项写对玩家判断或操作的影响。条件性判断写清适用场景。不得把推测写成事实。',
  '概述短评 overview 的首句直接写最重要的体验判断。其余各项用具体玩法或反馈说明理由。最多 6 项。写清乐趣或困难来自哪里。不得罗列问题标题或为了凑齐正反两面而补写事实。',
  '送审前检查问题。交稿前逐句检查概述，保留通过审查的问题原文和证据。核对每个动作的主语。写明玩家能看清什么、怎样判断或何时能喘口气。关卡、挑战和节奏没有人的感受。用具体的游玩代价替代抽象的负担。只输出成稿。',
].join('\n');

const sentences = new Intl.Segmenter('zh-CN', { granularity: 'sentence' });

export function proseIssue(paragraphs: string[], bullets = false) {
  for (const [index, paragraph] of paragraphs.entries()) {
    let count = 0;
    const text = paragraph.replace(/[Ａ-Ｚａ-ｚ０-９＿]/gu, char => char.normalize('NFKC')).replace(/\s+/gu, ' ')
      .replace(/([「『“][A-Za-z_0-9]+)[!！?？]+(?=[」』”])/gu, '$1');
    for (const { segment } of sentences.segment(text)) {
      const length = segment.match(/\p{Script=Han}|[A-Za-z_][A-Za-z_0-9]*|\d+(?:,\d{3})*(?:\.\d+)?/gu)?.length ?? 0;
      if (!length) continue;
      count++;
      if (bullets && count > 1) return '第 ' + (index + 1) + ' 项包含多句。请拆成多项，每项只写一句。';
      if (length > 40) return '第 ' + (index + 1) + (bullets ? ' 项' : ' 段第 ' + count + ' 句') + '有 ' + length + ' 字。每句最多 40 字。';
    }
    if (bullets && !count) return '第 ' + (index + 1) + ' 项缺少文字。';
    if (count > 6) return '第 ' + (index + 1) + ' 段有 ' + count + ' 句。请精简，每段最多 6 句。';
  }
}
