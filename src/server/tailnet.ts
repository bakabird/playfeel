import { parseRecord, record, run } from './process.js';

export async function prepareTailnet() {
  const command = process.env.TOTOLOOK_TAILSCALE || 'tailscale';
  const requestedPort = process.env.TOTOLOOK_TAILNET_PORT ?? '443';
  const port = Number(requestedPort);
  if (!/^\d+$/.test(requestedPort) || port < 1 || port > 65_535) {
    throw new Error('TOTOLOOK_TAILNET_PORT 必须是 1 到 65535 之间的端口。');
  }

  async function status(args: string[]) {
    try {
      const { stdout } = await run(command, args, AbortSignal.timeout(10_000), 10_000);
      return parseRecord(stdout);
    } catch (error) {
      if (record(error)?.code === 'ENOENT') {
        throw new Error('找不到 tailscale CLI。请安装 Tailscale CLI 或设置 TOTOLOOK_TAILSCALE。');
      }
      throw new Error('无法读取 Tailscale 状态。请确认 Tailscale 正在运行且已连接 tailnet。', { cause: error });
    }
  }

  const client = await status(['status', '--json', '--peers=false']);
  const dnsName = record(client?.Self)?.DNSName;
  const hostname = typeof dnsName === 'string' ? dnsName.replace(/\.$/, '').toLowerCase() : '';
  if (client?.BackendState !== 'Running' || !/^(?:[a-z0-9-]+\.){2,}ts\.net$/.test(hostname)) {
    throw new Error('请先连接 Tailscale 并确认本机有 .ts.net 域名。');
  }

  const serve = await status(['serve', 'status', '--json']);
  const configurations = [serve, ...Object.values(record(serve?.Foreground) ?? {}).map(record)];
  if (configurations.some(config => Object.hasOwn(record(config?.TCP) ?? {}, port)
    || record(config?.AllowFunnel)?.[hostname + ':' + port] === true)) {
    throw new Error(`Tailscale 端口 ${port} 已在使用，请通过 TOTOLOOK_TAILNET_PORT 选择其他端口。`);
  }

  return { command, port, url: new URL(`https://${hostname}:${port}`) };
}
