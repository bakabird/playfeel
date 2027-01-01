import { ANALYSIS_JOB_ID, ANALYSIS_PREFILL_QUERY, MAX_VIDEO_ALIAS_LENGTH, VIDEO_LIBRARY_PATH } from '../contracts.js';
import type { LibraryPage, LibraryVideo } from '../contracts.js';
import { element, node, showLine } from './dom.js';
import { ApiError, fetchJson, readJson } from './http.js';
import { initializeLanguage, message, setText } from './i18n.js';
import { checkRecording, processingPicker, recordingIndicator, uploadLibraryVideo } from './video-upload.js';

initializeLanguage();

const params = new URLSearchParams(location.search);
const requestedPrefill = params.get(ANALYSIS_PREFILL_QUERY);
const fromRequest = requestedPrefill && new RegExp('^' + ANALYSIS_JOB_ID + '$').test(requestedPrefill) ? requestedPrefill : undefined;
const query = (params.get('q') ?? '').trim().normalize('NFC').slice(0, 180);
const pageParam = Number(params.get('page') ?? 1);
const page = Number.isSafeInteger(pageParam) && pageParam > 0 && pageParam <= 1_000_000 ? pageParam : 1;
const searchInput = element<HTMLInputElement>('library-query');
const status = element('library-list-status');
const list = element('library-list');
const pagination = element('library-pagination');
const fileInput = element<HTMLInputElement>('library-file');
const uploadButton = element<HTMLButtonElement>('library-upload');
const recording = recordingIndicator('library');
const processing = processingPicker();
uploadButton.parentElement!.after(processing.control, recording.note);
const uploadMessage = element('library-upload-message');
const uploadError = element('library-upload-error');
const aliasDialog = element<HTMLDialogElement>('library-alias-dialog');
const aliasForm = element<HTMLFormElement>('library-alias-form');
const aliasFile = element('library-alias-filename');
const aliasInput = element<HTMLInputElement>('library-alias');
const aliasError = element('library-alias-error');
const cancel = element<HTMLButtonElement>('library-alias-cancel');
const save = element<HTMLButtonElement>('library-alias-save');
const deleteDialog = element<HTMLDialogElement>('library-delete-dialog');
const deleteForm = element<HTMLFormElement>('library-delete-form');
const deleteName = element('library-delete-name');
const deleteError = element('library-delete-error');
const deleteStatus = element('library-delete-status');
const deleteCancel = element<HTMLButtonElement>('library-delete-cancel');
const deleteConfirm = element<HTMLButtonElement>('library-delete-confirm');
let editing: LibraryVideo | undefined;
let deleting: LibraryVideo | undefined;
let aliasTrigger: HTMLButtonElement | undefined;
let loading = 0;

function paginationParams(next: number, forPage = false) {
  const search = new URLSearchParams();
  if (query) search.set('q', query);
  if (next !== 1) search.set('page', String(next));
  if (forPage && fromRequest) search.set(ANALYSIS_PREFILL_QUERY, fromRequest);
  return search.size ? '?' + search : '';
}

function editAlias(video: LibraryVideo, trigger: HTMLButtonElement) {
  editing = video;
  aliasTrigger = trigger;
  aliasFile.textContent = video.fileName;
  aliasInput.value = video.alias;
  showLine(aliasError);
  aliasDialog.showModal();
  aliasInput.focus();
}

function confirmDeletion(video: LibraryVideo) {
  deleting = video;
  deleteName.textContent = video.alias ? video.alias + ' · ' + video.fileName : video.fileName;
  showLine(deleteError);
  showLine(deleteStatus);
  deleteDialog.showModal();
  deleteCancel.focus();
}

function videoRow(video: LibraryVideo) {
  const duration = Math.floor(video.durationMs / 1000);
  const meta = Math.floor(duration / 60) + ':' + String(duration % 60).padStart(2, '0')
    + ' · ' + (video.size / 1024 / 1024).toFixed(1) + ' MiB';
  const name = node('div', 'library-video-name', [
    node('strong', '', video.alias || video.fileName),
    node('span', 'library-message', video.alias ? video.fileName + ' · ' + meta : meta),
  ]);
  const alias = node('button', 'button button-quiet', message('设置别名'), {
    type: 'button', onclick: () => editAlias(video, alias),
  });
  const remove = node('button', 'button button-quiet library-remove', message('删除'), {
    type: 'button', onclick: () => confirmDeletion(video),
  });
  setText(remove, message('删除视频 {name}', { name: video.alias || video.fileName }), 'aria-label');
  const analysis = new URLSearchParams({ video: video.id });
  if (fromRequest) analysis.set(ANALYSIS_PREFILL_QUERY, fromRequest);
  const analyze = node('a', 'button button-primary', message('选用分析'), { href: '/?' + analysis });
  const row = node('li', 'library-row', [name, node('div', 'library-row-actions', [alias, remove, analyze])]);
  row.dataset.videoId = video.id;
  return row;
}

async function loadLibrary(returnToPreviousPage = false) {
  const request = ++loading;
  showLine(status, '正在读取资料库…');
  try {
    const { items, hasNext } = await readJson<LibraryPage>(VIDEO_LIBRARY_PATH + paginationParams(page), '无法读取资料库，请刷新后重试。');
    if (request !== loading) return;
    if (returnToPreviousPage && !items.length && page > 1) {
      location.replace('/library' + paginationParams(page - 1, true));
      return;
    }
    list.replaceChildren(...items.map(videoRow));
    showLine(status, items.length ? '' : query ? '没有找到匹配的视频。' : '资料库里还没有视频。');
    pagination.replaceChildren();
    pagination.hidden = page === 1 && !hasNext;
    if (page > 1) pagination.append(node('a', '', message('上一页'), { href: '/library' + paginationParams(page - 1, true) }));
    if (!pagination.hidden) pagination.append(node('span', '', message('第 {page} 页', { page })));
    if (hasNext) pagination.append(node('a', '', message('下一页'), { href: '/library' + paginationParams(page + 1, true) }));
  } catch (error) {
    if (request === loading) showLine(status, error instanceof Error ? error.message : '无法读取资料库，请刷新后重试。');
  }
}

async function upload(file: File) {
  if (uploadButton.disabled) return;
  fileInput.disabled = uploadButton.disabled = processing.select.disabled = true;
  recording.set();
  showLine(uploadError);
  try {
    showLine(uploadMessage, '正在读取录像时长…');
    const selection = await checkRecording(file);
    if (!selection) return showLine(uploadMessage);
    recording.set(selection.mode);
    const result = await uploadLibraryVideo(selection, text => showLine(uploadMessage, text), processing.select.value);
    recording.match(result.video.durationMs);
    showLine(uploadMessage, result.reused ? '视频已在资料库中，已直接复用。' : '视频已加入资料库。');
    await loadLibrary();
  } catch (error) {
    showLine(uploadMessage);
    showLine(uploadError, error instanceof Error ? error.message : '无法上传视频到资料库，请重试。');
  } finally {
    fileInput.disabled = uploadButton.disabled = processing.select.disabled = false;
  }
}

searchInput.value = query;
if (fromRequest) searchInput.form?.append(node('input', '', '', { type: 'hidden', name: ANALYSIS_PREFILL_QUERY, value: fromRequest }));
uploadButton.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (file) void upload(file);
});
window.addEventListener('pageshow', event => { if (event.persisted) void loadLibrary(); });
cancel.addEventListener('click', () => aliasDialog.close());
aliasDialog.addEventListener('cancel', event => { if (save.disabled) event.preventDefault(); });
deleteCancel.addEventListener('click', () => deleteDialog.close());
deleteDialog.addEventListener('cancel', event => { if (deleteConfirm.disabled) event.preventDefault(); });
deleteForm.addEventListener('submit', async event => {
  event.preventDefault();
  const video = deleting;
  if (!video || deleteConfirm.disabled) return;
  deleteCancel.disabled = deleteConfirm.disabled = true;
  showLine(deleteError);
  try {
    await fetchJson(VIDEO_LIBRARY_PATH + '/' + video.id, '无法删除视频，请重试。', {
      method: 'DELETE', signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) {
      showLine(deleteError, error instanceof Error ? error.message : '无法删除视频，请重试。');
      return;
    }
  } finally {
    deleteCancel.disabled = deleteConfirm.disabled = false;
  }
  deleteDialog.close();
  list.querySelector(`[data-video-id="${video.id}"]`)?.remove();
  showLine(deleteStatus, '视频已从资料库删除。');
  await loadLibrary(true);
  searchInput.focus();
});
aliasForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!editing || save.disabled) return;
  const alias = aliasInput.value.trim();
  const invalid = '视频别名无效，请输入不超过 100 个字符的别名。';
  if ([...alias].length > MAX_VIDEO_ALIAS_LENGTH) return showLine(aliasError, invalid);
  aliasInput.disabled = save.disabled = cancel.disabled = true;
  showLine(aliasError);
  try {
    const updated = await fetchJson<LibraryVideo>(VIDEO_LIBRARY_PATH + '/' + editing.id, '无法保存视频别名，请重试。', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ alias }),
      signal: AbortSignal.timeout(15_000),
    });
    aliasDialog.close();
    if (query) {
      await loadLibrary();
      searchInput.focus();
    } else {
      const updatedRow = videoRow(updated);
      aliasTrigger?.closest('li')?.replaceWith(updatedRow);
      updatedRow.querySelector('button')?.focus();
    }
  } catch (error) {
    showLine(aliasError, error instanceof Error ? error.message : '无法保存视频别名，请重试。');
  } finally {
    aliasInput.disabled = save.disabled = cancel.disabled = false;
  }
});
void loadLibrary();
