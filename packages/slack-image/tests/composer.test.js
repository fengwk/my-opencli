import { runInNewContext } from 'node:vm';
import { CommandExecutionError, SessionLeaseRevokedError, TimeoutError } from '@jackwener/opencli/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspectEmptyComposer, sendPrompt } from '../src/composer.js';

const url = 'https://app.slack.com/client/T123/D123';
const identity = { teamId: 'T123', userId: 'U123', workspaceHost: 'test.slack.com' };
const avatarUrl = 'https://ca.slack-edge.com/T123-U123-avatar';
const image = { path: '/local/example.png', name: 'example.png' };
const options = () => ({ url, identity, deadline: Date.now() + 5_000, prompt: 'A "blue"\nbox' });
const actionIs = (js, action) => js.includes(`"action":"${action}"`);
const actions = (page, action) => page.evaluateOnce.mock.calls.filter(([js]) => actionIs(js, action));

// Advance the same virtual clock in both the host and the serialized DOM checks.
vi.mock('node:timers/promises', () => ({ setTimeout: async ms => vi.setSystemTime(Date.now() + ms) }));
beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => vi.useRealTimers());

function syntheticPage() {
  const state = {
    location: new URL(url), draft: '', files: [], nativeFiles: [], disabled: true,
    editorCount: 1, avatar: avatarUrl, clicks: 0, insertions: 0,
    visibility: 'visible', stagedAt: [], clicksOnSibling: 0, deletions: 0,
  };
  const visible = { getClientRects: () => [{}] };
  const attributes = new Map();
  const input = {
    setAttribute: (name, value) => attributes.set(name, value),
    get files() { return state.nativeFiles; },
    matches: () => false,
  };
  const button = {
    getClientRects: () => state.buttonHidden ? [] : [{}],
    matches: selector => selector === ':disabled' && state.disabled,
    getAttribute: () => null,
    click() { state.clicks++; },
  };
  const sibling = {
    ...visible,
    matches: () => false,
    getAttribute: name => name === 'aria-disabled' && state.sibling === 'disabled' ? 'true' : null,
    click() { state.clicksOnSibling++; },
  };
  const avatar = { ...visible, getAttribute: () => state.avatar };
  const containerSelector = '.workspace__primary_view_footer [data-qa="message_input_container"]';
  const container = {
    querySelectorAll(selector) {
      switch (selector) {
        case 'button[data-qa="texty_send_button"]': return state.sibling ? [sibling, button] : [button];
        case 'input[data-qa="file_upload"][type="file"]': return [input];
        case '[data-qa="multi-file-upload-gallery"] > *':
          return state.files.map(name => ({ firstElementChild: { getAttribute: () => name } }));
        default: throw new Error(`Unknown container selector: ${selector}`);
      }
    },
  };
  const editor = {
    ...visible,
    get innerText() { return state.draft; },
    get innerHTML() { return state.markup ?? state.draft; },
    setAttribute: (name, value) => attributes.set(name, value),
    getAttribute: name => attributes.get(name) ?? null,
    closest: selector => selector === containerSelector ? container : null,
    focus() { document.activeElement = editor; state.onFocus?.(); },
  };
  let caret;
  let replace;
  const document = {
    get visibilityState() { return state.visibility; },
    querySelectorAll(selector) {
      if (selector === '[data-qa="user-button"] img') return [avatar];
      if (selector === `${containerSelector} [data-qa="texty_input"][contenteditable="true"]`) {
        return Array(state.editorCount).fill(editor);
      }
      throw new Error(`Unknown document selector: ${selector}`);
    },
    getSelection: () => ({
      collapse(node) { caret = node; replace = false; },
      selectAllChildren(node) { caret = node; replace = true; },
    }),
    execCommand(command, _, text) {
      if (caret !== editor || document.activeElement !== editor) return false;
      if (command === 'delete') {
        // Like the real editor, delete only removes a selection that covers the whole draft.
        if (!replace || state.deleteBlocked) return false;
        state.deletions++;
        state.draft = '';
        state.disabled = true;
        return true;
      }
      if (command !== 'insertText') return false;
      state.insertions++;
      state.stagedAt.push(Date.now());
      state.draft = `${replace ? '' : state.draft}${text}\n\n`; // Slack adds trailing newlines.
      state.disabled = state.stall === 'persistent' || (state.stall === 'once' && state.insertions === 1);
      return true;
    },
  };
  const evaluate = js => runInNewContext(js, {
    document, location: state.location, URL, getComputedStyle: () => ({ visibility: 'visible' }),
    Date: { now: () => state.now ?? Date.now() },
  });
  const page = {
    goto: vi.fn(async () => {}),
    getActivePage: vi.fn(() => 'assigned-slack-tab'),
    selectTab: vi.fn(async () => { state.visibility = 'visible'; }),
    evaluate: vi.fn(async js => evaluate(js)),
    evaluateOnce: vi.fn(async js => evaluate(js)),
    setFileInput: vi.fn(async (paths, selector) => {
      if (selector !== `input[data-opencli-slack-upload="${attributes.get('data-opencli-slack-upload')}"]`) {
        throw new Error('File input was not scoped');
      }
      state.uploadedPaths = paths;
    }),
  };
  return { page, state, evaluate };
}

describe('Slack DM composer', () => {
  // Inspection checks the real guard code without invoking any browser mutations.
  it.each([{ draft: 'leave this alone' }, { files: [null] }, { nativeFiles: [{ name: image.name }] }, { disabled: false }])(
    'refuses an existing draft: %j', async changes => {
      const { page, state } = syntheticPage();
      Object.assign(state, changes);
      await expect(inspectEmptyComposer(page, options())).rejects.toThrow(/draft/);
      expect(page.goto).not.toHaveBeenCalled();
      expect(page.evaluateOnce).not.toHaveBeenCalled();
      expect(page.setFileInput).not.toHaveBeenCalled();
    },
  );

  // A draft introduced by a synchronous focus handler must survive the fill attempt.
  it('checks the empty composer again after focusing', async () => {
    const { page, state } = syntheticPage();
    state.onFocus = () => { state.draft = 'another draft'; };
    const args = options();
    await expect(sendPrompt(page, args)).rejects.toThrow(/draft/);
    expect(state.draft).toBe('another draft');
    expect(state.insertions).toBe(0);
  });

  // Drive realistic intermediate DOM states by observation count, not elapsed wall time.
  it('recovers from no composer, an unnamed upload and a disabled Send', async () => {
    const { page, state, evaluate } = syntheticPage();
    const args = { ...options(), uploads: [image] };
    state.editorCount = 0;
    page.evaluate.mockImplementation(async js => {
      const result = evaluate(js);
      if (actionIs(js, 'inspect')) state.editorCount = 1;
      return result;
    });
    const attach = page.setFileInput.getMockImplementation();
    page.setFileInput.mockImplementationOnce(async (...params) => {
      await attach(...params);
      state.files = [null];
      state.disabled = true;
      page.evaluate.mockImplementationOnce(async js => {
        const result = evaluate(js);
        expect(result).toBe('wait:files');
        state.files = [image.name];
        return result;
      }).mockImplementationOnce(async js => {
        const result = evaluate(js);
        expect(result).toBe('wait:send-disabled');
        state.disabled = false;
        return result;
      });
    });
    await expect(sendPrompt(page, args)).resolves.toBe('clicked');
    expect(state.draft).toBe(`${args.prompt}\n\n`);
    expect(state.uploadedPaths).toEqual([image.path]);
    expect(state.insertions).toBe(1);
    expect(state.clicks).toBe(1);
    expect(actions(page, 'send')).toHaveLength(1);
    expect(page.setFileInput).toHaveBeenCalledTimes(1);
  });

  // A background tab is activated before filling, never by navigating or changing targets.
  it('activates only the assigned tab and ignores a disabled Send sibling', async () => {
    const { page, state } = syntheticPage();
    state.visibility = 'hidden';
    state.sibling = 'disabled';
    await expect(sendPrompt(page, options())).resolves.toBe('clicked');
    expect(page.selectTab).toHaveBeenCalledExactlyOnceWith('assigned-slack-tab');
    expect(page.goto).not.toHaveBeenCalled();
    expect(state.clicks).toBe(1);
    expect(state.clicksOnSibling).toBe(0);
  });

  // Focus can hide the document after the initial check, but before any text is inserted.
  it('does not insert when the tab hides during focus', async () => {
    const { page, state } = syntheticPage();
    state.onFocus = () => { state.visibility = 'hidden'; };
    await expect(sendPrompt(page, options())).rejects.toThrow(/assigned Slack tab is hidden/);
    expect(page.selectTab).toHaveBeenCalledExactlyOnceWith('assigned-slack-tab');
    expect(state.insertions).toBe(0);
    expect(actions(page, 'send')).toHaveLength(0);
  });

  // The first insertion leaves Send disabled until the exact selected text is replaced.
  it('reapplies the stalled draft once after a grace period and before uploading', async () => {
    const { page, state } = syntheticPage();
    const args = { ...options(), uploads: [image] };
    state.stall = 'once';
    const attach = page.setFileInput.getMockImplementation();
    page.setFileInput.mockImplementationOnce(async (...params) => {
      expect(state.insertions).toBe(2);
      expect(state.draft).toBe(`${args.prompt}\n\n`);
      expect(state.clicks).toBe(0);
      await attach(...params);
      state.files = [image.name];
    });
    await expect(sendPrompt(page, args)).resolves.toBe('clicked');
    expect(state.stagedAt[1]).toBeGreaterThan(state.stagedAt[0]);
    expect(actions(page, 'recover')).toHaveLength(1);
    expect(actions(page, 'send')).toHaveLength(1);
    expect(state.clicks).toBe(1);
  });

  // Keep Send disabled even after reapplying; the deadline must end preparation without Send.
  it('times out without sending when one recovery does not enable Send', async () => {
    const { page, state } = syntheticPage();
    state.stall = 'persistent';
    const result = sendPrompt(page, options());
    await expect(result).rejects.toBeInstanceOf(TimeoutError);
    await expect(result).rejects.toMatchObject({ hint: expect.stringMatching(/^The Slack Send button is disabled\. No message was sent\./) });
    expect(state.insertions).toBe(2);
    expect(actions(page, 'recover')).toHaveLength(1);
    expect(actions(page, 'send')).toHaveLength(0);
  });

  // Slack syncs the draft to every client; a stranded draft would make the next run on this DM refuse to start.
  it('removes the draft it typed when Send never becomes ready', async () => {
    const { page, state } = syntheticPage();
    state.stall = 'persistent';
    const result = sendPrompt(page, options());
    await expect(result).rejects.toBeInstanceOf(TimeoutError);
    await expect(result).rejects.toMatchObject({ hint: expect.stringContaining('No draft from this run remains in Slack.') });
    expect(state.draft).toBe('');
    expect(state.deletions).toBe(1);
    expect(state.clicks).toBe(0);
    expect(actions(page, 'send')).toHaveLength(0);
  });

  // Cleanup is exact: text that is no longer this run's own is left for the user and reported.
  it('keeps a draft that no longer matches what it typed', async () => {
    const { page, state, evaluate } = syntheticPage();
    state.stall = 'persistent';
    page.evaluateOnce.mockImplementation(async js => {
      if (actionIs(js, 'discard')) state.draft = 'written by someone else\n\n';
      return evaluate(js);
    });
    const result = sendPrompt(page, options());
    await expect(result).rejects.toBeInstanceOf(TimeoutError);
    await expect(result).rejects.toMatchObject({ hint: expect.stringContaining('could not safely remove') });
    expect(state.draft).toBe('written by someone else\n\n');
    expect(state.deletions).toBe(0);
  });

  // A delete the editor ignores must be reported, not claimed as a clean composer.
  it('reports a draft the editor refused to delete', async () => {
    const { page, state } = syntheticPage();
    state.stall = 'persistent';
    state.deleteBlocked = true;
    const result = sendPrompt(page, options());
    await expect(result).rejects.toBeInstanceOf(TimeoutError);
    await expect(result).rejects.toMatchObject({ hint: expect.stringContaining('could not safely remove') });
    expect(state.draft).toBe(`${options().prompt}\n\n`);
  });

  // Removing attachments needs Slack's own remove controls, so a draft with files is left and reported.
  it('does not touch a draft that already has attachments', async () => {
    const { page, state } = syntheticPage();
    const args = { ...options(), uploads: [image] };
    const attach = page.setFileInput.getMockImplementation();
    page.setFileInput.mockImplementationOnce(async (...params) => {
      await attach(...params);
      state.files = [image.name];
      state.disabled = true;
    });
    const result = sendPrompt(page, args);
    await expect(result).rejects.toBeInstanceOf(TimeoutError);
    await expect(result).rejects.toMatchObject({ hint: expect.stringContaining('this run did not remove them') });
    expect(actions(page, 'discard')).toHaveLength(0);
    expect(state.draft).toBe(`${args.prompt}\n\n`);
    expect(state.deletions).toBe(0);
  });

  // A revoked lease means another session may own the tab: report it and touch nothing.
  it('does not touch the composer after losing the lease while preparing', async () => {
    const { page, state, evaluate } = syntheticPage();
    const revoked = new SessionLeaseRevokedError('Lease revoked');
    page.evaluate.mockImplementation(async js => {
      if (actionIs(js, 'verifyStaged')) throw revoked;
      return evaluate(js);
    });
    await expect(sendPrompt(page, options())).rejects.toBe(revoked);
    expect(actions(page, 'discard')).toHaveLength(0);
    expect(state.draft).toBe(`${options().prompt}\n\n`);
  });

  // Even a whitespace-only edit with the same normalized text must survive recovery focus.
  it('never rewrites text edited during recovery focus', async () => {
    const { page, state } = syntheticPage();
    const args = { ...options(), uploads: [image] };
    const edited = args.prompt.replace('\n', ' ') + '\n\n';
    state.stall = 'once';
    state.onFocus = () => { if (state.insertions) state.draft = edited; };
    await expect(sendPrompt(page, args)).rejects.toThrow(/changed draft/);
    expect(state.draft).toBe(edited);
    expect(state.insertions).toBe(1);
    expect(actions(page, 'recover')).toHaveLength(1);
    expect(page.setFileInput).not.toHaveBeenCalled();
    expect(actions(page, 'send')).toHaveLength(0);
  });

  // Rich-text edits can leave innerText unchanged; recovery must preserve the markup too.
  it('skips reapplying text whose formatting changed during recovery', async () => {
    const { page, state } = syntheticPage();
    state.stall = 'once';
    state.onFocus = () => { if (state.insertions) state.markup = `<strong>${state.draft}</strong>`; };
    await expect(sendPrompt(page, options())).rejects.toBeInstanceOf(TimeoutError);
    expect(state.insertions).toBe(1);
    expect(actions(page, 'recover')).toHaveLength(1);
    expect(actions(page, 'send')).toHaveLength(0);
  });

  // Change state only during the final Send RPC, after the read-only checks.
  it.each([
    ['origin', { location: new URL(url.replace('app.slack.com', 'other.slack.com')) }, /verify/],
    ['path', { location: new URL(`${url}0`) }, /verify/],
    ['thread query', { location: new URL(`${url}?thread_ts=123`) }, /verify/],
    ['avatar host', { avatar: avatarUrl.replace('ca.slack-edge.com', 'other.slack-edge.com') }, /does not match/],
    ['avatar path', { avatar: avatarUrl.replace('U123', 'U1234') }, /does not match/],
    ['ambiguous composer', { editorCount: 2 }, /verify/],
    ['changed prompt', { draft: 'do not send' }, /draft/],
    ['unexpected attachment', { files: ['other.png'] }, /draft/],
    ['expired deadline', { now: Infinity }, /deadline/],
    ['invisible Send', { buttonHidden: true }, /did not show a visible Send/],
    ['disabled Send', { disabled: true }, /Send button is disabled/],
    ['ambiguous Send', { sibling: 'enabled' }, /multiple enabled Send/],
    ['hidden tab', { visibility: 'hidden' }, /assigned Slack tab is hidden/],
  ])('refuses %s at the click itself', async (_, changes, error) => {
    const { page, state, evaluate } = syntheticPage();
    const args = options();
    page.evaluateOnce.mockImplementation(async js => {
      if (actionIs(js, 'send')) Object.assign(state, changes);
      return evaluate(js);
    });
    await expect(sendPrompt(page, args)).rejects.toThrow(error);
    expect(state.clicks + state.clicksOnSibling).toBe(0);
    expect(actions(page, 'send')).toHaveLength(1);
    if (changes.visibility) expect(page.selectTab).toHaveBeenCalledExactlyOnceWith('assigned-slack-tab');
  });

  // A lost reply after the actual click does not permit another click.
  it('returns unknown when click acknowledgement is lost', async () => {
    const { page, state, evaluate } = syntheticPage();
    const args = options();
    page.evaluateOnce.mockImplementation(async js => {
      const result = evaluate(js);
      if (actionIs(js, 'send')) throw new Error('lost reply after navigation');
      return result;
    });
    await expect(sendPrompt(page, args)).resolves.toBe('unknown');
    expect(state.clicks).toBe(1);
    expect(page.evaluateOnce).toHaveBeenCalledTimes(2);
    // The click may have posted the message, so the composer must not be touched afterwards.
    expect(actions(page, 'discard')).toHaveLength(0);
    expect(state.deletions).toBe(0);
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

  // An ambiguous staging reply must not be retried or advance to the send hook.
  it.each(['fill', 'recover', 'upload'])('does not retry an unacknowledged %s', async action => {
    const { page, state, evaluate } = syntheticPage();
    const args = { ...options(), uploads: [image] };
    if (action !== 'upload') {
      if (action === 'recover') state.stall = 'once';
      page.evaluateOnce.mockImplementation(async js => {
        const result = evaluate(js);
        if (actionIs(js, action)) throw new Error('lost reply after insertion');
        return result;
      });
    } else {
      page.setFileInput.mockImplementation(async () => {
        state.files = [image.name];
        throw new Error('lost reply after upload');
      });
    }
    await expect(sendPrompt(page, args)).rejects.toBeInstanceOf(CommandExecutionError);
    expect(state.insertions).toBe(action === 'recover' ? 2 : 1);
    expect(state.clicks).toBe(0);
    expect(actions(page, 'send')).toHaveLength(0);
    // Staging and recovery end with one cleanup call; once files may be attached nothing is removed.
    expect(page.evaluateOnce).toHaveBeenCalledTimes({ fill: 2, recover: 3, upload: 2 }[action]);
    expect(state.draft).toBe(action === 'upload' ? `${args.prompt}\n\n` : '');
    expect(page.setFileInput).toHaveBeenCalledTimes(action === 'upload' ? 1 : 0);
  });
});
