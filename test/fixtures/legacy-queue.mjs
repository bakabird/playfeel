import { readFileSync } from 'node:fs';
import { reviewInstructions } from '../../dist/server/commentary-review.js';
import { legacyRequestTemplates, recommendationResponseFormat } from '../../dist/server/prompt-templates.js';

export function useLegacyResearchQueue(db) {
  const author = ['为游戏开发团队给出概述短评和改动建议。', recommendationResponseFormat,
    reviewInstructions(true), '每条建议须填写 evidenceKind、videoFrames、citations 和 evidenceIds。',
    '按需用 OMP 的 read 查看本次录像 upload.mp4。'].join('\n');
  const definition = readFileSync(new URL('../../scripts/video-review-agent.md', import.meta.url), 'utf8');
  const quote = value => db.prepare('SELECT quote(?) AS literal').get(value).literal;
  const snapshot = `json_set(json_remove(settings, '$.factModel', '$.grammarModel', '$.research.commentary.grammarDefinition', '$.research.commentary.style'),
    '$.reviewVersion', 1, '$.research.commentary.hardMs', 2100000,
    '$.research.commentary.author', ${quote(author)}, '$.research.commentary.definition', ${quote(definition)},
    '$.prompts.requests.commentary', ${quote(legacyRequestTemplates().commentary)})`;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS enqueue_legacy_research AFTER INSERT ON analysis_inputs
    WHEN EXISTS (SELECT 1 FROM analysis_queue WHERE job_id = NEW.job_id)
    BEGIN
      UPDATE analysis_history SET parameters = json_remove(parameters, '$.factModel', '$.grammarModel', '$.factFollow', '$.grammarFollow') WHERE id = NEW.job_id;
      UPDATE analysis_queue SET settings = ${snapshot} WHERE job_id = NEW.job_id;
      UPDATE analysis_inputs SET settings = ${snapshot} WHERE job_id = NEW.job_id;
    END
  `);
}

export function usePreTierQueue(db) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS enqueue_pre_tier_snapshot AFTER INSERT ON analysis_inputs
    WHEN EXISTS (SELECT 1 FROM analysis_queue WHERE job_id = NEW.job_id)
    BEGIN
      UPDATE analysis_history SET parameters = json_remove(parameters, '$.plan', '$.factModel', '$.grammarModel', '$.factFollow', '$.grammarFollow') WHERE id = NEW.job_id;
      UPDATE analysis_queue SET settings = json_set(json_remove(settings, '$.research', '$.factModel', '$.grammarModel'), '$.reviewVersion', 1) WHERE job_id = NEW.job_id;
      UPDATE analysis_inputs SET settings = json_set(json_remove(settings, '$.research', '$.factModel', '$.grammarModel'), '$.reviewVersion', 1), progress = NULL WHERE job_id = NEW.job_id;
    END
  `);
}

export function useLegacyCommentaryAB(db) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS enqueue_legacy_comparison AFTER INSERT ON analysis_inputs
    WHEN EXISTS (SELECT 1 FROM analysis_queue WHERE job_id = NEW.job_id)
    BEGIN
      UPDATE analysis_history SET parameters = json_set(parameters, '$.commentaryAB', json('true')) WHERE id = NEW.job_id;
      UPDATE analysis_queue SET settings = json_set(settings, '$.commentaryAB', json('true')) WHERE job_id = NEW.job_id;
      UPDATE analysis_inputs SET settings = json_set(settings, '$.commentaryAB', json('true')) WHERE job_id = NEW.job_id;
    END
  `);
}
