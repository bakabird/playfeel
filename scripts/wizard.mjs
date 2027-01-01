import { emitKeypressEvents, createInterface, clearScreenDown, cursorTo, moveCursor } from 'node:readline';
import { stdin, stdout } from 'node:process';
import { bootstrap } from './bootstrap.mjs';
import { prepareMedia } from './prepare-media.mjs';

const interactive = Boolean(stdin.isTTY && stdout.isTTY && process.env.TERM !== 'dumb');
const color = interactive && !process.env.NO_COLOR;
const accent = text => color ? '\x1b[1;36m' + text + '\x1b[0m' : text;
const cancel = new Error('初始化已取消。');
const windows = process.platform === 'win32';
const setup = windows ? '.\\setup.cmd' : './setup';
const launch = windows ? '.\\run.cmd' : './run';
let lines;
let answers;

function step(n, text) {
  console.log('\n' + accent('[' + n + '/4]') + '  ' + text);
}

function menu(title, items, initial = 0) {
  console.log('  ' + title);
  if (!interactive) return plainMenu(items, initial);
  emitKeypressEvents(stdin);
  return new Promise((resolve, reject) => {
    let current = initial;
    let typed = '';
    let displayed = 0;
    const rows = Math.max(2, Math.min(9, (stdout.rows || 24) - 5));
    const width = Math.max(10, (stdout.columns || 80) - 14);
    const invalid = () => typed && (Number(typed) < 1 || Number(typed) > items.length);
    function label(item) {
      let cells = 0;
      let short = '';
      for (const char of item) {
        cells += char.codePointAt(0) > 255 ? 2 : 1;
        if (cells > width) return short + '…';
        short += char;
      }
      return short;
    }
    function redraw(done) {
      cursorTo(stdout, 0);
      if (displayed) moveCursor(stdout, 0, -displayed);
      clearScreenDown(stdout);
      if (done) return;
      const first = Math.min(Math.max(0, current - Math.floor(rows / 2)), Math.max(0, items.length - rows));
      const visible = items.slice(first, first + rows);
      for (const [index, item] of visible.entries()) {
        const i = first + index;
        const text = (i + 1) + '  ' + label(item);
        console.log(i === current ? accent('  › ' + text) : '    ' + text);
      }
      stdout.write(invalid() ? '  请输入 1 到 ' + items.length + ' 的序号'
        : typed ? '  选择 ' + typed : '  ↑ ↓ 选择 · 数字跳转 · 回车确认 · Q 退出');
      displayed = visible.length;
    }
    function keypress(value, key) {
      const enter = key.name === 'return' || key.name === 'enter';
      if (enter && invalid()) return;
      if (enter || key.name === 'escape' || key.name === 'q' || key.ctrl && key.name === 'c') {
        stdin.off('keypress', keypress);
        stdin.setRawMode(false);
        stdin.pause();
        redraw(true);
        if (!enter) return reject(cancel);
        console.log(accent('  ✓ ') + items[current]);
        return resolve(current);
      }
      if (key.name === 'up' || key.name === 'down') {
        current = (current + (key.name === 'up' ? -1 : 1) + items.length) % items.length;
        typed = '';
      } else if (/^[0-9]$/.test(value)) {
        typed = invalid() ? value : typed + value;
        if (!invalid()) current = Number(typed) - 1;
      } else if (key.name === 'backspace') typed = '';
      else return;
      redraw(false);
    }
    stdin.setRawMode(true);
    stdin.on('keypress', keypress);
    stdin.resume();
    redraw(false);
  });
}

async function plainMenu(items, initial) {
  lines ??= createInterface({ input: stdin, crlfDelay: Infinity });
  for (const [i, item] of items.entries()) console.log('    ' + (i + 1) + '  ' + item);
  answers ??= lines[Symbol.asyncIterator]();
  for (;;) {
    stdout.write('  输入序号，回车选 ' + (initial + 1) + '，Q 退出 > ');
    const answer = await answers.next();
    if (answer.done || /^q$/i.test(answer.value.trim())) throw cancel;
    const value = answer.value.trim() || String(initial + 1);
    if (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= items.length) {
      console.log(items[Number(value) - 1]);
      return Number(value) - 1;
    }
    console.log('请输入列表中的序号。');
  }
}

function mediaHelp(status) {
  if (status === 'ok') return '✓ FFmpeg 和 ffprobe 可用，支持视频和音频编码。';
  const hint = process.platform === 'darwin' ? 'macOS 可用 brew install ffmpeg'
    : windows ? 'Windows 可用 winget install Gyan.FFmpeg' : 'Ubuntu 可用 sudo apt install ffmpeg';
  return (status === 'encoders' ? '需要 libx264 和 AAC 编码器。' : '无法运行 ' + status + '。') + hint + '。';
}

async function chooseModel() {
  const { wizardModels, wizardLevels, saveWizardModel } = await import('../dist/server/wizard-models.js');
  for (;;) {
    console.log('  正在读取 OMP 图文模型，最长约 25 秒。不会发起评测。');
    const { status, models, settings } = await wizardModels();
    if (!models.length) {
      console.log(status === 'missing' ? '  找不到 OMP。安装说明 https://github.com/can1357/oh-my-pi#install'
        : status === 'ok' ? '  OMP 暂无可用的图文模型。' : '  无法读取 OMP 模型列表。请检查 omp --version。');
      console.log('  可在另一终端运行 omp setup 连接模型，也可以稍后在网页设置。');
      if (await menu('怎样继续？', ['稍后设置，保留原配置', '重新检查 OMP'])) continue;
      return;
    }
    const current = models.indexOf(settings.defaultModelId);
    const labels = models.map((id, i) => id + (i === current ? '（当前）' : ''));
    const index = await menu('选择全局默认模型', [...labels, '稍后设置，保留原配置'], current < 0 ? models.length : current);
    if (index === models.length) return;
    const id = models[index];
    let levels;
    try {
      levels = await wizardLevels(id);
    } catch (error) {
      console.log('  ' + error.message);
      if (await menu('怎样继续？', ['重新选择模型', '稍后设置，保留原配置'])) return;
      continue;
    }
    const preferred = index === current ? settings.defaultThinkingLevel : 'low';
    const pick = await menu('选择思考档位', [...levels, '返回模型列表'], Math.max(0, levels.indexOf(preferred)));
    if (pick === levels.length) continue;
    const level = levels[pick];
    console.log('  ' + id + ' · ' + level + '。各档单独指定的角色保持原配置。');
    const apply = await menu('保存为全局默认设置？', ['保存设置', '重新选择', '不保存']);
    if (apply === 1) continue;
    if (apply === 2) return;
    await saveWizardModel(settings, id, level);
    return id + ' · ' + level;
  }
}

async function wizard(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(setup + '  启动交互式初始化向导\n' + setup + ' --yes  仅准备基础环境，不调用 OMP 或修改模型设置\n  --skip-media-download  只检查现有视频工具，跳过下载');
    return;
  }
  if (args.some(arg => !['--yes', '--skip-media-download'].includes(arg))) throw new Error('未知参数。用 ' + setup + ' --help 查看用法。');
  console.log('\n' + accent('  游感 Playfeel') + '  ·  初始化向导');
  const download = !args.includes('--skip-media-download') && process.env.PLAYFEEL_SKIP_MEDIA_DOWNLOAD !== '1';
  console.log('  首次准备会下载项目依赖。不会安装系统软件或上传录像。');
  if (download) console.log('  如果缺少 FFmpeg 或 ffprobe，向导会下载到项目目录。');
  step(1, '使用方式');
  const preview = args.includes('--yes') || await menu('打算怎样开始？', ['评测自己的游戏  ·  检查工具并选择模型', '先看示例  ·  跳过模型配置']) === 1;
  if (args.includes('--yes')) console.log('  仅准备基础环境。');
  step(2, '基础环境');
  bootstrap('setup', text => console.log('  ' + text));
  const { peakEnergy } = await import('../dist/server/audio-kernel.js');
  if (peakEnergy(Buffer.of(1, 0), 1)?.energy !== 1) throw new Error('声音分析模块自检失败。请重新解压完整项目。');
  console.log('  ✓ Node.js ' + process.versions.node + ' · 项目依赖 · Blood 音频模块');
  step(3, '视频处理');
  const report = text => console.log('  ' + text);
  let media;
  do {
    media = await prepareMedia({ download, report });
    console.log('  ' + mediaHelp(media));
    if (media !== 'ok') report('可用 TOTOLOOK_FFMPEG 和 TOTOLOOK_FFPROBE 指定路径，再运行向导。');
  } while (!preview && media !== 'ok' && await menu('怎样继续？', ['继续，稍后再安装', download ? '重新检查并下载' : '重新检查视频工具']));
  step(4, '评测模型');
  const model = preview ? undefined : await chooseModel();
  console.log(model ? '  ✓ ' + model : '  保留现有模型配置。可在首页点「评测设置」。');
  console.log('\n' + accent('  初始化完成') + '  ·  运行 ' + accent(launch) + ' 启动游感。');
  if (media !== 'ok') console.log('  可以查看示例。评测自己的录像前，请补齐视频工具。');
  else if (!model) console.log('  可先查看示例。评测前请在网页确认模型。');
  else console.log('  开始分析后会向模型发送画面和文字，可能产生费用。');
}

try {
  await wizard(process.argv.slice(2));
} catch (error) {
  console.error('\n' + error.message);
  process.exitCode = error === cancel ? 130 : 1;
} finally {
  lines?.close();
}
