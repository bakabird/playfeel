import type { ReviewAngle } from '../contracts.js';

export interface ReviewAngleProfile extends ReviewAngle {
  focus: string;
}

export const reviewAngles: ReviewAngleProfile[] = [
  { id: 'mainstream-casual', name: 'Gameplay Mechanics', label: '玩法机制', color: '#ccffa0',
    focus: '拆解核心操作、规则、选择和即时反馈。指出什么让这一段好玩、单调或难读，以及它怎样改变玩家的下一步。' },
  { id: 'unwinder', name: 'Audiovisual Atmosphere', label: '视听氛围', color: '#a6dacd',
    focus: '看构图、美术、动画、配乐与音效如何塑造空间感、紧张感或动作反馈。音源不明时只描述听感。' },
  { id: 'snacker', name: 'Pacing and Retries', label: '节奏与重试', color: '#ffc987',
    focus: '对照挑战前后，观察压力如何累积、在哪里释放。看喘息、回报、结算或重试如何改变节奏。' },
  { id: 'spender', name: 'Rewards and Monetization', label: '奖励与付费', color: '#f3bcdd',
    focus: '看可见的奖励、成本、商店和付费选项怎样影响选择。缺少价格或交易线索时，只评已展示的奖励。' },
  { id: 'storyseeker', name: 'Narrative and Worldbuilding', label: '叙事与世界观', color: '#b8c7ff',
    focus: '看对白、环境线索、角色行动和场景转折怎样建立动机、关系或悬念。区分明确交代的信息和合理推断。' },
  { id: 'maker', name: 'Exploration and Creativity', label: '探索与创造', color: '#d3baff',
    focus: '看路线选择、探索、搭建或组合给了玩家多少试验空间。说明片段展示了哪些选择、结果和试错成本。' },
  { id: 'ascender', name: 'Challenge and Mastery', label: '挑战与成长', color: '#f7b397',
    focus: '看难点是否给人学习和掌握的机会，失败反馈是否帮助下一次判断。高难度本身可以是乐趣，留意克服挑战后能否感到释然。' },
  { id: 'contender', name: 'Competition and Fairness', label: '对抗与公平', color: '#f39da7',
    focus: '看对抗中的信息、攻防机会和胜负反馈。把判断限定在片段中的局面和双方能看到的线索。' },
  { id: 'crew', name: 'Cooperation and Social Play', label: '合作与社交', color: '#9ed5fa',
    focus: '看可见的分工、沟通和相互支援怎样影响决策。只依据已展示的互动判断协作空间。' },
  { id: 'newcomer', name: 'Onboarding and Guidance', label: '上手与引导', color: '#e6d695',
    focus: '从不熟悉规则的人的视角核对目标、术语、界面指引和失败提示。说明提示何时出现、何时用得上。不要假定录屏者是首次游玩。' },
];

export function selectReviewAngles(ids: string[]) {
  const requested = new Set(ids);
  const selected = reviewAngles.filter(angle => requested.has(angle.id));
  if (selected.length && selected.length === requested.size) return selected;
}

export const publicReviewAngles = reviewAngles.map(({ id, name, label, color }) => ({ id, name, label, color }));
