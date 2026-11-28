import { runInNewContext } from 'node:vm';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { describe, expect, it, vi } from 'vitest';
import { inspectEmptyComposer, sendPrompt } from '../src/composer.js';

const url = 'https://app.slack.com/client/T123/D123';
const identity = { teamId: 'T123', userId: 'U123', workspaceHost: 'test.slack.com' };
const avatarUrl = 'https://ca.slack-edge.com/T123-U123-avatar';
const image = { path: '/local/example.png', name: 'example.png' };
const options = () => ({ url, identity, deadline: Date.now() + 5_000, prompt: 'A "blue"\nbox' });

function syntheticPage() {
  const state = {
    location: new URL(url), draft: '', files: [], nativeFiles: [], disabled: true,
    editorCount: 1, avatar: avatarUrl, clicks: 0, insertions: 0,
  };
  const visible = { getClientRects: () => [{}] };
  const attributes = new Map();
  const input = {
    setAttribute: (name, value) => attributes.set(name, value),
    get files() { return state.nativeFiles; },
    matches: () => false,
  };
  const button = {
    ...visible,
    matches: selector => selector === ':disabled' && state.disabled,
    getAttribute: () => null,
    click() { state.clicks++; },
  };
  const avatar = { ...visible, getAttribute: () => state.avatar };
  const containerSelector = '.workspace__primary_view_footer [data-qa="message_input_container"]';
  const container = {
    querySelectorAll(selector) {
      switch (selector) {
        case 'button[data-qa="texty_send_button"]': return [button];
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
    childNodes: [],
    closest: selector => selector === containerSelector ? container : null,
    focus() { document.activeElement = editor; state.onFocus?.(); },
  };
  let caret;
  const document = {
    querySelectorAll(selector) {
      if (selector === '[data-qa="user-button"] img') return [avatar];
      if (selector === `${containerSelector} [data-qa="texty_input"][contenteditable="true"]`) {
        return Array(state.editorCount).fill(editor);
      }
      throw new Error(`Unknown document selector: ${selector}`);
    },
    getSelection: () => ({ collapse(node) { caret = node; } }),
    execCommand(command, _, text) {
      if (command !== 'insertText' || caret !== editor || document.activeElement !== editor) return false;
      state.insertions++;
      state.draft += `${text}\n\n`; // Slack adds trailing newlines.
      state.disabled = false;
      return true;
    },
  };
  const evaluate = js => runInNewContext(js, {
    document, location: state.location, URL, getComputedStyle: () => ({ visibility: 'visible' }),
    Date: { now: () => state.now ?? Date.now() },
  });
  const page = {
    goto: vi.fn(async () => {}),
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
      expect(page.goto).toHaveBeenCalledExactlyOnceWith(url, { waitUntil: 'none' });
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
    page.evaluate.mockImplementationOnce(async js => {
      const result = evaluate(js);
      state.editorCount = 1;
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
        expect(result).toBe('wait:send');
        state.disabled = false;
        return result;
      });
    });
    let firstSend = true;
    page.evaluateOnce.mockImplementation(async js => {
      if (!js.includes('"action":"send"') || !firstSend) return evaluate(js);
      firstSend = false;
      expect(state.uploadedPaths).toEqual([image.path]);
      expect(state.draft).toBe(`${args.prompt}\n\n`);
      state.disabled = true;
      const result = evaluate(js);
      expect(result).toBe('wait:send');
      state.disabled = false;
      return result;
    });
    await expect(sendPrompt(page, args)).resolves.toBe('clicked');
    expect(state.insertions).toBe(1);
    expect(state.clicks).toBe(1);
    expect(page.setFileInput).toHaveBeenCalledTimes(1);
  });

  // Change state only during the final Send RPC, after the read-only checks.
  it.each([
    ['origin', { location: new URL(url.replace('app.slack.com', 'other.slack.com')) }, /verify/],
    ['path', { location: new URL(`${url}0`) }, /verify/],
    ['avatar host', { avatar: avatarUrl.replace('ca.slack-edge.com', 'other.slack-edge.com') }, /does not match/],
    ['avatar path', { avatar: avatarUrl.replace('U123', 'U1234') }, /does not match/],
    ['ambiguous composer', { editorCount: 2 }, /verify/],
    ['changed prompt', { draft: 'do not send' }, /draft/],
    ['unexpected attachment', { files: ['other.png'] }, /draft/],
    ['expired deadline', { now: Infinity }, /deadline/],
  ])('refuses %s at the click itself', async (_, changes, error) => {
    const { page, state, evaluate } = syntheticPage();
    const args = options();
    page.evaluateOnce.mockImplementation(async js => {
      if (js.includes('"action":"send"')) Object.assign(state, { disabled: false }, changes);
      return evaluate(js);
    });
    await expect(sendPrompt(page, args)).rejects.toThrow(error);
    expect(state.clicks).toBe(0);
    expect(page.evaluateOnce).toHaveBeenCalledTimes(2); // Fill and one guarded send.
  });

  // A lost reply after the actual click does not permit another click.
  it('returns unknown when click acknowledgement is lost', async () => {
    const { page, state, evaluate } = syntheticPage();
    const args = options();
    page.evaluateOnce.mockImplementation(async js => {
      const result = evaluate(js);
      if (js.includes('"action":"send"')) throw new Error('lost reply after navigation');
      return result;
    });
    await expect(sendPrompt(page, args)).resolves.toBe('unknown');
    expect(state.clicks).toBe(1);
    expect(page.evaluateOnce).toHaveBeenCalledTimes(2);
  });

  // An ambiguous staging reply must not be retried or advance to the send hook.
  it.each(['fill', 'upload'])('does not retry an unacknowledged %s', async action => {
    const { page, state, evaluate } = syntheticPage();
    const args = { ...options(), uploads: [image] };
    if (action === 'fill') {
      page.evaluateOnce.mockImplementationOnce(async js => {
        evaluate(js);
        throw new Error('lost reply after insertion');
      });
    } else {
      page.setFileInput.mockImplementation(async () => {
        state.files = [image.name];
        throw new Error('lost reply after upload');
      });
    }
    await expect(sendPrompt(page, args)).rejects.toBeInstanceOf(CommandExecutionError);
    expect(state.insertions).toBe(1);
    expect(state.clicks).toBe(0);
    expect(page.evaluateOnce).toHaveBeenCalledTimes(action === 'fill' ? 1 : 2);
    expect(page.setFileInput).toHaveBeenCalledTimes(action === 'fill' ? 0 : 1);
  });
});
