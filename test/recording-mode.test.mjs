import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { LIBRARY_VIDEO_ENCODING, MAX_LONG_UPLOAD_BYTES, VIDEO_HASHER, VIDEO_LIBRARY_PATH, VIDEO_SOFTWARE_TRANSCODER, VIDEO_TRANSFER_DIGEST_HEADER } from '../dist/contracts.js';
import { requestId } from '../dist/client/http.js';
import { checkRecording, processingPicker, recordingIndicator, uploadLibraryVideo, uploadMode, videoFileError } from '../dist/client/video-upload.js';

function temporaryGlobal(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}

function mediaControls(t, durations = [], choices = []) {
  const probes = [];
  const dialogs = [];
  class Control extends EventTarget {
    dataset = {};
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    append(...items) { this.children = items; }
    remove() { this.removed = true; }
    showModal() {
      assert.ok(choices.length, 'unexpected fallback');
      this.returnValue = choices.shift();
      this.dispatchEvent(new Event('close'));
    }
  }
  class Probe extends Control {
    set src(url) {
      assert.match(url, /^blob:/);
      assert.equal(this.preload, 'metadata');
      const next = durations.shift();
      if (next === 'timeout') return;
      if (next === 'error') return this.onerror();
      this.duration = next;
      this.onloadedmetadata();
    }
    load() { this.released = true; }
  }
  const output = new Control();
  globalThis.document = {
    getElementById: id => id === 'recording-mode' ? output : undefined,
    body: { append: dialog => dialogs.push(dialog) },
    createElement(name) {
      if (name !== 'video') return new Control();
      const probe = new Probe();
      probes.push(probe);
      return probe;
    },
  };
  t.after(() => { delete globalThis.document; });
  return { output, probes, dialogs };
}

test('recording selection reads local metadata before hashing and chooses both inclusive limits', async t => {
  const seconds = [1, 600, 600.001, 601, 1799, 1800, 3600, 7200, 7200.001];
  const { probes, dialogs } = mediaControls(t, [...seconds]);
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  t.mock.method(globalThis, 'fetch', () => assert.fail('metadata should not trigger a network request'));
  const file = new File(['test'], 'recording.MOV');
  t.mock.method(file, 'arrayBuffer', () => assert.fail('reading metadata should not buffer the recording'));
  for (const duration of seconds.slice(0, -1)) {
    const selection = await checkRecording(file);
    assert.equal(selection.file, file);
    assert.equal(selection.mode, duration <= 600 ? 'short' : 'long');
    assert.equal(selection.durationMs, duration * 1000);
  }
  await assert.rejects(checkRecording(file), /超过 2 小时/);
  assert.equal(dialogs.length, 0);
  assert.equal(probes.length, seconds.length);
  assert.equal(revoke.mock.callCount(), seconds.length);
  assert.ok(probes.every(item => item.released && item.onloadedmetadata === null && item.onerror === null));
});

test('file validation runs before probing, and the 8 GiB limit applies to uploads of originals', async t => {
  const { probes } = mediaControls(t, [600, 700]);
  await assert.rejects(checkRecording(new File([], 'empty.mov')), /非空/);
  await assert.rejects(checkRecording(new File(['a'], 'video.txt')), /MP4/);
  assert.equal(probes.length, 0);
  const file = { name: 'input.webm', size: MAX_LONG_UPLOAD_BYTES + 1 };
  assert.equal(videoFileError({ name: file.name, size: MAX_LONG_UPLOAD_BYTES }, 'long'), undefined);
  assert.equal(videoFileError({ name: file.name, size: MAX_LONG_UPLOAD_BYTES }, 'short-source'), undefined);
  assert.equal(videoFileError(file, 'short'), undefined);
  await assert.rejects(uploadLibraryVideo({ file, mode: 'short' }, () => {}, 'server'), /短录像原文件超过 8 GiB/);
  t.mock.method(URL, 'createObjectURL', () => 'blob:test');
  assert.equal((await checkRecording(file)).mode, 'short');
  await assert.rejects(checkRecording(file), /8 GiB/);
});

test('auto matches only local hosts, overrides work on both sides, and long recordings always stay native', () => {
  const local = ['127.0.0.1', 'localhost', '[::1]'];
  const remote = ['192.168.0.5', '100.90.18.7', 'playfeel.ts.net', '[fd7a::1]', 'localhost.example.com', 'review.example.com'];
  for (const host of [...local, ...remote]) {
    assert.equal(uploadMode('short', 'auto', host), local.includes(host) ? 'short-source' : 'short');
    assert.equal(uploadMode('short', 'server', host), 'short-source');
    assert.equal(uploadMode('short', 'browser', host), 'short');
    for (const choice of ['auto', 'browser', 'server']) assert.equal(uploadMode('long', choice, host), 'long');
  }
});

test('upload controls share the choice on this origin and remain usable if browser storage is unavailable', t => {
  mediaControls(t);
  temporaryGlobal(t, 'Option', class { setAttribute() {} });
  temporaryGlobal(t, 'window', new EventTarget());
  temporaryGlobal(t, 'location', { hostname: 'localhost' });
  let saved;
  temporaryGlobal(t, 'localStorage', {
    setItem(key, value) { saved = [key, value]; },
    getItem(key) { return saved?.[0] === key ? saved[1] : null; },
  });
  const { select, control } = processingPicker();
  assert.equal(select.value, 'auto');
  assert.match(control.children[2].textContent, /上传原片.*8 GiB/);
  select.value = 'browser';
  select.dispatchEvent(new Event('change'));
  assert.match(control.children[2].textContent, /浏览器.*超过 10 分钟.*原片/);
  assert.equal(processingPicker().select.value, 'browser');
  select.disabled = true;
  saved[1] = 'server';
  window.dispatchEvent(Object.assign(new Event('storage'), { key: saved[0] }));
  assert.equal(select.value, 'browser');
  select.disabled = false;
  saved[1] = 'invalid';
  window.dispatchEvent(Object.assign(new Event('storage'), { key: saved[0] }));
  assert.equal(select.value, 'auto');
  localStorage.getItem = localStorage.setItem = () => { throw new Error('unavailable'); };
  const next = processingPicker();
  next.select.value = 'browser';
  next.select.dispatchEvent(new Event('change'));
  assert.match(next.control.children[2].textContent, /浏览器/);
});

test('HTTP clients can hash small sources and submit analysis when secure context APIs are missing', async t => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return next(specifier === VIDEO_HASHER + '/sha2.js' ? '@noble/hashes/sha2.js' : specifier, context);
  } });
  t.after(() => hooks.deregister());
  temporaryGlobal(t, 'crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  temporaryGlobal(t, 'location', { hostname: '192.168.0.12' });
  assert.match(requestId(), /^[a-f0-9]{8}(-[a-f0-9]{4})-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  const file = new File(['original'], 'clip.mov');
  const id = createHash('sha256').update('original').digest('hex');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    return Response.json({ video: { id, durationMs: 1000 } });
  });
  for (const choice of ['auto', 'server']) {
    assert.ok((await uploadLibraryVideo({ file, mode: 'short' }, () => {}, choice)).reused);
  }
  const base = VIDEO_LIBRARY_PATH + '/' + id + '/upload?encoding=' + LIBRARY_VIDEO_ENCODING;
  assert.deepEqual(requests, [base, base + '&mode=short-source']);
});

test('a local short recording resumes the original at its verified offset and waits for the native encoder', async t => {
  temporaryGlobal(t, 'location', { hostname: '127.0.0.1' });
  const file = new File(['original'], 'clip.mov');
  const id = createHash('sha256').update('original').digest('hex');
  const endpoint = VIDEO_LIBRARY_PATH + '/' + id + '/upload?encoding=' + LIBRARY_VIDEO_ENCODING + '&mode=short-source';
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, endpoint);
    return Response.json({ size: file.size, digest: id, offset: 3 });
  });
  let sent;
  temporaryGlobal(t, 'XMLHttpRequest', class {
    upload = {};
    headers = new Headers();
    open(method, url) {
      assert.equal(method, 'PUT');
      assert.equal(url, endpoint + '&offset=3&size=8');
    }
    setRequestHeader(key, value) { this.headers.set(key, value); }
    send(body) {
      sent = body;
      assert.equal(this.headers.get(VIDEO_TRANSFER_DIGEST_HEADER), id);
      this.upload.onload();
      this.status = 200;
      this.response = { video: { id }, offset: file.size };
      this.onload();
      this.onloadend();
    }
  });
  const messages = [];
  const result = await uploadLibraryVideo({ file, mode: 'short' }, text => messages.push(text));
  assert.equal(result.reused, false);
  assert.equal(await sent.text(), 'ginal');
  assert.match(messages.at(-1), /服务端.*短录像/);
});

test('a failed browser encoder never falls back to transferring the original', async t => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === VIDEO_SOFTWARE_TRANSCODER + '/index.js') throw new Error('encoder unavailable');
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  temporaryGlobal(t, 'location', { hostname: '127.0.0.1' });
  const file = new File(['private'], 'private.mov');
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.doesNotMatch(url, /mode=/);
    return Response.json({}, { status: 410 });
  });
  await assert.rejects(uploadLibraryVideo({ file, mode: 'short' }, () => {}, 'browser'), /浏览器无法压缩/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('an unreadable duration asks once per file, supports cancellation and never overrides the next detected mode', async t => {
  const { dialogs } = mediaControls(t, [Infinity, 'error', NaN, 0, 30], ['long', 'short', 'long', '']);
  const file = new File(['source'], 'recording.mp4');
  t.mock.method(globalThis, 'fetch', () => assert.fail('manual fallback must not upload before selection'));
  for (const mode of ['long', 'short', 'long']) {
    const selection = await checkRecording(file);
    assert.equal(selection.file, file);
    assert.equal(selection.durationMs, undefined);
    assert.equal(selection.mode, mode);
  }
  assert.equal(await checkRecording(file), undefined);
  assert.equal((await checkRecording(file)).mode, 'short');
  assert.equal(dialogs.length, 4);
  assert.ok(dialogs.every(dialog => dialog.removed));
});

test('a stalled metadata probe releases the video and offers manual routing', async t => {
  const { probes, dialogs } = mediaControls(t, ['timeout'], ['long']);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = checkRecording(new File(['source'], 'slow.mov'));
  t.mock.timers.tick(5000);
  assert.equal((await pending).mode, 'long');
  assert.equal(probes[0].released, true);
  assert.equal(dialogs.length, 1);
});

test('the read-only indicator tracks selected, reused and replayed durations without retaining the previous mode', t => {
  const { output } = mediaControls(t);
  const recording = recordingIndicator('home');
  recording.set('long');
  assert.equal(output.dataset.mode, 'long');
  assert.equal(output.textContent, '长录像');
  assert.match(recording.note.textContent, /全片抽样.*时间/);
  assert.equal(recording.note.hidden, false);
  recording.match(600_000);
  assert.equal(output.dataset.mode, 'short');
  assert.equal(recording.note.hidden, true);
  recording.match(1_800_000);
  assert.equal(recording.note.hidden, false);
  const library = recordingIndicator('library');
  library.set('long');
  assert.match(library.note.textContent, /8 GiB/);
  library.set();
  assert.equal(output.dataset.mode, 'auto');
  assert.equal(library.note.hidden, true);
});

test('long uploads hash the original incrementally and resume by sending only the missing bytes', async t => {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return next(specifier === VIDEO_HASHER + '/sha2.js' ? '@noble/hashes/sha2.js' : specifier, context);
  } });
  t.after(() => hooks.deregister());
  const chunk = 8 * 1024 * 1024;
  const bytes = Buffer.alloc(chunk + 41, 48);
  const file = new File([bytes], '长录像.mov');
  t.mock.method(file, 'arrayBuffer', () => assert.fail('must not buffer the entire source'));
  const id = createHash('sha256').update(bytes).digest('hex');
  const endpoint = VIDEO_LIBRARY_PATH + '/' + id + '/upload?encoding=' + LIBRARY_VIDEO_ENCODING + '&mode=long';
  const messages = [];
  const video = { id, durationMs: 1_800_000 };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, endpoint);
    return Response.json({ size: file.size, digest: id, offset: chunk });
  });
  let sent;
  globalThis.XMLHttpRequest = class {
    upload = {};
    headers = new Headers();
    open(method, url) {
      assert.equal(method, 'PUT');
      assert.equal(url, endpoint + '&offset=' + chunk + '&size=' + file.size);
    }
    setRequestHeader(key, value) { this.headers.set(key, value); }
    send(body) {
      sent = body;
      assert.equal(this.headers.get(VIDEO_TRANSFER_DIGEST_HEADER), id);
      this.upload.onprogress({ loaded: body.size });
      this.upload.onload();
      this.status = 200;
      this.response = { video, offset: file.size, size: file.size };
      this.onload();
      this.onloadend();
    }
  };
  t.after(() => { delete globalThis.XMLHttpRequest; });
  mediaControls(t, [1800]);
  const selection = await checkRecording(file);
  const result = await uploadLibraryVideo(selection, text => messages.push(typeof text === 'string' ? text : text()));
  assert.deepEqual(result, { video, reused: false });
  assert.deepEqual(Buffer.from(await sent.arrayBuffer()), bytes.subarray(chunk));
  assert.ok(messages.some(text => /正在校验长录像 · 100%/.test(text)));
  assert.ok(messages.some(text => /正在上传到资料库 · 100%/.test(text)));
  assert.match(messages.at(-1), /转码并保存长录像/);
});

test('busy long uploads can recover after eight polls without resending, and short cache requests keep their original URL', async t => {
  const file = new File(['video'], 'clip.mp4');
  const id = createHash('sha256').update('video').digest('hex');
  const endpoint = VIDEO_LIBRARY_PATH + '/' + id + '/upload?encoding=' + LIBRARY_VIDEO_ENCODING;
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  t.after(() => { delete navigator.onLine; });
  t.mock.method(globalThis, 'setTimeout', callback => { queueMicrotask(callback); });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    calls++;
    if (calls === 1) {
      assert.equal(url, endpoint);
      return Response.json({ video: { id, durationMs: 3000 } });
    }
    assert.equal(url, endpoint + '&mode=long');
    if (calls <= 10) return Response.json({ error: '服务器正在保存上传进度，请稍后重试。' }, { status: 409 });
    return Response.json({ video: { id, durationMs: 3_600_000 } });
  });
  const short = { file, mode: 'short' };
  const long = { file, mode: 'long' };
  assert.equal((await uploadLibraryVideo(short, () => {})).reused, true);
  assert.equal((await uploadLibraryVideo(long, () => {})).reused, true);
  assert.equal(calls, 11);
});
