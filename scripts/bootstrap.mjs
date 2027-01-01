import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dev = process.argv[2] === 'dev';
const install = ['ci', '--omit=dev', '--no-audit', '--no-fund'];

function npm(args, message) {
  const cli = process.env.npm_execpath;
  if (!cli) throw new Error('请在项目目录运行 ' + (dev ? 'npm run dev' : 'npm start') + '。');
  const child = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit' });
  if (child.status !== 0) throw new Error(message);
}

function matches(path, version) {
  try {
    return JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')).version === version;
  } catch {
    return false;
  }
}

function bootstrap() {
  if (Number(process.versions.node.split('.')[0]) < 24) {
    throw new Error('当前 Node.js ' + process.version + ' 版本过低。请从 https://nodejs.org/ 安装 Node.js 24 或更高版本，然后重新打开终端。');
  }
  process.chdir(join(import.meta.dirname, '..'));
  const { packages } = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  const promptfoo = 'node_modules/promptfoo';
  if (dev && (!matches(promptfoo, packages[promptfoo].version) || !existsSync(promptfoo + '/dist/src/entrypoint.js'))) {
    throw new Error('测试台需要 Promptfoo。请运行 npm ci --include=dev 安装完整依赖，再运行 npm run dev。日常评测只需 npm start。');
  }
  if (!lstatSync('node_modules', { throwIfNoEntry: false })) {
    console.log('首次启动游感，正在安装基础依赖…');
    npm(install, '安装失败。请检查网络与 npm 源，运行 npm ' + install.join(' ') + ' 后重试 npm start。');
  }
  for (const [path, pkg] of Object.entries(packages)) {
    if (!path || pkg.dev || pkg.optional || matches(path, pkg.version)) continue;
    const repair = dev || existsSync(promptfoo) ? 'npm ci --include=dev' : 'npm ci --omit=dev';
    throw new Error(path + ' 缺失或版本不匹配，需要 ' + pkg.version + '。现有依赖未自动替换。运行 ' + repair + ' 可重建 node_modules，随后请重新启动。');
  }
  npm(['run', 'build'], '编译失败。请根据上方提示修复后重试。');
}

try {
  bootstrap();
} catch (error) {
  console.error('游感启动失败。' + error.message);
  process.exitCode = 1;
}
