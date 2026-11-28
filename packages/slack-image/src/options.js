import { ArgumentError } from '@jackwener/opencli/errors';

const DEFAULT_TIMEOUT = 420;

export const runtimeArgs = [
  { name: 'op', valueRequired: true, help: 'Output directory (defaults to the current directory)' },
  { name: 'timeout', type: 'int', default: DEFAULT_TIMEOUT, valueRequired: true, help: 'Overall time budget in seconds (default 420)' },
];

function text(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new ArgumentError(`${label} must be nonempty and contain no NUL character.`);
  return value;
}

export function normalizeArgs(args, generate = false) {
  const timeout = args.timeout ?? DEFAULT_TIMEOUT;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) throw new ArgumentError('--timeout must be an integer between 1 and 3600 seconds.');
  const op = args.op == null ? undefined : text(args.op, '--op');
  if (!generate) return { timeout, op };
  const files = args.image == null ? [] : Array.isArray(args.image) ? args.image : [args.image];
  if (files.length > 10) throw new ArgumentError('At most 10 reference images can be attached.');
  return {
    timeout, op,
    bot: text(args.bot, '--bot').trim(),
    prompt: text(args.prompt, 'Prompt').trim(),
    paths: files.map(value => text(value, '--image')),
  };
}
