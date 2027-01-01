import { showLine } from './dom.js';
import { ApiError, fetchJson } from './http.js';

export function bindSettings<T extends { revision: number }>(form: HTMLFormElement, path: string, settings: {
  status: HTMLElement; error: HTMLElement; saving: string; saved: string; saveError: string; loadError: string;
  readDraft: () => object | undefined; busy: (value: boolean) => void; render: (data: T) => void;
}) {
  const { status, error, readDraft, busy } = settings;
  let revision: number | undefined;
  function render(data: T) {
    revision = data.revision;
    settings.render(data);
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const draft = readDraft();
    if (revision === undefined || !draft) return;
    busy(true);
    showLine(error);
    showLine(status, settings.saving);
    try {
      const data = await fetchJson<T>(path, settings.saveError, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision, ...draft }),
      });
      render(data);
      showLine(status, settings.saved);
    } catch (failure) {
      showLine(status);
      showLine(error, failure instanceof ApiError ? failure.message : settings.saveError);
    } finally {
      busy(false);
    }
  });

  void (async () => {
    try {
      render(await fetchJson<T>(path, settings.loadError));
    } catch {
      showLine(error, settings.loadError);
    } finally {
      showLine(status);
    }
  })();
}
