import { randomUUID } from 'node:crypto';
import { CommandExecutionError } from '@jackwener/opencli/errors';

const LIMIT = 64 * 1024 * 1024;
const CHUNK = 128 * 1024;
const EXPIRED = 'Timed out reading the Slack image.';
const FAILED = 'Could not read the original Slack image in Chrome.';

function originalFile(input, fileId) {
  try {
    if (typeof input === 'string' && typeof fileId === 'string' && /^F[A-Z0-9]+$/.test(fileId)) {
      const url = new URL(input);
      const path = url.pathname.match(/^\/files-pri\/(T[A-Z0-9]+)-(F[A-Z0-9]+)\/download\/([^/]+)$/);
      if (url.protocol === 'https:' && url.origin === 'https://files.slack.com' && !url.username && !url.password && path?.[2] === fileId) {
        const name = decodeURIComponent(path[3]);
        if (name !== '.' && name !== '..' && !/[\/\\\x00-\x1f\x7f]/.test(name)) {
          url.hash = '';
          return { url: url.href, teamId: path[1], name };
        }
      }
    }
  } catch { /* Do not expose URL parsing errors. */ }
  throw new CommandExecutionError('Invalid original Slack image download link.');
}

// Runs in the Slack document; only a status or byte count crosses the bridge here.
async function fetchImage({ key, url, teamId, deadline, limit }) {
  let dispose;
  let stored = false;
  try {
    if (Date.now() >= deadline) return { error: 'timeout' };
    const route = location.origin === 'https://app.slack.com' &&
      location.pathname.match(/^\/client\/(T[A-Z0-9]+)(?:\/[A-Z][A-Z0-9]+)?\/?$/);
    if (route?.[1] !== teamId) return { error: 'context' };
    // Match the signed-in workspace indicator used by slackUi, not cookies or app state.
    const avatars = [...document.querySelectorAll('[data-qa="user-button"] img')]
      .filter(node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible');
    if (avatars.length !== 1) return { error: 'context' };
    const avatar = new URL(avatars[0].getAttribute('src'));
    const identity = avatar.pathname.match(/^\/(T[A-Z0-9]+)-[UW][A-Z0-9]+-/);
    if (avatar.origin !== 'https://ca.slack-edge.com' || identity?.[1] !== teamId) return { error: 'context' };

    const controller = new AbortController();
    let timer;
    const state = {
      dispose() {
        clearTimeout(timer);
        state.blob = null;
        if (window[key] === state) delete window[key];
        controller.abort();
      },
      refresh: ms => {
        clearTimeout(timer);
        timer = setTimeout(dispose, Math.max(0, Math.min(ms, deadline - Date.now())));
      },
      blob: null,
    };
    dispose = state.dispose;
    Object.defineProperty(window, key, { value: state, configurable: true });
    state.refresh(deadline - Date.now());
    if (Date.now() >= deadline) return { error: 'timeout' };
    const response = await fetch(url, { credentials: 'include', redirect: 'error', signal: controller.signal });
    if (response.status !== 200 || response.redirected || !response.body) return { error: 'response' };
    const header = response.headers.get('content-length');
    const length = header === null ? null : /^\d+$/.test(header) ? Number(header) : NaN;
    if (length > limit) return { error: 'limit' };
    if (length !== null && (!Number.isSafeInteger(length) || length === 0)) return { error: 'length' };

    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        if (Date.now() >= deadline) return { error: 'timeout' };
        if (controller.signal.aborted) return { error: 'response' };
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) return { error: 'limit' };
        if (length !== null && size > length) return { error: 'length' };
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (Date.now() >= deadline) return { error: 'timeout' };
    if (!size || (length !== null && size !== length)) return { error: 'length' };
    if (controller.signal.aborted) return { error: 'response' };
    state.blob = new Blob(chunks);
    state.refresh(30_000); // Expire idle bytes even if the bridge loses the cleanup request.
    stored = true;
    return { size };
  } catch {
    return { error: Date.now() >= deadline ? 'timeout' : 'response' };
  } finally {
    if (!stored) dispose?.();
  }
}

async function readChunk(key, start, end, deadline) {
  try {
    const state = window[key];
    if (Date.now() >= deadline || !state?.blob) return null;
    state.refresh(30_000);
    const bytes = new Uint8Array(await state.blob.slice(start, end).arrayBuffer());
    if (Date.now() >= deadline || !state.blob) return null;
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return btoa(binary);
  } catch {
    return null;
  }
}

async function beforeDeadline(run, deadline, cleanup = false) {
  let timer;
  try {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (cleanup) void Promise.resolve().then(run).catch(() => {});
      throw new Error();
    }
    const value = await Promise.race([Promise.resolve().then(run), new Promise((_, reject) => {
      timer = setTimeout(reject, Math.ceil(remaining));
    })]);
    if (Date.now() >= deadline) throw new Error();
    return value;
  } catch {
    // Bridge exceptions may contain the evaluated source or response; do not chain them.
    throw new CommandExecutionError(Date.now() >= deadline ? EXPIRED : FAILED);
  } finally {
    clearTimeout(timer);
  }
}

export async function readBrowserImage(page, url, fileId, deadline) {
  const file = originalFile(url, fileId);
  if (!Number.isFinite(deadline) || Date.now() >= deadline) throw new CommandExecutionError(EXPIRED);
  const args = { key: `__slack_image_${randomUUID()}`, url: file.url, teamId: file.teamId, deadline, limit: LIMIT };
  const key = JSON.stringify(args.key);
  let result;
  try {
    const reply = await beforeDeadline(() => page.evaluateOnce(`(${fetchImage})(${JSON.stringify(args)})`), deadline);
    const { size, error } = reply ?? {};
    if (error === 'timeout') throw new CommandExecutionError(EXPIRED);
    if (error === 'limit') throw new CommandExecutionError('Slack image exceeds 64 MiB.');
    if (error === 'length') throw new CommandExecutionError('Invalid Slack image length.');
    if (error === 'context') throw new CommandExecutionError('Open the signed-in Slack workspace for this image in Chrome.');
    if (error || !Number.isSafeInteger(size) || size <= 0 || size > LIMIT) throw new CommandExecutionError(FAILED);
    const bytes = Buffer.alloc(size);
    for (let start = 0; start < size; start += CHUNK) {
      const end = Math.min(start + CHUNK, size);
      const data = await beforeDeadline(() => page.evaluate(`(${readChunk})(${key},${start},${end},${deadline})`), deadline);
      if (typeof data !== 'string' || data.length !== Math.ceil((end - start) / 3) * 4) throw new CommandExecutionError(FAILED);
      const chunk = Buffer.from(data, 'base64');
      if (chunk.length !== end - start || chunk.toString('base64') !== data) throw new CommandExecutionError(FAILED);
      chunk.copy(bytes, start);
    }
    result = { name: file.name, bytes };
  } finally {
    try {
      await beforeDeadline(() => page.evaluate(`(() => { window[${key}]?.dispose(); return true; })()`), deadline, true);
    } catch (error) {
      if (result) throw error;
    }
  }
  return result;
}
