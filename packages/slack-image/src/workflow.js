import { randomUUID } from 'node:crypto';
import { ArgumentError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import { sendPrompt } from './composer.js';
import { prepareDestination, prepareUploads, saveImage } from './files.js';
import { confirmBrowserSend, conversationUrl, downloadReplyFile, openBotDm, openLinkedDm, waitForReply } from './slack.js';

export const imageColumns = ['botName', 'botUserId', 'messageLink', 'replyTs', 'files'];

function requireBrowser(page) {
  if (typeof page.evaluate !== 'function' || typeof page.evaluateOnce !== 'function' || typeof page.cdp !== 'function') {
    throw new CommandExecutionError('Use an OpenCLI Browser Bridge that supports script evaluation, one-shot actions, and tab-scoped CDP input.');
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
  const deadline = Date.now() + options.timeout * 1000;
  const assetId = randomUUID();
  const heading = `资产编号（编号仅用于标识和检索资产，与生成内容无关） ${assetId}`;
  const prompt = `${heading}\n\n---\n\n${options.prompt}`;
  if (Buffer.byteLength(prompt, 'utf8') > 40_000) throw new ArgumentError('Prompt plus request metadata exceeds 40,000 UTF-8 bytes.');
  const uploads = await prepareUploads(options.paths);
  const destination = await prepareDestination(options.op);
  // Like chatgpt-agent ask, use the tab leased by OpenCLI and let the host release it.
  const target = await openBotDm(page, options.bot, deadline);
  const url = conversationUrl(target);
  let reference;
  try {
    await sendPrompt(page, { url, identity: target, prompt, uploads, deadline: Math.min(deadline, Date.now() + 65_000) });
    // A missing click acknowledgement can still mean it posted. Check the assigned tab; never click again.
    reference = await confirmBrowserSend(page, target, heading, deadline);
  } catch (error) {
    throw withHint(error, `Look for asset ${assetId} in ${url}. If sent, copy the original prompt link and use slack-image wait. Do not resend blindly.`);
  }
  return collectResult(page, target, reference, destination, deadline);
}

export async function recoverImages(page, reference, options) {
  requireBrowser(page);
  const deadline = Date.now() + options.timeout * 1000;
  const destination = await prepareDestination(options.op);
  const target = await openLinkedDm(page, reference, deadline);
  return collectResult(page, target, reference, destination, deadline);
}
