import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sendPrompt } from '../src/composer.js';
import { prepareDestination, prepareUploads, saveImage } from '../src/files.js';
import { confirmBrowserSend, downloadReplyFile, openBotDm, openLinkedDm, waitForReply } from '../src/slack.js';
import { generateImages, recoverImages } from '../src/workflow.js';

vi.mock('../src/composer.js', () => ({ sendPrompt: vi.fn() }));
vi.mock('../src/files.js', () => ({ prepareDestination: vi.fn(), prepareUploads: vi.fn(), saveImage: vi.fn() }));
vi.mock('../src/slack.js', () => ({ confirmBrowserSend: vi.fn(), conversationUrl: () => 'https://app.slack.com/client/TTEST/DTEST',
  downloadReplyFile: vi.fn(), openBotDm: vi.fn(), openLinkedDm: vi.fn(), waitForReply: vi.fn() }));

const target = { teamId: 'TTEST', channelId: 'DTEST', botName: 'dot', userId: 'UME' };
const ref = { channelId: 'DTEST', messageTs: '1700000000.000001', url: 'https://team.slack.com/messages/DTEST/p1700000000000001', link: 'https://team.slack.com/archives/DTEST/p1700000000000001' };
const options = { timeout: 420, op: '/out', bot: 'dot', paths: [], prompt: 'a cat' };
function chrome(preferred = 'old-tab') {
  let selected;
  let sequence = 0;
  return {
    evaluate() {}, evaluateOnce() {}, hover() {},
    getActivePage: () => selected,
    tabs: vi.fn(async () => preferred ? [{ page: preferred }] : []),
    // A fresh Page instance may have no active binding; the first newTab on a cold
    // lease can claim an existing physical tab. Only selectTab sets the local binding.
    newTab: vi.fn(async () => { preferred = preferred ? `fresh-${++sequence}` : 'warm-tab'; return preferred; }),
    selectTab: vi.fn(async id => { selected = preferred = id; }),
    closeTab: vi.fn(async () => {}),
  };
}
const image = id => ({ name: `${id}.png`, bytes: Buffer.from(id) });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Node network must not be used'); }));
  prepareDestination.mockResolvedValue('/out');
  prepareUploads.mockResolvedValue([]);
  openBotDm.mockResolvedValue(target);
  openLinkedDm.mockResolvedValue(target);
  waitForReply.mockResolvedValue({ replyTs: '1700000000.000002', botUserId: 'UBOT', ids: ['F1', 'F2'] });
  downloadReplyFile.mockImplementation(async (_page, _target, _root, _reply, fileId) => image(fileId));
  saveImage.mockImplementation(async ({ name, bytes }) => ({ path: `/out/${name}`, bytes: bytes.length, mimetype: 'image/png' }));
});
afterEach(() => vi.unstubAllGlobals());

it('uses the same browser-only download pipeline for identical concurrent prompts and read-only recovery', async () => {
  sendPrompt.mockResolvedValue('unknown'); // Confirmation must be read-only even if the click acknowledgement is lost.
  confirmBrowserSend.mockImplementation(async (_page, _target, id) => ({ messageTs: id, link: `https://team.slack.com/archives/DTEST/${id}` }));
  const a = chrome(), b = chrome(), c = chrome();
  await Promise.all([generateImages(a, options), generateImages(b, options), recoverImages(c, ref, options)]);
  const ids = confirmBrowserSend.mock.calls.map(([, , id]) => id);
  expect(new Set(ids).size).toBe(2);
  for (const [page, _target, id] of confirmBrowserSend.mock.calls) {
    expect(sendPrompt.mock.calls.find(([sent]) => sent === page)[1].prompt).toContain(id);
    expect(waitForReply.mock.calls.find(([waiting]) => waiting === page)[2]).toBe(id);
  }
  expect(sendPrompt).toHaveBeenCalledTimes(2);
  expect(openLinkedDm).toHaveBeenCalledWith(c, ref, expect.any(Number));
  expect(waitForReply).toHaveBeenCalledWith(c, target, ref.messageTs, expect.any(Number));
  expect(downloadReplyFile.mock.calls.filter(([page]) => page === c).map(call => call[4])).toEqual(['F1', 'F2']);
  expect(c.newTab).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

// Simulate two requests on the same profile, starting from a cold automation lease.
it('selects a physically fresh tab before preparing each generate and only closes those tabs', async () => {
  const page = chrome(null);
  const opened = [], sent = [];
  openBotDm.mockImplementation(async active => { opened.push(active.getActivePage()); return target; });
  sendPrompt.mockImplementation(async active => { sent.push(active.getActivePage()); return 'clicked'; });
  confirmBrowserSend.mockResolvedValue(ref);
  await generateImages(page, options);
  await generateImages(page, options);
  expect(opened).toEqual(['fresh-1', 'fresh-2']);
  expect(sent).toEqual(opened);
  expect(page.selectTab.mock.calls).toEqual([['fresh-1'], ['warm-tab'], ['fresh-2'], ['warm-tab']]);
  expect(page.closeTab.mock.calls).toEqual([['fresh-1'], ['fresh-2']]);
  expect(page.newTab).toHaveBeenCalledTimes(3);
});

// An unconfirmed click leaves the sending tab open and identifies the exact request for manual recovery.
it('does not close the send tab or send again without confirmation', async () => {
  const page = chrome();
  sendPrompt.mockResolvedValue('unknown');
  confirmBrowserSend.mockRejectedValue(new Error('pending'));
  await expect(generateImages(page, options)).rejects.toMatchObject({
    hint: expect.stringMatching(/Look for request [0-9a-f-]{36} in .* Do not resend blindly\./),
  });
  expect(page.getActivePage()).toBe('fresh-1');
  expect(page.closeTab).not.toHaveBeenCalled();
  expect(sendPrompt).toHaveBeenCalledOnce();
  expect(waitForReply).not.toHaveBeenCalled();
});

// Reusing the warm tab or silently switching to a replacement must not reach the composer.
it.each(['duplicate', 'lost'])('stops before sending when the fresh tab is %s', async condition => {
  const page = chrome();
  if (condition === 'duplicate') page.newTab.mockResolvedValueOnce('old-tab');
  else openBotDm.mockImplementationOnce(async active => { await active.selectTab('replacement-tab'); return target; });
  await expect(generateImages(page, options)).rejects.toThrow(/fresh Slack tab/);
  expect(sendPrompt).not.toHaveBeenCalled();
  expect(page.closeTab).not.toHaveBeenCalled();
});

// Reject incomplete bridges before any output directory is prepared.
it.each(['evaluate', 'evaluateOnce', 'hover'])('requires the browser method %s', async method => {
  const page = chrome();
  delete page[method];
  await expect(recoverImages(page, ref, options)).rejects.toThrow(/OpenCLI Browser Bridge/);
  expect(prepareDestination).not.toHaveBeenCalled();
});

it('preserves the original link and the already collected file if a later download fails', async () => {
  const first = image('F1');
  downloadReplyFile.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('uncertain download'));
  await expect(recoverImages(chrome(), ref, options)).rejects.toMatchObject({
    hint: expect.stringContaining(`Already saved: "/out/F1.png". To recover, run: opencli slack-image wait '${ref.link}'`),
  });
  // Only the successful download forwards its name and bytes to the destination.
  expect(saveImage).toHaveBeenCalledExactlyOnceWith(first, '/out');
  expect(sendPrompt).not.toHaveBeenCalled();
});
