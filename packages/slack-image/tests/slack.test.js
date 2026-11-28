import { load } from 'cheerio';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { confirmBrowserSend, downloadReplyFile, openBotDm, parseMessageLink, waitForReply } from '../src/slack.js';

import { readBrowserImage } from '../src/browser-file.js';
vi.mock('../src/browser-file.js', () => ({ readBrowserImage: vi.fn(async () => ({ name: 'image.png', bytes: Buffer.from('test') })) }));

const target = { teamId: 'TTEST', channelId: 'DTEST', userId: 'UME', botName: 'dot' };
const root = '1700000000.000001';
const prefix = `DTEST-${root}-thread-list-Thread_`;
const replyTs = '1700000000.000004';
const dm = 'https://app.slack.com/client/TTEST/DTEST';
const link = 'https://team.slack.com/archives/DTEST/p1700000000000001';
const deadline = () => Date.now() + 4000;

function browser(html) {
  const $ = load(html);
  const wrap = node => node && ({
    get id() { return $(node).attr('id') ?? ''; },
    get textContent() { return $(node).text(); },
    get href() { return $(node).attr('href'); },
    classList: { contains: name => $(node).hasClass(name) },
    getAttribute: name => $(node).attr(name) ?? null,
    getClientRects: () => [{}],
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
  const evaluate = async js => runInNewContext(js, { document, location: new URL(dm), URL, getComputedStyle: () => ({ visibility: 'visible' }) });
  return { page: { evaluate, evaluateOnce: vi.fn(evaluate), goto: vi.fn(), hover: vi.fn() } };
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

  it('refuses a Thread with a root posted by another person', async () => {
    const { page } = browser(header + thread(image('F1'), 'UOTHER'));
    await expect(waitForReply(page, target, root, deadline())).rejects.toThrow(/logged into this Chrome profile/i);
  });

  // The request marker must match a message in the main pane authored by the logged-in user.
  it('correlates the same prompt to the root that has this request ID', async () => {
    const otherRoot = `<div id="message-list_1700000000.000000" data-qa="virtual-list-item">${sender('UOTHER', 'someone')}<p data-qa="message-text">请求编号 my-id test</p></div>`;
    const ownRoot = `<div id="message-list_${root}" data-qa="virtual-list-item">${sender('UME', 'me')}<p data-qa="message-text">请求编号 my-id test</p><a class="c-timestamp" href="${link}"></a></div>`;
    const { page } = browser(`${header}<div data-qa="message_pane">${otherRoot}${ownRoot}</div>`);
    await expect(confirmBrowserSend(page, target, 'my-id', deadline())).resolves.toEqual({ messageTs: root, link });
  });

  it('resolves the Bot name and activates only the assigned tab when it is hidden', async () => {
    const { page } = browser(header);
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
