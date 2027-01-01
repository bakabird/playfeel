export function mediaTool(name: 'ffmpeg' | 'ffprobe'): string;
export function mediaStatus(tools?: { ffmpeg: string; ffprobe: string }): Promise<'ok' | 'ffmpeg' | 'ffprobe' | 'encoders'>;
