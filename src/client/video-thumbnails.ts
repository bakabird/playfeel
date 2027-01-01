function waitForVideo(video: HTMLVideoElement, ready: () => boolean, event: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (video.error) return Promise.reject(video.error);
  if (ready()) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    function finish(error?: unknown) {
      video.removeEventListener(event, check);
      video.removeEventListener('error', fail);
      deadline.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    }
    function check() {
      if (ready()) finish();
    }
    function fail() {
      finish(video.error ?? new Error('Video decoding failed'));
    }
    function abort() {
      finish(deadline.reason);
    }
    video.addEventListener(event, check);
    video.addEventListener('error', fail);
    deadline.addEventListener('abort', abort, { once: true });
  });
}

export function createVideoThumbnails(source: string) {
  const controller = new AbortController();
  const { signal } = controller;
  let decoder: HTMLVideoElement | undefined;
  let queue = Promise.resolve();
  const images = new Map<number, Promise<string | undefined>>();
  const targets = new WeakMap<Element, () => void>();
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      if (entry.target.isConnected) targets.get(entry.target)?.();
      targets.delete(entry.target);
    }
  });

  async function capture(ms: number, maxDimension: number, request: AbortSignal) {
    request.throwIfAborted();
    const video = decoder ??= Object.assign(document.createElement('video'), {
      muted: true, playsInline: true, preload: 'auto', src: source,
    });
    await waitForVideo(video, () => video.readyState >= video.HAVE_METADATA, 'loadedmetadata', request);
    const seconds = ms / 1000;
    if (seconds >= video.duration) return;
    if (video.currentTime !== seconds) video.currentTime = seconds;
    await waitForVideo(video, () => !video.seeking, 'seeked', request);
    await waitForVideo(video, () => video.readyState >= video.HAVE_CURRENT_DATA, 'loadeddata', request);
    request.throwIfAborted();
    const scale = Math.min(1, maxDimension / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) return;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.8);
  }

  function enqueue(ms: number, maxDimension: number, request: AbortSignal) {
    const result = queue.then(() => capture(ms, maxDimension, request)).catch(() => undefined);
    queue = result.then(() => {});
    return result;
  }

  function imageAt(ms: number) {
    const existing = images.get(ms);
    if (existing) return existing;
    const result = enqueue(ms, 360, signal).then(image => {
      if (!image) images.delete(ms);
      return image;
    });
    images.set(ms, result);
    return result;
  }

  return {
    enlarged(ms: number, request: AbortSignal) {
      return enqueue(ms, 1440, AbortSignal.any([signal, request]));
    },
    observe(target: HTMLElement, ms: number, display: (image: string | undefined) => void) {
      targets.set(target, () => {
        void imageAt(ms).then(image => {
          if (!signal.aborted && target.isConnected) display(image);
        });
      });
      observer.observe(target);
    },
    clearObservers() {
      observer.disconnect();
    },
    dispose() {
      controller.abort();
      observer.disconnect();
      images.clear();
      decoder?.removeAttribute('src');
      decoder?.load();
      decoder = undefined;
    },
  };
}
