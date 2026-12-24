import { load } from 'cheerio';
import { runInNewContext } from 'node:vm';
import { Page } from '@jackwener/opencli/browser/page';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmBrowserSend, downloadReplyFile, openBotDm, openLinkedDm, parseMessageLink, waitForReply } from '../src/slack.js';

import { readBrowserImage } from '../src/browser-file.js';
// A send confirmation must not construct another Page lease.
vi.mock('@jackwener/opencli/browser/page', () => ({ Page: vi.fn(function Page() {}) }));
vi.mock('../src/browser-file.js', () => ({ readBrowserImage: vi.fn(async () => ({ name: 'image.png', bytes: Buffer.from('test') })) }));
vi.mock('node:timers/promises', () => ({ setTimeout: ms => new Promise(resolve => setTimeout(resolve, ms)) }));
afterEach(() => { vi.useRealTimers(); Page.mockReset(); });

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
  const scroll = vi.fn();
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
    getBoundingClientRect: () => ({ left: 20, top: 40, width: 60, height: 80 }),
    scrollIntoView: () => scroll($(node).attr('data-file-id')),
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
    elementFromPoint: () => wrap($('[data-qa="message-text"]').last().get(0)),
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
  const page = { evaluate: vi.fn(evaluate), evaluateOnce: vi.fn(evaluate), goto: vi.fn(async url => { location.href = url; }),
    cdp: vi.fn(), closeWindow: vi.fn(async () => {}) };
  return { page, location, setHtml, click, reload, scroll };
}

function leaseInProfile(fixture, profile, id, onActivate) {
  const { page } = fixture;
  const evaluate = page.evaluate.getMockImplementation();
  page.evaluate.mockImplementation(async js => js === 'document.visibilityState' ?
    (profile.active === id ? 'visible' : 'hidden') : evaluate(js));
  page.getActivePage = () => id;
  page.selectTab = vi.fn(async selected => {
    profile.active = selected;
    if (selected === id) onActivate?.();
  });
  return fixture;
}

const header = `<div data-qa="user-button"><img src="https://ca.slack-edge.com/TTEST-UME-avatar"></div>
<div data-qa="view_header"><span data-qa="channel_name">dot</span><button data-qa="app_about"></button></div>`;
const sender = (id, name, app = false) => `<b data-qa="message_sender_name" data-message-sender="${id}">${name}</b>${app ? '<span data-qa="message_sender_app_badge">App</span>' : ''}`;
const thumbnail = id => `<a data-qa="message_file_image_thumbnail" data-file-id="${id}"></a>`;
const image = (id, host = 'files.slack.com') => `${thumbnail(id)}<a data-qa="download_action" href="https://${host}/files-pri/TTEST-${id}/download/image.png"></a>`;
const row = (suffix, inner) => `<div data-qa="virtual-list-item" id="${prefix}${suffix}">${inner}</div>`;
const thread = (images = image('F1') + image('F2'), owner = 'UME') => `<div data-qa="threads_flexpane">
${row(root, sender(owner, 'me'))}
${row('1700000000.000002', sender('UOTHER', 'another-user') + image('F0'))}
${row('1700000000.000003', sender('UBOT', 'dot', true) + 'working')}
${row(replyTs, `<div data-qa="thread_compact_gutter" class="p-thread_compact_gutter_generic--adjacent"></div>${images}`)}
${row('1700000000.000005', sender('UBOT', 'dot', true) + image('F3'))}</div>`;
const mainPrompt = `<div data-qa="message_pane"><div id="message-list_${root}">${sender('UME', 'me')}
<div data-qa="reply_bar" role="presentation"><button data-qa="reply_bar_count"></button></div></div></div>`;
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
    const hidden = browser(header + thread(image('F1') + image('F1') + image('F2')));
    const { page } = leaseInProfile(hidden, { active: 'other' }, 'own');
    await expect(waitForReply(page, target, root, deadline())).resolves.toEqual({ state: 'images', replyTs, botUserId: 'UBOT', ids: ['F1', 'F2'] });
    expect(page.selectTab).not.toHaveBeenCalled();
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
    expect(click).toHaveBeenCalledExactlyOnceWith('reply_bar_count');
    expect(reload).toHaveBeenCalledExactlyOnceWith(canonical);
    expect(page.evaluateOnce).toHaveBeenCalledTimes(2);
    expect(page.goto).not.toHaveBeenCalled();
  });

  // Clicking the verified row can open the new panel without changing Slack's URL.
  it('opens the original message from the DM and reads its images without navigating or refreshing', async () => {
    vi.useFakeTimers();
    const { page, location, setHtml, click, reload } = browser(header + mainPrompt + stalePanel, dm);
    click.mockImplementationOnce(() => setTimeout(() => setHtml(header + mainPrompt + thread()), 5000));
    const result = expect(waitForReply(page, target, root, Date.now() + 20_000)).resolves.toMatchObject({ ids: ['F1', 'F2'] });
    await vi.runAllTimersAsync();
    await result;
    await expect(downloadReplyFile(page, target, root, replyTs, 'F1', deadline())).resolves.toMatchObject({ name: 'image.png' });
    expect(location.href).toBe(dm);
    expect(click).toHaveBeenCalledExactlyOnceWith('reply_bar_count');
    expect(page.goto).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  // A new prompt has no reply count; hover only its row to expose Slack's Thread button.
  it('opens a message without replies through its own hover toolbar', async () => {
    const freshRoot = `<div data-qa="message-text">asset</div>`;
    const { page, setHtml, click, reload } = browser(header + mainPrompt.replace(/<div data-qa="reply_bar".*?<\/div>/, freshRoot), dm);
    page.cdp.mockImplementationOnce(() => {
      setHtml(header + mainPrompt.replace(/<div data-qa="reply_bar".*?<\/div>/, `${freshRoot}<button data-qa="start_thread"></button>`));
    });
    click.mockImplementationOnce(() => setHtml(header + thread()));
    await expect(waitForReply(page, target, root, deadline())).resolves.toMatchObject({ ids: ['F1', 'F2'] });
    expect(page.cdp).toHaveBeenCalledExactlyOnceWith('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 50, y: 80 });
    expect(click).toHaveBeenCalledExactlyOnceWith('start_thread');
    expect(page.goto).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  // Missing the hover toolbar is not a click. A reply arriving during navigation exposes the real button.
  it('clicks the original reply button after navigation if the hover attempt found no button', async () => {
    vi.useFakeTimers();
    const textOnly = mainPrompt.replace(/<div data-qa="reply_bar".*?<\/div>/, '<div data-qa="message-text">asset</div>');
    const { page, location, setHtml, click, reload } = browser(header + textOnly, dm);
    page.goto.mockImplementationOnce(async url => {
      expect(click).not.toHaveBeenCalled();
      location.href = url;
      setHtml(header + mainPrompt + emptyPanel);
    });
    click.mockImplementationOnce(() => setHtml(header + thread()));
    const result = expect(waitForReply(page, target, root, Date.now() + 20_000)).resolves.toMatchObject({ ids: ['F1', 'F2'] });
    await vi.runAllTimersAsync();
    await result;
    expect(page.cdp).toHaveBeenCalledOnce();
    expect(page.goto).toHaveBeenCalledExactlyOnceWith(canonical);
    expect(click).toHaveBeenCalledExactlyOnceWith('reply_bar_count');
    expect(reload).not.toHaveBeenCalled();
  });

  // If clicking the original row does not switch the panel, navigate once before the bounded recovery.
  it('falls back to the canonical URL after one failed tap to the original message', async () => {
    vi.useFakeTimers();
    const reference = parseMessageLink(link);
    const { page, location, setHtml, click, reload } = browser(header + mainPrompt + stalePanel, dm);
    page.goto.mockImplementationOnce(async () => { location.href = dm; });
    const verified = await openLinkedDm(page, reference, deadline());
    page.goto.mockImplementationOnce(async () => {
      expect(click).toHaveBeenCalledExactlyOnceWith('reply_bar_count');
      location.href = canonical;
    });
    reload.mockImplementationOnce(() => setHtml(header + thread()));
    const result = waitForReply(page, verified, root, Date.now() + 20_000);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ ids: ['F1', 'F2'] });
    expect(page.goto.mock.calls).toEqual([[reference.url], [canonical]]);
    expect(click).toHaveBeenCalledExactlyOnceWith('reply_bar_count');
    expect(reload).toHaveBeenCalledExactlyOnceWith(canonical);
  });

  // Direct Thread URLs also establish the DM first, so Slack can populate the message list.
  it('navigates via the DM when recovering a direct Thread URL', async () => {
    const { page, location, setHtml } = browser(header);
    page.goto.mockImplementation(async url => { location.href = url; if (url === canonical) setHtml(header + thread()); });
    const reference = parseMessageLink(canonical);
    await expect(openLinkedDm(page, reference, deadline())).resolves.toMatchObject(target);
    await expect(waitForReply(page, target, root, deadline())).resolves.toMatchObject({ ids: ['F1', 'F2'] });
    expect(page.goto.mock.calls).toEqual([[dm], [canonical]]);
  });

  // The DM already has two replies, but Slack may mount only the prompt or the first text reply.
  it.each([0, 1])('recovers a stalled inline Thread showing %i of two replies before the late recheck', async count => {
    const panel = `<div data-qa="threads_flexpane">${row(root, sender('UME', 'me'))}${
      count ? row(replyTs, sender('UBOT', 'dot', true) + 'working') : ''}</div>`;
    vi.useFakeTimers();
    const dmReplies = mainPrompt.replace('></button>', '>2 replies</button>');
    const { page, reload, setHtml, click } = browser(header + dmReplies + panel, dm);
    const start = Date.now();
    reload.mockImplementationOnce(() => setHtml(header + thread()));
    const result = waitForReply(page, target, root, start + 420_000);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ replyTs, ids: ['F1', 'F2'] });
    expect(Date.now() - start).toBeLessThan(60_000);
    expect(page.goto).toHaveBeenCalledExactlyOnceWith(canonical);
    expect(reload).toHaveBeenCalledExactlyOnceWith(canonical);
    expect(click).not.toHaveBeenCalled();
  });

  // Slack sometimes mounts the replies during the next render. Avoid disturbing such a Thread.
  it('allows the matching panel to catch up before navigating or refreshing', async () => {
    vi.useFakeTimers();
    const dmReplies = mainPrompt.replace('></button>', '>2 replies</button>');
    const { page, setHtml, reload } = browser(header + dmReplies + freshNoReply, dm);
    setTimeout(() => setHtml(header + dmReplies + thread()), 1000);
    const result = waitForReply(page, target, root, Date.now() + 60_000);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ ids: ['F1', 'F2'] });
    expect(page.goto).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  // A reply count is evidence of missing rows, not proof that a Bot attachment exists.
  it('reports a persistent DM/Thread discrepancy without following another prompt or refreshing twice', async () => {
    vi.useFakeTimers();
    const { page, reload } = browser(header + mainPrompt.replace('></button>', '>2 replies</button>') + freshNoReply);
    const result = expect(waitForReply(page, target, root, Date.now() + 45_000)).rejects.toMatchObject({
      hint: expect.stringContaining('DM reports 2 replies; Thread displayed 0'),
    });
    await vi.runAllTimersAsync();
    await result;
    expect(reload).toHaveBeenCalledExactlyOnceWith(canonical);
  });

  // Production failure 2026-12-24: a text reply spent the refresh early, then the image arrived at 137s in a panel
  // that stayed frozen until timeout, although reopening the DM showed it at once.
  it.each([['matched panel', freshNoReply], ['closed panel', '']])('reopens the DM when a later reply is missing after the refresh was spent (%s)', async (_name, stuck) => {
    vi.useFakeTimers();
    const replies = count => mainPrompt.replace('></button>', `>${count} replies</button>`);
    const { page, location, reload, setHtml } = browser(header + replies(1) + freshNoReply);
    const start = Date.now();
    let posted = false;
    reload.mockImplementation(() => setHtml(header + replies(1) + `<div data-qa="threads_flexpane">${row(root, sender('UME', 'me'))}${row(replyTs, sender('UBOT', 'dot', true) + 'working')}</div>`));
    setTimeout(() => { posted = true; setHtml(header + replies(2) + stuck); }, 137_000);
    page.goto.mockImplementation(async url => {
      location.href = url;
      if (posted && url === dm) setHtml(header + replies(2) + thread());
    });
    const result = waitForReply(page, target, root, start + 420_000);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ replyTs, ids: ['F1', 'F2'] });
    expect(reload).toHaveBeenCalledOnce();
    expect(page.goto).toHaveBeenCalledExactlyOnceWith(dm);
    expect(Date.now() - start).toBeLessThan(170_000);
  });

  // Reopening is spaced out and stops at the reply deadline, so it cannot fight other runs for the foreground.
  it('spaces out DM reopening while replies stay missing and keeps the 300s limit', async () => {
    vi.useFakeTimers();
    const { page, location } = browser(header + mainPrompt.replace('></button>', '>2 replies</button>') + freshNoReply);
    const start = Date.now();
    const opened = [];
    page.goto.mockImplementation(async url => { location.href = url; if (url === dm) opened.push(Date.now() - start); });
    const result = expect(waitForReply(page, target, root, start + 420_000)).rejects.toMatchObject({
      message: expect.stringContaining('300s'), hint: expect.stringContaining('DM reports 2 replies; Thread displayed 0'),
    });
    await vi.runAllTimersAsync();
    await result;
    expect(opened.length).toBeGreaterThan(1);
    expect(opened.length).toBeLessThanOrEqual(6);
    expect(opened.every((time, i) => !i || time - opened[i - 1] >= 45_000)).toBe(true);
  });

  // Keep the polling cadence and overall cap; a valid root is not proof that the page is receiving updates.
  it('rechecks a verified but empty Thread once and still times out after 300s', async () => {
    vi.useFakeTimers();
    const { page, click, reload } = browser(header + mainPrompt + freshNoReply);
    const times = [];
    const evaluate = page.evaluate.getMockImplementation();
    const start = Date.now();
    page.evaluate.mockImplementation(js => { times.push(Date.now() - start); return evaluate(js); });
    const result = expect(waitForReply(page, target, root, start + 400_000)).rejects.toMatchObject({
      message: expect.stringContaining('300s'), hint: expect.stringContaining('did not show an image in the verified original Thread'),
    });
    await vi.runAllTimersAsync();
    await result;
    expect(times.filter(t => t < 272_000)).toEqual(Array.from({ length: 34 }, (_, i) => i * 8000));
    expect(times.some(t => t > 272_000 && t < 300_000)).toBe(true);
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.evaluateOnce).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledExactlyOnceWith(canonical);
    expect(click).not.toHaveBeenCalled();
  });

  // Model the production failure: Slack has a reply, but the matching panel is a stuck snapshot.
  it('finds a Bot image already posted when the matched Thread updates only after a reload', async () => {
    vi.useFakeTimers();
    const { page, reload, setHtml, click } = browser(header + freshNoReply);
    const start = Date.now();
    reload.mockImplementationOnce(() => {
      expect(Date.now() - start).toBeGreaterThan(131_000);
      setHtml(header + thread());
    });
    const result = waitForReply(page, target, root, start + 420_000);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ replyTs, ids: ['F1', 'F2'] });
    expect(Date.now() - start).toBeLessThan(300_000);
    expect(reload).toHaveBeenCalledExactlyOnceWith(canonical);
    expect(click).not.toHaveBeenCalled();
  });

  // A second job can take the foreground while Slack is still mounting the message list.
  it('activates only its own stalled background Thread when its contents have not rendered', async () => {
    vi.useFakeTimers();
    const { page, setHtml } = browser(header + emptyPanel);
    const evaluate = page.evaluate.getMockImplementation();
    page.evaluate.mockImplementation(async js => js === 'document.visibilityState' ? 'hidden' : evaluate(js));
    page.getActivePage = () => 'leased-thread';
    page.selectTab = vi.fn(async () => setHtml(header + thread()));
    const result = waitForReply(page, target, root, Date.now() + 20_000);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ replyTs, ids: ['F1', 'F2'] });
    expect(page.selectTab).toHaveBeenCalledExactlyOnceWith('leased-thread');
    expect(page.evaluateOnce).not.toHaveBeenCalled();
  });

  // The second waiter takes the foreground after the first click; the first panel only mounts on the next activation.
  it('restores a hidden Thread again after an overlapping waiter takes the foreground', async () => {
    vi.useFakeTimers();
    const profile = { active: 'second' };
    const first = leaseInProfile(browser(header + mainPrompt, dm), profile, 'first', () => {
      if (first.click.mock.calls.length) setTimeout(() => {
        if (profile.active === 'first') first.setHtml(header + thread(image('FFIRST')));
      }, 100);
    });
    const secondDm = dm.replace('DTEST', 'DOTHER');
    const secondPanel = html => (header + html).replaceAll('DTEST', 'DOTHER').replaceAll(root, otherRoot);
    const second = leaseInProfile(browser(secondPanel(freshNoReply), secondDm), profile, 'second', () => {
      setTimeout(() => {
        if (profile.active === 'second') second.setHtml(secondPanel(thread(image('FSECOND'))));
      }, 100);
    });
    const stop = Date.now() + 20_000;
    const firstResult = waitForReply(first.page, target, root, stop);
    await vi.advanceTimersByTimeAsync(350);
    expect(first.click).toHaveBeenCalledExactlyOnceWith('reply_bar_count');
    const results = Promise.allSettled([firstResult, waitForReply(second.page, { ...target, channelId: 'DOTHER' }, otherRoot, stop)]);
    await vi.runAllTimersAsync();
    expect(await results).toMatchObject([
      { status: 'fulfilled', value: { replyTs, ids: ['FFIRST'] } },
      { status: 'fulfilled', value: { replyTs, ids: ['FSECOND'] } },
    ]);
    expect(first.page.selectTab.mock.calls).toEqual([['first'], ['first']]);
    expect(second.page.selectTab).toHaveBeenCalledExactlyOnceWith('second');
    expect(first.click).toHaveBeenCalledExactlyOnceWith('reply_bar_count');
    expect(second.click).not.toHaveBeenCalled();
    for (const { page, reload } of [first, second]) {
      expect(page.goto).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    }
  });

  // The normal 8s poll reaches the late recheck with a mounted but stale panel. Give foreground rendering a chance first.
  it('reads a matched empty Thread after activation without spending the reply recheck reload', async () => {
    vi.useFakeTimers();
    const profile = { active: 'own' };
    const { page, setHtml, click, reload } = leaseInProfile(browser(header + freshNoReply), profile, 'own', () => {
      setTimeout(() => setHtml(header + thread()), 100);
    });
    const start = Date.now();
    setTimeout(() => { profile.active = 'other'; }, 1);
    const result = expect(waitForReply(page, target, root, start + 10_000)).resolves.toMatchObject({ replyTs, ids: ['F1', 'F2'] });
    await vi.advanceTimersByTimeAsync(7999);
    expect(page.selectTab).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await result;
    expect(page.selectTab).toHaveBeenCalledExactlyOnceWith('own');
    expect(page.evaluateOnce).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(page.goto).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  // Losing the foreground again during each settle must neither extend the deadline nor replay the verified click.
  it('caps repeated visibility recovery at the reply deadline without replaying the click', async () => {
    vi.useFakeTimers();
    const profile = { active: 'own' };
    const loseForeground = () => { profile.active = 'other'; };
    const activations = [];
    const { page, click, reload } = leaseInProfile(browser(header + mainPrompt, dm), profile, 'own', () => {
      activations.push(Date.now());
      setTimeout(loseForeground, 100);
    });
    click.mockImplementation(loseForeground);
    const stop = Date.now() + 870;
    let timedOutAt;
    const result = expect(waitForReply(page, target, root, stop).catch(error => {
      timedOutAt = Date.now();
      throw error;
    })).rejects.toMatchObject({ hint: expect.stringContaining('did not display the verified original Thread') });
    await vi.runAllTimersAsync();
    await result;
    expect(timedOutAt).toBe(stop);
    expect(activations.length).toBeGreaterThan(1);
    expect(activations.every(time => time < stop)).toBe(true);
    expect(page.selectTab.mock.calls).toEqual(activations.map(() => ['own']));
    expect(click).toHaveBeenCalledExactlyOnceWith('reply_bar_count');
    expect(page.goto).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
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

  const heading = '资产编号（编号仅用于标识和检索资产，与生成内容无关） 11111111-2222-4333-8444-555555555555';
  const content = `${heading}\n\n---\n\ntest`;
  const otherMessage = `<div id="message-list_1700000000.000000" data-qa="virtual-list-item">${sender('UOTHER', 'someone')}<p data-qa="message-text">${content}</p></div>`;
  const ownMessage = `<div id="message-list_${root}" data-qa="virtual-list-item">${sender('UME', 'me')}<p data-qa="message-text">${content}</p><a class="c-timestamp" href="${link}"></a></div>`;
  const history = rows => `${header}<div data-qa="message_pane">${rows}</div>`;

  // Slow live history should be given the first window, and another sender's message does not count.
  it('waits for the message in the sending tab without reloading when it appears', async () => {
    vi.useFakeTimers();
    const { page, setHtml, reload } = browser(history(otherMessage), dm);
    const started = Date.now();
    setTimeout(() => setHtml(history(otherMessage + ownMessage)), 29_000);
    const check = expect(confirmBrowserSend(page, target, heading, started + 60_000)).resolves.toEqual({ messageTs: root, link });
    await vi.runAllTimersAsync();
    await check;
    expect(Date.now() - started).toBe(29_000);
    expect(reload).not.toHaveBeenCalled();
    expect(page.evaluateOnce).not.toHaveBeenCalled();
    expect(Page).not.toHaveBeenCalled();
  });

  // The Slack history can stay stale until a full reload, even on the correct route and account.
  it.each([
    ['confirms the original message', history(ownMessage), true],
    ['fails on a message from another sender', history(otherMessage), false],
  ])('%s after at most one reload of the same tab', async (_description, rows, confirmed) => {
    vi.useFakeTimers();
    const { page, setHtml, click, reload } = browser(header, dm);
    const evaluate = page.evaluate.getMockImplementation();
    page.evaluate.mockImplementation(async js => js === 'document.visibilityState' ? 'hidden' : evaluate(js));
    page.getActivePage = () => 'leased-dm';
    page.selectTab = vi.fn();
    reload.mockImplementationOnce(() => setTimeout(() => setHtml(rows), 27_000));
    const started = Date.now();
    const result = confirmBrowserSend(page, target, heading, started + 90_000);
    const check = confirmed ? expect(result).resolves.toEqual({ messageTs: root, link }) :
      expect(result).rejects.toMatchObject({ hint: 'The send result is unknown.' });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(page.evaluateOnce).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await check;
    const elapsed = Date.now() - started;
    if (confirmed) {
      expect(elapsed).toBeGreaterThanOrEqual(57_000);
      expect(elapsed).toBeLessThanOrEqual(57_500);
    } else expect(elapsed).toBe(60_000);
    expect(page.evaluateOnce).toHaveBeenCalledOnce();
    expect(page.selectTab).toHaveBeenCalledExactlyOnceWith('leased-dm');
    expect(reload).toHaveBeenCalledExactlyOnceWith(dm);
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.closeWindow).not.toHaveBeenCalled();
    expect(Page).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  // Both windows are limited by the overall deadline; never reload after it expires.
  it.each([29_000, 34_000])('respects the %ims overall deadline during send confirmation', async budget => {
    vi.useFakeTimers();
    const { page, reload } = browser(history(''), dm);
    const started = Date.now();
    const check = expect(confirmBrowserSend(page, target, heading, started + budget)).rejects.toMatchObject({
      hint: 'The send result is unknown.',
    });
    await vi.runAllTimersAsync();
    await check;
    expect(Date.now() - started).toBe(budget);
    expect(reload).toHaveBeenCalledTimes(budget > 30_000 ? 1 : 0);
    expect(Page).not.toHaveBeenCalled();
  });

  // Slack can populate the marker in the gap between the polling read and the refresh task.
  it('does not reload if the original message arrives before the refresh task', async () => {
    vi.useFakeTimers();
    const { page, setHtml, reload } = browser(history(''), dm);
    const evaluate = page.evaluateOnce.getMockImplementation();
    page.evaluateOnce.mockImplementationOnce(js => {
      setHtml(history(ownMessage));
      return evaluate(js);
    });
    const check = expect(confirmBrowserSend(page, target, heading, Date.now() + 60_000)).resolves.toEqual({ messageTs: root, link });
    await vi.runAllTimersAsync();
    await check;
    expect(page.evaluateOnce).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
  });

  // A scheduled refresh must not affect a different account or conversation.
  it.each(['account', 'DM'])('skips the scheduled reload if the %s changes before it runs', async changed => {
    vi.useFakeTimers();
    const { page, location, setHtml, reload } = browser(history(''), dm);
    const evaluate = page.evaluateOnce.getMockImplementation();
    page.evaluateOnce.mockImplementationOnce(async js => {
      const result = await evaluate(js);
      if (changed === 'DM') location.href = dm.replace('DTEST', 'DOTHER');
      else setHtml(history('').replace('TTEST-UME', 'TTEST-UOTHER'));
      return result;
    });
    const check = expect(confirmBrowserSend(page, target, heading, Date.now() + 60_000)).rejects.toThrow(/changed the workspace, account, or Bot DM/);
    await vi.runAllTimersAsync();
    await check;
    expect(page.evaluateOnce).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
  });

  // A known account mismatch or an ambiguous request is not a stale history condition.
  it.each([
    ['changed account', history(ownMessage).replace('TTEST-UME', 'TTEST-UOTHER'), /changed the workspace, account, or Bot DM/],
    ['duplicate request', history(ownMessage + ownMessage.replace(root, otherRoot)), /More than one Slack message/],
  ])('rejects a %s without attempting a reload', async (_description, html, error) => {
    const { page } = browser(html, dm);
    await expect(confirmBrowserSend(page, target, heading, deadline())).rejects.toThrow(error);
    expect(page.evaluateOnce).not.toHaveBeenCalled();
  });

  it('resolves the Bot name and activates only its own tab after navigation', async () => {
    const { page, location } = browser(header, dm);
    page.goto.mockImplementationOnce(async () => { location.href = dm; });
    const evaluate = page.evaluate.getMockImplementation();
    page.evaluate.mockImplementation(async js => js === 'document.visibilityState' ? 'hidden' : evaluate(js));
    page.getActivePage = () => 'leased-dm';
    page.selectTab = vi.fn();
    await expect(openBotDm(page, '@dot', deadline())).resolves.toMatchObject(target);
    expect(page.goto).toHaveBeenCalledExactlyOnceWith('https://app.slack.com/client');
    expect(page.selectTab).toHaveBeenCalledExactlyOnceWith('leased-dm');
  });

  // A Bridge navigation longer than the DOM budget must not skip verification of the correct DM.
  it('waits for the exact DM to hydrate after a slow navigation', async () => {
    vi.useFakeTimers();
    const { page, setHtml } = browser('', dm);
    const start = Date.now();
    page.goto.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 34_000));
      setTimeout(() => setHtml(header), 750);
    });
    const result = expect(openBotDm(page, dm, start + 65_000)).resolves.toMatchObject(target);
    await vi.runAllTimersAsync();
    await result;
    expect(page.goto).toHaveBeenCalledExactlyOnceWith(dm);
    expect(page.evaluateOnce).not.toHaveBeenCalled();
  });

  // Correct account is not sufficient if Slack has redirected to an unrelated conversation.
  it('reports a DM redirect without attempting to prepare or reload it', async () => {
    vi.useFakeTimers();
    const { page, location, reload } = browser(header, dm);
    page.goto.mockImplementationOnce(async () => { location.href = dm.replace('DTEST', 'DOTHER'); });
    const result = expect(openBotDm(page, dm, Date.now() + 65_000)).rejects.toMatchObject({
      hint: 'Slack did not stay on the requested conversation.',
    });
    await vi.runAllTimersAsync();
    await result;
    expect(page.evaluateOnce).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  // Slack can redirect to the right DM but defer rendering it when another run takes focus.
  it('activates its own tab once when the DM stays unrendered after navigation', async () => {
    vi.useFakeTimers();
    const { page, setHtml } = browser('', dm);
    const evaluate = page.evaluate.getMockImplementation();
    page.evaluate.mockImplementation(async js => js === 'document.visibilityState' ? 'hidden' : evaluate(js));
    page.evaluate.mockImplementationOnce(async () => 'visible'); // Still visible at the end of goto.
    page.getActivePage = () => 'leased-dm';
    page.selectTab = vi.fn(async () => { setHtml(header); });
    const verified = expect(openBotDm(page, dm, Date.now() + 20_000)).resolves.toMatchObject(target);
    await vi.runAllTimersAsync();
    await verified;
    expect(page.selectTab).toHaveBeenCalledExactlyOnceWith('leased-dm');
  });

  // The chosen file's download action mounts on hover, even when this tab is not in the foreground.
  it('hovers only the verified file with a tab-scoped move before reading the action', async () => {
    const { page, scroll, setHtml } = browser(header + thread(image('F1') + thumbnail('F2')));
    page.cdp.mockImplementationOnce(async () => setHtml(header + thread()));
    const stop = deadline();
    await downloadReplyFile(page, target, root, replyTs, 'F2', stop);
    expect(scroll).toHaveBeenCalledExactlyOnceWith('F2');
    expect(page.cdp).toHaveBeenCalledExactlyOnceWith('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 50, y: 80 });
    expect(readBrowserImage).toHaveBeenCalledWith(page, 'https://files.slack.com/files-pri/TTEST-F2/download/image.png', 'F2', stop);
  });

  it('does not move the pointer for a file outside the first verified reply', async () => {
    const { page, scroll } = browser(header + thread());
    await expect(downloadReplyFile(page, target, root, '1700000000.000005', 'F3', deadline())).rejects.toThrow(/verified Slack reply/);
    expect(scroll).not.toHaveBeenCalled();
    expect(page.cdp).not.toHaveBeenCalled();
  });

  it('does not activate an untrusted image download link', async () => {
    const { page } = browser(header + thread(image('F1', 'files.slack.com.example')));
    readBrowserImage.mockClear();
    await expect(downloadReplyFile(page, target, root, replyTs, 'F1', Date.now() + 100)).rejects.toThrow(/original Slack image download link/);
    expect(readBrowserImage).not.toHaveBeenCalled();
  });
});
