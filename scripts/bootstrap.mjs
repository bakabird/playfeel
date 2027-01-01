import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const stamp = join(root, 'dist', '.playfeel-build');
const install = ['ci', '--omit=dev', '--no-audit', '--no-fund'];
const setup = process.platform === 'win32' ? 'setup.cmd' : './setup';

function npm(args, message) {
  const cli = process.env.npm_execpath;
  if (!cli) throw new Error('请在项目目录运行 ' + setup + ' 或 npm start。');
  const child = spawnSync(process.execPath, [cli, ...args], { cwd: root, stdio: 'inherit' });
  if (child.status !== 0) throw new Error(message);
}

function matches(path, version) {
  try {
    return JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8')).version === version;
  } catch {
    return false;
  }
}

function digest(paths) {
  const hash = createHash('sha256');
  for (const path of paths) {
    const data = readFileSync(join(root, path));
    hash.update(JSON.stringify([path, data.length])).update(data);
  }
  return hash.digest('hex');
}

function compile(force, report) {
  const files = readdirSync(join(root, 'src'), { recursive: true })
    .filter(file => !file.startsWith(join('tuning', 'dist') + sep) && /(?:\.ts|package\.json)$/.test(file)).sort();
  const sources = digest(['package.json', 'package-lock.json', 'tsconfig.json',
    ...readdirSync(join(root, 'scripts')).filter(file => file.endsWith('.d.mts')).sort().map(file => join('scripts', file)),
    ...files.map(file => join('src', file))]);
  const outputs = files.filter(file => file.endsWith('.ts') && !file.endsWith('.d.ts'))
    .map(file => join('dist', file.slice(0, -3) + '.js'));
  if (!force && existsSync(stamp) && outputs.every(path => existsSync(join(root, path)))
    && readFileSync(stamp, 'utf8') === sources + digest(outputs)) return;
  report('正在编译游感…');
  npm(['run', 'build'], '编译失败。请根据上方提示修复后重试。');
  writeFileSync(stamp, sources + digest(outputs));
}

export function bootstrap(mode = 'start', report = console.log) {
  if (Number(process.versions.node.split('.')[0]) < 24) {
    throw new Error('当前 Node.js ' + process.version + ' 版本过低。请从 https://nodejs.org/ 安装 Node.js 24 或更高版本，然后重新打开终端。');
  }
  const dev = mode === 'dev';
  const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const promptfoo = 'node_modules/promptfoo';
  if (dev && (!matches(promptfoo, packages[promptfoo].version) || !existsSync(join(root, promptfoo, 'dist/src/entrypoint.js')))) {
    throw new Error('测试台需要 Promptfoo。请运行 npm ci --include=dev 安装完整依赖，再运行 npm run dev。日常评测只需 npm start。');
  }
  if (!lstatSync(join(root, 'node_modules'), { throwIfNoEntry: false })) {
    if (mode === 'run') throw new Error('尚未安装游感。请先运行 ' + setup + ' 完成初始化。');
    report('首次启动游感，正在安装基础依赖…');
    npm(install, '安装失败。请检查网络与 npm 源，运行 npm ' + install.join(' ') + ' 后重试 ' + setup + '。');
  }
  for (const [path, pkg] of Object.entries(packages)) {
    if (!path || pkg.dev || pkg.optional || matches(path, pkg.version)) continue;
    const repair = dev || existsSync(join(root, promptfoo)) ? 'npm ci --include=dev' : 'npm ci --omit=dev';
    throw new Error(path + ' 缺失或版本不匹配，需要 ' + pkg.version + '。现有依赖未自动替换。运行 ' + repair + ' 可重建 node_modules，随后请运行 ' + setup + '。');
  }
  compile(mode === 'start' || dev, report);
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  try {
    bootstrap(process.argv[2]);
  } catch (error) {
    console.error('游感启动失败。' + error.message);
    process.exitCode = 1;
  }
}
