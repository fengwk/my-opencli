import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AuthRequiredError, CommandExecutionError, SessionBusyError, SessionLeaseRevokedError, SessionRecoveringError, TimeoutError } from '@jackwener/opencli/errors';

// Each run owns its tab lease, but Slack syncs drafts across tabs for the same account and DM.
const SLACK_ORIGIN = 'https://app.slack.com';
const UPLOAD_MARKER = 'data-opencli-slack-upload';
const POLL_MS = 500;
const SETTLE_MS = 2_000; // Slack can hydrate a synced draft just after the DM renders.
const TYPE_MS = 3_000;
const COMPOSER_MS = 20_000;
const TEXT_READY_MS = 10_000;
const FILE_READY_MS = 45_000;
const RELOAD_MS = 25_000;
const CLEAR_PASSES = 2;
const MAX_FILES = 10;
const WAITING = {
  'wait:composer': 'Slack did not show the DM composer.',
  'wait:prompt': 'Slack did not retain the expected prompt.',
  'wait:files': 'Slack did not finish staging the expected attachments.',
  'wait:send-missing': 'Slack did not show a visible Send button.',
  'wait:send-disabled': 'The Slack Send button is disabled.',
  'wait:send-ambiguous': 'Slack showed multiple enabled Send buttons.',
};
// Chrome drops a key event that lacks its virtual key code, so a bare Backspace clears nothing in Slack.
const BACKSPACE = { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 };

function normalize(text) {
  return text.replace(/\s+/g, ' ').trim().replace(/["'‘’“”]/g, '"');
}

// Serialized into the page. Every action checks the page first, and a mutation happens in the same synchronous task.
function composerTask({ action, url, avatarPrefix, deadline, prompt, names, marker, markerAttribute, uploadCount, selectAll }, normalize) {
  function inspect() {
    if (Date.now() >= deadline) return 'expired';
    if (location.href !== url) return 'context';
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

    // The Thread sidebar can also have a texty_input; only the main DM footer is used.
    const containerSelector = '.workspace__primary_view_footer [data-qa="message_input_container"]';
    const editors = [...document.querySelectorAll(`${containerSelector} [data-qa="texty_input"][contenteditable="true"]`)].filter(visible);
    if (!editors.length) return 'wait:composer';
    if (editors.length !== 1) return 'context';
    const editor = editors[0];
    const container = editor.closest(containerSelector);
    const sends = [...container.querySelectorAll('button[data-qa="texty_send_button"]')].filter(visible);
    const enabledSends = sends.filter(button => !button.matches(':disabled') && button.getAttribute('aria-disabled') !== 'true');
    const gallery = [...container.querySelectorAll('[data-qa="multi-file-upload-gallery"] > *')];
    const files = gallery.map(file => file.firstElementChild?.getAttribute('aria-label') || null);
    const inputs = [...container.querySelectorAll('input[data-qa="file_upload"][type="file"]')];
    return { editor, gallery, sends, enabledSends, files, inputs, text: editor.innerText };
  }

  if (action === 'reload') {
    // The composer itself may be missing, but never reload another route or a known changed account.
    function canReload() {
      const state = inspect();
      return typeof state !== 'string' || state === 'wait:composer';
    }
    if (!canReload()) return null;
    const origin = performance.timeOrigin;
    // Acknowledge before unloading and check again in case the page changed meanwhile.
    setTimeout(() => { if (performance.timeOrigin === origin && canReload()) location.reload(); }, 0);
    return origin;
  }

  const state = inspect();
  if (typeof state === 'string') return state;
  const { editor, gallery, sends, enabledSends, files, inputs, text } = state;
  if (action === 'read') return { status: 'ok', text, files };
  if (action === 'focus') {
    if (!selectAll && normalize(text)) return 'draft';
    if (!selectAll && files.length) return 'draft:files';
    editor.focus();
    const selection = document.getSelection();
    if (!selection) return 'context';
    const range = document.createRange();
    range.selectNodeContents(editor);
    if (!selectAll) range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    return document.activeElement === editor ? 'focused' : 'context';
  }
  if (action === 'delete') {
    // Fallback when trusted keys do not clear the editor: delete the selection that 'focus' made.
    if (document.activeElement !== editor) return 'context';
    return document.execCommand('delete') ? 'deleted' : 'unconfirmed';
  }
  if (action === 'remove-file') {
    const buttons = gallery.flatMap(item => [...item.querySelectorAll('button')])
      .filter(button => button.classList.contains('p-multi_file_upload__file_status_btn') || /remove/i.test(button.getAttribute('aria-label') || ''));
    if (!buttons.length) return 'none';
    buttons[0].click();
    return 'removed';
  }
  if (action === 'mark') {
    if (normalize(text) !== normalize(prompt)) return 'draft';
    if (files.length) return 'draft:files';
    const [input] = inputs;
    if (inputs.length !== 1 || input.matches(':disabled') || (uploadCount > 1 && !input.multiple)) return 'upload';
    input.setAttribute(markerAttribute, marker);
    return 'marked';
  }

  // 'ready' and 'send' require this run's prompt (modulo normalization), attachments, and exactly one enabled Send.
  const draft = normalize(text);
  if (!draft && action === 'ready') return 'wait:prompt';
  if (draft !== normalize(prompt)) return 'draft';
  const remaining = [...names];
  for (const name of files) {
    if (name === null) continue; // Slack can render a preview before its filename.
    const index = remaining.indexOf(name);
    if (index === -1) return 'draft:files';
    remaining.splice(index, 1);
  }
  if (files.length > names.length) return 'draft:files';
  if (remaining.length || files.includes(null)) return 'wait:files';
  if (!sends.length) return 'wait:send-missing';
  if (!enabledSends.length) return 'wait:send-disabled';
  if (enabledSends.length !== 1) return 'wait:send-ambiguous';
  if (action === 'ready') return 'ready';
  if (Date.now() >= deadline) return 'expired';
  enabledSends[0].click();
  return 'clicked';
}

// Compare and excerpt by Unicode code point, not UTF-16 code unit.
function describePromptDifference(expected, observed) {
  const left = [...expected];
  const right = [...observed];
  let index = 0;
  while (index < left.length && left[index] === right[index]) index++;
  if (index === left.length && index === right.length) return '';

  const character = char => char === undefined ? 'end of text' :
    `${JSON.stringify(char)} U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
  const excerpt = chars => JSON.stringify(chars.slice(Math.max(0, index - 9), index + 11).join(''));
  return `at character ${index + 1}: expected ${character(left[index])}, Slack shows ${character(right[index])}. ` +
    `Nearby text: expected ${excerpt(left)}, Slack shows ${excerpt(right)}.`;
}

class DraftChangedError extends CommandExecutionError {
  constructor(message = 'The Slack composer no longer held exactly this run\'s prompt and attachments.') {
    super(message, 'No message was sent. If the draft belongs to another request, run requests for this DM one at a time.');
  }
}

function promptChanged(prompt, text) {
  const detail = describePromptDifference(normalize(prompt), normalize(text));
  return new DraftChangedError(detail ? `The Slack composer text differs ${detail}` : undefined);
}

async function failAction(status, page, context, prompt) {
  if (status !== 'draft') failStatus(status);
  let state;
  try {
    state = await task(page, 'read', context);
  } catch {
    // The earlier check already refused to proceed; this read is only for diagnostics.
  }
  throw state?.status === 'ok' ? promptChanged(prompt, state.text) : new DraftChangedError();
}

function failStatus(status) {
  const messages = {
    context: 'Could not verify the expected Slack DM composer. Open the correct Slack workspace in Chrome.',
    upload: 'Could not locate an empty Slack attachment input.',
    expired: 'Slack composer did not become ready before the deadline.',
  };
  if (status === 'draft:files') throw new DraftChangedError('The Slack composer contained unexpected attachments.');
  if (status === 'account') throw new AuthRequiredError('app.slack.com', 'The Slack account in Chrome does not match the verified DM context.');
  if (Object.hasOwn(WAITING, status)) throw new CommandExecutionError(WAITING[status], 'No message was sent.');
  throw new CommandExecutionError(messages[status] ?? 'Could not verify the Slack composer.', 'No message was sent.');
}

function checkDeadline(deadline, started, lastStatus) {
  if (!Number.isFinite(deadline) || Date.now() >= deadline) {
    if (started == null) failStatus('expired');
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

function task(page, action, context, props = {}) {
  const js = `(${composerTask})(${JSON.stringify({ ...context, ...props, action })}, ${normalize})`;
  return action === 'read' || action === 'ready' ? page.evaluate(js) : page.evaluateOnce(js);
}

async function run(page, action, context, props) {
  try {
    return await task(page, action, context, props);
  } catch (error) {
    preserveLeaseError(error);
    throw new CommandExecutionError('Could not inspect the Slack composer. Check the Chrome connection.', 'No message was sent.');
  }
}

async function pause(deadline, ms = POLL_MS) {
  const remaining = deadline - Date.now();
  if (remaining > 0) await delay(Math.min(ms, remaining));
}

// Read the composer once Slack shows it.
async function observe(page, context) {
  const started = Date.now();
  let status;
  while (true) {
    checkDeadline(context.deadline, started, status);
    const result = await run(page, 'read', context);
    if (result?.status === 'ok') return result;
    status = result;
    if (!Object.hasOwn(WAITING, status)) failStatus(status);
    await pause(context.deadline);
  }
}

async function waitReady(page, context, props) {
  const started = Date.now();
  let status;
  while (true) {
    checkDeadline(context.deadline, started, status);
    status = await run(page, 'ready', context, props);
    if (status === 'ready') return;
    if (!Object.hasOwn(WAITING, status)) await failAction(status, page, context, props.prompt);
    await pause(context.deadline);
  }
}

async function pressBackspace(page) {
  try {
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...BACKSPACE });
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...BACKSPACE });
  } catch (error) {
    preserveLeaseError(error);
    throw new CommandExecutionError('Could not send keyboard input to Slack.', 'No message was sent.');
  }
}

async function typeText(page, text) {
  try {
    if (typeof page.nativeType === 'function') await page.nativeType(text);
    else await page.insertText(text);
  } catch (error) {
    preserveLeaseError(error);
    throw new CommandExecutionError('Could not type the prompt into Slack.', 'No message was sent.');
  }
}

const isClean = state => normalize(state.text) === '' && state.files.length === 0;

async function removeFiles(page, context, state) {
  let remaining = state.files.length;
  for (let removed = 0; remaining && removed < MAX_FILES; removed += 1) {
    if (await run(page, 'remove-file', context) !== 'removed') {
      throw new CommandExecutionError('Could not find Slack\'s Remove file control for an earlier attachment.', 'No message was sent.');
    }
    await pause(context.deadline, 800);
    remaining = (await observe(page, context)).files.length;
  }
}

async function clearComposer(page, context) {
  for (let pass = 0; pass <= CLEAR_PASSES; pass += 1) {
    let state = await observe(page, context);
    if (isClean(state)) {
      await pause(context.deadline, SETTLE_MS);
      state = await observe(page, context);
      if (isClean(state)) return;
    }
    if (pass === CLEAR_PASSES) break;
    await removeFiles(page, context, state);
    if (normalize(state.text)) {
      const focused = await run(page, 'focus', context, { selectAll: true });
      if (focused !== 'focused') failStatus(focused);
      if (pass === 0) await pressBackspace(page);
      else await run(page, 'delete', context);
      await pause(context.deadline, 600);
    }
  }
  throw new CommandExecutionError('Slack kept an earlier draft in the composer after clearing it.', 'No message was sent.');
}

async function fillPrompt(page, context, prompt) {
  const focused = await run(page, 'focus', context, { selectAll: false });
  if (focused !== 'focused') await failAction(focused, page, context, '');
  await typeText(page, prompt);
  const until = Math.min(context.deadline, Date.now() + TYPE_MS);
  do {
    await pause(until, 200);
    const state = await observe(page, context);
    const text = normalize(state.text);
    if (text && text !== normalize(prompt)) throw promptChanged(prompt, state.text);
    if (state.files.length) failStatus('draft:files');
    if (text) return;
  } while (Date.now() < until);
  throw new CommandExecutionError('Slack did not keep the typed prompt.', 'No message was sent.');
}

async function attach(page, context, prompt, uploads) {
  // CDP is a separate RPC; scope it to the input checked in this tab's DM.
  const marker = randomUUID();
  const status = await run(page, 'mark', context, { prompt, marker, markerAttribute: UPLOAD_MARKER, uploadCount: uploads.length });
  if (status !== 'marked') await failAction(status, page, context, prompt);
  checkDeadline(context.deadline);
  try {
    await page.setFileInput(uploads.map(file => file.path), `input[${UPLOAD_MARKER}="${marker}"]`);
  } catch (error) {
    preserveLeaseError(error);
    throw new CommandExecutionError('Could not confirm attachment upload to Slack.', 'No message was sent.');
  }
}

async function prepare(page, context, { prompt, uploads, deadline }) {
  await observe(page, { ...context, deadline: Math.min(deadline, Date.now() + COMPOSER_MS) });
  await clearComposer(page, context);
  await fillPrompt(page, context, prompt);
  if (uploads.length) await attach(page, context, prompt, uploads);
  const readyMs = uploads.length ? FILE_READY_MS : TEXT_READY_MS;
  const ready = { prompt, names: uploads.map(file => file.name) };
  await waitReady(page, { ...context, deadline: Math.min(deadline, Date.now() + readyMs) }, ready);
  return ready;
}

// A full document reload: goto() on the current URL is skipped by the host, and nothing has been clicked yet.
async function reload(page, context) {
  const started = Date.now();
  const until = Math.min(context.deadline, started + RELOAD_MS);
  if (started >= until) return false;
  try {
    const before = await task(page, 'reload', { ...context, deadline: until });
    if (!Number.isFinite(before)) return false;
    while (Date.now() < until) {
      await pause(until);
      try {
        const { href, origin } = await page.evaluate('({ href: location.href, origin: performance.timeOrigin })');
        if (href !== context.url) return false;
        if (origin !== before) return true;
      } catch (error) {
        preserveLeaseError(error); // Otherwise the document is still navigating.
      }
    }
  } catch (error) {
    preserveLeaseError(error);
    throw new CommandExecutionError('Could not reload the Slack DM. Check the Chrome connection.', 'No message was sent.');
  }
  throw new TimeoutError('Reloading the Slack DM', Math.ceil((Date.now() - started) / 1000), 'No message was sent.');
}

function composerContext(url, identity, deadline) {
  let target;
  try {
    target = new URL(url);
  } catch {
    failStatus('context');
  }
  const { teamId, userId } = identity ?? {};
  if (!teamId || !userId || target.origin !== SLACK_ORIGIN || target.username || target.password ||
      !target.pathname.startsWith(`/client/${teamId}/`)) failStatus('context');
  return { url: target.href, avatarPrefix: `/${teamId}-${userId}-`, deadline };
}

export async function sendPrompt(page, { url, identity, prompt, uploads = [], deadline }) {
  if (!normalize(prompt)) throw new CommandExecutionError('Provide a nonempty Slack prompt.');
  const context = composerContext(url, identity, deadline);

  let ready;
  for (let attempt = 0; !ready; attempt += 1) {
    try {
      ready = await prepare(page, context, { prompt, uploads, deadline });
    } catch (error) {
      // Nothing is clicked while preparing. Like jimeng-agent, reload once and prepare again before giving up.
      if (attempt > 0 || error instanceof DraftChangedError || !(error instanceof CommandExecutionError || error instanceof TimeoutError)) throw error;
      if (!(await reload(page, context))) throw error;
    }
  }

  let status;
  try {
    // Recheck and click atomically. Never issue a second Send RPC.
    status = await task(page, 'send', context, ready);
  } catch (error) {
    preserveLeaseError(error);
    return 'unknown'; // The click may have happened.
  }
  if (status === 'clicked') return 'clicked';
  // A structured status proves the page task returned before it clicked.
  if (Object.hasOwn(WAITING, status) || ['context', 'account', 'draft', 'draft:files', 'expired'].includes(status)) {
    await failAction(status, page, context, prompt);
  }
  return 'unknown';
}
