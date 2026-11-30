import { randomUUID } from 'node:crypto';
import { ArgumentError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import { assertActiveTab, closeFreshTab, openFreshTab } from './browser-tab.js';
import { sendPrompt } from './composer.js';
import { prepareDestination, prepareUploads, saveImage } from './files.js';
import { confirmBrowserSend, conversationUrl, downloadReplyFile, openBotDm, openLinkedDm, waitForReply } from './slack.js';

export const imageColumns = ['botName', 'botUserId', 'messageLink', 'replyTs', 'files'];

function requireBrowser(page) {
  if (typeof page.evaluate !== 'function' || typeof page.evaluateOnce !== 'function' || typeof page.hover !== 'function') {
    throw new CommandExecutionError('Use an OpenCLI Browser Bridge that supports script evaluation, one-shot actions, and hover.');
  }
}

function withHint(error, hint) {
  if (error instanceof CliError) {
    error.hint = [error.hint, hint].filter(Boolean).join(' ');
    return error;
  }
  return new CommandExecutionError('Could not complete the Slack image request.', hint);
}

async function collectResult(page, target, { messageTs, link }, destination, deadline) {
  const files = [];
  try {
    const { replyTs, botUserId, ids } = await waitForReply(page, target, messageTs, deadline);
    for (const id of ids) {
      const { name, bytes } = await downloadReplyFile(page, target, messageTs, replyTs, id, deadline);
      files.push(await saveImage({ name, bytes }, destination));
    }
    return [{ botName: target.botName, botUserId, messageLink: link, replyTs, files }];
  } catch (error) {
    const partial = files.length ? ` Already saved: ${files.map(file => JSON.stringify(file.path)).join(', ')}.` : '';
    throw withHint(error, `Do not resend.${partial} To recover, run: opencli slack-image wait '${link}' --op ./recovered`);
  }
}

export async function generateImages(page, options) {
  requireBrowser(page);
  if (['getActivePage', 'tabs', 'newTab', 'selectTab', 'closeTab'].some(method => typeof page[method] !== 'function')) {
    throw new CommandExecutionError('Use an OpenCLI Browser Bridge that supports opening a fresh automation tab.');
  }
  const deadline = Date.now() + options.timeout * 1000;
  const requestId = randomUUID();
  const prompt = `请求编号 ${requestId} 仅用于关联消息，不要画进图片。\n\n${options.prompt}`;
  if (Buffer.byteLength(prompt, 'utf8') > 40_000) throw new ArgumentError('Prompt plus request metadata exceeds 40,000 UTF-8 bytes.');
  const uploads = await prepareUploads(options.paths);
  const destination = await prepareDestination(options.op);
  let tab;
  try {
    tab = await openFreshTab(page);
  } catch (error) {
    if (error instanceof CliError) throw withHint(error, 'No message was sent.');
    const hint = error?.code === 'bound_tab_mutation_blocked'
      ? 'Use an OpenCLI-owned automation session, not a manually bound tab. No message was sent.'
      : 'Check Browser Bridge and the Chrome profile. No message was sent.';
    throw new CommandExecutionError('Could not open a fresh Slack tab.', hint);
  }
  let keepTab = false;
  try {
    const target = await openBotDm(page, options.bot, deadline);
    assertActiveTab(page, tab.id);
    const url = conversationUrl(target);
    const recover = `Look for request ${requestId} in ${url}. If sent, copy the original prompt link and use slack-image wait. Do not resend blindly.`;
    keepTab = true; // Keep the send tab untouched if we cannot prove what happened.
    let reference;
    try {
      await sendPrompt(page, { url, identity: target, prompt, uploads, deadline: Math.min(deadline, Date.now() + 65_000) });
      // A missing click acknowledgement can still mean it posted. Only inspect the UI; never click again.
      reference = await confirmBrowserSend(page, target, requestId, deadline);
    } catch (error) {
      throw withHint(error, recover);
    }
    keepTab = false; // The link is now known, including for read-only recovery if collecting fails.
    return await collectResult(page, target, reference, destination, deadline);
  } finally {
    if (!keepTab) await closeFreshTab(page, tab);
  }
}

export async function recoverImages(page, reference, options) {
  requireBrowser(page);
  const deadline = Date.now() + options.timeout * 1000;
  const destination = await prepareDestination(options.op);
  const target = await openLinkedDm(page, reference, deadline);
  return collectResult(page, target, reference, destination, deadline);
}
