import { timeLabel } from '../contracts.js';
import type { ExperimentPairDetail } from '../experiments.js';
import type { IssueGroup, Side } from './experiments-alignment.js';
import { box, el, icon, sub } from './experiments-ui.js';
import { message, setText } from './i18n.js';

const labels = { left: '甲', right: '乙' };

function playbackControls(video: HTMLVideoElement, axis: HTMLElement, error: HTMLElement) {
  const toggle = el('button', 'review-toggle');
  toggle.type = 'button';
  const speed = el('select', 'review-speed');
  setText(speed, message('播放速度'), 'aria-label');
  setText(speed, message('播放速度'), 'title');
  const addRate = (rate: number) => speed.add(new Option(rate + '×', String(rate)));
  [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].forEach(addRate);
  const sync = () => {
    const paused = video.paused || video.ended;
    const label = message(paused ? '播放' : '暂停');
    toggle.replaceChildren(icon(paused ? 'play' : 'pause'));
    setText(toggle, label, 'aria-label');
    setText(toggle, label, 'title');
    toggle.disabled = speed.disabled = !!video.error;
    if (!paused) error.hidden = true;
  };
  toggle.onclick = async () => {
    if (!video.paused && !video.ended) return video.pause();
    try {
      await video.play();
    } catch (cause) {
      if (video.error || cause instanceof DOMException && cause.name === 'AbortError') return;
      setText(error, message('原片无法播放，请确认浏览器支持这段录像。'));
      error.hidden = false;
    }
  };
  for (const event of ['play', 'pause', 'ended', 'error']) video.addEventListener(event, sync);
  video.defaultPlaybackRate = video.playbackRate = 1.5;
  speed.value = String(video.playbackRate);
  speed.onchange = () => { video.playbackRate = Number(speed.value); };
  video.onratechange = () => {
    const rate = String(video.playbackRate);
    if (![...speed.options].some(option => option.value === rate)) addRate(video.playbackRate);
    speed.value = rate;
  };
  sync();
  return box('review-transport', toggle, axis, speed);
}

function timestamp(ms: number) {
  const rounded = Math.round(ms);
  const fraction = String(rounded % 1000).padStart(3, '0').replace(/0+$/, '');
  return timeLabel(rounded) + (fraction ? '.' + fraction : '');
}

export function reviewPlayer(pair: ExperimentPairDetail, durationMs: number, onFocus: (side: Side, index: number) => void) {
  const video = el('video', '');
  video.controls = true;
  video.playsInline = true;
  video.preload = 'metadata';
  setText(video, message('核对录像证据'), 'aria-label');
  const clock = sub('', 'mono');
  const error = sub('无法读取原片，请检查资料库中的录像。', 'error-text');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const slider = el('input', '');
  slider.type = 'range';
  slider.min = '0';
  slider.step = '0.1';
  setText(slider, message('原片进度'), 'aria-label');
  const markers = box('review-markers');
  const rows = box('review-times');
  const element = el('section', 'review-player panel',
    box('between', el('h3', '', '核对录像证据'), clock), video, error,
    playbackControls(video, box('review-axis', slider, markers), error), rows);
  let pending: number | undefined;
  let duration = durationMs;
  const points: { side: Side; ms: number; marker: HTMLButtonElement; chip: HTMLButtonElement }[] = [];

  function sync() {
    const ms = pending ?? video.currentTime * 1000;
    slider.value = String(ms / 1000);
    slider.setAttribute('aria-valuetext', timeLabel(ms, true));
    clock.textContent = timeLabel(ms) + ' / ' + timeLabel(duration);
  }

  function layout() {
    if (Number.isFinite(video.duration) && video.duration > 0) duration = video.duration * 1000;
    slider.max = String(duration / 1000);
    slider.disabled = !!video.error || !duration;
    for (const { marker, chip, ms } of points) {
      marker.style.left = 100 * Math.min(1, ms / (duration || 1)) + '%';
      marker.disabled = chip.disabled = !!video.error;
    }
    sync();
  }

  function seek(ms: number, side?: Side) {
    if (video.error) return;
    for (const point of points) {
      const selected = point.side === side && point.ms === ms;
      point.marker.classList.toggle('selected', selected);
      point.chip.setAttribute('aria-pressed', String(selected));
    }
    if (video.readyState < HTMLMediaElement.HAVE_METADATA) pending = ms;
    else {
      pending = undefined;
      video.currentTime = Math.min(ms, duration) / 1000;
    }
    sync();
  }

  function show(group: IssueGroup, side: Side, jump = true) {
    if (jump) pending = undefined;
    rows.replaceChildren();
    markers.replaceChildren();
    points.length = 0;
    for (const source of ['left', 'right'] as const) {
      const index = group[source];
      if (index === undefined) continue;
      const times = [...new Set(pair[source].problems[index].timesMs)].sort((a, b) => a - b);
      const chips = box('review-chips');
      if (!times.length) chips.append(sub('未标注时间点'));
      rows.append(box('review-timestamps ' + source, el('b', '', labels[source]), chips));
      for (const ms of times) {
        const stamp = timestamp(ms);
        const chip = el('button', 'review-time', stamp);
        const marker = el('button', 'review-marker ' + source);
        const label = () => message(labels[source])() + ' · ' + stamp;
        marker.type = chip.type = 'button';
        marker.tabIndex = -1;
        setText(marker, label, 'title');
        setText(marker, label, 'aria-label');
        setText(chip, label, 'aria-label');
        chip.setAttribute('aria-pressed', 'false');
        marker.onclick = chip.onclick = event => {
          seek(ms, source);
          if (event.currentTarget === marker) {
            chips.scrollTop = chip.offsetTop - 5;
            chips.scrollLeft = chip.offsetLeft - 5;
          }
          onFocus(source, index);
        };
        chips.append(chip);
        markers.append(marker);
        points.push({ side: source, ms, marker, chip });
      }
    }
    layout();
    if (!jump) return;
    const first = points.find(point => point.side === side);
    if (first) seek(first.ms, side);
  }

  function fitVideo() {
    if (!video.videoWidth || !video.videoHeight) return;
    const layout = element.closest<HTMLElement>('.comparison-layout');
    const ratio = video.videoWidth / video.videoHeight;
    layout?.style.setProperty('--review-ratio', String(ratio));
    layout?.classList.toggle('portrait', ratio < 1);
  }

  slider.oninput = () => seek(slider.valueAsNumber * 1000);
  video.ontimeupdate = sync;
  video.ondurationchange = layout;
  video.onresize = fitVideo;
  video.onloadedmetadata = () => {
    fitVideo();
    layout();
    if (pending !== undefined) {
      video.currentTime = Math.min(pending, duration) / 1000;
      pending = undefined;
    }
  };
  video.onerror = () => {
    pending = undefined;
    error.hidden = false;
    layout();
  };
  layout();
  video.src = pair.videoUrl;
  return { element, show };
}
