const structured = /[{}\[\]]|```/;

export function parseResearchAnswer(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new SyntaxError('Missing research object.');
  let before = text.slice(0, start).trimEnd();
  let after = text.slice(end + 1).trimStart();
  const fence = before.indexOf('```');
  if (fence >= 0) {
    if (!/^```[ \t]*(?:json)?$/i.test(before.slice(fence)) || !after.startsWith('```')) {
      throw new SyntaxError('Invalid research fence.');
    }
    before = before.slice(0, fence);
    after = after.slice(3);
  }
  if (structured.test(before) || structured.test(after) || before.endsWith('"') || after.startsWith('"')) {
    throw new SyntaxError('Ambiguous research object.');
  }
  return JSON.parse(text.slice(start, end + 1));
}
