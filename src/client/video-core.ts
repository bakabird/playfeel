import { VIDEO_SOFTWARE_TRANSCODER, VIDEO_THREADED_TRANSCODER } from '../contracts.js';

type SourceNode = { contents: Blob; size: number };
type Read = (stream: { node: SourceNode }, output: Uint8Array, offset: number, length: number, position: number) => number;
type CoreOptions = { mainScriptUrlOrBlob: string };
type WorkerFileSystem = {
  reader: { readAsArrayBuffer(blob: Blob): ArrayBuffer };
  stream_ops: { read: Read };
};
type CoreModule = {
  default(options: CoreOptions): Promise<{ FS: { filesystems: { WORKERFS: WorkerFileSystem } } }>;
};

const readAheadBytes = 4 * 1024 * 1024;

export default async function loadVideoCore(options: CoreOptions) {
  const entry = new URL(options.mainScriptUrlOrBlob);
  const directory = entry.searchParams.has('threaded') ? VIDEO_THREADED_TRANSCODER : VIDEO_SOFTWARE_TRANSCODER;
  const script = new URL(directory + '/ffmpeg-core.js', entry);
  const { default: createCore } = await import(script.href) as CoreModule;
  script.hash = entry.hash;
  const core = await createCore({ ...options, mainScriptUrlOrBlob: script.href });
  const fileSystem = core.FS.filesystems.WORKERFS;
  const read = fileSystem.stream_ops.read;
  const blocks = new WeakMap<SourceNode, { start: number; bytes: Uint8Array }>();
  fileSystem.stream_ops.read = (stream, output, offset, length, position) => {
    if (length >= readAheadBytes) return read(stream, output, offset, length, position);
    const { node } = stream;
    const end = Math.min(node.size, position + length);
    if (end <= position) return 0;
    let block = blocks.get(node);
    if (!block || position < block.start || end > block.start + block.bytes.length) {
      const start = Math.floor(position / readAheadBytes) * readAheadBytes;
      const source = node.contents.slice(start, Math.max(start + readAheadBytes, end));
      block = { start, bytes: new Uint8Array(fileSystem.reader.readAsArrayBuffer(source)) };
      blocks.set(node, block);
    }
    output.set(block.bytes.subarray(position - block.start, end - block.start), offset);
    return end - position;
  };
  return core;
}
