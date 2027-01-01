import { EXPERIMENTS_PATH } from '../experiments.js';
import type { ExperimentDraft, ExperimentPairDetail } from '../experiments.js';
import { emptyRatings, isRatings } from '../experiment-ratings.js';
import { box, link, sub } from './experiments-ui.js';
import { ApiError, fetchJson } from './http.js';
import { message, setText } from './i18n.js';

function previousRatings(pair: ExperimentPairDetail) {
  const key = 'playfeel.ratings.' + pair.id;
  const initial = pair.vote?.ratings ?? { left: emptyRatings(pair.left), right: emptyRatings(pair.right) };
  function clear() {
    try {
      sessionStorage.removeItem(key);
    } catch {
    }
  }
  if (!pair.revision && !pair.draft) {
    try {
      const active = (name: string, value: unknown) => name === 'action' ? undefined : value;
      const draft = JSON.parse(sessionStorage.getItem(key) ?? 'null', active);
      if (draft && JSON.stringify(JSON.parse(draft.base, active)) === JSON.stringify(initial) && isRatings(draft.ratings)
        && draft.ratings.left.problems.length === pair.left.problems.length
        && draft.ratings.right.problems.length === pair.right.problems.length) {
        return { ratings: draft.ratings, restored: true, clear };
      }
    } catch {
    }
  }
  return { ratings: initial, restored: false, clear };
}

export function draftEditor(path: string, pair: ExperimentPairDetail, signal: AbortSignal) {
  const legacy = previousRatings(pair);
  const vote = pair.vote;
  const data: ExperimentDraft = structuredClone(pair.draft ?? {
    choice: vote?.choice, whole: vote?.dimensions.whole, tags: vote?.tags ?? [], note: vote?.note ?? '',
    ratings: legacy.ratings, alignment: vote?.alignment ?? { matches: pair.suggestion?.matches ?? [], different: [] },
  });
  const label = sub(pair.draft ? '草稿已恢复' : vote ? '已提交' : '修改会自动保存到本机');
  label.setAttribute('role', 'status');
  const retry = link('重试保存', () => flush());
  const discard = link('放弃草稿', () => {
    if (!window.confirm(message('放弃这一对报告的草稿？已提交的票保持不变。')())) return;
    return reset();
  });
  const status = box('flex draft-status', label, retry, discard);
  let revision = pair.revision;
  let dirty = false;
  let saving: Promise<void> | undefined;
  let conflict = false;
  let hasDraft = !!pair.draft;
  retry.hidden = true;
  discard.hidden = !hasDraft;
  const update = (text: string, error = false) => {
    setText(label, message(text));
    label.classList.toggle('error-text', error);
    retry.hidden = !error || conflict;
    discard.hidden = conflict || !hasDraft || dirty;
  };

  async function write(draft: ExperimentDraft | null) {
    const body = JSON.stringify({ revision, draft });
    const result = await fetchJson<{ revision: number }>(EXPERIMENTS_PATH + path + '/draft/' + pair.id, '草稿保存失败。', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: new Blob([body]).size < 60_000,
      signal: AbortSignal.timeout(15000),
    });
    revision = result.revision;
  }

  async function drain() {
    try {
      while (dirty) {
        dirty = false;
        await write(data);
        hasDraft = true;
        legacy.clear();
      }
      update('草稿已保存到本机');
    } catch (error) {
      dirty = true;
      conflict = error instanceof ApiError && error.status === 409;
      update(conflict ? '其他页面已修改这对报告。请保留本页改动，再刷新核对。' : '草稿保存失败。', true);
      throw error;
    } finally {
      saving = undefined;
    }
  }

  async function flush() {
    if (conflict) throw new Error('其他页面已修改这对报告。请保留本页改动，再刷新核对。');
    if (saving || dirty) {
      update('保存中…');
      await (saving ??= drain());
    }
  }

  function change() {
    dirty = true;
    void flush().catch(() => {});
  }

  async function reset() {
    const content = status.closest<HTMLElement>('.ballot')!;
    content.inert = true;
    try {
      await flush();
      await write(null);
      legacy.clear();
      if (!signal.aborted) window.location.reload();
    } finally {
      content.inert = false;
    }
  }

  function submitted() {
    revision++;
    hasDraft = false;
    legacy.clear();
    update('已提交');
  }

  function pending() { return dirty || !!saving; }
  window.addEventListener('beforeunload', event => {
    if (pending()) {
      event.preventDefault();
      event.returnValue = true;
    }
  }, { signal });
  if (legacy.restored) change();
  return { status, data, change, pending, flush, submitted, get revision() { return revision; } };
}
