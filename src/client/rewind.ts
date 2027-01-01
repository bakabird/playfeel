import type { RewindInfo } from '../contracts.js';
import { element, node, showLine, timeLabel } from './dom.js';
import { fetchJson } from './http.js';
import { message, setText } from './i18n.js';

export function commandControls(command: string, action: 'resume' | 'rewind') {
  const resume = action === 'resume';
  const field = node('textarea', 'native-session-command', '', { readOnly: true, rows: 3, value: command, hidden: true });
  setText(field, message(resume ? 'OMP 会话恢复命令' : '时空回溯命令'), 'aria-label');
  const status = node('p', 'history-meta', '', { role: 'status', hidden: true });
  const button = node('button', 'button ' + (resume ? 'button-quiet' : 'button-primary'),
    message(resume ? '复制恢复命令' : '复制命令'), {
      type: 'button',
      async onclick() {
        try {
          await navigator.clipboard.writeText(command);
          field.hidden = true;
          showLine(status, '已复制。请在运行游感的电脑上用终端执行。');
        } catch {
          field.hidden = false;
          field.focus();
          field.select();
          showLine(status, '请手动复制选中的命令，在运行游感的电脑上用终端执行。');
        }
      },
    });
  if (resume) return [button, node('span', 'settings-hint', message('继续原会话，保留已有对话。')), status, field];
  return [button, status, field];
}

function modes(info: Extract<RewindInfo, { available: true }>) {
  const command = node('div', 'rewind-command', commandControls(info.commands.ask, 'rewind'));
  function mode(value: keyof typeof info.commands, name: string, detail: string) {
    const radio = node('input', '', '', {
      type: 'radio', name: 'rewind-mode', value, checked: value === 'ask',
      onchange: () => command.replaceChildren(...commandControls(info.commands[value], 'rewind')),
    });
    return node('label', 'rewind-mode', [
      radio, node('span', '', [node('strong', '', message(name)), node('span', 'settings-hint', message(detail))]),
    ]);
  }
  return [
    node('div', 'rewind-context', [
      node('strong', '', info.fileName + ' · ' + timeLabel(info.durationMs)),
      node('span', 'settings-hint', message('{plan} · {count} 份研究物料', { plan: info.plan, count: info.materialCount })),
      node('span', 'settings-hint', message('评论作者 · {model} · {level}', {
        model: info.model.modelId, level: info.model.thinkingLevel,
      })),
    ]),
    node('p', '', message('回到评价开始前，新会话不含原评价和审查结论。')),
    mode('ask', '自由问答', '你提问后，作者模型可查阅物料、回看录像并直接作答，不送审、不写报告。'),
    mode('original', '原样评价', '在终端确认后发送原始请求，保留事实审查、文法审查和一次交稿修正。'),
    node('p', 'settings-hint', message('在运行游感的电脑上用终端执行。退出后清理会话，不改原记录。模型调用可能产生费用。')),
    command,
  ];
}

async function openRewind(id: string) {
  const controller = new AbortController();
  const content = node('div', 'rewind-content', [node('p', '', message('读取中…'))], { ariaLive: 'polite' });
  const dialog = node('dialog', 'rewind-dialog', [
    node('header', '', [
      node('h2', '', message('时空回溯'), { id: 'rewind-title' }),
      node('button', 'button button-quiet', message('关闭'), { type: 'button', onclick: () => dialog.close() }),
    ]),
    content,
  ]);
  dialog.setAttribute('aria-labelledby', 'rewind-title');
  dialog.onclose = () => {
    controller.abort();
    dialog.remove();
  };
  document.body.append(dialog);
  dialog.showModal();
  const fallback = '无法读取回溯环境。';
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
    const info = await fetchJson<RewindInfo>('/api/history/' + encodeURIComponent(id) + '/rewind', fallback, { signal });
    if (info.available) content.replaceChildren(...modes(info));
    else setText(content, message(info.reason));
  } catch {
    setText(content, message(fallback));
  }
}

export function showRewind(id?: string) {
  const button = element<HTMLButtonElement>('rewind');
  button.hidden = !id;
  button.onclick = id ? () => openRewind(id) : null;
}
