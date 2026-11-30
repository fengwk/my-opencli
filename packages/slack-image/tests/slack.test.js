import { load } from 'cheerio';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmBrowserSend, downloadReplyFile, openBotDm, openLinkedDm, parseMessageLink, waitForReply } from '../src/slack.js';

import { readBrowserImage } from '../src/browser-file.js';
vi.mock('../src/browser-file.js', () => ({ readBrowserImage: vi.fn(async () => ({ name: 'image.png', bytes: Buffer.from('test') })) }));
vi.mock('node:timers/promises', () => ({ setTimeout: ms => new Promise(resolve => setTimeout(resolve, ms)) }));
afterEach(() => vi.useRealTimers());

const target = { teamId: 'TTEST', channelId: 'DTEST', userId: 'UME', botName: 'dot' };
const root = '1700000000.000001';
const prefix = `DTEST-${root}-thread-list-Thread_`;
const replyTs = '1700000000.000004';
const dm = 'https://app.slack.com/client/TTEST/DTEST';
const canonical = `${dm}?thread_ts=${root}&cid=DTEST`;
const otherRoot = '1700000000.000009';
const link = 'https://team.slack.com/archives/DTEST/p1700000000000001';
const deadline = () => Date.now() + 4000;

function browser(html, href = canonical) {
  let $ = load(html);
  const setHtml = html => { $ = load(html); };
  const click = vi.fn();
  const location = new URL(href);
  const performance = { timeOrigin: 1 };
  const reload = vi.fn();
  location.reload = () => { performance.timeOrigin++; reload(location.href); };
  const wrap = node => node && ({
    get id() { return $(node).attr('id') ?? ''; },
    get textContent() { return $(node).text(); },
    get href() { return $(node).attr('href'); },
    classList: { contains: name => $(node).hasClass(name) },
    getAttribute: name => $(node).attr(name) ?? null,
    getClientRects: () => [{}],
    click: () => click($(node).attr('data-qa')),
    querySelector: selector => wrap($(node).find(selector).get(0)),
    querySelectorAll: selector => $(node).find(selector).get().map(wrap),
    contains: other => $(other.node).parents().get().includes(node),
    node,
  });
  const document = {
    querySelector: selector => wrap($(selector).get(0)),
    querySelectorAll: selector => $(selector).get().map(wrap),
    getElementById: id => wrap($('[id]').get().find(node => $(node).attr('id') === id)),
    body: { appendChild() {} },
  };
  // A browser Location has no searchParams. Give page code only the members the real one has.
  const pageLocation = {
    get href() { return location.href; },
    get origin() { return location.origin; },
    get pathname() { return location.pathname; },
    get search() { return location.search; },
    reload: () => location.reload(),
  };
  const evaluate = async js => runInNewContext(js, { document, location: pageLocation, performance, setTimeout, Date, URL, getComputedStyle: () => ({ visibility: 'visible' }) });
  const page = { evaluate: vi.fn(evaluate), evaluateOnce: vi.fn(evaluate), goto: vi.fn(async url => { location.href = url; }), hover: vi.fn() };
  return { page, location, setHtml, click, reload };
}

const header = `<div data-qa="user-button"><img src="https://ca.slack-edge.com/TTEST-UME-avatar"></div>
<div data-qa="view_header"><span data-qa="channel_name">dot</span><button data-qa="app_about"></button></div>`;
const sender = (id, name, app = false) => `<b data-qa="message_sender_name" data-message-sender="${id}">${name}</b>${app ? '<span data-qa="message_sender_app_badge">App</span>' : ''}`;
const image = (id, host = 'files.slack.com') => `<a data-qa="message_file_image_thumbnail" data-file-id="${id}"></a><a data-qa="download_action" href="https://${host}/files-pri/TTEST-${id}/download/image.png"></a>`;
const row = (suffix, inner) => `<div data-qa="virtual-list-item" id="${prefix}${suffix}">${inner}</div>`;
const thread = (images = image('F1') + image('F2'), owner = 'UME') => `<div data-qa="threads_flexpane">
${row(root, sender(owner, 'me'))}
${row('1700000000.000002', sender('UOTHER', 'another-user') + image('F0'))}
${row('1700000000.000003', sender('UBOT', 'dot', true) + 'working')}
${row(replyTs, `<div data-qa="thread_compact_gutter" class="p-thread_compact_gutter_generic--adjacent"></div>${images}`)}
${row('1700000000.000005', sender('UBOT', 'dot', true) + image('F3'))}</div>`;
const mainPrompt = `<div data-qa="message_pane"><div id="message-list_${root}">${sender('UME', 'me')}
<button data-qa="reply_bar"></button></div></div>`;
const emptyPanel = '<div data-qa="threads_flexpane"><div id="loading"></div></div>';
const stalePanel = thread(image('FWRONG')).replaceAll(root, otherRoot);
const freshNoReply = `<div data-qa="threads_flexpane">${row(root, sender('UME', 'me'))}</div>`;

describe('browser-only Slack thread', () => {
  // Workspace archive links open their browser landing route; a reply cannot masquerade as the root.
  it('accepts Slack prompt links and rejects reply or foreign URLs', () => {
    expect(parseMessageLink(link)).toEqual({ channelId: 'DTEST', messageTs: root, url: link.replace('/archives/', '/messages/'), link });
    expect(parseMessageLink(`${dm}?thread_ts=${root}&cid=DTEST`)).toMatchObject({ teamId: 'TTEST', messageTs: root });
    for (const value of [`${link}?thread_ts=1700000000.000008`, link.replace('team.slack.com', 'team.slack.com.example')]) {
      expect(() => parseMessageLink(value)).toThrow(/original prompt/);
    }
  });

  // The row DOM has a text-only acknowledgement followed by two images in a compact Bot reply.
  it('returns all distinct attachments of the first proven Bot reply without waiting for another reply', async () => {
    const { page } = browser(header + thread(image('F1') + image('F1') + image('F2')));
    await expect(waitForReply(page, target, root, deadline())).resolves.toEqual({ state: 'images', replyTs, botUserId: 'UBOT', ids: ['F1', 'F2'] });
  });

  // The exact URL and a successful tap do not prove that the live panel changed Threads.
  it('reloads a stale canonical Thread once and reads only the first Bot image in the fresh document', async () => {
    vi.useFakeTimers();
    const { page, setHtml, click, reload } = browser(header + mainPrompt + stalePanel);
    const evaluateOnce = page.evaluateOnce.getMockImplementation();
    page.evaluateOnce.mockImplementationOnce(evaluateOnce).mockImplementationOnce(async js => {
      const result = await evaluateOnce(js);
      setHtml(header + thread(image('FOLD'))); // Do not accept the old document while reload is queued.
      return result;
    });
    reload.mockImplementationOnce(() => {
      // The new document exists but the profile, then the root author, are still hydrating.
      setHtml('');
      setTimeout(() => setHtml(header + `<div data-qa="threads_flexpane">${row(root, '')}</div>`), 100);
      setTimeout(() => setHtml(header + thread()), 500);
    });
    const result = waitForReply(page, target, root, Date.now() + 20_000);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ replyTs, ids: ['F1', 'F2'] });
    expect(click).toHaveBeenCalledExactlyOnceWith('reply_bar');
    expect(reload).toHaveBeenCalledExactlyOnceWith(canonical);
    expect(page.evaluateOnce).toHaveBeenCalledTimes(2);
    expect(page.goto).not.toHaveBeenCalled();
  });

  // The workspace permalink must verify its landing DM before the shared wait starts canonical recovery.
  it('navigates once from the verified plain DM, then recovers an empty Thread panel after one failed tap', async () => {
    vi.useFakeTimers();
    const reference = parseMessageLink(link);
    const { page, location, setHtml, click, reload } = browser(header + mainPrompt + emptyPanel, dm);
    page.goto.mockImplementationOnce(async () => { location.href = dm; });
    const verified = await openLinkedDm(page, reference, deadline());
    reload.mockImplementationOnce(() => setHtml(header + thread()));
    const result = waitForReply(page, verified, root, Date.now() + 20_000);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ ids: ['F1', 'F2'] });
    expect(page.goto.mock.calls).toEqual([[reference.url], [canonical]]);
    expect(click).toHaveBeenCalledExactlyOnceWith('reply_bar');
    expect(reload).toHaveBeenCalledExactlyOnceWith(canonical);
  });

  // A proven root with no reply stays on the normal 8s cadence, with the 300s cap.
  it('waits without reloading a fresh Thread whose Bot has not replied', async () => {
    vi.useFakeTimers();
    const { page } = browser(header + mainPrompt + freshNoReply);
    const times = [];
    const evaluate = page.evaluate.getMockImplementation();
    const start = Date.now();
    page.evaluate.mockImplementation(js => { times.push(Date.now() - start); return evaluate(js); });
    const result = expect(waitForReply(page, target, root, start + 400_000)).rejects.toMatchObject({
      message: expect.stringContaining('300s'), hint: expect.stringContaining('has not posted an image reply'),
    });
    await vi.runAllTimersAsync();
    await result;
    expect(times).toEqual(Array.from({ length: 38 }, (_, i) => i * 8000));
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.evaluateOnce).not.toHaveBeenCalled();
  });

  // An empty shell alone is not a stale Thread; a reload that leaves stale rows is not replayed.
  it.each([['empty shell', emptyPanel, 0], ['stale rows', stalePanel, 1]])('times out on %s with bounded recovery', async (_name, panel, attempts) => {
    vi.useFakeTimers();
    const { page, reload } = browser(header + panel);
    const result = expect(waitForReply(page, target, root, Date.now() + 20_000)).rejects.toMatchObject({
      hint: expect.stringContaining('did not display the verified original Thread'),
    });
    await vi.runAllTimersAsync();
    await result;
    expect(page.evaluateOnce).toHaveBeenCalledTimes(attempts);
    expect(reload).toHaveBeenCalledTimes(attempts);
  });

  // If the tab is redirected after the one-shot acknowledgement, the deferred reload is a no-op.
  it('does not reload if the route changes before the scheduled action runs', async () => {
    vi.useFakeTimers();
    const { page, location, reload } = browser(header + stalePanel);
    const evaluateOnce = page.evaluateOnce.getMockImplementation();
    page.evaluateOnce.mockImplementationOnce(async js => {
      const result = await evaluateOnce(js);
      location.href = canonical.replace(root, otherRoot);
      return result;
    });
    const result = expect(waitForReply(page, target, root, Date.now() + 20_000)).rejects.toThrow(/changed the workspace, account, or Bot DM/);
    await vi.runAllTimersAsync();
    await result;
    expect(page.evaluateOnce).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    expect(page.goto).not.toHaveBeenCalled();
  });

  // Known account or Bot changes fail closed, even when the target prompt still appears in the DOM.
  it.each([['account', header.replace('TTEST-UME', 'TTEST-UOTHER')], ['Bot', header.replace('>dot<', '>other<')]])('rejects a changed %s without touching the Thread', async (_name, otherHeader) => {
    const { page } = browser(otherHeader + mainPrompt + stalePanel);
    await expect(waitForReply(page, target, root, deadline())).rejects.toThrow(/changed the workspace, account, or Bot DM/);
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.evaluateOnce).not.toHaveBeenCalled();
  });

  // A known wrong root author is not a transient hydration state.
  it('refuses a Thread with a root posted by another person', async () => {
    const { page } = browser(header + thread(image('F1'), 'UOTHER'));
    await expect(waitForReply(page, target, root, deadline())).rejects.toThrow(/logged into this Chrome profile/i);
  });

  const otherMessage = `<div id="message-list_1700000000.000000" data-qa="virtual-list-item">${sender('UOTHER', 'someone')}<p data-qa="message-text">请求编号 my-id test</p></div>`;
  const ownMessage = `<div id="message-list_${root}" data-qa="virtual-list-item">${sender('UME', 'me')}<p data-qa="message-text">请求编号 my-id test</p><a class="c-timestamp" href="${link}"></a></div>`;
  const history = rows => `${header}<div data-qa="message_pane">${rows}</div>`;

  // The request marker must match a message in the main pane authored by the logged-in user.
  it('correlates the same prompt to the root that has this request ID without opening a probe tab', async () => {
    const { page } = browser(history(otherMessage + ownMessage), dm);
    page.newTab = vi.fn();
    await expect(confirmBrowserSend(page, target, 'my-id', deadline())).resolves.toEqual({ messageTs: root, link });
    expect(page.newTab).not.toHaveBeenCalled();
  });

  // Reproduce the observed stale DM: the original page never sees the row, a newly opened DM does.
  it.each([
    ['finds the message', ownMessage, true],
    ['cannot confirm another sender', otherMessage, false],
  ])('%s using just one separate read-only tab', async (_description, probeRows, confirmed) => {
    vi.useFakeTimers();
    const stale = history(ownMessage.replace('my-id', 'old-id'));
    const { page, setHtml, click, reload } = browser(stale, dm);
    let active = 'send-tab';
    page.getActivePage = () => active;
    page.newTab = vi.fn(async () => 'probe-tab');
    page.selectTab = vi.fn(async id => { active = id; if (id === 'send-tab') setHtml(stale); });
    page.closeTab = vi.fn(async () => {});
    page.goto.mockImplementation(async url => {
      expect(active).toBe('probe-tab');
      expect(url).toBe(dm);
      setHtml(history(probeRows));
    });
    const started = Date.now();
    const result = confirmBrowserSend(page, target, 'my-id', started + 60_000);
    const verify = confirmed ? expect(result).resolves.toEqual({ messageTs: root, link }) :
      expect(result).rejects.toThrow(/Could not confirm/);
    await vi.runAllTimersAsync();
    await verify;
    expect(Date.now() - started).toBe(confirmed ? 8_000 : 24_000);
    expect(page.goto).toHaveBeenCalledOnce();
    expect(page.newTab).toHaveBeenCalledOnce();
    expect(page.selectTab.mock.calls).toEqual([['probe-tab'], ['send-tab']]);
    expect(page.closeTab).toHaveBeenCalledExactlyOnceWith('probe-tab');
    expect(page.evaluateOnce).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  // A known account mismatch or an ambiguous request is not a stale history condition.
  it.each([
    ['changed account', history(ownMessage).replace('TTEST-UME', 'TTEST-UOTHER'), /changed the workspace, account, or Bot DM/],
    ['duplicate request', history(ownMessage + ownMessage.replace(root, otherRoot)), /More than one Slack message/],
  ])('rejects a %s before trying the read-only tab', async (_description, html, error) => {
    const { page } = browser(html, dm);
    page.newTab = vi.fn();
    await expect(confirmBrowserSend(page, target, 'my-id', Date.now() + 60_000)).rejects.toThrow(error);
    expect(page.newTab).not.toHaveBeenCalled();
  });

  it('resolves the Bot name and activates only the assigned tab when it is hidden', async () => {
    const { page, location } = browser(header, dm);
    page.goto.mockImplementationOnce(async () => { location.href = dm; });
    const evaluate = page.evaluate;
    page.evaluate = async js => js === 'document.visibilityState' ? 'hidden' : evaluate(js);
    page.getActivePage = () => 'assigned-tab';
    page.selectTab = vi.fn();
    await expect(openBotDm(page, '@dot', deadline())).resolves.toMatchObject(target);
    expect(page.goto).toHaveBeenCalledOnce();
    expect(page.selectTab).toHaveBeenCalledExactlyOnceWith('assigned-tab');
  });

  // Validate the exact original file action, not a lookalike host or another reply's file.
  it('reads only the chosen file from its original Slack action', async () => {
    const { page } = browser(header + thread());
    const stop = deadline();
    await downloadReplyFile(page, target, root, replyTs, 'F2', stop);
    expect(readBrowserImage).toHaveBeenCalledWith(page, 'https://files.slack.com/files-pri/TTEST-F2/download/image.png', 'F2', stop);
  });

  it('does not activate an untrusted image download link', async () => {
    const { page } = browser(header + thread(image('F1', 'files.slack.com.example')));
    readBrowserImage.mockClear();
    await expect(downloadReplyFile(page, target, root, replyTs, 'F1', Date.now() + 100)).rejects.toThrow(/original Slack image download link/);
    expect(readBrowserImage).not.toHaveBeenCalled();
  });
});
