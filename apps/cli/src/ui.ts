export type Status = 'ok' | 'warn' | 'fail' | 'info';

export interface Output {
  line(text?: string): void;
  status(status: Status, label: string, detail?: string): void;
}

const color = (code: number, s: string, enabled: boolean) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);

export function createOutput(write: (s: string) => void = (s) => process.stdout.write(s), useColor = !!process.stdout.isTTY && !process.env.NO_COLOR): Output {
  const marks: Record<Status, string> = {
    ok: color(32, '✓', useColor),
    warn: color(33, '!', useColor),
    fail: color(31, '✗', useColor),
    info: color(36, '•', useColor),
  };
  return {
    line: (text = '') => write(text + '\n'),
    status: (status, label, detail) => write(`${marks[status]} ${label}${detail ? color(2, `  ${detail}`, useColor) : ''}\n`),
  };
}
