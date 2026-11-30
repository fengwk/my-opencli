import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateCommand } from '../generate.js';
import { sendPrompt } from '../src/composer.js';
import { prepareDestination, prepareUploads, saveImage } from '../src/files.js';
import { confirmBrowserSend, downloadReplyFile, openBotDm, openLinkedDm, waitForReply } from '../src/slack.js';
import { generateImages, recoverImages } from '../src/workflow.js';

vi.mock('../src/composer.js', () => ({ sendPrompt: vi.fn() }));
vi.mock('../src/files.js', () => ({ prepareDestination: vi.fn(), prepareUploads: vi.fn(), saveImage: vi.fn() }));
vi.mock('../src/slack.js', () => ({ confirmBrowserSend: vi.fn(), conversationUrl: ({ channelId }) => `https://app.slack.com/client/TTEST/${channelId}`,
  downloadReplyFile: vi.fn(), openBotDm: vi.fn(), openLinkedDm: vi.fn(), waitForReply: vi.fn() }));

const target = { teamId: 'TTEST', channelId: 'DTEST', botName: 'dot', userId: 'UME' };
const ref = { channelId: 'DTEST', messageTs: '1700000000.000001', url: 'https://team.slack.com/messages/DTEST/p1700000000000001', link: 'https://team.slack.com/archives/DTEST/p1700000000000001' };
const options = { timeout: 420, op: '/out', bot: 'dot', paths: [], prompt: 'a cat' };
// Do not expose tab management methods: the host owns the tab lifecycle.
const chrome = () => ({ evaluate() {}, evaluateOnce() {}, cdp() {} });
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

it('uses ephemeral leases and keeps concurrent DMs and read-only recovery on their assigned pages', async () => {
  expect(generateCommand.siteSession).toBe('ephemeral');
  sendPrompt.mockResolvedValue('unknown'); // Confirmation must not send again if the click acknowledgement is lost.
  const other = { ...target, channelId: 'DOTHER', botName: 'other' };
  openBotDm.mockImplementation(async (_page, bot) => bot === 'other' ? other : target);
  confirmBrowserSend.mockImplementation(async (_page, dm, heading) => ({ messageTs: heading, link: `https://team.slack.com/archives/${dm.channelId}/${heading}` }));
  const a = chrome(), b = chrome(), c = chrome();
  await Promise.all([generateImages(a, options), generateImages(b, { ...options, bot: 'other' }), recoverImages(c, ref, options)]);
  const headings = confirmBrowserSend.mock.calls.map(([, , heading]) => heading);
  expect(new Set(headings).size).toBe(2);
  for (const [page, _target, heading] of confirmBrowserSend.mock.calls) {
    expect(heading).toMatch(/^资产编号（编号仅用于标识和检索资产，与生成内容无关） [a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
    expect(sendPrompt.mock.calls.find(([sent]) => sent === page)[1].prompt).toBe(`${heading}\n\n---\n\na cat`);
    expect(waitForReply.mock.calls.find(([waiting]) => waiting === page)[2]).toBe(heading);
  }
  expect(sendPrompt).toHaveBeenCalledTimes(2);
  expect(sendPrompt).toHaveBeenCalledWith(a, expect.objectContaining({ identity: target }));
  expect(sendPrompt).toHaveBeenCalledWith(b, expect.objectContaining({ identity: other }));
  expect(openLinkedDm).toHaveBeenCalledWith(c, ref, expect.any(Number));
  expect(waitForReply).toHaveBeenCalledWith(c, target, ref.messageTs, expect.any(Number));
  expect(downloadReplyFile.mock.calls.filter(([page]) => page === c).map(call => call[4])).toEqual(['F1', 'F2']);
  expect(fetch).not.toHaveBeenCalled();
});

// An unconfirmed click identifies the exact request for manual recovery, without sending again.
it('does not send again without confirmation', async () => {
  const page = chrome();
  sendPrompt.mockResolvedValue('unknown');
  confirmBrowserSend.mockRejectedValue(new Error('pending'));
  await expect(generateImages(page, options)).rejects.toMatchObject({
    hint: expect.stringMatching(/Look for asset [0-9a-f-]{36} in .* Do not resend blindly\./),
  });
  expect(sendPrompt).toHaveBeenCalledOnce();
  expect(waitForReply).not.toHaveBeenCalled();
});

// Reject incomplete bridges before any output directory is prepared.
it.each(['evaluate', 'evaluateOnce', 'cdp'])('requires the browser method %s', async method => {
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
