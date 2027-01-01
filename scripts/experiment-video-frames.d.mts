export function citedFrames(text: string): number[];
export function videoFrameTimes(video: string, signal: AbortSignal): Promise<(number | undefined)[]>;
export function createFrameReader(video: string, readText?: (image: Buffer, frame: number, signal: AbortSignal) => Promise<string | undefined>): (targets: { frame: number }[], signal: AbortSignal) => Promise<{
  content: ({ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string })[];
  details: { totolookFrames: { frames: ({ status: 'complete'; frame: number; timeUs: number } | { status: 'failed' })[] } };
}>;
