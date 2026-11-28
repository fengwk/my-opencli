import { readBrowserImage } from './browser-file.js';
import { setTimeout as delay } from 'node:timers/promises';
import { ArgumentError, AuthRequiredError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';

const APP = 'https://app.slack.com';
const DM_PATH = /^\/client\/(T[A-Z0-9]+)\/(D[A-Z0-9]+)\/?$/;
const TS = /^\d{1,16}\.\d{6}$/;
const ROUTE_MS = 20_000;
const REPLY_MS = 300_000;
const POLL_MS = 8000;

function slackUrl(input) {
  try {
    const url = new URL(input);
    if (url.protocol === 'https:' && /^[a-z0-9-]+\.slack\.com$/.test(url.hostname) && !url.port && !url.username && !url.password) return url;
  } catch { /* Not a Slack URL. */ }
  return null;
}

function sameThreadQuery(url, messageTs, channelId) {
  return url.searchParams.getAll('thread_ts').every(value => value === messageTs) &&
    url.searchParams.getAll('cid').every(value => value === channelId);
}

export function parseMessageLink(input) {
  const url = slackUrl(input);
  const archive = url?.pathname.match(/^\/(?:archives|messages)\/(D[A-Z0-9]+)\/p(\d{1,16})(\d{6})\/?$/);
  if (archive) {
    const [, channelId, seconds, fraction] = archive;
    const messageTs = `${seconds}.${fraction}`;
    if (sameThreadQuery(url, messageTs, channelId)) {
      return { channelId, messageTs, url: `${url.origin}/messages/${channelId}/p${seconds}${fraction}`,
        link: `${url.origin}/archives/${channelId}/p${seconds}${fraction}` };
    }
  }
  const dm = url?.origin === APP && url.pathname.match(DM_PATH);
  const messageTs = url?.searchParams.get('thread_ts');
  if (dm && TS.test(messageTs ?? '') && sameThreadQuery(url, messageTs, dm[2])) {
    const [, teamId, channelId] = dm;
    const route = threadRoute({ teamId, channelId }, messageTs);
    return { teamId, channelId, messageTs, url: route, link: route };
  }
  throw new ArgumentError('Use the link to your original prompt in a Slack bot DM, not a reply link.');
}

function dmUrl(teamId, channelId) {
  return `${APP}/client/${teamId}/${channelId}`;
}

function threadRoute(target, ts) {
  return `${dmUrl(target.teamId, target.channelId)}?thread_ts=${ts}&cid=${target.channelId}`;
}

// Runs only in the selected browser tab. Reads visible Slack UI, never credentials or app internals.
function slackUi({ action, expected, selector, requestId, messageTs, replyTs, fileId }) {
  const qa = (root, name) => root.querySelector(`[data-qa="${name}"]`);
  const all = (root, query) => [...root.querySelectorAll(query)];
  const nameKey = text => (text ?? '').trim().replace(/^@/, '').toLowerCase();
  const visible = node => node?.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const route = location.origin === 'https://app.slack.com' && location.pathname.match(/^\/client\/(T[A-Z0-9]+)(?:\/([A-Z][A-Z0-9]+))?\/?$/);
  if (!route) return { state: 'loading' };
  const [, teamId, channelId] = route;
  const avatars = all(document, '[data-qa="user-button"] img').filter(visible);
  let userId;
  if (avatars.length === 1) {
    try {
      const avatar = new URL(avatars[0].getAttribute('src'));
      const identity = avatar.pathname.match(/^\/(T[A-Z0-9]+)-([UW][A-Z0-9]+)-/);
      if (avatar.origin === 'https://ca.slack-edge.com' && identity?.[1] === teamId) userId = identity[2];
    } catch { /* The user's avatar has not loaded yet. */ }
  }
  if (!userId) return { state: 'loading' };
  const headers = all(document, '[data-qa="view_header"] [data-qa="channel_name"]').filter(visible);
  const botName = headers.length === 1 ? headers[0].textContent.trim() : '';
  const appTab = !!qa(document, 'app_about');
  const target = { teamId, channelId, userId, botName };
  if (action === 'context') {
    const matches = selector ? all(document, '[data-qa="channel-sidebar-channel"][data-qa-channel-sidebar-channel-type="im"]')
      .filter(row => visible(row) && all(row, '[data-qa^="channel_sidebar_name_"]').some(n => nameKey(n.textContent) === nameKey(selector)))
      .map(row => row.getAttribute('data-qa-channel-sidebar-channel-id')).filter(id => /^D[A-Z0-9]+$/.test(id)) : [];
    return { state: 'context', ...target, appTab, matches: [...new Set(matches)] };
  }
  if (channelId !== expected.channelId || teamId !== expected.teamId || userId !== expected.userId || !appTab || nameKey(botName) !== nameKey(expected.botName)) {
    return { state: 'mismatch' };
  }
  const pane = qa(document, 'message_pane');
  const rowId = ts => `message-list_${ts}`;
  const tsPattern = /^\d{1,16}\.\d{6}$/;
  const sender = row => qa(row, 'message_sender_name');
  const authorId = el => el?.getAttribute('data-message-sender');
  if (action === 'confirm') {
    if (!pane) return { state: 'pending' };
    const roots = all(pane, '[data-qa="virtual-list-item"][id^="message-list_"]').filter(row => {
      const text = qa(row, 'message-text')?.textContent.trim();
      return authorId(sender(row)) === userId && tsPattern.test(row.id.slice('message-list_'.length)) && text?.startsWith(`请求编号 ${requestId} `);
    });
    if (roots.length > 1) return { state: 'ambiguous' };
    if (!roots.length) return { state: 'pending' };
    const root = roots[0];
    return { state: 'confirmed', ts: root.id.slice('message-list_'.length), permalink: root.querySelector('a.c-timestamp')?.href ?? null };
  }

  const prefix = `${channelId}-${messageTs}-thread-list-Thread_`;
  const panel = qa(document, 'threads_flexpane');
  const root = document.getElementById(`${prefix}${messageTs}`);
  if (!root || !panel?.contains(root)) {
    const primaryRoot = document.getElementById(rowId(messageTs));
    if (action === 'thread' && primaryRoot && pane?.contains(primaryRoot) && authorId(sender(primaryRoot)) === userId) {
      const open = qa(primaryRoot, 'reply_bar');
      if (visible(open)) return { state: 'openable' };
    }
    if (action === 'open') {
      const button = primaryRoot && pane?.contains(primaryRoot) && authorId(sender(primaryRoot)) === userId && qa(primaryRoot, 'reply_bar');
      if (visible(button)) { button.click(); return { state: 'opened' }; }
    }
    return { state: 'pending' };
  }
  if (authorId(sender(root)) !== userId) return { state: 'wrong-author' };
  let author;
  // Compact replies omit the author only in adjacent rows of the same sender group.
  for (const row of all(panel, '[data-qa="virtual-list-item"][id]')) {
    if (!row.id.startsWith(prefix)) continue;
    const ts = row.id.slice(prefix.length);
    if (row === root || !tsPattern.test(ts)) { author = undefined; continue; }
    const who = sender(row);
    if (who) {
      const id = authorId(who);
      author = /^[UW][A-Z0-9]+$/.test(id ?? '') && nameKey(who.textContent) === nameKey(botName) && qa(row, 'message_sender_app_badge') ? id : undefined;
    } else if (!qa(row, 'thread_compact_gutter')?.classList.contains('p-thread_compact_gutter_generic--adjacent')) author = undefined;
    if (!author) continue;
    const ids = [...new Set(all(row, 'a[data-qa="message_file_image_thumbnail"][data-file-id]')
      .map(a => a.getAttribute('data-file-id')).filter(id => /^F[A-Z0-9]+$/.test(id)))];
    if (!ids.length) continue;
    if (action === 'thread') return { state: 'images', replyTs: ts, botUserId: author, ids };
    if (action !== 'download' || ts !== replyTs || !ids.includes(fileId)) return { state: 'pending' };
    const links = all(row, 'a[data-qa="download_action"][href]').filter(a => {
      const href = new URL(a.href);
      return href.origin === 'https://files.slack.com' && !href.username && !href.password &&
        href.pathname.startsWith(`/files-pri/${teamId}-${fileId}/download/`);
    });
    if (links.length !== 1) return { state: 'no-download' };
    return { state: 'download-ready', url: links[0].href };
  }
  return { state: 'pending' };
}

async function inspect(page, args) {
  const js = `(${slackUi})(${JSON.stringify(args)})`;
  return args.action === 'open' ? page.evaluateOnce(js) : page.evaluate(js);
}

function verify(state) {
  if (state?.state === 'mismatch') throw new CommandExecutionError('Slack changed the workspace, account, or Bot DM during the command.');
  if (state?.state === 'wrong-author') throw new ArgumentError('Use a prompt sent by the Slack user logged into this Chrome profile.');
}

async function until(deadline, interval, probe) {
  while (Date.now() < deadline) {
    const result = await probe();
    if (result != null && Date.now() < deadline) return result;
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(interval, remaining));
  }
  return null;
}

async function activateOwnTab(page) {
  // A warm Hub tab may be hidden. Only activate the exact target already assigned to this Page.
  const id = page.getActivePage?.();
  if (id && await page.evaluate('document.visibilityState') === 'hidden') await page.selectTab(id);
}

async function goto(page, url) {
  await page.goto(url);
  await activateOwnTab(page);
}

async function uiContext(page, deadline, predicate, selector) {
  const result = await until(deadline, 350, async () => {
    const state = await inspect(page, { action: 'context', selector });
    return state?.state === 'context' && predicate(state) ? state : null;
  });
  if (!result) {
    const state = await inspect(page, { action: 'context' });
    if (state?.state !== 'context') throw new AuthRequiredError('app.slack.com', 'Open Slack and sign in inside the Chrome profile used by Hub.');
    throw new CommandExecutionError('Could not verify the Bot DM in Slack. Open the DM in this profile and use its exact name or Slack app URL.');
  }
  return result;
}

export async function openBotDm(page, selector, deadline) {
  const route = slackUrl(selector);
  const dm = route?.origin === APP && route.pathname.match(DM_PATH);
  if (route && !dm) throw new ArgumentError('--bot must be a Slack app DM URL or a Bot name visible in the sidebar.');
  const stop = Math.min(deadline, Date.now() + ROUTE_MS);
  if (dm) {
    const [, teamId, channelId] = dm;
    await goto(page, dmUrl(teamId, channelId));
    return uiContext(page, stop, s => s.teamId === teamId && s.channelId === channelId && s.appTab && s.botName);
  }
  await goto(page, `${APP}/client`);
  const exact = selector.trim().replace(/^@/, '').toLowerCase();
  const source = await uiContext(page, stop,
    s => (s.appTab && s.botName.toLowerCase() === exact && /^D[A-Z0-9]+$/.test(s.channelId)) || s.matches.length, selector);
  if (source.matches.length > 1) throw new ArgumentError('Multiple Slack DMs matched --bot. Pass the exact Slack app DM URL.');
  const channelId = source.matches[0] ?? source.channelId;
  if (source.channelId !== channelId) await goto(page, dmUrl(source.teamId, channelId));
  return uiContext(page, stop, s => s.teamId === source.teamId && s.channelId === channelId && s.appTab && s.botName.toLowerCase() === exact);
}

export function conversationUrl(target) {
  return dmUrl(target.teamId, target.channelId);
}

export async function confirmBrowserSend(page, target, requestId, deadline) {
  const result = await until(Math.min(deadline, Date.now() + 24_000), 500, async () => {
    const state = await inspect(page, { action: 'confirm', expected: target, requestId });
    verify(state);
    if (state?.state === 'ambiguous') throw new CommandExecutionError('More than one Slack message matches this request. Do not resend.');
    return state?.state === 'confirmed' ? state : null;
  });
  if (!result) throw new CommandExecutionError('Could not confirm the sent message. Check the Bot DM before retrying.');
  if (result.permalink) {
    try {
      const link = parseMessageLink(result.permalink);
      if (link.channelId === target.channelId && link.messageTs === result.ts) return { messageTs: result.ts, link: result.permalink };
    } catch { /* Use the known app route if the rendered permalink is absent or not a root. */ }
  }
  return { messageTs: result.ts, link: threadRoute(target, result.ts) };
}

export async function openLinkedDm(page, reference, deadline) {
  const stop = Math.min(deadline, Date.now() + ROUTE_MS);
  await goto(page, reference.url);
  const target = await uiContext(page, stop, s => s.channelId === reference.channelId && (!reference.teamId || s.teamId === reference.teamId) && s.appTab && s.botName);
  // Slack's workspace redirect can lose the scroll anchor. The app route restores it.
  if (!reference.teamId) await goto(page, threadRoute(target, reference.messageTs));
  return target;
}

export async function waitForReply(page, target, messageTs, deadline) {
  const started = Date.now();
  const stop = Math.min(deadline, started + REPLY_MS);
  const result = await until(stop, POLL_MS, async () => {
    const args = { expected: target, messageTs };
    let state = await inspect(page, { ...args, action: 'thread' });
    verify(state);
    if (state?.state === 'openable') {
      await activateOwnTab(page);
      await inspect(page, { ...args, action: 'open' });
      await delay(350);
      state = await inspect(page, { ...args, action: 'thread' });
      verify(state);
    }
    return state?.state === 'images' ? state : null;
  });
  if (!result) throw new TimeoutError('Waiting for the first Slack image reply', Math.ceil((Date.now() - started) / 1000),
    'The Bot may still be working, or Slack has not displayed the original Thread.');
  return result;
}

export async function downloadReplyFile(page, target, messageTs, replyTs, fileId, deadline) {
  const rowId = `${target.channelId}-${messageTs}-thread-list-Thread_${replyTs}`;
  await activateOwnTab(page);
  await page.hover(`[id="${rowId}"] [data-qa="message_file_image_thumbnail"][data-file-id="${fileId}"]`);
  const args = { action: 'download', expected: target, messageTs, replyTs, fileId };
  const ready = await until(Math.min(deadline, Date.now() + 3000), 150, async () => {
    const state = await inspect(page, args);
    verify(state);
    return state?.state === 'download-ready' ? state : null;
  });
  if (!ready) throw new CommandExecutionError('Could not verify the original Slack image download link.');
  return readBrowserImage(page, ready.url, fileId, deadline);
}
