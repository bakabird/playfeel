(() => {
  const snapshot = JSON.parse(document.getElementById('totolook-promptfoo-setup').textContent);
  const revision = snapshot?.revision;
  const testId = new URLSearchParams(location.search).get('test');
  const revisionUrl = '/__totolook/revision' + (testId ? '?' + new URLSearchParams({ test: testId }) : '');
  const isSetup = () => /^\/setup\/?$/.test(location.pathname);
  const fetch = window.fetch.bind(window);
  const noticeKey = 'totolook.promptfoo.refresh';
  const jobKey = 'totolook.promptfoo.job';
  const jobId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const headline = 'Run Eval 使用游感测试台上次应用的配置';
  let loaded = false;
  let notice = snapshot?.error ?? '';
  let checking = false;
  let checkingJob = false;
  let submitting = false;
  let activeJob;

  try {
    localStorage.removeItem('api-config-storage');
    if (snapshot) {
      localStorage.setItem('promptfoo', JSON.stringify({ state: { config: snapshot.config ?? {} }, version: 0 }));
      loaded = Boolean(snapshot.config);
      if (sessionStorage.getItem(noticeKey)) {
        notice = '已载入最新版，请重新点击 Run Eval。';
        sessionStorage.removeItem(noticeKey);
      }
    }
  } catch {
    notice = '无法更新 Promptfoo 设置页的本地配置。';
  }

  function setBanner(id, text) {
    if (!document.body) return;
    let banner = document.getElementById(id);
    if (!banner) {
      if (!text) return;
      banner = document.createElement('p');
      banner.id = id;
      banner.setAttribute('role', 'status');
      banner.style.cssText = 'margin:0;padding:.65rem 1rem;border-bottom:1px solid currentColor;text-align:center;font:inherit;';
      document.body.prepend(banner);
    }
    banner.hidden = !text;
    if (banner.textContent !== text) banner.textContent = text;
  }

  function status(text) {
    const message = text || (!loaded && '请先在测试台点击应用。');
    setBanner('totolook-promptfoo-status', isSetup() ? (message ? `${headline} · ${message}` : headline) : '');
  }

  function readJob() {
    try {
      const job = JSON.parse(localStorage.getItem(jobKey));
      if (jobId.test(job?.id)) return job;
    } catch {
    }
  }

  function saveJob(job) {
    try {
      if (job) localStorage.setItem(jobKey, JSON.stringify(job));
      else localStorage.removeItem(jobKey);
    } catch {
    }
  }

  function showJob(text) {
    setBanner('totolook-promptfoo-job-status', text);
  }

  function showProgress(progress, total) {
    showJob(total ? `评估正在运行，已完成 ${progress} / ${total} 个组合。` : '评估正在运行，正在等待首个结果。');
  }

  async function observeJob(tracked, response) {
    const job = response.ok ? await response.json() : undefined;
    const terminal = response.status === 404 || job?.status === 'complete' || job?.status === 'error';
    if (terminal && activeJob === tracked.id) activeJob = undefined;
    const latest = readJob();
    if (latest?.id !== tracked.id || latest.message) return;
    if (!response.ok && response.status !== 404) throw new Error();
    if (terminal) {
      const message = response.status === 404 ? '上次评估已中断，未完成的组合需要重新运行。'
        : job?.status === 'error' ? `评估失败${job.logs?.length ? '：' + job.logs.at(-1).slice(0, 240) : '。'}` : '';
      saveJob(message ? { ...tracked, message } : undefined);
      showJob(message);
      return;
    }
    showProgress(job?.progress ?? 0, job?.total || tracked.total);
  }

  async function pollJob() {
    const job = readJob();
    if (checkingJob) return;
    if (!job || job.message) {
      showJob(job?.message ?? '');
      return;
    }
    checkingJob = true;
    try {
      const response = await fetch(`/api/eval/job/${job.id}`, { cache: 'no-store', signal: AbortSignal.timeout(4000) });
      await observeJob(job, response);
    } catch {
      if (readJob()?.id === job.id) showJob('正在重连评估服务，以确认运行状态。');
    } finally {
      checkingJob = false;
    }
  }

  async function sync() {
    if (!isSetup()) {
      status('');
      return;
    }
    if (!snapshot) {
      location.reload();
      return;
    }
    if (checking || submitting || activeJob) return;
    checking = true;
    try {
      const response = await fetch(revisionUrl, { signal: AbortSignal.timeout(4000) });
      if (!response.ok) throw new Error();
      const latest = await response.json();
      if (latest.revision !== revision && isSetup() && !submitting && !activeJob) location.reload();
      else status(notice);
    } catch {
      status('无法同步测试台配置，正在重试。');
    } finally {
      checking = false;
    }
  }

  window.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const method = options?.method ?? (input instanceof Request ? input.method : 'GET');
    if (url.origin !== location.origin || !isSetup()) return fetch(input, options);
    if (method === 'POST' && /^\/api\/eval\/job\/?$/.test(url.pathname)) {
      if (!loaded || !revision) {
        status(notice || '请先在测试台应用配置。');
        return new Response(null, { status: 409 });
      }
      const headers = new Headers(options?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set('x-totolook-promptfoo-revision', revision);
      if (testId) headers.set('x-totolook-promptfoo-test', testId);
      submitting = true;
      try {
        const response = await fetch(input, { ...options, headers });
        if (response.status === 409) {
          sessionStorage.setItem(noticeKey, 'true');
          location.reload();
        } else if (response.ok) {
          const { id } = await response.clone().json().catch(() => ({}));
          if (jobId.test(id)) {
            activeJob = id;
            const { providers, prompts, tests } = snapshot.config;
            const total = prompts.length * tests.reduce((count, item) => count + (item.providers?.length ?? providers.length), 0);
            saveJob({ id, total });
            showProgress(0, total);
          }
        }
        return response;
      } finally {
        submitting = false;
      }
    }
    const ownPoll = activeJob && url.pathname.replace(/\/$/, '') === `/api/eval/job/${activeJob}`;
    if (!ownPoll) return fetch(input, options);
    let response;
    try {
      response = await fetch(input, options);
      const tracked = readJob();
      if (tracked?.id === activeJob) await observeJob(tracked, response.clone()).catch(() => { activeJob = undefined; });
      else {
        const job = response.ok ? await response.clone().json().catch(() => null) : null;
        if (!job || job.status !== 'in-progress') activeJob = undefined;
      }
    } catch (error) {
      activeJob = undefined;
      throw error;
    }
    return response;
  };

  function refresh() {
    void sync();
    void pollJob();
  }

  document.addEventListener('DOMContentLoaded', () => {
    status(notice);
    void pollJob();
  });
  window.addEventListener('focus', refresh);
  setInterval(refresh, 1000);
})();
