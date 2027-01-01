import { basename, dirname, resolve } from 'node:path';

export default function scopeVideoRead(omp) {
  const video = process.env.TOTOLOOK_OMP_VIDEO;
  const selectors = /^(?:(\d+|\d+(?:\.\d+)?s|\d+h(?:\d+m)?(?:\d+(?:\.\d+)?s)?|\d+m(?:\d+(?:\.\d+)?s)?|\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?|transcript))$/;
  omp.on('tool_call', ({ toolName, input }) => {
    const path = typeof input.path === 'string' ? input.path : '';
    const match = /^(.*?\.mp4)(?::(.+))?$/.exec(path);
    if (video && toolName === 'read' && match && basename(match[1]) === basename(video)
      && resolve(dirname(video), match[1]) === video && (match[2] === undefined || selectors.test(match[2]))) {
      return { input: { path: video + (match[2] ? ':' + match[2] : '') } };
    }
    return { block: true, reason: '此会话只能读取本次分析的 MP4 录像。' };
  });
}
