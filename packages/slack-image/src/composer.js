import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { AuthRequiredError, CliError, CommandExecutionError, SessionBusyError, SessionLeaseRevokedError, SessionRecoveringError, TimeoutError } from '@jackwener/opencli/errors';
import { activateOwnTab } from './browser-tab.js';

const SLACK_ORIGIN = 'https://app.slack.com';
const UPLOAD_MARKER = 'data-opencli-slack-upload';
const POLL_MS = 500;
const DISCARD_MS = 5_000;
const WAITING = {
  'wait:composer': 'Slack did not show the DM composer.',
  'wait:prompt': 'Slack did not retain the expected prompt.',
  'wait:files': 'Slack did not finish staging the expected attachments.',
  'wait:hidden': 'The assigned Slack tab is hidden.',
  'wait:send-missing': 'Slack did not show a visible Send button.',
  'wait:send-disabled': 'The Slack Send button is disabled.',
  'wait:send-ambiguous': 'Slack showed multiple enabled Send buttons.',
};

function normalize(text) {
  return text.replace(/\s+/g, ' ').trim();
}

// Serialized into the page. The checks and any mutation run in one synchronous DOM task.
function composerTask({ action, url, avatarPrefix, deadline, prompt, names, draftToken, stagedDraft, stagedMarkup, marker, markerAttribute, uploadCount }, normalize) {
  const draftMarker = 'data-opencli-slack-draft';
  function inspect() {
    if (Date.now() >= deadline) return 'expired';
    if (location.href !== url) return 'context';
    if (document.visibilityState !== 'visible') return 'wait:hidden';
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
    const enabledSends = sends.filter(button => !button.matches(':disabled') && button.getAttribute('aria-disabled') !== 'true');
    const files = [...container.querySelectorAll('[data-qa="multi-file-upload-gallery"] > *')]
      .map(file => file.firstElementChild?.getAttribute('aria-label') || null);
    const inputs = [...container.querySelectorAll('input[data-qa="file_upload"][type="file"]')];
    const text = editor.innerText;
    const draft = normalize(text);

    if (action === 'inspect' || action === 'fill') {
      if (draft || files.length || inputs.some(input => input.files.length) || enabledSends.length) return 'draft';
    } else {
      if (draft && (draft !== normalize(prompt) || (stagedDraft != null && text !== stagedDraft))) return 'draft';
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
    return { editor, inputs, enabledSends, sendCount: sends.length };
  }

  function stalled({ editor, enabledSends, sendCount }) {
    // inspect has already checked the exact staged text and the absence of attachments.
    return stagedDraft != null && editor.getAttribute(draftMarker) === draftToken &&
      editor.innerHTML === stagedMarkup && sendCount === 1 && !enabledSends.length;
  }

  const state = inspect();
  if (typeof state === 'string') return state;
  if (action === 'verifyStaged') return stalled(state) ? 'stalled' : 'ready';
  if (action === 'fill' || action === 'recover') {
    const recovering = action === 'recover';
    if (recovering && !stalled(state)) return { status: 'staged' };
    const { editor } = state;
    if (Date.now() >= deadline) return 'expired';
    if (document.visibilityState !== 'visible') return 'wait:hidden';
    editor.focus();
    // Focus handlers can change the draft, enable Send, or swap the editor synchronously.
    const focused = inspect();
    if (typeof focused === 'string') return focused;
    if (focused.editor !== editor || document.activeElement !== editor) return 'context';
    if (recovering && !stalled(focused)) return { status: 'staged' };
    const selection = document.getSelection();
    if (!selection) return 'context';
    if (recovering) {
      selection.selectAllChildren(editor);
    } else {
      // Slack's empty editor normally contains a paragraph with a line break.
      const first = editor.firstElementChild;
      selection.collapse(first?.tagName === 'P' ? first : editor, 0);
    }
    if (Date.now() >= deadline) return 'expired';
    if (document.visibilityState !== 'visible') return 'wait:hidden';
    if (document.activeElement !== editor) return 'context';
    if (!recovering) editor.setAttribute(draftMarker, draftToken);
    if (!document.execCommand('insertText', false, prompt)) return 'unconfirmed';
    const text = editor.innerText;
    return { status: 'staged', draft: normalize(text) === normalize(prompt) ? text : null, markup: editor.innerHTML };
  }
  if (action === 'discard') {
    // inspect() already refused any other text, attachment, tab, DM or account. Remove only this run's draft.
    const { editor } = state;
    if (document.visibilityState !== 'visible') return 'wait:hidden';
    editor.focus();
    const focused = inspect();
    if (typeof focused === 'string' || focused.editor !== editor || document.activeElement !== editor) return 'kept';
    const selection = document.getSelection();
    if (!selection) return 'kept';
    selection.selectAllChildren(editor);
    document.execCommand('delete');
    return normalize(editor.innerText) === '' ? 'discarded' : 'kept';
  }
  if (action === 'mark') {
    const [input] = state.inputs;
    if (state.inputs.length !== 1 || input.files.length || input.matches(':disabled') || (uploadCount > 1 && !input.multiple)) return 'upload';
    if (Date.now() >= deadline) return 'expired';
    if (document.visibilityState !== 'visible') return 'wait:hidden';
    input.setAttribute(markerAttribute, marker);
    return 'marked';
  }
  if (action === 'send' || action === 'verifyReady') {
    const [button] = state.enabledSends;
    if (!state.sendCount) return 'wait:send-missing';
    if (!button) return 'wait:send-disabled';
    if (state.enabledSends.length !== 1) return 'wait:send-ambiguous';
    if (action === 'verifyReady') return 'ready';
    if (Date.now() >= deadline) return 'expired';
    if (document.visibilityState !== 'visible') return 'wait:hidden';
    button.click();
    return 'clicked';
  }
  return 'ready';
}

function fail(status) {
  const messages = {
    context: 'Could not verify the expected Slack DM composer. Open the correct Slack workspace in Chrome.',
    draft: 'Slack contains a preexisting or changed draft. If it starts with "请求编号", an earlier run left it; delete it in Slack and retry.',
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

function isLeaseError(error) {
  return error instanceof SessionBusyError || error instanceof SessionRecoveringError || error instanceof SessionLeaseRevokedError;
}

function preserveLeaseError(error) {
  if (isLeaseError(error)) throw error;
}

// Slack syncs a composer draft to every signed-in client, so a leftover from a failed run would make every
// later run on this DM refuse to start. Remove only the exact text this run typed, and only before any click.
async function discardStaged(page, context, staged) {
  try {
    await activateOwnTab(page);
    const result = await task(page, 'discard', { ...context, deadline: Date.now() + DISCARD_MS }, staged);
    return result === 'discarded' || result === 'wait:prompt'; // An empty composer has nothing left to remove.
  } catch {
    return false;
  }
}

async function reportDraft(page, context, staged, attached, error) {
  if (isLeaseError(error)) return error; // This session no longer owns the tab; do not touch it.
  const note = attached ? 'Attachments may be in the Slack composer, and this run did not remove them. Delete the draft before retrying.'
    : await discardStaged(page, context, staged) ? 'No draft from this run remains in Slack.'
      : 'This run could not safely remove the draft in the Slack composer. Check it before retrying.';
  if (error instanceof CliError) error.hint = [error.hint, note].filter(Boolean).join(' ');
  return error;
}

function task(page, action, context, props = {}) {
  const js = `(${composerTask})(${JSON.stringify({ ...context, ...props, action })}, ${normalize})`;
  return action === 'inspect' || action.startsWith('verify') ? page.evaluate(js) : page.evaluateOnce(js);
}

async function activate(page, deadline) {
  checkDeadline(deadline);
  try {
    await activateOwnTab(page);
  } catch (error) {
    preserveLeaseError(error);
    throw new CommandExecutionError('Could not activate the assigned Slack tab. Check the Chrome connection before retrying.');
  }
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
    if (status === 'ready' || status === 'stalled') return status;
    if (!Object.hasOwn(WAITING, status)) failRead(status);
    if (status === 'wait:hidden' && Date.now() < context.deadline) await activate(page, context.deadline);
    await pause(context.deadline);
  }
}

function failRead(status) {
  if (Object.hasOwn(WAITING, status)) throw new CommandExecutionError(WAITING[status], 'No message was sent.');
  switch (status) {
    case 'context': case 'account': case 'draft': case 'upload': case 'expired':
      fail(status);
  }
  throw new CommandExecutionError('Could not verify the Slack composer. Check the draft before retrying.');
}

async function stageOnce(page, action, context, props, expected, error) {
  checkDeadline(context.deadline);
  let result;
  try {
    result = await task(page, action, context, props);
  } catch (cause) {
    preserveLeaseError(cause);
    throw new CommandExecutionError(error);
  }
  if ((result?.status ?? result) === expected) return result;
  if (result === 'unconfirmed') throw new CommandExecutionError(error);
  if (result === 'wait:hidden' && Date.now() < context.deadline) await activate(page, context.deadline);
  failRead(result);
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
  const context = { url: target.href, avatarPrefix: `/${teamId}-${userId}-`, deadline };
  // openBotDm already navigated and verified this Page. Do not reload a live draft.
  await activate(page, deadline);
  await readReady(page, 'inspect', context);
  return context;
}

export async function sendPrompt(page, { url, identity, prompt, uploads = [], deadline }) {
  if (!normalize(prompt)) throw new CommandExecutionError('Provide a nonempty Slack prompt.');
  const verified = await inspectEmptyComposer(page, { url, identity, deadline: Math.min(deadline, Date.now() + 20_000) });
  const context = { ...verified, deadline };
  const draftToken = randomUUID();
  const staged = { prompt, names: [] };
  let attached = false;
  let ready;
  // Nothing has been clicked in this block, so a failure here may leave only this run's own draft behind.
  try {
    const { draft, markup } = await stageOnce(page, 'fill', context, { prompt, draftToken }, 'staged',
      'Could not confirm input in Slack. Check the draft before retrying.');
    staged.stagedDraft = draft;
    const recovery = { ...staged, draftToken, stagedMarkup: markup };
    if (await readReady(page, 'verifyStaged', context, recovery) === 'stalled') {
      // Give Slack one poll to enable Send itself; only reapply an unchanged draft once.
      await pause(deadline);
      await activate(page, deadline);
      const result = await stageOnce(page, 'recover', context, recovery, 'staged',
        'Could not confirm recovery of the Slack draft. Check the draft before retrying.');
      staged.stagedDraft = result.draft ?? draft;
    }

    if (uploads.length) {
      // CDP is a separate RPC; scope it to the input just checked in the visible DM.
      const marker = randomUUID();
      await stageOnce(page, 'mark', context, { ...staged, marker, markerAttribute: UPLOAD_MARKER, uploadCount: uploads.length }, 'marked',
        'Could not prepare the Slack attachment input. Check the draft before retrying.');
      checkDeadline(deadline);
      attached = true; // From here Slack may hold files that this cleanup cannot remove.
      try {
        await page.setFileInput(uploads.map(file => file.path), `input[${UPLOAD_MARKER}="${marker}"]`);
      } catch (error) {
        preserveLeaseError(error);
        throw new CommandExecutionError('Could not confirm attachment upload to Slack. Check the draft before retrying.');
      }
    }

    ready = { ...staged, names: uploads.map(file => file.name) };
    await readReady(page, 'verifyReady', { ...context, deadline: Math.min(deadline, Date.now() + 30_000) }, ready);
    checkDeadline(deadline);
  } catch (error) {
    throw await reportDraft(page, context, staged, attached, error);
  }

  let status;
  try {
    // Recheck and click atomically. Never issue a second Send RPC.
    status = await task(page, 'send', context, ready);
  } catch (error) {
    preserveLeaseError(error);
    return 'unknown'; // The click may have happened, so the draft must stay untouched.
  }
  if (status === 'clicked') return 'clicked';
  try {
    if (status === 'wait:hidden' && Date.now() < deadline) await activate(page, deadline);
    // A structured status proves the page task returned before it clicked.
    if (Object.hasOwn(WAITING, status) || ['context', 'account', 'draft', 'expired'].includes(status)) failRead(status);
  } catch (error) {
    throw await reportDraft(page, context, staged, attached, error);
  }
  return 'unknown';
}
