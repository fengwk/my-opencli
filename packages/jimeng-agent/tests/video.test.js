import { describe, expect, it } from 'vitest';
import { ArgumentError } from '@jackwener/opencli/errors';
import { Strategy } from '@jackwener/opencli/registry';

import { videoCommand } from '../video.js';

function validArgs(overrides = {}) {
  return {
    workspace: '11718040705548',
    ratio: '16:9',
    'model-version': 'seedance2.0',
    duration: 5,
    retry: 0,
    ...overrides,
  };
}

describe('jimeng-agent/video command registration', () => {
  it('registers as a persistent cookie-backed browser preparation command', () => {
    expect(videoCommand.site).toBe('jimeng-agent');
    expect(videoCommand.name).toBe('video');
    expect(videoCommand.strategy).toBe(Strategy.COOKIE);
    expect(videoCommand.browser).toBe(true);
    expect(videoCommand.siteSession).toBe('persistent');
    expect(videoCommand.navigateBefore).toBe(false);
    expect(videoCommand.access).toBe('write');
  });

  it('exposes repeatable media flags, a default retry, and optional asset-id', () => {
    const byName = new Map(videoCommand.args.map((arg) => [arg.name, arg]));
    for (const name of ['image', 'video', 'audio']) {
      expect(byName.get(name)).toMatchObject({ repeatable: true, valueRequired: true });
    }
    expect(byName.get('retry')).toMatchObject({ type: 'int', default: 0 });
    expect(byName.get('asset-id')).toMatchObject({ valueRequired: true });
    expect(byName.get('asset-id')).not.toHaveProperty('required', true);
  });

  it('defaults to a foreground window so Jimeng can decode media references', () => {
    // Chrome stops media loading while the document is hidden, and Jimeng reads
    // local video/audio metadata before uploading. Adapter windows default to
    // background, so this command must ask for a visible window; an explicit
    // `--window background` still overrides it.
    expect(videoCommand.defaultWindowMode).toBe('foreground');
  });

  it('performs pure contract validation before a browser session is used', () => {
    expect(() => videoCommand.validateArgs(validArgs())).not.toThrow();
    expect(() => videoCommand.validateArgs(validArgs({ 'asset-id': 'ABCDEF0123456789' }))).not.toThrow();
    for (const assetId of ['', 'abcdef012345678', '0123456789abcdeg']) {
      expect(() => videoCommand.validateArgs(validArgs({ 'asset-id': assetId }))).toThrow(ArgumentError);
    }
    expect(() => videoCommand.validateArgs(validArgs({ retry: -1 }))).toThrow(ArgumentError);
    expect(() => videoCommand.validateArgs(validArgs({ ratio: '7:7' }))).toThrow(ArgumentError);
  });

  it('validates a non-negative credit budget before opening a session', () => {
    // An omitted budget is allowed, but a malformed explicit budget is not.
    expect(() => videoCommand.validateArgs(validArgs({ 'max-credits': '0' }))).not.toThrow();
    for (const value of [-1, 12.5, 'abc', '', Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => videoCommand.validateArgs(validArgs({ 'max-credits': value }))).toThrow(ArgumentError);
    }
    expect(videoCommand.columns).toEqual(expect.arrayContaining(['generation', 'credits', 'card-clicked', 'max-credits']));
  });

  it('declares checkpoint and submit outcome columns with prepare-first semantics', () => {
    expect(videoCommand.columns).toContain('submitted');
    expect(videoCommand.columns).toContain('checkpoint-ok');
    expect(videoCommand.columns).toContain('confirmation');
    expect(videoCommand.columns).toContain('thread-id');
    expect(videoCommand.columns).toContain('conversation-id');
    expect(videoCommand.columns).toContain('submit-request-count');
    expect(videoCommand.columns).toContain('asset-id');
    expect(videoCommand.description).toMatch(/checkpoint/i);
    const byName = new Map(videoCommand.args.map((arg) => [arg.name, arg]));
    expect(byName.get('submit')).toMatchObject({ type: 'int', default: 0, choices: [0, 1] });
  });
});
