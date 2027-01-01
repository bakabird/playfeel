import { EXPERIMENTS_PATH } from '../experiments.js';
import type { ExperimentState } from '../experiments.js';
import { fetchJson } from './http.js';
import { initializeLanguage, message } from './i18n.js';
import { ExperimentForm } from './experiments-config.js';
import { reviewView, runsView } from './experiments-review.js';
import { busy, button, failure, modal, read, view } from './experiments-ui.js';
import type { Bench, Screen } from './experiments-ui.js';

initializeLanguage();

let state: ExperimentState;
let form: ExperimentForm | undefined;
let active: AbortController | undefined;
let poll: number | undefined;
let saving = false;
let currentHash = location.hash;

const bench: Bench = {
  get state() { return state; },
  go(screen, id) {
    const hash = '#' + screen + (id ? '/' + id : '');
    if (location.hash === hash) void render();
    else location.hash = hash;
  },
  refresh() { void render(true); },
  async save(route, payload = {}) {
    if (saving) throw new Error('请等待上一次操作完成。');
    saving = true;
    clearTimeout(poll);
    try {
      state = await fetchJson<ExperimentState>(EXPERIMENTS_PATH + route, '保存实验失败，请刷新后核对。', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
    } finally {
      saving = false;
      schedule();
    }
  },
};

function schedule() {
  clearTimeout(poll);
  if (location.hash !== '#runs' || !state?.runs.some(run => run.status === 'running' || run.status === 'queued')) return;
  poll = window.setTimeout(() => {
    if (modal.open || document.hidden || saving) schedule();
    else void render(true, true);
  }, 4000);
}

async function render(refresh = false, quiet = false) {
  const hash = location.hash;
  const pending = bench.beforeLeave?.();
  if (pending) {
    try {
      await pending;
    } catch {
      if (hash !== location.hash) return;
      if (!window.confirm(message('本页还有未保存的改动。放弃这些改动并离开？')())) {
        history.replaceState(null, '', location.pathname + location.search + currentHash);
        return;
      }
    }
    if (hash !== location.hash) return;
  }
  currentHash = hash;
  const [path, id, pair] = hash.slice(1).split('/');
  if (['tests', 'tests-config', 'tests-scorers', 'tests-export', 'recent-runs', 'warehouse', 'plans'].includes(path)) {
    location.replace('/testbench/advanced' + location.search + location.hash);
    return;
  }
  const screen: Screen = path === 'sets' || path === 'runs' || path === 'blind' || path === 'results' ? path : 'create';
  active?.abort();
  active = new AbortController();
  const { signal } = active;
  clearTimeout(poll);
  if (!quiet) {
    if (modal.open) modal.close();
    busy(true);
    failure();
    view.replaceChildren();
    window.scrollTo(0, 0);
  }
  for (const nav of document.querySelectorAll<HTMLAnchorElement>('#experiment-tabs a')) {
    if (nav.hash === '#' + screen) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
  }
  try {
    if (!state || refresh || screen !== 'create') {
      const next = await read<ExperimentState>('', signal);
      signal.throwIfAborted();
      if (!saving) state = next;
    }
    form ??= new ExperimentForm(bench);
    if (screen === 'create') form.create();
    else if (screen === 'sets') form.library();
    else if (screen === 'runs') runsView(bench, form.clone);
    else await reviewView(bench, screen === 'results', id, pair, signal, form.clone);
    if (quiet) failure();
  } catch (error) {
    if (!signal.aborted) {
      failure(error);
      if (!quiet) view.replaceChildren(button('重新读取', bench.refresh, 'btn mt'));
    }
  } finally {
    if (!signal.aborted) {
      busy(false);
      schedule();
    }
  }
}

window.addEventListener('hashchange', () => { void render(); });
void render();
