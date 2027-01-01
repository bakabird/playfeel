import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { root } from './config.js';
import type { VideoLibrary } from './library.js';
import type { Testbench } from './testbench.js';
import { InputError } from './process.js';

export async function exportExperiment(res: ServerResponse, store: Testbench, library: VideoLibrary, body: unknown) {
  const config = await store.experiment(body);
  const dir = await mkdtemp(join(tmpdir(), 'prompt-tuning-'));
  try {
    const materials = config.version === 1 ? [{ video: config.video }] : config.materials;
    const videos = [];
    for (const { video } of materials) {
      const folder = config.version === 1 ? '' : 'materials/' + video.id;
      if (!await library.stage(video.id, join(dir, folder))) throw new InputError('无法读取录像。');
      videos.push(folder ? folder + '/upload.mp4' : 'upload.mp4');
    }
    const files = ['dist/contracts.js', 'tune.mjs', 'multi.mjs', 'retry.mjs', 'summary.mjs', 'frame-selectors.mjs', 'README.md'];
    for (const file of files) {
      const target = join(dir, file);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(root, file.includes('/') ? file : 'src/tuning/' + file), target);
    }
    await writeFile(join(dir, 'totolook-project.json'), JSON.stringify({ root }));
    files.push('totolook-project.json');
    const skill = 'skills/start-tuning/SKILL.md';
    for (const home of ['.agents', '.claude']) {
      const file = home + '/' + skill;
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await copyFile(join(root, 'src/tuning', skill), join(dir, file));
      files.push(file);
    }
    for (const home of ['.pi/prompts', '.omp/commands']) {
      const file = home + '/start-tuning.md';
      await mkdir(join(dir, home), { recursive: true });
      await writeFile(join(dir, file), '读取实验根目录中的 .agents/skills/start-tuning/SKILL.md，按其中的流程开始提示词调优。\n');
      files.push(file);
    }
    await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(join(dir, 'experiment.json'), JSON.stringify(config, null, 2));
    const [tool, ...flags] = process.platform === 'win32'
      ? ['tar.exe', '-c', '--format', 'zip', '--options', 'zip:compression=store', '-f', '-']
      : ['zip', '-0q', '-'];
    const zip = spawn(tool, [...flags, ...files, 'package.json', 'experiment.json', ...videos],
      { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
    const done = new Promise<void>((ok, fail) => {
      zip.once('error', fail);
      zip.once('close', code => code === 0 ? ok() : fail(new Error('实验包导出失败')));
    });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="prompt-tuning.zip"');
    try {
      await Promise.all([pipeline(zip.stdout, res, { end: false }), done]);
      res.end();
    } finally {
      zip.kill();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
