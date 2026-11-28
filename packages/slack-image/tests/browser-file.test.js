import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBrowserImage } from '../src/browser-file.js';

const link = 'https://files.slack.com/files-pri/TTEST-FIMG/download/%E5%9B%BE.png?sig=private';
const limit = 64 * 1024 * 1024;
const chunk = 128 * 1024;
const deadline = () => Date.now() + 5000;

function browser(fetch, { origin = 'https://app.slack.com', team = 'TTEST', signedIn = true } = {}) {
  const window = {};
  const location = { origin, pathname: `/client/${team}/DTEST` };
  const avatar = { getClientRects: () => [1], getAttribute: () => `https://ca.slack-edge.com/${team}-UTEST-avatar.png` };
  const document = { querySelectorAll: () => signedIn ? [avatar] : [] };
  const getComputedStyle = () => ({ visibility: 'visible' });
  const run = js => Function('window', 'location', 'document', 'getComputedStyle', 'fetch', `return ${js}`)(
    window, location, document, getComputedStyle, fetch,
  );
  return { window, page: { evaluateOnce: vi.fn(run), evaluate: vi.fn(run) } };
}

afterEach(() => vi.useRealTimers());

describe('readBrowserImage', () => {
  // Run both sides of the bridge and measure the actual wire chunks, including the short tail.
  it('reads the original bytes in bounded chunks via one credentialed fetch and cleans up', async () => {
    const bytes = Buffer.alloc(chunk * 2 + 7);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    const fetch = vi.fn(async () => new Response(bytes, { headers: { 'content-length': bytes.length } }));
    const { page, window } = browser(fetch);
    const wire = [];
    const run = page.evaluate.getMockImplementation();
    page.evaluate.mockImplementation(async js => {
      const data = await run(js);
      if (typeof data === 'string') wire.push(Buffer.from(data, 'base64').length);
      return data;
    });

    const result = await readBrowserImage(page, link, 'FIMG', deadline());
    expect(result.name).toBe('图.png');
    expect(result.bytes.equals(bytes)).toBe(true);
    expect(wire).toEqual([chunk, chunk, 7]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(link, {
      credentials: 'include', redirect: 'error', signal: expect.any(AbortSignal),
    });
    expect(page.evaluateOnce).toHaveBeenCalledTimes(1);
    expect(Object.getOwnPropertyNames(window)).toEqual([]);
  });

  // Neither a missing Content-Length nor a false declaration can bypass byte-count validation.
  it.each([
    ['oversized declaration', () => new Response('x', { headers: { 'content-length': limit + 1 } }), /64 MiB/],
    ['oversized stream', () => {
      const block = new Uint8Array(1024 * 1024);
      let remaining = 65;
      return new Response(new ReadableStream({ pull(controller) {
        if (remaining-- > 0) controller.enqueue(block);
        else controller.close();
      } }));
    }, /64 MiB/],
    ['truncated body', () => new Response('x', { headers: { 'content-length': 2 } }), /length/],
    ['partial response', () => new Response('x', { status: 206 }), /Could not read/],
  ])('rejects %s without transferring bytes', async (_case, response, expected) => {
    const fetch = vi.fn(async () => response());
    const { page, window } = browser(fetch);
    await expect(readBrowserImage(page, link, 'FIMG', deadline())).rejects.toThrow(expected);
    expect(page.evaluate).toHaveBeenCalledTimes(1); // Only cleanup, not a chunk read.
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(Object.getOwnPropertyNames(window)).toEqual([]);
  });

  // Reject malformed or out-of-scope URLs before executing anything in the page.
  it.each([
    link.replace('files.slack.com', 'files.slack.com.example.org'),
    link.replace('https:', 'http:'),
    link.replace('TTEST-FIMG', 'TTEST-FOTHER'),
    link.replace('TTEST-FIMG', 'XTEST-FIMG'),
    link.replace('/download/', '/thumbnail/'),
  ])('rejects disallowed download URLs', async input => {
    const { page } = browser(vi.fn());
    await expect(readBrowserImage(page, input, 'FIMG', deadline())).rejects.toThrow('Invalid original Slack image download link.');
    expect(page.evaluateOnce).not.toHaveBeenCalled();
  });

  // A valid file URL alone must not initiate a fetch outside the signed-in matching workspace.
  it.each([{ origin: 'https://example.org' }, { team: 'TOTHER' }, { signedIn: false }])(
    'does not fetch from the wrong browser context (%j)', async context => {
      const fetch = vi.fn();
      const { page } = browser(fetch, context);
      await expect(readBrowserImage(page, link, 'FIMG', deadline())).rejects.toThrow('signed-in Slack workspace');
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  // A readback failure must not leak bridge details or leave the fetched bytes in the page.
  it('redacts bridge errors and cleans up after failed readback', async () => {
    const { page, window } = browser(async () => new Response('image bytes'));
    page.evaluate.mockRejectedValueOnce(new Error(`${link} header image bytes`));
    await expect(readBrowserImage(page, link, 'FIMG', deadline())).rejects.toThrow(/^Could not read the original Slack image in Chrome\.$/);
    expect(Object.getOwnPropertyNames(window)).toEqual([]);
  });

  // The page must abort a pending fetch even if the bridge never delivers its acknowledgement.
  it('enforces the wall deadline and aborts in the browser', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn((_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const { page, window } = browser(fetch);
    const run = page.evaluateOnce.getMockImplementation();
    page.evaluateOnce.mockImplementation(js => { void run(js); return new Promise(() => {}); });
    page.evaluate.mockImplementation(() => new Promise(() => {}));
    const failure = expect(readBrowserImage(page, link, 'FIMG', Date.now() + 50)).rejects.toThrow(/Timed out/);
    await vi.advanceTimersByTimeAsync(51);
    await failure;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(Object.getOwnPropertyNames(window)).toEqual([]);
  });
});
