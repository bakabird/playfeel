import { createReadTool } from '@oh-my-pi/pi-coding-agent';
import { dirname } from 'node:path';
import { frameTargets, videoReadPath } from '../src/tuning/frame-selectors.mjs';
import { createFrameReader } from './experiment-video-frames.mjs';
import { createMaterialReader } from './testbench-material-reader.mjs';

export default function rewindReader(omp) {
  const video = process.env.TOTOLOOK_OMP_VIDEO;
  const session = process.env.TOTOLOOK_REWIND_SESSION;
  const model = JSON.parse(process.env.TOTOLOOK_REWIND_MODEL);
  const materials = createMaterialReader(process.cwd(), process.env.TOTOLOOK_OMP_MATERIAL_PATHS);
  if (!video || !session || !materials) throw new Error('缺少回溯会话的录像或物料。');
  const builtin = createReadTool(dirname(video));
  const frames = createFrameReader(video);
  const time = { type: 'string', description: '例如 106.5s 或 01:46.5。' };
  const reader = {
    ...builtin,
    name: 'read',
    description: '读取 INDEX.md、其中列出的相对路径物料（page 续读）或 upload.mp4。录像可看概览、按帧号或时间读取单帧，或用 frames、times、range 分批读取，每批最多 12 帧。',
    parameters: {
      type: 'object', required: ['path'], properties: {
        path: { type: 'string' }, page: { type: 'integer', minimum: 1 },
        frames: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'integer', minimum: 0 } },
        times: { type: 'array', minItems: 1, maxItems: 12, items: time },
        range: { type: 'object', properties: { start: time, end: time, step: time }, required: ['start', 'end', 'step'] },
      },
    },
    async execute(id, input, signal, update, ctx) {
      if (materials.has(input.path)) return materials.read(input, signal);
      const path = videoReadPath(input.path);
      if (path?.file !== 'upload.mp4' || input.page !== undefined) throw new Error('仅可读取 upload.mp4、INDEX.md 和授权的物料。');
      const targets = frameTargets(path.selector, input);
      if (targets) return frames(targets, signal);
      return builtin.execute(id, { path: video + (path.selector ? ':' + path.selector : '') }, signal, update, ctx);
    },
  };
  omp.registerTool(reader);
  omp.registerTool({ ...reader, name: 'totolook_rewind_guard' });
  omp.on('session_start', async (_event, ctx) => {
    await omp.setActiveTools(['read']);
    const tools = omp.getActiveTools();
    if (tools.length !== 1 || tools[0] !== 'read' || !omp.getAllTools().some(t => t.name === 'read' && t.description === reader.description)
      || ctx.sessionManager.getSessionId() !== session || ctx.model?.provider + '/' + ctx.model?.id !== model.modelId
      || (model.thinkingLevel !== 'auto' && omp.getThinkingLevel() !== model.thinkingLevel)) {
      console.error('无法按原模型、Thinking Level 或授权工具启动回溯，请检查 OMP 配置。');
      process.exit(1);
    }
    if (ctx.hasUI && process.env.TOTOLOOK_REWIND_SUMMARY) ctx.ui.notify(process.env.TOTOLOOK_REWIND_SUMMARY, 'info');
  });
  omp.on('tool_call', event => {
    const path = event.input?.path;
    if (event.toolName !== 'read' || (!materials.has(path) && videoReadPath(path)?.file !== 'upload.mp4')) {
      return { block: true, reason: '此会话仅允许读取原片和已授权的研究物料。' };
    }
  });
}
