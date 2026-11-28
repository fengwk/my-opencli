import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { AuthRequiredError, CommandExecutionError, SessionBusyError, SessionLeaseRevokedError, SessionRecoveringError, TimeoutError } from '@jackwener/opencli/errors';

const SLACK_ORIGIN = 'https://app.slack.com';
const UPLOAD_MARKER = 'data-opencli-slack-upload';
const POLL_MS = 500;
const WAITING = {
  'wait:composer': 'Slack did not show the DM composer.',
  'wait:prompt': 'Slack did not retain the expected prompt.',
  'wait:files': 'Slack did not finish staging the expected attachments.',
  'wait:send': 'The Slack Send button stayed disabled or ambiguous.',
};

function normalize(text) {
  return text.replace(/\s+/g, ' ').trim();
}

// Serialized into the page. The checks and any mutation run in one synchronous DOM task.
function composerTask({ action, pathname, avatarPrefix, deadline, prompt, names, marker, markerAttribute, uploadCount }, normalize) {
  function inspect() {
    if (Date.now() >= deadline) return 'expired';
    if (location.origin !== 'https://app.slack.com' || location.pathname !== pathname) return 'context';
    const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible';
    const avatars = [...document.querySelectorAll('[data-qa="user-button"] img')].filter(visible);
    if (!avatars.length) return 'wait:composer';
    if (avatars.length !== 1) return 'account';
    try {
      const avatar = new URL(avatars[0].getAttribute('src'));
      if (avatar.origin !== 'https://ca.slack-edge.com' || !avatar.pathname.startsWith(avatarPrefix)) return 'account';
    } catch {
      return 'account';
    }

    // The Thread sidebar can also have a texty_input; only send via the main DM footer.
    const containerSelector = '.workspace__primary_view_footer [data-qa="message_input_container"]';
    const editors = [...document.querySelectorAll(`${containerSelector} [data-qa="texty_input"][contenteditable="true"]`)].filter(visible);
    if (!editors.length) return 'wait:composer';
    if (editors.length !== 1) return 'context';
    const editor = editors[0];
    const container = editor.closest(containerSelector);
    const sends = [...container.querySelectorAll('button[data-qa="texty_send_button"]')].filter(visible);
    const enabled = button => !button.matches(':disabled') && button.getAttribute('aria-disabled') !== 'true';
    const files = [...container.querySelectorAll('[data-qa="multi-file-upload-gallery"] > *')]
      .map(file => file.firstElementChild?.getAttribute('aria-label') || null);
    const inputs = [...container.querySelectorAll('input[data-qa="file_upload"][type="file"]')];
    const draft = normalize(editor.innerText);

    if (action === 'inspect' || action === 'fill') {
      if (draft || files.length || inputs.some(input => input.files.length) || sends.some(enabled)) return 'draft';
    } else {
      if (draft && draft !== normalize(prompt)) return 'draft';
      if (inputs.some(input => [...input.files].some(file => !names.includes(file.name)))) return 'draft';
      const remaining = [...names];
      for (const name of files) {
        if (name === null) continue; // Slack can render a preview before its filename.
        const index = remaining.indexOf(name);
        if (index === -1) return 'draft';
        remaining.splice(index, 1);
      }
      if (files.length > names.length) return 'draft';
      if (!draft) return 'wait:prompt';
      if (remaining.length || files.includes(null)) return 'wait:files';
    }
    return { editor, sends, enabled, inputs };
  }

  const state = inspect();
  if (typeof state === 'string') return state;
  if (action === 'fill') {
    state.editor.focus();
    // A focus handler can change the draft or swap the editor synchronously.
    const focused = inspect();
    if (typeof focused === 'string') return focused;
    if (focused.editor !== state.editor || document.activeElement !== state.editor) return 'context';
    const selection = document.getSelection();
    if (!selection) return 'context';
    // Slack's empty editor normally contains a paragraph with a line break.
    const first = state.editor.firstElementChild;
    selection.collapse(first?.tagName === 'P' ? first : state.editor, 0);
    if (Date.now() >= deadline) return 'expired';
    return document.execCommand('insertText', false, prompt) ? 'filled' : 'unconfirmed';
  }
  if (action === 'mark') {
    const [input] = state.inputs;
    if (state.inputs.length !== 1 || input.files.length || input.matches(':disabled') || (uploadCount > 1 && !input.multiple)) return 'upload';
    if (Date.now() >= deadline) return 'expired';
    input.setAttribute(markerAttribute, marker);
    return 'marked';
  }
  if (action === 'send' || action === 'verifyReady') {
    const [button] = state.sends;
    if (state.sends.length !== 1 || !state.enabled(button)) return 'wait:send';
    if (action === 'verifyReady') return 'ready';
    if (Date.now() >= deadline) return 'expired';
    button.click();
    return 'clicked';
  }
  return 'ready';
}

function fail(status) {
  const messages = {
    context: 'Could not verify the expected Slack DM composer. Open the correct Slack workspace in Chrome.',
    draft: 'Slack contains a preexisting or changed draft. Check the draft in Slack before retrying.',
    upload: 'Could not locate an empty Slack attachment input. Check the composer before retrying.',
    expired: 'Slack composer did not become ready before the deadline. Check the draft before retrying.',
  };
  if (status === 'account') throw new AuthRequiredError('app.slack.com', 'The Slack account in Chrome does not match the verified DM context.');
  throw new CommandExecutionError(messages[status]);
}

function checkDeadline(deadline, started, lastStatus) {
  if (!Number.isFinite(deadline) || Date.now() >= deadline) {
    if (started == null) fail('expired');
    throw new TimeoutError('Preparing the Slack message', Math.ceil((Date.now() - started) / 1000),
      `${WAITING[lastStatus] ?? 'The composer did not become ready.'} No message was sent.`);
  }
}

function preserveLeaseError(error) {
  if (error instanceof SessionBusyError || error instanceof SessionRecoveringError || error instanceof SessionLeaseRevokedError) throw error;
}

function task(page, action, context, props = {}) {
  const js = `(${composerTask})(${JSON.stringify({ ...context, ...props, action })}, ${normalize})`;
  return action === 'inspect' || action.startsWith('verify') ? page.evaluate(js) : page.evaluateOnce(js);
}

async function pause(deadline) {
  const remaining = deadline - Date.now();
  if (remaining > 0) await setTimeout(Math.min(POLL_MS, remaining));
}

async function readReady(page, action, context, props) {
  const started = Date.now();
  let status;
  while (true) {
    checkDeadline(context.deadline, started, status);
    try {
      status = await task(page, action, context, props);
    } catch (error) {
      preserveLeaseError(error);
      throw new CommandExecutionError('Could not inspect the Slack composer. Check the Chrome connection before retrying.');
    }
    if (status === 'ready') return;
    if (!Object.hasOwn(WAITING, status)) failRead(status);
    await pause(context.deadline);
  }
}

function failRead(status) {
  switch (status) {
    case 'context': case 'account': case 'draft': case 'upload': case 'expired':
      fail(status);
  }
  throw new CommandExecutionError('Could not verify the Slack composer. Check the draft before retrying.');
}

async function stageOnce(page, action, context, props, expected, error) {
  checkDeadline(context.deadline);
  let status;
  try {
    status = await task(page, action, context, props);
  } catch (cause) {
    preserveLeaseError(cause);
    throw new CommandExecutionError(error);
  }
  if (status === expected) return;
  if (status === 'unconfirmed') throw new CommandExecutionError(error);
  failRead(status);
}

export async function inspectEmptyComposer(page, { url, identity, deadline }) {
  let target;
  try {
    target = new URL(url);
  } catch {
    fail('context');
  }
  const { teamId, userId } = identity ?? {};
  if (!teamId || !userId || target.origin !== SLACK_ORIGIN || target.username || target.password ||
      !target.pathname.startsWith(`/client/${teamId}/`)) fail('context');
  const context = { pathname: target.pathname, avatarPrefix: `/${teamId}-${userId}-`, deadline };
  checkDeadline(deadline);
  try {
    await page.goto(url, { waitUntil: 'none' });
  } catch (error) {
    preserveLeaseError(error);
    throw new CommandExecutionError('Could not open the Slack DM in Chrome. Check the browser connection before retrying.');
  }
  await readReady(page, 'inspect', context);
  return context;
}

export async function sendPrompt(page, { url, identity, prompt, uploads = [], deadline }) {
  if (!normalize(prompt)) throw new CommandExecutionError('Provide a nonempty Slack prompt.');
  const verified = await inspectEmptyComposer(page, { url, identity, deadline: Math.min(deadline, Date.now() + 20_000) });
  const context = { ...verified, deadline };
  await stageOnce(page, 'fill', context, { prompt }, 'filled',
    'Could not confirm input in Slack. Check the draft before retrying.');
  await readReady(page, 'verify', context, { prompt, names: [] });

  if (uploads.length) {
    // CDP's selector must resolve only the marked input, even after tab navigation.
    const marker = randomUUID();
    await stageOnce(page, 'mark', context, { prompt, names: [], marker, markerAttribute: UPLOAD_MARKER, uploadCount: uploads.length }, 'marked',
      'Could not prepare the Slack attachment input. Check the draft before retrying.');
    checkDeadline(deadline);
    try {
      await page.setFileInput(uploads.map(file => file.path), `input[${UPLOAD_MARKER}="${marker}"]`);
    } catch (error) {
      preserveLeaseError(error);
      throw new CommandExecutionError('Could not confirm attachment upload to Slack. Check the draft before retrying.');
    }
  }

  const names = uploads.map(file => file.name);
  await readReady(page, 'verifyReady', { ...context, deadline: Math.min(deadline, Date.now() + 30_000) }, { prompt, names });
  checkDeadline(deadline);
  const started = Date.now();
  let status;
  while (true) {
    checkDeadline(deadline, started, status);
    try {
      status = await task(page, 'send', context, { prompt, names });
    } catch (error) {
      preserveLeaseError(error);
      return 'unknown';
    }
    if (status === 'clicked') return 'clicked';
    if (Object.hasOwn(WAITING, status)) {
      await pause(deadline);
    } else if (['context', 'account', 'draft', 'expired'].includes(status)) {
      fail(status);
    } else {
      return 'unknown';
    }
  }
}
