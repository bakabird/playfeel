import { resolve, sep } from 'node:path';

export function ompPath(path: string) {
  return path.includes('/') || path.includes(sep) || /\.[cm]?js$/i.test(path) ? resolve(path) : path;
}

export function ompCommand(path: string): [string, ...string[]] {
  const executable = ompPath(path);
  return /\.[cm]?js$/i.test(executable) ? [process.execPath, executable] : [executable];
}

export function terminalCommand(argv: string[], env: Record<string, string>, mode?: 'ask' | 'original', platform = process.platform) {
  const entries = Object.entries(env);
  const suffix = mode ? ' ' + mode : '';
  if (platform !== 'win32') {
    const prefix = entries.length ? ['env', ...entries.map(([key, value]) => key + '=' + value)] : [];
    return [...prefix, ...argv].map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ') + suffix;
  }
  const literal = (value: string) => "'" + value.replace(/['\u2018-\u201b]/g, "'$&") + "'";
  const run = '& ' + argv.map(literal).join(' ') + suffix;
  if (!entries.length) return run;
  const save = entries.map(([key]) => '$old_' + key + ' = $env:' + key);
  const set = entries.map(([key, value]) => '$env:' + key + '=' + literal(value));
  const restore = entries.map(([key]) => '$env:' + key + ' = $old_' + key);
  return '& { ' + save.join('; ') + '; try { ' + set.join('; ') + '; ' + run + ' } finally { ' + restore.join('; ') + ' } }';
}
