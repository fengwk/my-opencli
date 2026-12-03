import { runInNewContext } from 'node:vm';
import { SessionLeaseRevokedError, TimeoutError } from '@jackwener/opencli/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendPrompt } from '../src/composer.js';

const url = 'https://app.slack.com/client/T123/D123';
const identity = { teamId: 'T123', userId: 'U123' };
const avatarUrl = 'https://ca.slack-edge.com/T123-U123-avatar';
const image = { path: '/local/example.png', name: 'example.png' };
const options = () => ({ url, identity, deadline: Date.now() + 120_000, prompt: 'A "blue"\nbox' });
const actionIs = (js, action) => typeof js === 'string' && js.includes(`"action":"${action}"`);
const actions = (page, action) => [...page.evaluate.mock.calls, ...page.evaluateOnce.mock.calls].filter(([js]) => actionIs(js, action));
const normalize = text => text.replace(/\s+/g, ' ').trim();

// Advance the same virtual clock in both the host and the serialized DOM checks.
vi.mock('node:timers/promises', () => ({ setTimeout: async ms => vi.setSystemTime(Date.now() + ms) }));
beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => vi.useRealTimers());

// A synthetic Slack DM composer. It encodes what real Slack and Chrome were observed to do:
// a trusted Backspace clears a selection and disables Send, a key event without its virtual key code is dropped,
// native typing is accepted at once, and a leftover draft or attachment survives a reload.
function syntheticPage() {
  const state = {
    href: url, visibility: 'visible', avatar: avatarUrl, editorCount: 1, text: '', files: [],
    focused: false, selection: null, clicks: 0, clicksOnSibling: 0, typed: [], keys: [], deletes: 0,
    reloads: 0, timeOrigin: 1, uploads: [], hydrate: null, sendBlocked: false, buttonHidden: false,
  };
  const sendEnabled = () => normalize(state.text) !== '' && state.files.every(Boolean) && !state.sendBlocked;
  const visible = { getClientRects: () => [{}] };
  const attributes = new Map();
  const containerSelector = '.workspace__primary_view_footer [data-qa="message_input_container"]';
  const input = { setAttribute: (name, value) => attributes.set(name, value), matches: () => false, multiple: true };
  const button = {
    getClientRects: () => state.buttonHidden ? [] : [{}],
    matches: selector => selector === ':disabled' && !sendEnabled(),
    getAttribute: () => null,
    click() { state.clicks++; },
  };
  const sibling = {
    ...visible,
    matches: () => false,
    getAttribute: name => name === 'aria-disabled' && state.sibling === 'disabled' ? 'true' : null,
    click() { state.clicksOnSibling++; },
  };
  const galleryItem = label => ({
    firstElementChild: { getAttribute: name => name === 'aria-label' ? label : null },
    querySelectorAll: selector => selector !== 'button' || state.noRemoveButton ? [] : [{
      classList: { contains: name => name === 'p-multi_file_upload__file_status_btn' },
      getAttribute: name => name === 'aria-label' ? 'Remove file' : null,
      click() { state.files.splice(state.files.indexOf(label), 1); },
    }],
  });
  const container = {
    querySelectorAll(selector) {
      switch (selector) {
        case 'button[data-qa="texty_send_button"]': return state.sibling ? [sibling, button] : [button];
        case 'input[data-qa="file_upload"][type="file"]': return [input];
        case '[data-qa="multi-file-upload-gallery"] > *': return state.files.map(galleryItem);
        default: throw new Error(`Unknown container selector: ${selector}`);
      }
    },
  };
  const editor = {
    ...visible,
    get innerText() { return state.text; },
    closest: selector => selector === containerSelector ? container : null,
    focus() { document.activeElement = editor; state.focused = true; },
  };
  const avatar = { ...visible, getAttribute: () => state.avatar };
  const document = {
    get visibilityState() { return state.visibility; },
    querySelectorAll(selector) {
      if (selector === '[data-qa="user-button"] img') return [avatar];
      if (selector === `${containerSelector} [data-qa="texty_input"][contenteditable="true"]`) return Array(state.editorCount).fill(editor);
      throw new Error(`Unknown document selector: ${selector}`);
    },
    createRange: () => ({ collapsed: false, selectNodeContents() {}, collapse() { this.collapsed = true; } }),
    getSelection: () => ({ removeAllRanges() {}, addRange(range) { state.selection = range.collapsed ? 'end' : 'all'; } }),
    execCommand(command) {
      if (command !== 'delete' || state.ignoreDelete || state.selection !== 'all' || document.activeElement !== editor) return false;
      state.deletes++;
      state.text = '';
      return true;
    },
  };
  const location = {
    get href() { return state.href; },
    reload() { state.reloads++; state.timeOrigin++; state.focused = false; state.selection = null; state.onReload?.(state); },
  };
  const evaluate = js => {
    if (state.hydrate && Date.now() >= state.hydrate.at) {
      state.text = state.hydrate.text;
      state.hydrate = null;
    }
    return runInNewContext(js, {
      document, location, URL, getComputedStyle: () => ({ visibility: 'visible' }),
      setTimeout: run => { state.beforeTimer?.(); run(); },
      performance: { get timeOrigin() { return state.timeOrigin; } },
      Date: { now: () => state.now ?? Date.now() },
    });
  };
  const page = {
    goto: vi.fn(async () => {}),
    getActivePage: vi.fn(() => 'assigned-slack-tab'),
    selectTab: vi.fn(async () => { state.visibility = 'visible'; }),
    evaluate: vi.fn(async js => evaluate(js)),
    evaluateOnce: vi.fn(async js => evaluate(js)),
    cdp: vi.fn(async (method, params) => {
      if (method !== 'Input.dispatchKeyEvent') return;
      state.keys.push(params);
      if (params.type !== 'keyDown' || params.key !== 'Backspace' || params.windowsVirtualKeyCode !== 8) return;
      if (state.ignoreTrustedKeys || !state.focused) return;
      state.text = state.selection === 'all' ? '' : state.text.slice(0, -1);
    }),
    nativeType: vi.fn(async text => {
      if (!state.focused) return;
      state.typed.push(text);
      state.text = (state.selection === 'all' ? '' : state.text) + text;
      state.selection = 'end';
      state.onType?.(state);
    }),
    setFileInput: vi.fn(async (paths, selector) => {
      if (selector !== `input[data-opencli-slack-upload="${attributes.get('data-opencli-slack-upload')}"]`) throw new Error('File input was not scoped');
      state.uploads.push(paths);
      state.files.push(...paths.map(path => path.split('/').pop()));
    }),
  };
  return { page, state, evaluate };
}

describe('Slack DM composer', () => {
  // An automation DM may restore an old draft when OpenCLI reuses a tab.
  it('clears an earlier draft and attachment, types natively, and sends once', async () => {
    const { page, state } = syntheticPage();
    state.text = 'earlier prompt';
    state.files = ['old.png'];
    const args = options();
    await expect(sendPrompt(page, args)).resolves.toBe('clicked');
    expect(state.files).toEqual([]);
    expect(state.text).toBe(args.prompt);
    expect(state.typed).toEqual([args.prompt]);
    expect(state.clicks).toBe(1);
    expect(state.reloads).toBe(0);
    expect(page.goto).not.toHaveBeenCalled();
    // Real Chrome drops a Backspace without its virtual key code, which cleared nothing in Slack.
    expect(state.keys.filter(event => event.type === 'keyDown')).toEqual([expect.objectContaining({ key: 'Backspace', windowsVirtualKeyCode: 8 })]);
  });

  it('types into an empty composer without pressing any key', async () => {
    const { page, state } = syntheticPage();
    await expect(sendPrompt(page, options())).resolves.toBe('clicked');
    expect(state.keys).toEqual([]);
    expect(state.deletes).toBe(0);
  });

  // Replay Slack's observed rewrites through fill, attachment marking, readiness and the atomic Send.
  it.each([
    ['CJK quotes', '测试引号：大字“哈尔滨站”与"长白山"和「天池」', '测试引号：大字“哈尔滨站“与”长白山“和「天池」'],
    ['mixed quotes and apostrophes', `单引号'测试'与‘测试’，英文 don't，破折号--与—，省略号...与…，标准"quote"英文`,
      '单引号‘测试‘与’测试’，英文 don’t，破折号--与—，省略号...与…，标准“quote”英文'],
  ])('sends after Slack rewrites %s', async (_, prompt, rewritten) => {
    const { page, state } = syntheticPage();
    state.onType = current => { current.text = rewritten; };
    await expect(sendPrompt(page, { ...options(), prompt, uploads: [image] })).resolves.toBe('clicked');
    expect(state.typed).toEqual([prompt]);
    expect(state.text).toBe(rewritten);
    expect(state.uploads).toEqual([[image.path]]);
    expect(state.clicks).toBe(1);
    expect(state.reloads).toBe(0);
  });

  // The selection-and-delete fallback covers an editor that ignores keyboard input.
  it('falls back to deleting the selection when keyboard input does not clear', async () => {
    const { page, state } = syntheticPage();
    state.text = 'earlier prompt';
    state.ignoreTrustedKeys = true;
    await expect(sendPrompt(page, options())).resolves.toBe('clicked');
    expect(state.deletes).toBe(1);
    expect(state.text).toBe(options().prompt);
    expect(state.reloads).toBe(0);
  });

  // A draft synced from the server can arrive just after the DM renders, so an empty first read is not enough.
  it('clears a draft that Slack hydrates after the composer first looks empty', async () => {
    const { page, state } = syntheticPage();
    state.hydrate = { at: Date.now() + 1_500, text: 'late synced draft' };
    await expect(sendPrompt(page, options())).resolves.toBe('clicked');
    expect(state.text).toBe(options().prompt);
    expect(state.typed).toEqual([options().prompt]);
    expect(state.keys.filter(event => event.type === 'keyDown')).toHaveLength(1);
  });

  it('removes every leftover attachment', async () => {
    const { page, state } = syntheticPage();
    state.files = ['a.png', 'b.png'];
    await expect(sendPrompt(page, options())).resolves.toBe('clicked');
    expect(state.files).toEqual([]);
  });

  it('stops before typing when a leftover attachment has no Remove control', async () => {
    const { page, state } = syntheticPage();
    state.files = ['a.png'];
    state.noRemoveButton = true;
    const result = sendPrompt(page, options());
    await expect(result).rejects.toThrow(/Remove file control/);
    await expect(result).rejects.toMatchObject({ hint: 'No message was sent.' });
    expect(state.typed).toEqual([]);
    expect(state.clicks).toBe(0);
  });

  // After one reload the same cleanup is tried again; a composer that still cannot be cleared stops the run.
  it('stops without typing or sending when the composer cannot be cleared', async () => {
    const { page, state } = syntheticPage();
    state.text = 'earlier prompt';
    state.ignoreTrustedKeys = true;
    state.ignoreDelete = true;
    const result = sendPrompt(page, options());
    await expect(result).rejects.toThrow(/kept an earlier draft/);
    await expect(result).rejects.toMatchObject({ hint: 'No message was sent.' });
    expect(state.reloads).toBe(1);
    expect(state.typed).toEqual([]);
    expect(state.clicks).toBe(0);
  });

  it('attaches the requested files after clearing the old ones', async () => {
    const { page, state } = syntheticPage();
    state.files = ['old.png'];
    const args = { ...options(), uploads: [image] };
    await expect(sendPrompt(page, args)).resolves.toBe('clicked');
    expect(state.files).toEqual([image.name]);
    expect(state.uploads).toEqual([[image.path]]);
    expect(page.setFileInput).toHaveBeenCalledTimes(1);
    expect(state.clicks).toBe(1);
  });

  // Slack shows an unnamed preview first and enables Send only after the upload finishes.
  it('waits for Send while Slack finishes uploading', async () => {
    const { page, state, evaluate } = syntheticPage();
    const args = { ...options(), uploads: [image] };
    const attach = page.setFileInput.getMockImplementation();
    page.setFileInput.mockImplementationOnce(async (...params) => {
      await attach(...params);
      state.files = [null];
      state.sendBlocked = true;
      page.evaluate.mockImplementationOnce(async js => {
        const result = evaluate(js);
        expect(result).toBe('wait:files');
        state.files = [image.name];
        return result;
      }).mockImplementationOnce(async js => {
        const result = evaluate(js);
        expect(result).toBe('wait:send-disabled');
        state.sendBlocked = false;
        return result;
      });
    });
    await expect(sendPrompt(page, args)).resolves.toBe('clicked');
    expect(state.clicks).toBe(1);
    expect(actions(page, 'send')).toHaveLength(1);
  });

  // The unacknowledged upload may or may not have attached the file; clearing first makes the retry idempotent.
  it('reloads and prepares again after an unacknowledged upload', async () => {
    const { page, state } = syntheticPage();
    const args = { ...options(), uploads: [image] };
    const attach = page.setFileInput.getMockImplementation();
    page.setFileInput.mockImplementationOnce(async (...params) => {
      await attach(...params);
      throw new Error('lost reply after upload');
    });
    await expect(sendPrompt(page, args)).resolves.toBe('clicked');
    expect(page.setFileInput).toHaveBeenCalledTimes(2);
    expect(state.files).toEqual([image.name]);
    expect(state.reloads).toBe(1);
    expect(state.clicks).toBe(1);
  });

  // Another client can sync a different draft while preparing; never reload and clear it.
  it('leaves a synced draft intact if it replaces the typed prompt', async () => {
    const { page, state } = syntheticPage();
    state.onType = current => { current.text = '😀 “长”'; };
    const result = sendPrompt(page, { ...options(), prompt: '😀\n"站"' });
    await expect(result).rejects.toThrow('at character 4: expected "站" U+7AD9, Slack shows "长" U+957F. Nearby text:');
    await expect(result).rejects.toMatchObject({ hint: expect.stringMatching(/^No message was sent\. If /) });
    expect(state.reloads).toBe(0);
    expect(state.typed).toHaveLength(1);
    expect(state.text).toBe('😀 “长”');
    expect(state.clicks).toBe(0);
  });

  it('retries once if typing left the composer empty', async () => {
    const { page, state } = syntheticPage();
    state.onType = current => { if (!current.reloads) current.text = ''; };
    await expect(sendPrompt(page, options())).resolves.toBe('clicked');
    expect(state.reloads).toBe(1);
    expect(state.typed).toHaveLength(2);
    expect(state.clicks).toBe(1);
  });

  // Also detect sync that arrives after the first text check but before attaching files.
  it('does not upload into a changed composer', async () => {
    const { page, state, evaluate } = syntheticPage();
    page.evaluateOnce.mockImplementation(async js => {
      if (actionIs(js, 'mark')) state.text = 'another draft';
      return evaluate(js);
    });
    await expect(sendPrompt(page, { ...options(), uploads: [image] })).rejects.toThrow(
      'at character 1: expected "A" U+0041, Slack shows "a" U+0061.',
    );
    expect(state.text).toBe('another draft');
    expect(page.setFileInput).not.toHaveBeenCalled();
    expect(state.reloads).toBe(0);
    expect(state.clicks).toBe(0);
  });

  // A failed diagnostic read must not obscure the refusal or cause a retry.
  it('falls back to the generic draft error if a read after readiness fails', async () => {
    const { page, state, evaluate } = syntheticPage();
    let diagnosticReads = 0;
    page.evaluate.mockImplementation(async js => {
      if (actionIs(js, 'ready')) state.text += ' extra';
      else if (state.text.endsWith(' extra') && actionIs(js, 'read')) {
        diagnosticReads++;
        throw new Error('connection lost');
      }
      return evaluate(js);
    });
    await expect(sendPrompt(page, options())).rejects.toThrow(/no longer held exactly/);
    expect(diagnosticReads).toBe(1);
    expect(state.reloads).toBe(0);
    expect(actions(page, 'send')).toHaveLength(0);
  });

  it('times out without sending when Send never becomes enabled', async () => {
    const { page, state } = syntheticPage();
    state.sendBlocked = true;
    const result = sendPrompt(page, options());
    await expect(result).rejects.toBeInstanceOf(TimeoutError);
    await expect(result).rejects.toMatchObject({ hint: 'The Slack Send button is disabled. No message was sent.' });
    expect(state.reloads).toBe(1);
    expect(state.clicks).toBe(0);
    expect(actions(page, 'send')).toHaveLength(0);
  });

  // A navigation before or just after the one-shot reload request must leave the new page alone.
  it.each(['before scheduling', 'after scheduling'])('does not reload if the route changes %s', async when => {
    const { page, state } = syntheticPage();
    state.sendBlocked = true;
    const leaveDm = () => { state.href = `${url}4`; };
    if (when === 'before scheduling') state.onType = leaveDm;
    else state.beforeTimer = leaveDm;
    await expect(sendPrompt(page, options())).rejects.toThrow(/verify the expected|timed out/);
    expect(state.href).toBe(`${url}4`);
    expect(state.reloads).toBe(0);
    expect(state.typed).toHaveLength(1);
    expect(actions(page, 'send')).toHaveLength(0);
  });

  // If the overall budget is gone, there is no time to reload and prepare again.
  it('does not schedule a retry after the overall deadline', async () => {
    const { page, state } = syntheticPage();
    state.editorCount = 0;
    await expect(sendPrompt(page, { ...options(), deadline: Date.now() + 1_000 })).rejects.toBeInstanceOf(TimeoutError);
    expect(page.evaluateOnce).not.toHaveBeenCalled();
    expect(state.reloads).toBe(0);
  });

  // A lost lease is not something a reload can fix, and another session may own the tab.
  it('does not reload or touch the composer after losing the lease while preparing', async () => {
    const { page, state, evaluate } = syntheticPage();
    const revoked = new SessionLeaseRevokedError('Lease revoked');
    page.evaluate.mockImplementation(async js => {
      if (actionIs(js, 'read')) throw revoked;
      return evaluate(js);
    });
    await expect(sendPrompt(page, options())).rejects.toBe(revoked);
    expect(state.reloads).toBe(0);
    expect(state.typed).toEqual([]);
  });

  // Tab-scoped input must work without taking the foreground from a concurrent job.
  it('types and sends only in the assigned tab even when a sibling is in the foreground', async () => {
    const { page, state } = syntheticPage();
    state.visibility = 'hidden';
    state.sibling = 'disabled';
    await expect(sendPrompt(page, options())).resolves.toBe('clicked');
    expect(page.selectTab).not.toHaveBeenCalled();
    expect(state.typed).toEqual([options().prompt]);
    expect(page.goto).not.toHaveBeenCalled();
    expect(state.clicks).toBe(1);
    expect(state.clicksOnSibling).toBe(0);
  });

  it('rejects an empty prompt and a mismatched DM without touching the page', async () => {
    const { page } = syntheticPage();
    await expect(sendPrompt(page, { ...options(), prompt: ' \n ' })).rejects.toThrow(/nonempty/);
    await expect(sendPrompt(page, { ...options(), identity: { teamId: 'TOTHER', userId: 'U123' } })).rejects.toThrow(/verify the expected/);
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(page.evaluateOnce).not.toHaveBeenCalled();
  });

  // Change state only during the final Send RPC, after the read-only checks.
  it.each([
    ['origin', { href: url.replace('app.slack.com', 'other.slack.com') }, /verify/],
    ['path', { href: `${url}0` }, /verify/],
    ['thread query', { href: `${url}?thread_ts=123` }, /verify/],
    ['avatar host', { avatar: avatarUrl.replace('ca.slack-edge.com', 'other.slack-edge.com') }, /does not match/],
    ['avatar path', { avatar: avatarUrl.replace('U123', 'U1234') }, /does not match/],
    ['ambiguous composer', { editorCount: 2 }, /verify/],
    ['truncated prompt', { text: 'A “blue” bo' }, /at character 12: expected "x" U\+0078, Slack shows end of text/],
    ['unexpected attachment', { files: ['other.png'] }, /contained unexpected attachments/],
    ['expired deadline', { now: Infinity }, /deadline/],
    ['invisible Send', { buttonHidden: true }, /did not show a visible Send/],
    ['disabled Send', { sendBlocked: true }, /Send button is disabled/],
    ['ambiguous Send', { sibling: 'enabled' }, /multiple enabled Send/],
  ])('refuses %s at the click itself', async (_, changes, error) => {
    const { page, state, evaluate } = syntheticPage();
    page.evaluateOnce.mockImplementation(async js => {
      if (actionIs(js, 'send')) Object.assign(state, changes);
      return evaluate(js);
    });
    await expect(sendPrompt(page, options())).rejects.toThrow(error);
    expect(state.clicks + state.clicksOnSibling).toBe(0);
    expect(actions(page, 'send')).toHaveLength(1);
    expect(state.reloads).toBe(0);
  });

  // A lost reply after the actual click does not permit another click or any retry.
  it('returns unknown when click acknowledgement is lost', async () => {
    const { page, state, evaluate } = syntheticPage();
    page.evaluateOnce.mockImplementation(async js => {
      const result = evaluate(js);
      if (actionIs(js, 'send')) throw new Error('lost reply after navigation');
      return result;
    });
    await expect(sendPrompt(page, options())).resolves.toBe('unknown');
    expect(state.clicks).toBe(1);
    expect(actions(page, 'send')).toHaveLength(1);
    expect(state.reloads).toBe(0);
  });

  // A revoked lease is not an uncertain click acknowledgement.
  it('preserves lease revocation during Send', async () => {
    const { page, state, evaluate } = syntheticPage();
    const revoked = new SessionLeaseRevokedError('Lease revoked');
    page.evaluateOnce.mockImplementation(async js => {
      if (actionIs(js, 'send')) throw revoked;
      return evaluate(js);
    });
    await expect(sendPrompt(page, options())).rejects.toBe(revoked);
    expect(actions(page, 'send')).toHaveLength(1);
    expect(state.clicks).toBe(0);
  });

  // A composer that never appears is a timeout, after the single reload, with nothing typed or sent.
  it('times out without typing when Slack never shows the composer', async () => {
    const { page, state } = syntheticPage();
    state.editorCount = 0;
    const result = sendPrompt(page, options());
    await expect(result).rejects.toBeInstanceOf(TimeoutError);
    await expect(result).rejects.toMatchObject({ hint: 'Slack did not show the DM composer. No message was sent.' });
    expect(state.reloads).toBe(1);
    expect(state.typed).toEqual([]);
    expect(state.clicks).toBe(0);
  });
});
