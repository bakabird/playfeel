import type { IssueAlignment, IssueMatch } from '../experiments.js';

export type Side = keyof IssueMatch;
export type IssueGroup = Partial<IssueMatch>;

export function issueGroups(left: number, right: number, matches: IssueMatch[]) {
  const bySide = {
    left: new Map(matches.map(m => [m.left, m])),
    right: new Map(matches.map(m => [m.right, m])),
  };
  const seen = new Set<IssueMatch>();
  const groups: IssueGroup[] = [];
  const next = { left: 0, right: 0 };
  const count = { left, right };
  while (next.left < left || next.right < right) {
    for (const side of ['left', 'right'] as const) {
      while (next[side] < count[side]) {
        const index = next[side]++;
        const match = bySide[side].get(index);
        if (match && seen.has(match)) continue;
        if (match) seen.add(match);
        groups.push(match ?? { [side]: index });
        break;
      }
    }
  }
  return groups;
}

export function changeMatch(alignment: IssueAlignment, target: IssueMatch, action: 'pair' | 'split' | 'different') {
  const other = (item: IssueMatch) => item.left !== target.left || item.right !== target.right;
  if (action === 'pair') {
    alignment.matches = alignment.matches.filter(item => item.left !== target.left && item.right !== target.right);
    alignment.matches.push(target);
    alignment.different = alignment.different.filter(other);
  } else {
    alignment.matches = alignment.matches.filter(other);
    if (action === 'different' && alignment.different.every(other)) alignment.different.push(target);
  }
}
