import { readBrowserImage } from './browser-file.js';
import { activateOwnTab } from './browser-tab.js';
import { setTimeout as delay } from 'node:timers/promises';
import { ArgumentError, AuthRequiredError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';

const APP = 'https://app.slack.com';
const DM_PATH = /^\/client\/(T[A-Z0-9]+)\/(D[A-Z0-9]+)\/?$/;
const TS = /^\d{1,16}\.\d{6}$/;
const ROUTE_MS = 20_000;
const CONFIRM_PHASE_MS = 30_000;
const CONFIRM_POLL_MS = 500;
const REPLY_MS = 300_000;
const REPLY_RECHECK_MS = 30_000;
const POLL_MS = 8000;
const UI_SETTLE_MS = 3000;
const UI_POLL_MS = 350;
const THREAD_TOOLBAR_MS = 1500;
const INLINE_THREAD_SETTLE_MS = 8000;
const DM_REOPEN_MS = 45_000;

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
function slackUi({ action, expected, selector, heading, messageTs, replyTs, fileId, url, stop, openedDocument, oldDocument }) {
  const qa = (root, name) => root.querySelector(`[data-qa="${name}"]`);
  const all = (root, query) => [...root.querySelectorAll(query)];
  const nameKey = text => (text ?? '').trim().replace(/^@/, '').toLowerCase();
  const visible = node => node?.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const route = location.origin === 'https://app.slack.com' && location.pathname.match(/^\/client\/(T[A-Z0-9]+)(?:\/([A-Z][A-Z0-9]+))?\/?$/);
  if (!route) return { state: 'loading' };
  const [, teamId, channelId] = route;
  // A browser Location has no searchParams; parse the href.
  const query = new URL(location.href).searchParams;
  if (url && (teamId !== expected.teamId || (channelId && channelId !== expected.channelId) ||
    query.getAll('thread_ts').some(ts => ts !== messageTs) ||
    query.getAll('cid').some(id => id !== expected.channelId))) return { state: 'mismatch' };
  if (url && !channelId) return { state: 'loading' };
  const currentUser = () => {
    const avatars = all(document, '[data-qa="user-button"] img').filter(visible);
    if (avatars.length !== 1) return undefined;
    try {
      const avatar = new URL(avatars[0].getAttribute('src'));
      const identity = avatar.pathname.match(/^\/(T[A-Z0-9]+)-([UW][A-Z0-9]+)-/);
      if (avatar.origin === 'https://ca.slack-edge.com' && identity?.[1] === teamId) return identity[2];
    } catch { /* The user's avatar has not loaded yet. */ }
    return undefined;
  };
  const userId = currentUser();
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
  if (channelId !== expected.channelId || teamId !== expected.teamId || userId !== expected.userId ||
    (botName && nameKey(botName) !== nameKey(expected.botName))) return { state: 'mismatch' };
  if (!appTab || !botName) return { state: 'loading' };
  const atRoute = location.href === url;
  if (action === 'refresh-confirm' && !atRoute) return { state: 'route' };
  if (oldDocument !== undefined && performance.timeOrigin === oldDocument) return { state: 'loading' };
  const reload = (stillSafe = () => true) => {
    const documentOrigin = performance.timeOrigin;
    // Acknowledge before unloading, and recheck the exact document and route before acting.
    setTimeout(() => {
      if (performance.timeOrigin === documentOrigin && location.href === url && Date.now() < stop && stillSafe()) location.reload();
    }, 0);
    return { state: 'reloading', documentOrigin };
  };
  const pane = qa(document, 'message_pane');
  const rowId = ts => `message-list_${ts}`;
  const tsPattern = /^\d{1,16}\.\d{6}$/;
  const sender = row => qa(row, 'message_sender_name');
  const authorId = el => el?.getAttribute('data-message-sender');
  if (action === 'confirm' || action === 'refresh-confirm') {
    const roots = pane ? all(pane, '[data-qa="virtual-list-item"][id^="message-list_"]').filter(row => {
      const body = qa(row, 'message-text');
      const text = (body?.innerText ?? body?.textContent ?? '').trim();
      return authorId(sender(row)) === userId && tsPattern.test(row.id.slice('message-list_'.length)) &&
        text.startsWith(heading) && /^(?:\s|---|$)/.test(text.slice(heading.length));
    }) : [];
    if (roots.length > 1) return { state: 'ambiguous' };
    if (!roots.length) {
      if (action === 'refresh-confirm' && Date.now() < stop) return reload(() => currentUser() === userId);
      return { state: pane ? 'pending' : 'loading' };
    }
    const root = roots[0];
    return { state: 'confirmed', ts: root.id.slice('message-list_'.length), permalink: root.querySelector('a.c-timestamp')?.href ?? null };
  }

  const prefix = `${channelId}-${messageTs}-thread-list-Thread_`;
  const panel = qa(document, 'threads_flexpane');
  const rows = panel ? all(panel, '[data-qa="virtual-list-item"][id]') : [];
  const root = document.getElementById(`${prefix}${messageTs}`);
  const primaryRoot = document.getElementById(rowId(messageTs));
  const primaryAuthor = primaryRoot && pane?.contains(primaryRoot) && authorId(sender(primaryRoot));
  if (primaryAuthor && primaryAuthor !== userId) return { state: 'wrong-author' };
  const ownRoot = primaryAuthor === userId;
  // Only a rendering hint. Never select a file or a different Thread by this count.
  const counter = ownRoot && qa(primaryRoot, 'reply_bar_count');
  const reported = counter && visible(counter) ? Number(counter.textContent.match(/\d+/)?.[0] ?? 0) : 0;
  if (!root || !panel?.contains(root)) {
    const button = ownRoot && ['reply_bar_count', 'start_thread'].map(name => primaryRoot.querySelector(`button[data-qa="${name}"]`))
      .find(control => visible(control) && !control.disabled && control.getAttribute('aria-disabled') !== 'true');
    if (action === 'open' && button && Date.now() < stop) {
      button.click();
      return { state: 'opened', documentOrigin: performance.timeOrigin };
    }
    if (action === 'locate-thread' && ownRoot && Date.now() < stop) {
      const body = qa(primaryRoot, 'message-text') ?? primaryRoot;
      if (visible(body)) {
        body.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
        const rect = body.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(x, y);
        if (hit && primaryRoot.contains(hit)) return { state: 'thread-point', x, y };
      }
    }
    const stale = rows.some(row => /^D[A-Z0-9]+-\d{1,16}\.\d{6}-thread-list-Thread_\d{1,16}\.\d{6}$/.test(row.id) && !row.id.startsWith(prefix));
    const reloadable = atRoute && (stale || reported > 0 || (openedDocument !== undefined && openedDocument === performance.timeOrigin));
    if (action === 'reload' && reloadable && Date.now() < stop) return reload();
    return { state: !atRoute ? 'route' : stale ? 'stale' : 'missing', openable: !!button, hoverable: ownRoot, reloadable, reported, displayed: 0 };
  }
  const rootAuthor = authorId(sender(root));
  if (!rootAuthor) return { state: 'loading' };
  if (rootAuthor !== userId) return { state: 'wrong-author' };
  if (action === 'open' || action === 'reload' || action === 'locate-thread') return { state: 'matched' };
  let author;
  let displayed = 0;
  // Compact replies omit the author only in adjacent rows of the same sender group.
  for (const row of rows) {
    if (!row.id.startsWith(prefix)) continue;
    const ts = row.id.slice(prefix.length);
    if (ts === messageTs || !tsPattern.test(ts)) { author = undefined; continue; }
    displayed++;
    const who = sender(row);
    if (who) {
      const id = authorId(who);
      author = /^[UW][A-Z0-9]+$/.test(id ?? '') && nameKey(who.textContent) === nameKey(botName) && qa(row, 'message_sender_app_badge') ? id : undefined;
    } else if (!qa(row, 'thread_compact_gutter')?.classList.contains('p-thread_compact_gutter_generic--adjacent')) author = undefined;
    if (!author) continue;
    const thumbnails = all(row, 'a[data-qa="message_file_image_thumbnail"][data-file-id]');
    const ids = [...new Set(thumbnails.map(a => a.getAttribute('data-file-id')).filter(id => /^F[A-Z0-9]+$/.test(id)))];
    if (!ids.length) continue;
    if (action === 'thread' || action === 'refresh-thread') return { state: 'images', replyTs: ts, botUserId: author, ids };
    if (ts !== replyTs || !ids.includes(fileId)) return { state: 'pending' };
    if (action === 'locate-file') {
      const thumbnail = thumbnails.find(a => a.getAttribute('data-file-id') === fileId && visible(a));
      if (!thumbnail) return { state: 'pending' };
      thumbnail.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
      const rect = thumbnail.getBoundingClientRect();
      return { state: 'file-point', x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    if (action !== 'download') return { state: 'pending' };
    const links = all(row, 'a[data-qa="download_action"][href]').filter(a => {
      const href = new URL(a.href);
      return href.origin === 'https://files.slack.com' && !href.username && !href.password &&
        href.pathname.startsWith(`/files-pri/${teamId}-${fileId}/download/`);
    });
    if (links.length !== 1) return { state: 'no-download' };
    return { state: 'download-ready', url: links[0].href };
  }
  if (action === 'refresh-thread' && Date.now() < stop) return atRoute ? reload() : { state: 'route' };
  return { state: 'matched', reported, displayed };
}

async function inspect(page, args) {
  const js = `(${slackUi})(${JSON.stringify(args)})`;
  return ['open', 'reload', 'locate-thread', 'locate-file', 'refresh-confirm', 'refresh-thread'].includes(args.action) ? page.evaluateOnce(js) : page.evaluate(js);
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

async function goto(page, url) {
  await page.goto(url);
  await activateOwnTab(page);
}

async function uiContext(page, deadline, predicate, { selector, teamId, channelId } = {}) {
  // This is the DOM readiness budget, not the browser's navigation budget.
  const started = Date.now();
  const stop = Math.min(deadline, started + ROUTE_MS);
  const settle = started + UI_SETTLE_MS;
  let activated = false;
  const result = await until(stop, UI_POLL_MS, async () => {
    const state = await inspect(page, { action: 'context', selector });
    if (state?.state === 'context' && predicate(state)) return state;
    if (!activated && Date.now() >= settle && Date.now() < stop) {
      // The Slack landing route can redirect after goto; another run may have taken the foreground.
      activated = true;
      await activateOwnTab(page);
    }
    return null;
  });
  if (result) return result;
  const timeout = () => new TimeoutError('Opening the Slack Bot DM', Math.ceil((Date.now() - started) / 1000), 'Slack did not finish opening the DM within the command deadline.');
  if (Date.now() >= deadline) throw timeout();
  const state = await inspect(page, { action: 'context', selector });
  if (Date.now() >= deadline) throw timeout();
  if (state?.state !== 'context') throw new AuthRequiredError('app.slack.com', 'Open Slack and sign in inside the Chrome profile used by Hub.');
  if (predicate(state)) return state; // Slack can finish just after the readiness window.
  let hint = 'Open the DM in this profile and use its exact name or Slack app URL.';
  if (teamId && state.teamId !== teamId) hint = 'Slack opened a different workspace than the requested DM.';
  else if (channelId && state.channelId !== channelId) hint = 'Slack did not stay on the requested conversation.';
  else if (channelId && (!state.appTab || !state.botName)) hint = 'The requested conversation loaded, but Slack did not show the Bot header and app controls.';
  throw new CommandExecutionError('Could not verify the Bot DM in Slack.', hint);
}

export async function openBotDm(page, selector, deadline) {
  const route = slackUrl(selector);
  const dm = route?.origin === APP && route.pathname.match(DM_PATH);
  if (route && !dm) throw new ArgumentError('--bot must be a Slack app DM URL or a Bot name visible in the sidebar.');
  if (dm) {
    const [, teamId, channelId] = dm;
    await goto(page, dmUrl(teamId, channelId));
    return uiContext(page, deadline, s => s.teamId === teamId && s.channelId === channelId && s.appTab && s.botName, { teamId, channelId });
  }
  await goto(page, `${APP}/client`);
  const exact = selector.trim().replace(/^@/, '').toLowerCase();
  const source = await uiContext(page, deadline,
    s => (s.appTab && s.botName.toLowerCase() === exact && /^D[A-Z0-9]+$/.test(s.channelId)) || s.matches.length, { selector });
  if (source.matches.length > 1) throw new ArgumentError('Multiple Slack DMs matched --bot. Pass the exact Slack app DM URL.');
  const channelId = source.matches[0] ?? source.channelId;
  if (source.channelId !== channelId) await goto(page, dmUrl(source.teamId, channelId));
  return uiContext(page, deadline, s => s.teamId === source.teamId && s.channelId === channelId && s.appTab && s.botName.toLowerCase() === exact,
    { teamId: source.teamId, channelId });
}

export function conversationUrl(target) {
  return dmUrl(target.teamId, target.channelId);
}

export async function confirmBrowserSend(page, target, heading, deadline) {
  const read = async args => {
    const state = await inspect(page, { action: 'confirm', expected: target, heading, ...args });
    verify(state);
    if (state?.state === 'ambiguous') throw new CommandExecutionError('More than one Slack message matches this request. Do not resend.');
    return state;
  };
  const phaseEnd = () => Math.min(deadline, Date.now() + CONFIRM_PHASE_MS);
  const find = (stop, oldDocument) => until(stop, CONFIRM_POLL_MS, async () => {
    const state = await read({ oldDocument });
    return state?.state === 'confirmed' ? state : null;
  });
  let result = await find(phaseEnd());
  if (!result && Date.now() < deadline) {
    await activateOwnTab(page);
    const stop = phaseEnd();
    if (Date.now() < stop) {
      // Recheck and reload the verified sending tab in one browser task. Never click Send again.
      const state = await read({ action: 'refresh-confirm', url: conversationUrl(target), stop });
      if (state?.state === 'confirmed' && Date.now() < stop) result = state;
      else result = await find(stop, state?.documentOrigin);
    }
  }
  if (!result) throw new CommandExecutionError('Could not confirm the sent message. Check the Bot DM before retrying.', 'The send result is unknown.');
  if (result.permalink) {
    try {
      const link = parseMessageLink(result.permalink);
      if (link.channelId === target.channelId && link.messageTs === result.ts) return { messageTs: result.ts, link: result.permalink };
    } catch { /* Use the known app route if the rendered permalink is absent or not a root. */ }
  }
  return { messageTs: result.ts, link: threadRoute(target, result.ts) };
}

export async function openLinkedDm(page, reference, deadline) {
  // Open the DM before its Thread, even when the link was already a canonical Thread URL.
  // A hidden tab landing directly on the Thread can stay on an unrendered message list.
  const url = reference.teamId ? dmUrl(reference.teamId, reference.channelId) : reference.url;
  await goto(page, url);
  return uiContext(page, deadline, s => s.channelId === reference.channelId && (!reference.teamId || s.teamId === reference.teamId) && s.appTab && s.botName,
    { teamId: reference.teamId, channelId: reference.channelId });
}

async function openThreadFromMessage(page, args, openable) {
  if (!openable) {
    const point = await inspect(page, { ...args, action: 'locate-thread' });
    verify(point);
    if (point?.state !== 'thread-point' || Date.now() >= args.stop) return point;
    // Hover only this message: Slack mounts its Thread button on hover when there are no replies yet.
    await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    const ready = await until(Math.min(args.stop, Date.now() + THREAD_TOOLBAR_MS), UI_POLL_MS, async () => {
      const state = await inspect(page, { ...args, action: 'thread' });
      verify(state);
      return state?.openable || state?.state === 'matched' || state?.state === 'images' ? state : null;
    });
    if (!ready?.openable) return ready;
  }
  if (Date.now() >= args.stop) return null;
  const result = await inspect(page, { ...args, action: 'open' });
  verify(result);
  return result;
}

export async function waitForReply(page, target, messageTs, deadline) {
  const started = Date.now();
  const stop = Math.min(deadline, started + REPLY_MS);
  const url = threadRoute(target, messageTs);
  const args = { expected: target, messageTs, url, stop };
  let navigated = false;
  let attemptedInlineOpen = false;
  let attemptedRouteOpen = false;
  let reloaded = false;
  let openedDocument;
  let oldDocument;
  let verifiedThread = false;
  let recheckedReply = false;
  let reopenedAt;
  let gap;
  const recheckAt = stop - Math.min(REPLY_RECHECK_MS, Math.floor((stop - started) / 4));
  let settleUntil = started + UI_SETTLE_MS;
  const readThread = async () => {
    const state = await inspect(page, { ...args, action: 'thread', openedDocument, oldDocument });
    verify(state);
    return state;
  };

  while (Date.now() < stop) {
    let state = await readThread();
    if (Date.now() >= stop) break;
    if (state?.state === 'images') return state;
    // Another run can take the foreground repeatedly. Even a matched panel may be stale while hidden.
    const activated = await activateOwnTab(page);
    const remaining = stop - Date.now();
    if (remaining <= 0) break;
    if (activated) {
      settleUntil = Math.max(settleUntil, Date.now() + UI_SETTLE_MS);
      await delay(Math.min(UI_POLL_MS, remaining));
      if (Date.now() >= stop) break;
      state = await readThread();
      if (Date.now() >= stop) break;
      if (state?.state === 'images') return state;
    }
    const matched = state?.state === 'matched';
    verifiedThread ||= matched;
    // Give Slack a full poll to catch up. New rows or a changed count reset the grace period.
    const { reported, displayed } = state ?? {};
    if (!(reported > displayed)) gap = undefined;
    else if (reported !== gap?.reported || displayed !== gap.displayed) gap = { reported, displayed, since: Date.now() };
    const stalled = gap && Date.now() - gap.since >= POLL_MS;
    if (matched && !reloaded && !recheckedReply && (stalled || Date.now() >= recheckAt)) {
      // A mounted Thread can stop receiving new replies. Re-read the verified route once before giving up.
      recheckedReply = true;
      const result = await inspect(page, { ...args, action: 'refresh-thread' });
      verify(result);
      if (Date.now() >= stop) break;
      if (result?.state === 'images') return result;
      if (result?.state === 'reloading') {
        reloaded = true;
        oldDocument = result.documentOrigin;
        settleUntil = Date.now() + UI_SETTLE_MS;
        continue;
      }
      if (result?.state === 'route' && !navigated) {
        // Give the permalink its own chance to render before spending the single reload.
        navigated = true;
        gap = undefined;
        recheckedReply = false;
        await goto(page, url);
        settleUntil = Date.now() + UI_SETTLE_MS;
        continue;
      }
    }
    if (stalled && (reloaded || recheckedReply) && (reopenedAt === undefined || Date.now() - reopenedAt >= DM_REOPEN_MS)) {
      // A text reply can spend the refresh before the image arrives. Start over from the DM, as `wait` does.
      reopenedAt = Date.now();
      navigated = attemptedInlineOpen = attemptedRouteOpen = false;
      openedDocument = gap = undefined;
      await goto(page, conversationUrl(target));
      settleUntil = Date.now() + UI_SETTLE_MS;
      continue;
    }
    const mayOpen = !reloaded || reopenedAt !== undefined;
    const inline = state?.state === 'route' && !navigated && mayOpen;
    const canOpen = inline ? !attemptedInlineOpen && (state.openable || state.hoverable) :
      !attemptedRouteOpen && state?.openable && Date.now() >= settleUntil;
    if (openedDocument === undefined && mayOpen && canOpen) {
      // A miss before navigation must not rule out a button that only appears on the Thread route.
      if (inline) attemptedInlineOpen = true;
      else attemptedRouteOpen = true;
      const result = await openThreadFromMessage(page, args, state.openable);
      if (Date.now() >= stop) break;
      if (result?.state === 'images') return result;
      if (result?.state === 'opened') {
        openedDocument = result.documentOrigin;
        settleUntil = Date.now() + (inline ? INLINE_THREAD_SETTLE_MS : UI_SETTLE_MS);
      }
      continue;
    }
    if (inline && (openedDocument === undefined || Date.now() >= settleUntil)) {
      navigated = true;
      await goto(page, url);
      settleUntil = Date.now() + UI_SETTLE_MS;
      continue;
    }
    if (!reloaded && state?.reloadable && Date.now() >= settleUntil) {
      reloaded = true;
      const result = await inspect(page, { ...args, action: 'reload', openedDocument });
      verify(result);
      // Do not trust rows from the document that is still waiting to unload.
      if (result?.state === 'reloading') oldDocument = result.documentOrigin;
      settleUntil = Date.now() + UI_SETTLE_MS;
      continue;
    }
    const now = Date.now();
    const interval = !matched && now < settleUntil ? Math.min(UI_POLL_MS, settleUntil - now) : POLL_MS;
    if (now < stop) await delay(Math.min(interval, stop - now));
  }
  const hint = verifiedThread ? 'Slack did not show an image in the verified original Thread before the deadline.' :
    'Slack did not display the verified original Thread.';
  throw new TimeoutError('Waiting for the first Slack image reply', Math.ceil((Date.now() - started) / 1000),
    gap ? `${hint} DM reports ${gap.reported} replies; Thread displayed ${gap.displayed}. Check whether Slack finished loading the original Thread.` : hint);
}

export async function downloadReplyFile(page, target, messageTs, replyTs, fileId, deadline) {
  const args = { action: 'download', expected: target, messageTs, replyTs, fileId, url: threadRoute(target, messageTs) };
  const point = await inspect(page, { ...args, action: 'locate-file' });
  verify(point);
  if (point?.state !== 'file-point' || Date.now() >= deadline) {
    throw new CommandExecutionError('Could not locate the image in the verified Slack reply.');
  }
  // This move goes to the leased target even when a concurrent job's tab is visible.
  await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  const ready = await until(Math.min(deadline, Date.now() + 3000), 150, async () => {
    const state = await inspect(page, args);
    verify(state);
    return state?.state === 'download-ready' ? state : null;
  });
  if (!ready) throw new CommandExecutionError('Could not verify the original Slack image download link.');
  return readBrowserImage(page, ready.url, fileId, deadline);
}
