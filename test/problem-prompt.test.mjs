import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { wholeGameFollowup } from '../dist/server/whole-game-review.js';
import { commentarySnapshot } from '../dist/server/analysis.js';
import { PromptTemplateStore, renderRequestTemplate } from '../dist/server/prompt-templates.js';

function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return db;
}

test('commentary asks for chronological Markdown problems, pressure release and evidence of player familiarity', t => {
  const { templates, requests, revision } = new PromptTemplateStore(database(t)).read();
  assert.equal(revision, 1);
  const template = templates.commentary;
  assert.match(template, /压力.*释放/);
  assert.match(template, /一次失败.*不足/);
  assert.match(template, /游玩经历.*未知/);
  assert.match(template, /首次接触/);
  assert.match(template, /按录像时间/);
  assert.doesNotMatch(template, /重点问题|一般问题|major|minor|importance/);
  const values = { durationMs: 1000, angles: [], observation: '阅读 "INDEX.md"', evidence: [] };
  const { request, ...inputs } = JSON.parse(renderRequestTemplate('commentary', requests.commentary, values));
  assert.deepEqual(inputs, values);
  assert.match(request, /标题.*类型.*Markdown 正文/);
});

test('deep review shares quick scene checks but keeps its own overall author and deadline', async t => {
  const store = new PromptTemplateStore(database(t));
  const initial = store.read();
  const custom = store.save(initial.revision, { ...initial.templates, commentary: '聚焦跳跃。' }, initial.requests);
  for (const settings of [initial, custom]) {
    for (const target of [undefined, 10, 60]) {
      const snapshot = await commentarySnapshot(settings, target);
      assert.equal(snapshot.style, 'ste-zh-bullets');
      const wholeGame = target === 60;
      assert.equal(snapshot.wholeGame, wholeGame ? true : undefined);
      if (!wholeGame || settings === custom) assert.ok(snapshot.author.startsWith(settings.templates.commentary + '\n'));
      if (wholeGame) {
        const quick = await commentarySnapshot(settings, 10);
        assert.ok(snapshot.local.author.startsWith(settings.templates.commentary + '\n'));
        assert.match(snapshot.local.author, /先做局部速评/);
        assert.match(snapshot.local.author, /当时.*不推断机制/);
        assert.match(snapshot.local.author, /最多九条/);
        assert.match(snapshot.local.author, /overview 和每条 description 必须使用项目符号列表/);
        assert.doesNotMatch(snapshot.local.author, /目标用时为 10 分钟|没有确认规则物料|补充核验阶段/);
        assert.equal(snapshot.local.definition, quick.definition);
        assert.equal(snapshot.local.grammarDefinition, quick.grammarDefinition);
        assert.match(snapshot.author, /局部速评的条目会单独保留/);
        assert.match(snapshot.author, /即使没有局部条目，也要独立评价/);
        assert.match(snapshot.author, /用核实过的细节说明局部与整体的联系/);
        assert.match(snapshot.author, /这个结果怎样改变下一次选择/);
        assert.match(snapshot.author, /反例成立就改判/);
        assert.match(snapshot.author, /找不到更好的替代路径就直接给出原建议/);
        assert.match(snapshot.author, /建议尝试的具体改动/);
        assert.match(snapshot.author, /问题不设固定条数或上限/);
        assert.doesNotMatch(snapshot.author, /3 至 5 个问题|最多九条|编号 p1 至 p9|不给修改方案|不要提改法|尽量让一条问题落在一幕|额外取帧最多 24 帧/);
        assert.match(snapshot.definition, /核查建议依赖的事实与因果/);
        assert.match(snapshot.grammarDefinition, /保留明确的设计立场/);
        assert.match(snapshot.author, /玩法说明书、玩家行为/);
      } else {
        assert.equal(snapshot.local, undefined);
        assert.match(snapshot.author, /最多九条/);
        assert.match(snapshot.author, /不给修改方案/);
        assert.doesNotMatch(snapshot.definition, /核查建议依赖的事实与因果/);
        assert.doesNotMatch(snapshot.grammarDefinition, /保留明确的设计立场/);
      }
      assert.match(snapshot.author, /简化技术中文（STE）/);
      assert.match(snapshot.author, /overview 和每条 description 必须使用项目符号列表/);
      assert.match(snapshot.author, /"overview":"- .*\\n- /);
      assert.match(snapshot.author, /"description":"- .*\\n- /);
      assert.doesNotMatch(snapshot.author, /overview 用一段纯文本/);
      assert.match(snapshot.grammarDefinition, /项目符号列表/);
      assert.match(snapshot.author, /概述短评 overview.*首句/);
      assert.match(snapshot.author, /逐句检查概述.*主语/);
      assert.match(snapshot.author, /description.*事实.*影响/);
      assert.match(snapshot.grammarDefinition, /简化技术中文（STE）.*同一对象/);
      assert.doesNotMatch(snapshot.definition, /简化技术中文/);
      assert.equal(snapshot.author.includes('本次为速评'), target === 10);
      assert.equal(snapshot.author.includes('两分钟内首次送审'), target === 10);
      assert.equal(snapshot.definition.includes('每组 3 至 5 帧'), target === 10);
      if (target === 10) assert.match(snapshot.author, /补充核验.*未充分取样/);
      assert.doesNotMatch(snapshot.author, /本次为 Max|目标用时为 30 分钟/);
      if (target === 60) assert.match(snapshot.author, new RegExp('目标用时为 ' + target + ' 分钟'));
    }
  }
  assert.deepEqual(store.read(), custom);
});

test('the grading migration changes only conflicting fields, keeps older backups and cannot run twice', t => {
  const db = database(t);
  new PromptTemplateStore(db);
  const reset = db.prepare('UPDATE prompt_templates SET revision = 8, overrides = ? WHERE id = 1');
  const stored = () => JSON.parse(db.prepare('SELECT overrides FROM prompt_templates').get().overrides);
  const legacyCommentary = { template: '旧版建议模板' };
  const compatible = '请观察 major 和 minor 两种调式在音乐中的变化。';
  const request = '时长 {{durationMs}} 毫秒。';
  for (const [template, body] of [
    ['请区分重点问题和一般问题。', request],
    [compatible, '{"importance":"major","description":"体验问题"}'],
    ['按严重程度分为 major 和 minor。', '{"importance":"minor"}'],
    [compatible, request],
  ]) {
    reset.run(JSON.stringify({
      commentaryVersion: 2, requestTemplates: true, legacyCommentary,
      commentary: template, observation: '观察模板', requests: { commentary: body, observation: '{{videoFile}}' },
    }));
    const store = new PromptTemplateStore(db);
    const result = store.read();
    assert.equal(result.revision, 9);
    assert.equal(result.templates.observation, '观察模板');
    assert.equal(result.requests.observation, '{{videoFile}}');
    assert.equal(result.templates.commentary, template === compatible ? template : result.defaults.commentary);
    assert.equal(result.requests.commentary, body === request ? body : result.defaultRequests.commentary);
    assert.equal(stored().commentaryVersion, 3);
    assert.deepEqual(stored().legacyCommentary, legacyCommentary);
    const backup = template === compatible && body === request ? undefined : { template, request: body, requestTemplates: true };
    assert.deepEqual(stored().legacyCommentaryV2, backup);
    assert.equal(store.save(8, result.templates, result.requests), undefined);
    assert.deepEqual(new PromptTemplateStore(db).read(), result);
    const saved = store.save(9, { ...result.templates, commentary: '只看结算画面。' }, result.requests);
    assert.deepEqual(new PromptTemplateStore(db).read(), saved);
    assert.deepEqual(stored().legacyCommentaryV2, backup);
  }
});

test('whole-game follow-ups look for different explanations and protect evidence on additions', () => {
  const rounds = Array.from({ length: 6 }, (_, i) => wholeGameFollowup(i));
  assert.equal(new Set(rounds).size, rounds.length);
  for (const text of rounds) {
    assert.match(text, /新增或改写的条目必须按协议送审/);
    assert.match(text, /保留原建议/);
  }
  assert.match(rounds[0], /推翻核心判断/);
  assert.match(rounds[3], /避免改动损害这份乐趣/);
});
