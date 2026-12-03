import { readFileSync } from 'node:fs';

import { load } from 'cheerio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';

import { confirmCommand } from '../confirm.js';
import { observeGeneration } from '../src/credit-confirm-dom.js';
import { runRecordStatus } from '../src/record-status-dom.js';
import {
  JIMENG_GENERATE_URL,
  assertSubmitCapabilities,
  buildEnterKeyEvents,
  buildMentionCandidateExpression,
  buildMentionSegments,
  buildWorkspaceUrl,
  chooseRetryPlan,
  closeVisiblePreferenceTooltip,
  collectContentCheckpointSnapshot,
  configureAutoVideoPreference,
  dismissBlockingModals,
  findSpacedNeedleRange,
  getComposerClearState,
  getMentionState,
  inspectComposerAssetIdState,
  isMentionChipAppended,
  isStrictMentionCommit,
  mentionTextMatchesVariant,
  normalizePromptValidationLines,
  openWorkspace,
  SCHEDULED_RELOAD_EXPRESSION,
  prepareJimengAgentAsk,
  probeJimengAgentSurface,
  resolveMentionDebugOptions,
  runContentCheckpoint,
  runPreInputControlsCheck,
  softBreakLanded,
  submitPreparedGeneration,
} from '../src/agent-dom.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const agentDomSource = readFileSync(new URL('../src/agent-dom.js', import.meta.url), 'utf8');

function sourceBetween(start, end) {
  const startIndex = agentDomSource.indexOf(start);
  const endIndex = agentDomSource.indexOf(end, startIndex + start.length);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(startIndex);
  return agentDomSource.slice(startIndex, endIndex);
}

const assets = [
  {
    label: '图片1',
    filename: 'hero.png',
    mentionName: 'hero',
    browserPath: 'C:\\assets\\hero.png',
  },
  {
    label: '视频1',
    filename: 'move.mp4',
    mentionName: 'move',
    browserPath: 'C:\\assets\\move.mp4',
  },
];

/**
 * Execute the adapter's real page expressions against a small HTML-backed DOM.
 * Every click recreates all nodes, as the preference panel can do on re-render.
 */
function createPreferencePage(options = {}) {
  const state = {
    kind: 'current',
    open: false,
    video: false,
    model: false,
    ratio: false,
    resolution: false,
    legacyAuto: false,
    dock: '智能',
    missing: '',
    blocked: '',
    ...options,
  };
  const clicks = [];
  let now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let document;
  let window;
  let HTMLElement;
  let HTMLButtonElement;

  function render() {
    const currentPanel = `
      ${state.missing === 'videoTab' ? '' : `<button class="tab-a ${state.video ? 'active-a' : ''}" data-control="video">视频</button>`}
      ${state.missing === 'imageTab' ? '' : `<button class="tab-b ${!state.video || state.bothActive ? 'active-b' : ''}" data-control="image">图片</button>`}
      ${state.missing === 'structure' ? '' : `
        <div role="listbox" aria-label="模型">
          ${state.missing === 'model' ? '' : `<button role="option" aria-selected="${state.model}" data-control="model">模型 · 智能</button>`}
          ${state.duplicateModel ? `<button role="option" aria-selected="true">模型 · 智能</button>` : ''}
          <button role="option" aria-selected="${!state.model}" data-control="vip">模型 · VIP</button>
        </div>`}
      <section>比例
        ${state.missing === 'ratio' ? '' : `<button aria-pressed="${state.ratio}" data-control="ratio">智能</button>`}
        <button aria-pressed="${!state.ratio}">16:9</button>
      </section>
      <section>清晰度
        ${state.missing === 'resolution' ? '' : state.bareResolution
          ? `<input type="radio" value="__agentic_resolution_auto__" ${state.resolution ? 'checked' : ''}>`
          : `<label data-control="resolution">智能<input type="radio" value="__agentic_resolution_auto__" ${state.resolution ? 'checked' : ''}></label>`}
      </section>`;
    const legacyPanel = `
      <button role="switch" aria-checked="${state.legacyAuto}" data-control="switch">自动</button>
      <label><input type="radio" value="image" ${state.video ? '' : 'checked'}>图片</label>
      <label data-control="video"><input type="radio" value="video" ${state.video ? 'checked' : ''}>视频</label>`;
    const $ = load(state.loading ? '<html><head></head></html>' : `<!doctype html><html><body>
      <div class="dock">
        <div role="combobox">Agent 模式</div>
        <button aria-expanded="${state.open}" ${state.dockAria ? `aria-label="${state.dockAria}"` : ''} data-control="dock">${state.dock}</button>
        ${state.imageDock ? '<button>图片</button>' : ''}
        <div class="tiptap ProseMirror" contenteditable="true" data-control="editor">${state.editorHtml || ''}</div>
        <input type="file">
        ${state.referenceStripHtml || ''}
        ${state.referenceMenuHtml ? '<button data-control="reference-menu" aria-label="提及"></button>' : ''}
      </div>
      ${state.open ? `<div role="tooltip">${state.kind === 'legacy' ? legacyPanel : currentPanel}</div>` : ''}
      ${state.referenceMenuOpen ? state.referenceMenuHtml : ''}
      ${state.chatHtml || ''}
      ${state.modalHtml || ''}
      ${state.flowModalHtml || ''}
    </body></html>`);
    const wrappers = new WeakMap();
    HTMLElement = class {
      constructor(node) { this.node = node; }
      querySelectorAll(selector) { return $(this.node).find(selector).toArray().map(wrap); }
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
      closest(selector) { const found = $(this.node).closest(selector)[0]; return found ? wrap(found) : null; }
      matches(selector) { return $(this.node).is(selector); }
      click() { clickTarget(this); }
      contains(other) { return this.node === other.node || $(this.node).find('*').toArray().includes(other.node); }
      get parentElement() { return this.node.parent?.type === 'tag' ? wrap(this.node.parent) : null; }
      get children() { return $(this.node).children().toArray().map(wrap); }
      get classList() { return (this.node.attribs.class || '').split(/\s+/).filter(Boolean); }
      get className() { return this.node.attribs.class || ''; }
      get innerText() {
        const value = this.textContent;
        return state.collapseInnerText ? value.replace(/\s+/g, ' ').trim() : value;
      }
      get textContent() { return $(this.node).text(); }
      get nodeType() { return 1; }
      get childNodes() {
        return this.node.children.map((child) => child.type === 'text'
          ? { nodeType: 3, textContent: child.data }
          : child.attribs ? wrap(child) : { nodeType: 8 });
      }
      cloneNode() { return wrap($(this.node).clone()[0]); }
      remove() { $(this.node).remove(); }
      replaceWith(node) { $(this.node).replaceWith(node); }
      get checked() { return Object.hasOwn(this.node.attribs, 'checked'); }
      get id() { return this.node.attribs.id || ''; }
      get accept() { return this.node.attribs.accept || ''; }
      get multiple() { return Object.hasOwn(this.node.attribs, 'multiple'); }
      getAttribute(name) { return this.node.attribs[name] ?? null; }
      setAttribute(name, value) { this.node.attribs[name] = String(value); }
      getBoundingClientRect() {
        if (state.bareResolution && this.getAttribute('value') === '__agentic_resolution_auto__') {
          return { left: 0, top: 0, bottom: 0, width: 0, height: 0 };
        }
        const index = ['dock', 'video', 'model', 'ratio', 'resolution', 'switch'].indexOf(this.getAttribute('data-control'));
        return { left: 10 + Math.max(0, index) * 120, top: 20, bottom: 60, width: 100, height: 40 };
      }
    };
    HTMLButtonElement = class extends HTMLElement {};
    function wrap(node) {
      if (!wrappers.has(node)) wrappers.set(node, new (node.name === 'button' ? HTMLButtonElement : HTMLElement)(node));
      return wrappers.get(node);
    }
    document = {
      body: state.loading ? null : wrap($('body')[0]),
      visibilityState: 'visible',
      readyState: 'complete',
      activeElement: null,
      querySelectorAll: (selector) => $(selector).toArray().map(wrap),
      querySelector: (selector) => $(selector).toArray().map(wrap)[0] || null,
      createTextNode: (text) => ({ type: 'text', data: text }),
    };
    window = {
      innerHeight: 1000,
      getComputedStyle: (el) => {
        const own = $(el.node).css(['display', 'visibility', 'opacity']);
        // visibility is inherited unless a descendant sets its own value.
        let { visibility } = own;
        for (let node = el.node.parent; !visibility && node?.type === 'tag'; node = node.parent) {
          visibility = $(node).css('visibility');
        }
        return { display: 'block', opacity: '1', ...own, visibility: visibility || 'visible' };
      },
    };
  }
  render();
  function clickTarget(target) {
    if (!target) throw new Error('stale or missing target');
    const control = target.getAttribute('data-control');
    clicks.push(control);
    if (control === state.throwControl) throw new Error('target replaced');
    if (control === 'dock') state.open = !state.open;
    if (control === 'reference-menu') state.referenceMenuOpen = true;
    // A modal mask takes clicks meant for the editor.
    if (control === 'editor' && !state.modalHtml) state.referenceMenuOpen = false;
    if (control === 'modal-close' && !state.modalStuck) state.modalHtml = '';
    if (control === state.modalOnControl) {
      state.modalHtml = state.modalOnControlHtml;
      state.modalOnControl = '';
    }
    if (control !== state.blocked) {
      if (control === 'video') state.video = true;
      if (control === 'model') state.model = true;
      if (control === 'ratio') state.ratio = true;
      if (control === 'resolution') state.resolution = true;
      if (control === 'switch') state.legacyAuto = true;
    }
    if (control === state.resetModelAfter) state.model = false;
    state.onClick?.(control);
    render();
  }
  let href = JIMENG_GENERATE_URL;
  const page = {
    // A navigation loads a fresh document: render() replaces window/document.
    async goto(url) { href = url; render(); },
    async evaluate(expression) {
      return Function('document', 'window', 'HTMLElement', 'HTMLButtonElement', 'location', `return ${expression}`)(
        document, window, HTMLElement, HTMLButtonElement, { href },
      );
    },
    async evaluateOnce(expression) { return this.evaluate(expression); }, // This fixture has no bridge replay path.
    async click(selector) {
      clickTarget(document.querySelector(selector));
    },
    async nativeClick(x, y) {
      const target = document.querySelectorAll('[data-opencli-jimeng-target]').find((el) => {
        const rect = el.getBoundingClientRect();
        return x === rect.left + rect.width / 2 && y === rect.top + rect.height / 2;
      });
      clickTarget(target);
    },
    async nativeKeyPress(key) {
      if (key === 'Escape' && !state.ignoreEscape) state.open = false;
      if (key === 'Escape') state.keys = [...(state.keys || []), key];
      render();
    },
    async sleep(seconds) { now += Math.max(10, seconds * 1000); },
  };
  return { page, state, clicks, render };
}

describe('jimeng-agent/agent-dom — composer placeholders', () => {
  const placeholder = '输入想法、剧本或上传参考，支持 / 使用技能，添加主体，和 Agent 一起创作';

  it.each([
    ['legacy', 'data-rich-placeholder="true"', 'rich-placeholder-widget'],
    ['current', 'data-document-placeholder=""', 'document-placeholder-widget'],
  ])('ignores the %s placeholder when checking that the composer is empty', async (_, attr, className) => {
    // Replay the real DOM expression: the current placeholder caused the exact
    // 36-character / one-false-mention failure despite an otherwise empty editor.
    const { page } = createPreferencePage({
      editorHtml: `<p ${attr}><span class="${className} ProseMirror-widget" contenteditable="false">${placeholder}</span><img class="ProseMirror-separator"><br class="ProseMirror-trailingBreak"></p>`,
    });
    expect(await getComposerClearState(page)).toEqual({
      empty: true, textLength: 0, mentionCount: 0,
    });
    // Inspection must strip only the clone, leaving the live placeholder intact.
    expect(await page.evaluate(`document.querySelector('.tiptap').innerText`)).toBe(placeholder);
  });

  it.each([
    ['真实提示词', 5, 0],
    ['<span class="node-reference-mention-tag" contenteditable="false">图片1</span>', 3, 1],
  ])('still rejects real composer content: %s', async (content, textLength, mentionCount) => {
    // The new paragraph attribute is not permission to drop the entire block:
    // real prompt text and reference chips must still block a failed clear.
    const { page } = createPreferencePage({
      editorHtml: `<p data-document-placeholder=""><span class="document-placeholder-widget" contenteditable="false">${placeholder}</span>${content}</p>`,
    });
    expect(await getComposerClearState(page)).toEqual({
      empty: false, textLength, mentionCount,
    });
  });
});

describe('jimeng-agent/agent-dom — rich reference chip DOM', () => {
  // Current TipTap node-view wrapper, captured after a real 图片1 picker click.
  // Keep nested thumbnail/label elements: counting generic non-editable nodes
  // would mistake placeholders or nested wrappers for extra reference chips.
  // Use an inline thumbnail wrapper so parsing fixture HTML does not auto-close
  // the <p>; the live node-view mounts its thumbnail <div> via DOM operations.
  const chip = (className, label) => `<span class="react-renderer ${className}" contenteditable="false" draggable="true"><span data-node-view-wrapper="" style="white-space: normal;"><span data-drag-handle="true" class="tag-HAOZ2L"><span class="icon-Kf_fri"><span class="thumbnail-GhTKTF"><img draggable="false"></span></span><span class="label-MDLUtG">${label}</span></span></span></span>`;
  const placeholder = '<span class="document-placeholder-widget" contenteditable="false">占位</span>';

  it.each(['node-reference-mention-tag', 'node-referenceMentionTag'])(
    'observes one ordered commit for %s without counting placeholder or arbitrary non-editable nodes',
    async (className) => {
      const { page, state, render } = createPreferencePage({
        editorHtml: `<p>${placeholder}<span contenteditable="false">非引用</span></p>`,
      });
      const before = await getMentionState(page, assets[0]);
      expect(before.mentionLabels).toEqual([]);
      state.editorHtml = `<p>${chip(className, '图片1')}${placeholder}<span contenteditable="false">非引用</span></p>`;
      render();
      const after = await getMentionState(page, assets[0]);
      expect(after).toEqual({
        hasRaw: false, matchingMentionCount: 1, menuVisible: false, mentionLabels: ['图片1'],
      });
      expect(isStrictMentionCommit(before, after, { status: 'clicked' }, assets[0], 1)).toBe(true);
    },
  );

  it('keeps mixed legacy/current repeated references ordered in both commit and content checkpoints', async () => {
    // Reading a nested chip more than once or deduplicating repeated labels
    // breaks the exact @ sequence required by V01's repeated references.
    const { page } = createPreferencePage({
      editorHtml: `<p>角色${chip('node-reference-mention-tag', '图片1')}与${chip('node-referenceMentionTag', '图片2')}</p><p>再次${chip('node-referenceMentionTag', '图片1')}<br>结尾</p>`,
    });
    const state = await getMentionState(page, assets[0]);
    expect(state.mentionLabels).toEqual(['图片1', '图片2', '图片1']);
    expect(state.matchingMentionCount).toBe(2);
    const snapshot = await collectContentCheckpointSnapshot(page);
    expect(snapshot.observedMentionLabels).toEqual(state.mentionLabels);
    expect(snapshot.mentionCount).toBe(3);
    expect(snapshot.editorLines).toEqual(['角色图片1与图片2', '再次图片1', '结尾']);
    expect(snapshot.rawAt).toBe(false);
  });

  it('still rejects raw @ queries, wrong labels and duplicate appends from the current DOM', async () => {
    const { page, state, render } = createPreferencePage();
    const before = await getMentionState(page, assets[0]);
    for (const content of [
      `${chip('node-referenceMentionTag', '图片1')}@图片1`,
      chip('node-referenceMentionTag', '图片10'),
      chip('node-referenceMentionTag', '图片1').repeat(2),
    ]) {
      state.editorHtml = `<p>${content}</p>`;
      render();
      expect(isStrictMentionCommit(
        before, await getMentionState(page, assets[0]), { status: 'clicked' }, assets[0], 1,
      )).toBe(false);
    }
  });
});

describe('jimeng-agent/agent-dom — compact reference checkpoint', () => {
  const uploads = Array.from({ length: 3 }, (_, i) => ({
    kind: 'image', label: `图片${i + 1}`, previewSrc: `blob:image-${i + 1}`,
  }));

  function makePage({ options = uploads, chipSrc = uploads[1].previewSrc, legacyMore = false, ...extra } = {}) {
    // The compact dock shows first + latest + a slot, but 图片2 still exists
    // in the picker. Include an uploaded asset not mentioned in the prompt.
    return createPreferencePage({
      ...extra,
      referenceStripHtml: `<div class="references-test"><div class="reference-group-test" style="--reference-count: 3;">
        <div class="reference-item-test" data-index="0"><img src="blob:image-1"></div>
        <div class="reference-item-test" data-index="1"><img src="blob:image-3">${legacyMore ? '<span class="collapsed-more-entry-test"></span>' : ''}</div>
        <div class="reference-item-test" data-index="2"><div class="reference-upload-test"></div></div>
      </div></div>`,
      referenceMenuHtml: `<div class="lv-select-popup-inner" role="listbox"><ul>
        ${options.map(({ label, previewSrc }) => `<li class="lv-select-option" role="option"><img src="${previewSrc}">${label}</li>`).join('')}
        <li class="lv-select-option lv-select-option-wrapper-disabled" role="option"></li>
      </ul><div class="lv-select-option">创建主体</div></div>`,
      editorHtml: `<p>参考<span class="node-referenceMentionTag"><img src="${chipSrc}">图片2</span></p>`,
    });
  }

  it('confirms hidden images by picker source and leaves the composer unchanged', async () => {
    const { page, clicks } = makePage();
    const report = await runContentCheckpoint(page, '参考@图片2', uploads, { uploads });
    expect(report.observed).toMatchObject({ referenceCount: 3, mentionLabels: ['图片2'] });
    expect(clicks).toEqual(['reference-menu', 'editor']);
  });

  it('keeps the explicit legacy more-entry checkpoint without opening the new picker', async () => {
    const { page, clicks } = makePage({ legacyMore: true });
    const report = await runContentCheckpoint(page, '参考@图片2', uploads, { uploads });
    expect(report.observed.referenceCount).toBe(3);
    expect(clicks).toEqual([]);
  });

  it.each([
    ['missing option', { options: [uploads[0], uploads[2]] }, false],
    ['duplicate option', { options: [uploads[0], uploads[1], uploads[1]] }, false],
    ['swapped option sources', { options: [
      uploads[0], { ...uploads[1], previewSrc: uploads[2].previewSrc }, { ...uploads[2], previewSrc: uploads[1].previewSrc },
    ] }, false],
    ['chip bound to a different source', { chipSrc: uploads[2].previewSrc }, true],
  ])('rejects a %s despite the matching CSS count and chip label', async (_, fixture, pickerConfirmed) => {
    const { page, clicks } = makePage(fixture);
    await expect(runContentCheckpoint(page, '参考@图片2', uploads, { uploads })).rejects.toThrow(
      new RegExp(`referenceCount.*"pickerConfirmed":${pickerConfirmed},"chipSourcesMatch":false`),
    );
    expect(clicks).toEqual(['reference-menu', 'editor']);
  });

  // Live (2026-12-03): Jimeng's desktop-canvas promotion covered the composer.
  // The editor click that closes the picker landed on the mask, so every
  // compact-dock submission failed with referenceCount + noMentionMenu.
  const promotionModal = `<div class="lv-modal-wrapper lv-modal-wrapper-align-center"><div class="lv-modal lv-modal-closable" role="dialog">
    <span class="lv-modal-close-icon" data-control="modal-close"></span>
    <div class="lv-modal-content">桌面端全能画布、本地 Agent 、直连本地文件夹<button>立即体验</button></div>
  </div></div>`;

  it('closes a promotion modal over the composer before confirming hidden images', async () => {
    const { page, clicks } = makePage({ modalHtml: promotionModal });
    const report = await runContentCheckpoint(page, '参考@图片2', uploads, { uploads });
    expect(report.observed).toMatchObject({ referenceCount: 3, mentionLabels: ['图片2'] });
    expect(clicks).toEqual(['modal-close', 'reference-menu', 'editor']);
  });

  it('closes a modal that mounts while the picker is open, then closes the picker', async () => {
    const { page, clicks } = makePage({ modalOnControl: 'reference-menu', modalOnControlHtml: promotionModal });
    const report = await runContentCheckpoint(page, '参考@图片2', uploads, { uploads });
    expect(report.observed.referenceCount).toBe(3);
    expect(clicks).toEqual(['reference-menu', 'editor', 'modal-close', 'editor']);
  });

  it('fails before the picker as not submitted when the modal stays open', async () => {
    const { page, clicks, state } = makePage({ modalHtml: promotionModal, modalStuck: true });
    await expect(runContentCheckpoint(page, '参考@图片2', uploads, { uploads })).rejects.toMatchObject({
      phase: 'surface',
      message: expect.stringContaining('A Jimeng dialog stayed open over the workspace: "桌面端全能画布'),
      hint: expect.stringContaining('No generation was submitted.'),
    });
    expect(clicks).toEqual(['modal-close']);
    expect(state.keys).toEqual(['Escape']);
  });

  it('reports the picker check when the picker cannot be closed', async () => {
    const { page } = makePage({ modalOnControl: 'reference-menu', modalOnControlHtml: promotionModal, modalStuck: true });
    await expect(runContentCheckpoint(page, '参考@图片2', uploads, { uploads })).rejects.toThrow(
      /"pickerConfirmed":false.*"picker":\{"expected":3,"opened":true,.*"matched":true,"closed":false/,
    );
  });
});

describe('jimeng-agent/agent-dom — blocking modals', () => {
  const modal = (control, body) => `<div class="lv-modal-wrapper"><div class="lv-modal lv-modal-closable" role="dialog">
    <span class="lv-modal-close-icon" data-control="${control}"></span>${body}</div></div>`;

  it('closes a closable promotion modal and leaves a modal that holds a file input alone', async () => {
    const { page, clicks, state } = createPreferencePage({
      modalHtml: modal('modal-close', '桌面端全能画布 <button>立即体验</button>'),
      flowModalHtml: modal('flow-modal-close', '上传参考 <input type="file">'),
    });
    expect(await dismissBlockingModals(page)).toEqual({ dismissed: ['桌面端全能画布 立即体验'], blocked: null });
    expect(clicks).toEqual(['modal-close']);
    expect(state.flowModalHtml).toContain('flow-modal-close');
  });

  it('does nothing when no modal is visible', async () => {
    const { page, clicks } = createPreferencePage({
      modalHtml: `<div class="lv-modal-wrapper" style="display: none"><div class="lv-modal" role="dialog">
        <span class="lv-modal-close-icon" data-control="modal-close"></span>旧公告</div></div>`,
    });
    expect(await dismissBlockingModals(page)).toEqual({ dismissed: [], blocked: null });
    expect(clicks).toEqual([]);
  });
});

describe('jimeng-agent/agent-dom — Auto/video preference cards', () => {
  it('keeps waiting when navigation has not created the document body yet', async () => {
    // A probe during navigation must report not ready instead of escaping the wait loop.
    const { page, state, render } = createPreferencePage({ loading: true });
    expect(await probeJimengAgentSurface(page)).toMatchObject({ ready: false, editorCount: 0 });
    state.loading = false;
    render();
    expect(await probeJimengAgentSurface(page)).toMatchObject({ ready: true, editorCount: 1 });
  });

  it('configures a re-rendering smart card, verifies it, and closes it without reopening', async () => {
    // A closed 智能 dock alone must not certify video; exercise the actual DOM
    // expressions and all four selections across node replacement.
    const { page, clicks } = createPreferencePage({ dockAria: '生成偏好' });
    expect(await probeJimengAgentSurface(page)).toMatchObject({
      smartFromDock: true, autoEnabled: false, videoSelected: false,
    });
    const preference = await configureAutoVideoPreference(page);
    expect(clicks).toEqual(['dock', 'video', 'model', 'ratio', 'resolution']);
    expect(await probeJimengAgentSurface(page)).toMatchObject({
      preferenceKind: 'current', autoPopupOpen: true, autoEnabled: true, videoSelected: true,
    });
    expect((await runPreInputControlsCheck(page, preference)).ok).toBe(true);
    await closeVisiblePreferenceTooltip(page);
    expect((await runPreInputControlsCheck(page, preference)).ok).toBe(true);
    expect(clicks).toEqual(['dock', 'video', 'model', 'ratio', 'resolution']);
  });

  it('does not confuse a smart image tab with video or click a VIP model', async () => {
    // Smart settings can all be selected while the active media tab is image.
    const { page, clicks } = createPreferencePage({ open: true, model: true, ratio: true, resolution: true });
    expect(await probeJimengAgentSurface(page)).toMatchObject({ autoEnabled: true, videoSelected: false });
    await configureAutoVideoPreference(page);
    expect(clicks).toEqual(['video']);
  });

  it('finds the expandable Agent preference trigger even when its label is custom', async () => {
    // An initially non-smart preference still needs a way to open the card
    // and restore the smart video settings without choosing a specific model.
    const { page, clicks } = createPreferencePage({ dock: '自定义' });
    const preference = await configureAutoVideoPreference(page);
    expect((await runPreInputControlsCheck(page, preference)).ok).toBe(true);
    expect(clicks).toEqual(['dock', 'video', 'model', 'ratio', 'resolution']);
  });

  it('closes the current card via its dock trigger when Escape is ignored', async () => {
    // The fallback must identify the 智能 trigger, not a similarly named
    // option inside the still-open tooltip.
    const { page, clicks } = createPreferencePage({
      video: true, model: true, ratio: true, resolution: true, ignoreEscape: true,
    });
    await configureAutoVideoPreference(page);
    await closeVisiblePreferenceTooltip(page);
    expect(clicks).toEqual(['dock', 'dock']);
    expect((await probeJimengAgentSurface(page)).autoPopupOpen).toBe(false);
  });

  it('accepts the already-selected smart video card without clicking its hidden auto radio', async () => {
    // A checked input can be visually hidden; its read-back, not clickability,
    // proves an already configured resolution and avoids unnecessary changes.
    const { page, clicks } = createPreferencePage({
      video: true, model: true, ratio: true, resolution: true, bareResolution: true,
    });
    const preference = await configureAutoVideoPreference(page);
    expect((await runPreInputControlsCheck(page, preference)).ok).toBe(true);
    expect(clicks).toEqual(['dock']);
  });

  it.each(['model', 'ratio', 'resolution'])(
    'does not report Auto when the smart %s is not selected',
    async (unselected) => {
      // Every individual smart state is necessary, even when the other two
      // and the video tab are already selected.
      const { page } = createPreferencePage({
        open: true, video: true, model: true, ratio: true, resolution: true, [unselected]: false,
      });
      expect(await probeJimengAgentSurface(page)).toMatchObject({ autoEnabled: false, videoSelected: true });
    },
  );

  it('rejects ambiguous smart controls and contradictory active tabs', async () => {
    // Duplicate model matches and two active media tabs cannot certify video/Auto.
    const model = createPreferencePage({ open: true, video: true, model: true, ratio: true, resolution: true, duplicateModel: true });
    expect((await probeJimengAgentSurface(model.page)).autoEnabled).toBe(false);
    await expect(configureAutoVideoPreference(model.page)).rejects.toMatchObject({ phase: 'preference' });
    vi.restoreAllMocks();
    const tabs = createPreferencePage({ open: true, video: true, model: true, ratio: true, resolution: true, bothActive: true });
    expect((await probeJimengAgentSurface(tabs.page)).videoSelected).toBe(false);
    await expect(configureAutoVideoPreference(tabs.page)).rejects.toMatchObject({ phase: 'preference' });
  });

  it.each(['structure', 'videoTab', 'imageTab', 'model', 'ratio', 'resolution'])(
    'fails in the preference phase when current-card %s is missing',
    async (missing) => {
      // Missing structure or any smart setting must never fall back to dock text.
      const { page, clicks } = createPreferencePage({ missing });
      await expect(configureAutoVideoPreference(page)).rejects.toMatchObject({ phase: 'preference' });
      expect(clicks).not.toContain('vip');
    },
  );

  it.each(['video', 'model', 'ratio', 'resolution'])(
    'fails closed when clicking %s does not produce the selected state',
    async (blocked) => {
      // A visible button/input is not proof of an effective selection.
      const { page } = createPreferencePage({ blocked });
      await expect(configureAutoVideoPreference(page)).rejects.toMatchObject({ phase: 'preference' });
    },
  );

  it('rejects controls that stop being selected after a later re-render', async () => {
    // Final verification must read all settings together, not only each earlier click.
    const { page } = createPreferencePage({ resetModelAfter: 'ratio' });
    await expect(configureAutoVideoPreference(page)).rejects.toMatchObject({
      phase: 'preference', message: expect.stringContaining('remain selected together'),
    });
  });

  it('reports a replaced smart model target as a preference failure', async () => {
    // A re-render that invalidates the marked selector must not cause a
    // fallback to stale coordinates over a different model.
    const { page, clicks } = createPreferencePage({ throwControl: 'model' });
    await expect(configureAutoVideoPreference(page)).rejects.toMatchObject({ phase: 'preference' });
    expect(clicks).not.toContain('vip');
  });

  it('requires an actual verified video state for a closed smart dock', async () => {
    // Even a previously valid result cannot override an explicit image label or
    // a newly opened card that shows image mode.
    const { page, state, render } = createPreferencePage({ model: true, ratio: true, resolution: true });
    await expect(runPreInputControlsCheck(page)).rejects.toMatchObject({ phase: 'pre-input' });
    const preference = await configureAutoVideoPreference(page);
    state.video = false;
    render();
    await expect(runPreInputControlsCheck(page, preference)).rejects.toMatchObject({ phase: 'pre-input' });
    state.video = true;
    state.missing = 'structure';
    render();
    expect((await probeJimengAgentSurface(page)).autoPopupOpen).toBe(true);
    await expect(runPreInputControlsCheck(page, preference)).rejects.toMatchObject({ phase: 'pre-input' });
    state.open = false;
    state.imageDock = true;
    render();
    await expect(runPreInputControlsCheck(page, preference)).rejects.toMatchObject({ phase: 'pre-input' });
  });

  it('retains the legacy closed-dock fast path and switch/radio card path', async () => {
    // Legacy 自动 must remain usable without opening the Hub dropdown, while
    // a visible legacy card still requires its switch and video radio.
    const fast = createPreferencePage({ kind: 'legacy', dock: '自动' });
    await configureAutoVideoPreference(fast.page);
    expect(fast.clicks).toEqual([]);
    expect((await runPreInputControlsCheck(fast.page)).ok).toBe(true);
    vi.restoreAllMocks();
    const open = createPreferencePage({ kind: 'legacy', dock: '自定义', open: true });
    await configureAutoVideoPreference(open.page);
    expect(open.clicks).toEqual(['switch', 'video']);
    expect((await runPreInputControlsCheck(open.page)).ok).toBe(true);
    await closeVisiblePreferenceTooltip(open.page);
    expect((await probeJimengAgentSurface(open.page)).autoPopupOpen).toBe(false);
  });
});

describe('jimeng-agent/agent-dom — workspace URL', () => {
  it('builds the visible Jimeng generate workspace URL and encodes the workspace value', () => {
    expect(buildWorkspaceUrl('  id/with space  ')).toBe(
      `${JIMENG_GENERATE_URL}?workspace=id%2Fwith%20space`,
    );
  });

  it('rejects a missing or blank workspace before browser work', () => {
    expect(() => buildWorkspaceUrl('')).toThrow(ArgumentError);
    expect(() => buildWorkspaceUrl('  ')).toThrow(ArgumentError);
    expect(() => buildWorkspaceUrl(null)).toThrow(ArgumentError);
  });
});

describe('jimeng-agent/agent-dom — rich mention segmentation', () => {
  it('preserves ordinary text while replacing every resource placeholder with its asset', () => {
    const parts = buildMentionSegments('start @图片1 then @视频1 end', assets);
    expect(parts.map((part) => part.type)).toEqual([
      'text',
      'mention',
      'text',
      'mention',
      'text',
    ]);
    expect(parts[1]).toMatchObject({ label: '图片1', asset: assets[0] });
    expect(parts[3]).toMatchObject({ label: '视频1', asset: assets[1] });
    expect(parts[0].value).toBe('start ');
    expect(parts[4].value).toBe(' end');
  });

  it('keeps repeated references as separate rich-mention operations', () => {
    const parts = buildMentionSegments('@图片1 / @图片1', assets);
    const mentions = parts.filter((part) => part.type === 'mention');
    expect(mentions).toHaveLength(2);
    expect(mentions[0].asset).toBe(assets[0]);
    expect(mentions[1].asset).toBe(assets[0]);
  });

  it('preserves line-boundary and adjacent mentions without inventing text segments', () => {
    const parts = buildMentionSegments('@视频1\n@图片1@视频1', assets);

    expect(parts.map((part) => part.type)).toEqual([
      'mention',
      'newline',
      'mention',
      'mention',
    ]);
    expect(parts.filter((part) => part.type === 'mention').map((part) => part.label)).toEqual([
      '视频1',
      '图片1',
      '视频1',
    ]);
  });

  it('does not invent a plaintext fallback when a required upload is absent', () => {
    expect(() => buildMentionSegments('@音频1', assets)).toThrow(ArgumentError);
  });
});

describe('jimeng-agent/agent-dom — Enter event descriptors', () => {
  it('builds complete Chromium Enter events recognized by ProseMirror keymaps', () => {
    expect(buildEnterKeyEvents()).toEqual([
      {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        modifiers: 0,
        text: '\r',
        unmodifiedText: '\r',
      },
      {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        modifiers: 0,
      },
    ]);
  });

  it('adds Shift modifiers for soft-break Enter events', () => {
    expect(buildEnterKeyEvents(8)).toEqual([
      {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        modifiers: 8,
        text: '\r',
        unmodifiedText: '\r',
      },
      {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        modifiers: 8,
      },
    ]);
  });

  it('counts a soft break as landed only when the editor gained a break or a rendered newline', () => {
    const before = { breaks: 2, newlines: 3 };
    expect(softBreakLanded(before, { breaks: 3, newlines: 3 })).toBe(true);
    expect(softBreakLanded(before, { breaks: 2, newlines: 4 })).toBe(true);
    // Live 2026-12-01: swallowed header breaks left both counts unchanged.
    expect(softBreakLanded(before, { breaks: 2, newlines: 3 })).toBe(false);
  });

  it('presses again only after a break did not land and never returns silently', () => {
    const insert = sourceBetween('async function insertSoftBreak(', 'export function buildMentionCandidateExpression(');
    expect(insert).toContain('const before = await countPromptEditorBreaks(page);');
    expect(insert).toContain('if (softBreakLanded(before, after)) return;');
    expect(insert).toContain('await forceFrame(page);');
    expect(insert).toContain('No generation was submitted.');
    expect(insert).not.toContain('blocks.length >= 2');
  });
});

describe('jimeng-agent/agent-dom — mention input safety', () => {
  function createCandidateHarness(candidates, marker = 'candidate-marker') {
    class HTMLElement {}
    const createElement = (candidate) => {
      const element = new HTMLElement();
      element.innerText = candidate.text;
      element.textContent = candidate.text;
      element.className = candidate.className || 'mention-item';
      element.clicked = 0;
      element.isConnected = true;
      element.attributes = new Map();
      if (candidate.attributes) {
        for (const [name, value] of Object.entries(candidate.attributes)) {
          element.attributes.set(name, value);
        }
      }
      element.getAttribute = (name) => (
        name === 'aria-label'
          ? candidate.ariaLabel || ''
          : element.attributes.get(name) ?? null
      );
      element.setAttribute = (name, value) => {
        element.attributes.set(name, value);
      };
      element.removeAttribute = (name) => {
        element.attributes.delete(name);
      };
      element.getBoundingClientRect = () => ({
        left: 10,
        top: 20,
        width: 100,
        height: 40,
      });
      element.click = () => {
        element.clicked += 1;
      };
      return element;
    };
    const elements = candidates.map(createElement);
    const document = {
      querySelectorAll: (selector) => (
        selector === `[data-opencli-jimeng-target="${marker}"]`
          ? elements.filter(
            (element) => element.getAttribute('data-opencli-jimeng-target') === marker,
          )
          : elements
      ),
      querySelector: () => null,
    };
    const window = {
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
      }),
    };
    return {
      elements,
      run(expression) {
        return Function(
          'document',
          'window',
          'HTMLElement',
          `return ${expression}`,
        )(document, window, HTMLElement);
      },
      add(candidate) {
        const element = createElement(candidate);
        elements.push(element);
        return element;
      },
      replaceWithClone(index) {
        const original = elements[index];
        const clone = createElement({
          text: original.innerText,
          className: original.className,
          attributes: Object.fromEntries(original.attributes),
        });
        original.isConnected = false;
        elements[index] = clone;
        return clone;
      },
    };
  }

  it('uses one atomic DOM click without Escape or bare Enter in the normal mention path', () => {
    const insertion = sourceBetween(
      'async function insertRichMention(',
      '/** True if the composer has an orphan bare',
    );
    const candidateExpression = sourceBetween(
      'function buildMentionCandidateExpression(',
      'async function inspectMentionCandidateTarget(',
    );

    expect(insertion).not.toMatch(/(?:pressKeyWithGap|nativeKeyPress)\(page,\s*['"]Escape['"]/);
    expect(insertion).not.toContain('selectMentionCandidateWithGuardedEnter');
    expect(insertion).not.toContain('dispatchEnterKey(page');
    expect(insertion).toContain('openMentionPickerViaToolbar(page)');
    expect(insertion).toContain('if (!uniqueBeforeLabel?.ok)');
    expect(insertion).toContain('page.evaluate(buildMentionCandidateExpression(asset, marker, true))');
    expect(candidateExpression).toContain('matches.length !== 1');
    expect(candidateExpression).toContain('approved === matches[0].option');
    expect(candidateExpression).toContain('matches[0].option.click();');
    expect(candidateExpression).not.toContain('Input.dispatchKeyEvent');
    expect(candidateExpression).not.toMatch(/nativeKeyPress\(['"]Enter['"]/);
  });

  it('injects visible into the label-picker-missing diagnostic so a closed picker cannot crash prepare', () => {
    const insertion = sourceBetween(
      'async function insertRichMention(',
      '/** True if the composer has an orphan bare',
    );
    const logAt = insertion.indexOf('mention label picker missing');
    expect(logAt).toBeGreaterThanOrEqual(0);
    const evalAt = insertion.lastIndexOf('page.evaluate', logAt);
    expect(evalAt).toBeGreaterThanOrEqual(0);
    const diagnostic = insertion.slice(evalAt, logAt);
    expect(diagnostic).toContain('buildPromptEditorLocatorScript()');
    expect(diagnostic).toContain('.filter(visible)');
  });

  it('clicks only the same uniquely matched candidate marked by the preflight scan', () => {
    const asset = { label: '图片1', filename: 'hero.png', mentionName: 'hero' };
    const marker = 'candidate-marker';
    const harness = createCandidateHarness([{ text: '图片1 hero.png' }], marker);
    expect(harness.run(buildMentionCandidateExpression(asset, marker)))
      .toMatchObject({ ok: true, status: 'ready' });
    expect(harness.elements[0].clicked).toBe(0);

    expect(harness.run(buildMentionCandidateExpression(asset, marker, true)))
      .toMatchObject({ ok: true, status: 'clicked' });
    expect(harness.elements[0].clicked).toBe(1);
    expect(harness.elements[0].getAttribute('data-opencli-jimeng-target')).toBeNull();
  });

  it('refuses to click when the marked DOM node was replaced even with copied attributes', () => {
    const asset = { label: '图片1', filename: 'hero.png', mentionName: 'hero' };
    const marker = 'candidate-marker';
    const harness = createCandidateHarness([{ text: '图片1 hero.png' }], marker);
    expect(harness.run(buildMentionCandidateExpression(asset, marker))).toMatchObject({ ok: true });
    const clone = harness.replaceWithClone(0);

    expect(harness.run(buildMentionCandidateExpression(asset, marker, true)))
      .toMatchObject({ ok: false, status: 'candidate-changed' });
    expect(clone.clicked).toBe(0);
  });

  it('matches mention labels as whole tokens, not prefixes', () => {
    expect(mentionTextMatchesVariant('图片1 hero.png', '图片1')).toBe(true);
    expect(mentionTextMatchesVariant('图片10 scene.png', '图片1')).toBe(false);
    expect(mentionTextMatchesVariant('音频3 voice.mp3', '音频3')).toBe(true);
  });

  it('does not treat 图片10 as a unique match for 图片1', () => {
    const asset = { label: '图片1', filename: 'hero.png', mentionName: 'hero' };
    const marker = 'candidate-marker';
    const harness = createCandidateHarness([
      { text: '图片10 scene.png' },
      { text: '图片1 hero.png' },
    ], marker);
    expect(harness.run(buildMentionCandidateExpression(asset, marker)))
      .toMatchObject({ ok: true, status: 'ready' });
    expect(harness.elements[1].getAttribute('data-opencli-jimeng-target')).toBe(marker);
  });

  it('refuses to click when the final candidate scan is no longer unique', () => {
    const asset = { label: '音频1', filename: 'voice.mp3', mentionName: 'voice' };
    const marker = 'candidate-marker';
    const harness = createCandidateHarness([{ text: '音频1 voice.mp3' }], marker);
    expect(harness.run(buildMentionCandidateExpression(asset, marker))).toMatchObject({ ok: true });
    harness.add({ text: 'voice duplicate option' });

    expect(harness.run(buildMentionCandidateExpression(asset, marker, true)))
      .toMatchObject({ ok: false, count: 2 });
    expect(harness.elements.every((element) => element.clicked === 0)).toBe(true);
  });

  it('requires one ordered rich-chip append before accepting a mention commit', () => {
    const asset = { label: '图片1', filename: 'hero.png', mentionName: 'hero' };
    const before = {
      hasRaw: false,
      menuVisible: false,
      mentionLabels: ['图片1'],
    };
    const committed = {
      hasRaw: false,
      menuVisible: false,
      mentionLabels: ['图片1', '图片1'],
    };
    expect(isStrictMentionCommit(
      before,
      committed,
      { status: 'clicked' },
      asset,
      2,
    )).toBe(true);

    expect(isStrictMentionCommit(
      before,
      before,
      { status: 'clicked' },
      asset,
      2,
    )).toBe(false);
    expect(isStrictMentionCommit(
      before,
      { ...committed, hasRaw: true },
      { status: 'clicked' },
      asset,
      2,
    )).toBe(false);
    expect(isStrictMentionCommit(
      before,
      { ...committed, menuVisible: true },
      { status: 'clicked' },
      asset,
      2,
    )).toBe(false);
    expect(isStrictMentionCommit(
      before,
      { ...committed, mentionLabels: ['图片1', '视频1'] },
      { status: 'clicked' },
      asset,
      2,
    )).toBe(false);
    expect(isStrictMentionCommit(
      before,
      { ...committed, mentionLabels: ['图片1', '图片10'] },
      { status: 'clicked' },
      asset,
      2,
    )).toBe(false);
    expect(isStrictMentionCommit(
      before,
      committed,
      { status: 'candidate-changed' },
      asset,
      2,
    )).toBe(false);
  });

  it('treats an ordered chip append as success even when leftover raw @query remains to be stripped', () => {
    const asset = { label: '图片2', filename: 'scene.png', mentionName: 'scene' };
    const before = {
      hasRaw: true,
      menuVisible: false,
      mentionLabels: ['图片1'],
    };
    const after = {
      hasRaw: true,
      menuVisible: false,
      mentionLabels: ['图片1', '图片2'],
    };
    expect(isMentionChipAppended(before, after, asset, 2)).toBe(true);
    expect(isStrictMentionCommit(before, after, { status: 'clicked' }, asset, 2)).toBe(false);
    expect(isStrictMentionCommit(
      before,
      { ...after, hasRaw: false },
      { status: 'clicked' },
      asset,
      2,
    )).toBe(true);
  });

  it('strips leftover raw mention query after the chip is appended instead of failing the commit', () => {
    const wait = sourceBetween(
      'async function waitForMentionCommit(',
      'async function stripLeftoverRawMentionQuery(',
    );
    expect(wait).toContain('isMentionChipAppended(before, after, asset, expectedMentionCount)');
    expect(wait).toContain('stripLeftoverRawMentionQuery(page, asset)');
    expect(wait).toContain('stripAttempts < 3');
    expect(wait).not.toContain('after?.hasRaw');
  });

  it('finds leftover @图片N even when Jimeng wraps the typed query across a line break', () => {
    expect(findSpacedNeedleRange('以@图片2为环境', '@图片2')).toEqual({ start: 1, end: 5 });
    expect(findSpacedNeedleRange('以@图\n片2为环境', '@图片2')).toEqual({ start: 1, end: 6 });
    expect(findSpacedNeedleRange('以@图\n片2 图片2', '@图片2')).toEqual({ start: 1, end: 6 });
    expect(findSpacedNeedleRange('没有这个标签', '@图片2')).toBeNull();
  });

  it('treats any visible resource option as an open mention picker', () => {
    const stateReader = sourceBetween(
      'async function getMentionState(',
      'export function isStrictMentionCommit(',
    );
    const menuStart = stateReader.indexOf('const menuVisible =');
    const menuEnd = stateReader.indexOf('return {', menuStart);
    expect(menuStart).toBeGreaterThanOrEqual(0);
    expect(menuEnd).toBeGreaterThan(menuStart);
    const menuBlock = stateReader.slice(menuStart, menuEnd);
    expect(menuBlock).toContain('/(?:图片|视频|音频)\\\\d+/.test(text)');
    expect(menuBlock).not.toContain('variants.some');
  });

  it('keeps Escape in the existing failed-attempt rewind path', () => {
    const rewind = sourceBetween(
      'async function rewindMentionKeystrokes(',
      '/**\n * Pure DOM read of the mention picker.',
    );
    expect(rewind).toContain("pressKeyWithGap(page, 'Escape', 0.12)");
  });

  it('clears the composer without sending Escape that can collapse the dock', () => {
    const clear = sourceBetween(
      'async function clearComposer(',
      'async function getComposerClearState(',
    );
    expect(clear).not.toMatch(/nativeKeyPress\(['"]Escape['"]/);
    expect(clear).toContain("nativeKeyPress('a', ['Ctrl'])");
    expect(clear).toContain("nativeKeyPress('Backspace')");
  });

  it('attributes upload failures without reading historical document body text', () => {
    const snapshot = sourceBetween(
      'async function collectDockReferenceSnapshot(',
      '/**\n * Visible page health snapshot.',
    );
    const wait = sourceBetween(
      'async function waitForUploadCompletion(',
      'async function fillPromptWithRichMentions(',
    );
    expect(snapshot).not.toContain('document.body.innerText');
    expect(snapshot).not.toContain('raw.bodyText');
    expect(wait).toContain(
      'observeCurrentUploadFailure({',
    );
    expect(wait).not.toContain('snap.bodyText');
    expect(snapshot).toContain('registry?.[id] === el');
  });

  it('accepts a collapsed-strip removal when the visible card count stays constant', () => {
    const clear = sourceBetween(
      'const deadline = Date.now() + 3_000;',
      '// Keep the pointer away from the strip/history',
    );
    expect(clear).toContain('identityStillVisible');
    expect(clear).toContain('after.count < before.count || !identityStillVisible');
    expect(clear).toContain('reference identity remained');
  });

  it('acknowledges an upload through a collapsed tail card whose text changed', () => {
    const wait = sourceBetween(
      'async function waitForUploadCompletion(',
      'async function fillPromptWithRichMentions(',
    );
    // The collapsed-strip fallback needs the pre-upload card texts, the
    // expected asset label and both collapse signals ("is" and "was").
    expect(wait).toContain('evaluateUploadPoll(snap.cards, {');
    expect(wait).toContain('baselineCards,');
    expect(wait).toContain('expectedLabel: asset.label');
    expect(wait).toContain('hasCollapsedReferenceMore(baselineCards)');
    expect(wait).toContain('snap.hasCollapsedMoreEntry === true || collapsedBaseline');
    // The same candidate set (fingerprint) must repeat before confirming.
    expect(wait).toContain('stablePolls = poll.confirmed ? stablePolls + 1 : 0');
    expect(wait).not.toContain('isNewUploadCard');
  });
});

describe('jimeng-agent/agent-dom — current Jimeng upload contract', () => {
  it('matches both the current remove control element and the legacy remove attribute', () => {
    const selector = sourceBetween(
      'const REMOVE_CONTROL_SELECTOR = [',
      'const UPLOAD_BRIDGE_KEY',
    );
    expect(selector).toContain('[data-reference-remove-button="true"]');
    expect(selector).toContain('[class*="remove-button-"]:not([class*="remove-button-container"])');
  });

  it('treats the composer "+" tile as an upload entry so surface readiness no longer requires a resident file input', () => {
    const probe = sourceBetween(
      'export async function probeJimengAgentSurface(',
      'async function openWorkspace(',
    );
    expect(probe).toContain('const uploadTiles =');
    expect(probe).toContain('uploadTileCount: uploadTiles.length');
    expect(probe).toContain('ready: !!editor && (fileInputs.length > 0 || uploadTiles.length > 0)');
    expect(probe).not.toContain('ready: !!editor && fileInputs.length > 0');
  });

  it('intercepts the native chooser while preserving the site click lifecycle, with a legacy suppression fallback', () => {
    const bridge = sourceBetween(
      'async function installUploadBridge(',
      '/** Mark the newest visible composer "+" upload tile. */',
    );
    // File System Access API must be removed so the site falls back to a file input.
    expect(bridge).toContain('delete window.showOpenFilePicker');
    expect(bridge).toContain('file-system-access-not-suppressed');
    // Prefer native CDP interception so input.click() and the site's own
    // lifecycle still run without opening an operating-system dialog.
    expect(bridge).toContain("'Page.setInterceptFileChooserDialog'");
    expect(bridge).toContain('chooserIntercepted');
    // Older bridges retain the prior in-page suppression as a bounded fallback.
    expect(bridge).toContain('__opencliJimengFilePickerSuppressed');
    expect(bridge).toContain('proto.showPicker = function');
    expect(bridge).toContain('proto.click = function');
    expect(bridge).toContain("String(this.type).toLowerCase() === 'file'");

    const acquire = sourceBetween(
      'async function acquireUploadSlot(',
      'async function markVisibleUploadAlertBaseline(',
    );
    // Legacy input first, then the tile click and its synthetic retry.
    expect(acquire).toContain("via: 'existing-input'");
    expect(acquire).toContain("via: 'tile-click'");
    expect(acquire).toContain("via: 'tile-synthetic'");
    expect(acquire).toContain('await installUploadBridge(page)');
    expect(acquire).toContain('dispatchUploadTileSequence(page, tile.selector)');
  });

  it('replays a full pointer/mouse sequence so React accepts the tile activation', () => {
    const sequence = sourceBetween(
      'async function dispatchUploadTileSequence(',
      'async function waitForUploadFileInput(',
    );
    for (const event of ['pointerover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      expect(sequence).toContain(`fire('${event}'`);
    }
    expect(sequence).toContain('bubbles: true');
  });

  it('no longer asks the caller to avoid clicking the upload tile', () => {
    expect(agentDomSource).not.toContain('Do NOT click the dock "+" before setFileInput');
  });
});

describe('jimeng-agent/agent-dom — prompt structure validation', () => {
  it('preserves empty lines while normalizing mention markers and incidental whitespace', () => {
    expect(normalizePromptValidationLines('prefix\n\n@图片1 作为参考\n@视频1')).toEqual([
      'prefix',
      '',
      '图片1作为参考',
      '视频1',
    ]);
  });
});

describe('jimeng-agent/agent-dom — retry policy', () => {
  it('stops when the configured retry budget is exhausted', () => {
    expect(chooseRetryPlan({
      retriesUsed: 0,
      retryBudget: 0,
      priorInPlaceRetry: false,
      errorPhase: 'upload',
      failedAssetIndex: 0,
      surface: { ready: true, fileInputCount: 1 },
    })).toEqual({ kind: 'stop' });
  });

  it('prefers exactly one in-page resume for a healthy failed upload', () => {
    expect(chooseRetryPlan({
      retriesUsed: 0,
      retryBudget: 2,
      priorInPlaceRetry: false,
      errorPhase: 'upload',
      failedAssetIndex: 1,
      surface: { ready: true, fileInputCount: 1 },
    })).toEqual({ kind: 'resume', startAssetIndex: 1 });
  });

  it('uses a fresh workspace for unrecoverable state or after an in-page retry', () => {
    const common = {
      retriesUsed: 0,
      retryBudget: 2,
      errorPhase: 'upload',
      failedAssetIndex: 0,
    };
    expect(chooseRetryPlan({
      ...common,
      priorInPlaceRetry: false,
      surface: { ready: false, fileInputCount: 0 },
    })).toEqual({ kind: 'fresh', startAssetIndex: 0 });
    expect(chooseRetryPlan({
      ...common,
      priorInPlaceRetry: true,
      surface: { ready: true, fileInputCount: 1 },
    })).toEqual({ kind: 'fresh', startAssetIndex: 0 });
    expect(chooseRetryPlan({
      ...common,
      priorInPlaceRetry: false,
      errorPhase: 'mention',
      surface: { ready: true, fileInputCount: 1 },
    })).toEqual({ kind: 'fresh', startAssetIndex: 0 });
  });

  it('forces a full reload for clear failures', () => {
    const base = {
      retriesUsed: 0,
      retryBudget: 2,
      priorInPlaceRetry: false,
      failedAssetIndex: 0,
      surface: { ready: true, fileInputCount: 1 },
    };
    expect(chooseRetryPlan({
      ...base,
      errorPhase: 'clear-initial',
    })).toEqual({ kind: 'fresh', startAssetIndex: 0 });
  });

  it('stops immediately for unconfirmed or rejected submit failures even with retry budget > 0', () => {
    const base = {
      retriesUsed: 0,
      retryBudget: 3,
      priorInPlaceRetry: false,
      failedAssetIndex: 0,
      surface: { ready: true, fileInputCount: 1 },
    };
    expect(chooseRetryPlan({ ...base, errorPhase: 'submit-unconfirmed' })).toEqual({ kind: 'stop' });
    expect(chooseRetryPlan({ ...base, errorPhase: 'submit-rejected' })).toEqual({ kind: 'stop' });
    expect(chooseRetryPlan({ ...base, errorPhase: 'submit-capture-unavailable' })).toEqual({ kind: 'stop' });
    expect(chooseRetryPlan({ ...base, errorPhase: 'submit' })).toEqual({ kind: 'stop' });
    expect(chooseRetryPlan({ ...base, retryable: false })).toEqual({ kind: 'stop' });
  });

  it('allows safe fresh retry for submit-button-missing and proven submit-not-sent when retry budget remains', () => {
    expect(chooseRetryPlan({
      retriesUsed: 0,
      retryBudget: 2,
      priorInPlaceRetry: false,
      errorPhase: 'submit-button-missing',
      failedAssetIndex: 0,
      surface: { ready: true, fileInputCount: 1 },
    })).toEqual({ kind: 'fresh', startAssetIndex: 0 });

    expect(chooseRetryPlan({
      retriesUsed: 0,
      retryBudget: 2,
      priorInPlaceRetry: false,
      errorPhase: 'submit-not-sent',
      failedAssetIndex: 0,
      surface: { ready: true, fileInputCount: 1 },
    })).toEqual({ kind: 'fresh', startAssetIndex: 0 });

    expect(chooseRetryPlan({
      retriesUsed: 2,
      retryBudget: 2,
      priorInPlaceRetry: false,
      errorPhase: 'submit-not-sent',
      failedAssetIndex: 0,
      surface: { ready: true, fileInputCount: 1 },
    })).toEqual({ kind: 'stop' });
  });
});

describe('jimeng-agent/agent-dom — mention debug options', () => {
  it('keeps mention diagnostics disabled unless explicitly requested', () => {
    expect(resolveMentionDebugOptions({})).toEqual({
      enabled: false,
      sleepMs: 0,
      artifactRoot: null,
    });
  });

  it('parses an explicit visual pause and artifact root for one-click diagnostics', () => {
    expect(resolveMentionDebugOptions({
      OPENCLI_JIMENG_MENTION_DEBUG: 'true',
      OPENCLI_JIMENG_MENTION_DEBUG_SLEEP_MS: '2500',
      OPENCLI_JIMENG_MENTION_DEBUG_ROOT: '/tmp/jimeng-debug',
    })).toEqual({
      enabled: true,
      sleepMs: 2500,
      artifactRoot: '/tmp/jimeng-debug',
      stopPhase: 'after-click',
    });
  });

  it('rejects an unsafe or malformed debug pause', () => {
    expect(() => resolveMentionDebugOptions({
      OPENCLI_JIMENG_MENTION_DEBUG: '1',
      OPENCLI_JIMENG_MENTION_DEBUG_SLEEP_MS: '30001',
    })).toThrow(ArgumentError);
  });

  it('supports stopping before the candidate click for a manual comparison', () => {
    expect(resolveMentionDebugOptions({
      OPENCLI_JIMENG_MENTION_DEBUG: '1',
      OPENCLI_JIMENG_MENTION_DEBUG_STOP: 'before-click',
    })).toMatchObject({
      enabled: true,
      stopPhase: 'before-click',
    });
  });
});

describe('jimeng-agent/agent-dom — submit ACK runtime & safety', () => {
  function createSubmitPageMock({
    startNetworkCaptureOk = true,
    capturedEntries = [],
    drainEntries = [],
    readError = null,
    drainError = null,
    sleepErrorAfterClick = null,
    buttonCount = 1,
    pageState = { assetIdInComposer: true, assetIdOutsideComposer: false },
  } = {}) {
    const keyPresses = [];
    const clicks = [];
    let startCaptureCalledWith = null;
    let readCount = 0;
    let simulatedTime = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => simulatedTime);

    const page = {
      startNetworkCapture: vi.fn(async (pattern) => {
        startCaptureCalledWith = pattern;
        if (startNetworkCaptureOk instanceof Error) throw startNetworkCaptureOk;
        return Boolean(startNetworkCaptureOk);
      }),
      readNetworkCapture: vi.fn(async () => {
        readCount += 1;
        if (readCount === 1) {
          if (drainError) throw drainError;
          return drainEntries;
        }
        if (readError) throw readError;
        return typeof capturedEntries === 'function' ? capturedEntries(readCount - 1) : capturedEntries;
      }),
      evaluate: vi.fn(async (expr) => {
        if (expr.includes('submit-button')) {
          if (buttonCount === 0) return { ok: false, count: 0 };
          return { ok: true, count: buttonCount };
        }
        if (expr.includes('assetIdInComposer')) {
          return pageState;
        }
        return { ok: true };
      }),
      click: vi.fn(async (sel) => {
        clicks.push(sel);
        return { ok: true };
      }),
      sleep: vi.fn(async (seconds) => {
        if (sleepErrorAfterClick && clicks.length > 0) throw sleepErrorAfterClick;
        simulatedTime += Math.max(10, Math.round((seconds || 0.5) * 1000));
      }),
      nativeKeyPress: vi.fn(async (key) => {
        keyPresses.push(key);
      }),
      get keyPresses() { return keyPresses; },
      get clicks() { return clicks; },
      get startCaptureCalledWith() { return startCaptureCalledWith; },
      get readCount() { return readCount; },
    };
    return page;
  }

  const ASSET_ID = 'b7e4f19a2c0d5e68';
  const SUCCESS_ENTRY = {
    url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
    method: 'POST',
    status: 200,
    requestBody: JSON.stringify({
      conversation_id: '7488349283742819840',
      prompt: `资产编号：${ASSET_ID}`,
    }),
    responseBody: `event: handshake\ndata: {"thread_id":"7488349283742819842","conversation_id":"7488349283742819840"}\n\nevent: stream_complete\ndata: {"success":true,"error_code":0}\n\n`,
  };

  it('validates submit capabilities before attempting network capture', () => {
    expect(() => assertSubmitCapabilities({ startNetworkCapture: vi.fn(), readNetworkCapture: vi.fn() })).not.toThrow();
    expect(() => assertSubmitCapabilities({})).toThrow(/Missing page capability for submit/);
  });

  it('confirms submission on valid SSE ACK without pressing Escape', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [SUCCESS_ENTRY],
    });

    const result = await submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 1000, pollIntervalMs: 50 });
    expect(result).toMatchObject({
      accepted: true,
      confirmation: 'ack_confirmed',
      threadId: '7488349283742819842',
      conversationId: '7488349283742819840',
      submitRequestCount: 1,
    });
    expect(page.startNetworkCapture).toHaveBeenCalledWith(expect.stringContaining('conversation'));
    expect(page.click).toHaveBeenCalledTimes(1);
    expect(page.keyPresses).not.toContain('Escape');
  });

  it('fails before clicking when startNetworkCapture fails or is unavailable', async () => {
    const page = createSubmitPageMock({ startNetworkCaptureOk: false });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 500 })).rejects.toMatchObject({
      phase: 'submit-capture-unavailable',
      retryable: false,
    });
    expect(page.click).not.toHaveBeenCalled();
  });

  it('stops immediately when capture read fails during ACK polling', async () => {
    const page = createSubmitPageMock({
      readError: new Error('CDP session detached after submit click'),
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 500, pollIntervalMs: 50 })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
    expect(page.click).toHaveBeenCalledTimes(1);
  });

  it('treats a non-array post-click capture result as unconfirmed', async () => {
    const page = createSubmitPageMock({
      capturedEntries: { malformed: true },
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, {
      timeoutMs: 100,
      pollIntervalMs: 50,
    })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
    expect(page.click).toHaveBeenCalledTimes(1);
  });

  it('treats malformed post-click capture entries as unconfirmed', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [null],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, {
      timeoutMs: 100,
      pollIntervalMs: 50,
    })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
    expect(page.click).toHaveBeenCalledTimes(1);
  });

  it('stops without retrying when the post-click ACK wait itself fails', async () => {
    const page = createSubmitPageMock({
      sleepErrorAfterClick: new Error('browser bridge disconnected'),
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, {
      timeoutMs: 500,
      pollIntervalMs: 50,
    })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
    expect(page.click).toHaveBeenCalledTimes(1);
    expect(page.readNetworkCapture).toHaveBeenCalledTimes(1);
  });

  it('fails before clicking when pre-click network capture drain fails', async () => {
    const page = createSubmitPageMock({
      drainError: new Error('CDP Network domain disabled during drain'),
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 500 })).rejects.toMatchObject({
      phase: 'submit-capture-unavailable',
      retryable: false,
    });
    expect(page.click).not.toHaveBeenCalled();
  });

  it('fails before clicking when the pre-click drain payload is not an array', async () => {
    const page = createSubmitPageMock({
      drainEntries: { malformed: true },
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 500 })).rejects.toMatchObject({
      phase: 'submit-capture-unavailable',
      retryable: false,
    });
    expect(page.click).not.toHaveBeenCalled();
  });

  it('fails before clicking when the pre-click drain contains an entry without a URL', async () => {
    const page = createSubmitPageMock({
      drainEntries: [null],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 500 })).rejects.toMatchObject({
      phase: 'submit-capture-unavailable',
      retryable: false,
    });
    expect(page.click).not.toHaveBeenCalled();
  });

  it('accepts a delayed prior matching ACK before clicking again', async () => {
    const page = createSubmitPageMock({
      drainEntries: [SUCCESS_ENTRY],
      capturedEntries: [],
    });
    const result = await submitPreparedGeneration(page, ASSET_ID, {
      timeoutMs: 100,
      pollIntervalMs: 50,
    });
    expect(result).toMatchObject({
      accepted: true,
      confirmation: 'ack_confirmed',
      threadId: '7488349283742819842',
      conversationId: '7488349283742819840',
    });
    expect(page.click).not.toHaveBeenCalled();
    expect(page.readNetworkCapture).toHaveBeenCalledTimes(1);
  });

  it('accepts a delayed prior ACK when capture fields are nested', async () => {
    const page = createSubmitPageMock({
      drainEntries: [{
        request: {
          url: SUCCESS_ENTRY.url,
          method: 'POST',
          postData: SUCCESS_ENTRY.requestBody,
        },
        response: {
          status: 200,
          body: SUCCESS_ENTRY.responseBody,
        },
      }],
    });
    const result = await submitPreparedGeneration(page, ASSET_ID, {
      timeoutMs: 100,
      pollIntervalMs: 50,
    });
    expect(result).toMatchObject({
      accepted: true,
      confirmation: 'ack_confirmed',
      submitRequestCount: 1,
    });
    expect(page.click).not.toHaveBeenCalled();
  });

  it('stops before clicking when a prior matching request appears without a complete ACK', async () => {
    const page = createSubmitPageMock({
      drainEntries: [{
        ...SUCCESS_ENTRY,
        responseBody: null,
      }],
      capturedEntries: [],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, {
      timeoutMs: 100,
      pollIntervalMs: 50,
    })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
    expect(page.click).not.toHaveBeenCalled();
    expect(page.readNetworkCapture).toHaveBeenCalledTimes(1);
  });

  it('stops before clicking when a prior endpoint request has no correlatable body', async () => {
    const page = createSubmitPageMock({
      drainEntries: [{
        url: SUCCESS_ENTRY.url,
        method: 'POST',
        status: 200,
        requestBody: null,
        responseBody: SUCCESS_ENTRY.responseBody,
      }],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, {
      timeoutMs: 100,
      pollIntervalMs: 50,
    })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
    expect(page.click).not.toHaveBeenCalled();
  });

  it('stops before clicking when a prior confirmed ACK coexists with another endpoint request', async () => {
    const page = createSubmitPageMock({
      drainEntries: [
        SUCCESS_ENTRY,
        {
          ...SUCCESS_ENTRY,
          requestBody: JSON.stringify({
            conversation_id: 'different-conversation',
            prompt: 'different asset request',
          }),
        },
      ],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, {
      timeoutMs: 100,
      pollIntervalMs: 50,
    })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
    expect(page.click).not.toHaveBeenCalled();
  });

  it('stops before clicking when a prior matching endpoint capture omits its method', async () => {
    const page = createSubmitPageMock({
      drainEntries: [{
        ...SUCCESS_ENTRY,
        method: undefined,
      }],
      capturedEntries: [],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, {
      timeoutMs: 100,
      pollIntervalMs: 50,
    })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
    expect(page.click).not.toHaveBeenCalled();
  });

  it('confirms submission when page.click throws but valid ACK is captured (ACK wins)', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [SUCCESS_ENTRY],
    });
    page.click = vi.fn(async () => {
      throw new Error('CDP click failed / node detached');
    });

    const result = await submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 1000, pollIntervalMs: 50 });
    expect(result).toMatchObject({
      accepted: true,
      confirmation: 'ack_confirmed',
      threadId: '7488349283742819842',
      conversationId: '7488349283742819840',
      submitRequestCount: 1,
    });
  });

  it('returns safe not-sent when page.click throws and 0 requests were captured with prompt in composer', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [],
      pageState: { assetIdInComposer: true, assetIdOutsideComposer: false },
    });
    page.click = vi.fn(async () => {
      throw new Error('CDP click target unreachable');
    });

    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 100, pollIntervalMs: 50 })).rejects.toMatchObject({
      phase: 'submit-not-sent',
      retryable: true,
    });
  });

  it('classifies uncorrelatable endpoint request as unconfirmed', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [{
        url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
        method: 'POST',
        responseStatus: 200,
        requestBodyPreview: null,
        responsePreview: SUCCESS_ENTRY.responseBody,
      }],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 100, pollIntervalMs: 50 })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
  });

  it('classifies missing HTTP status in captured entry as unconfirmed', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [{
        url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
        method: 'POST',
        requestBodyPreview: JSON.stringify({ prompt: `资产编号：${ASSET_ID}` }),
        responsePreview: SUCCESS_ENTRY.responseBody,
      }],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 100, pollIntervalMs: 50 })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
  });

  it('classifies responseBodyTruncated=true as unconfirmed even if partial payload looks complete', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [{
        url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
        method: 'POST',
        responseStatus: 200,
        requestBodyPreview: JSON.stringify({ prompt: `资产编号：${ASSET_ID}` }),
        responsePreview: SUCCESS_ENTRY.responseBody,
        responseBodyTruncated: true,
      }],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 100, pollIntervalMs: 50 })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
  });

  it('confirms exact OpenCLI-shaped canary entry with responseStatus and responsePreview', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [{
        url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
        method: 'POST',
        responseStatus: 200,
        requestBodyPreview: JSON.stringify({
          conversation_id: 'ab792c30',
          prompt: `资产编号：${ASSET_ID}`,
        }),
        responsePreview: `id:canary-1\nevent:handshake\ndata:{"thread_id":327598892300,"conversation_id":"ab792c30"}\n\nevent:stream_complete\ndata:{"success":true,"error_code":"0","error_message":"success"}\n\n{"ret":"0","errmsg":"success"}`,
        responseBodyTruncated: false,
      }],
    });

    const result = await submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 1000, pollIntervalMs: 50 });
    expect(result).toMatchObject({
      accepted: true,
      confirmation: 'ack_confirmed',
      threadId: '327598892300',
      conversationId: 'ab792c30',
      submitRequestCount: 1,
    });
  });

  it('stops immediately on HTTP rejection without retrying', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [{
        url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
        method: 'POST',
        status: 403,
        requestBody: JSON.stringify({ prompt: `资产编号：${ASSET_ID}` }),
        responseBody: JSON.stringify({ error_msg: 'Forbidden' }),
      }],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 500, pollIntervalMs: 50 })).rejects.toMatchObject({
      phase: 'submit-rejected',
      retryable: false,
    });
  });

  it('stops immediately on business rejection without retrying', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [{
        url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
        method: 'POST',
        status: 200,
        requestBody: JSON.stringify({ prompt: `资产编号：${ASSET_ID}` }),
        responseBody: `event: stream_complete\ndata: {"success":false,"error_code":10403,"error_msg":"Account quota limit"}\n\n`,
      }],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 500, pollIntervalMs: 50 })).rejects.toMatchObject({
      phase: 'submit-rejected',
      retryable: false,
    });
  });

  it('classifies timeout as unconfirmed when request was sent but no response completed', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [{
        url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
        method: 'POST',
        status: 200,
        requestBody: JSON.stringify({ prompt: `资产编号：${ASSET_ID}` }),
        responseBody: null,
      }],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 100, pollIntervalMs: 50 })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
  });

  it('reads the destructive post-click capture buffer once and never downgrades a seen request', async () => {
    const pendingEntry = {
      url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
      method: 'POST',
      status: 200,
      requestBody: JSON.stringify({
        conversation_id: '7488349283742819840',
        prompt: `资产编号：${ASSET_ID}`,
      }),
      responseBody: null,
    };
    const page = createSubmitPageMock({
      capturedEntries: (postClickReadCount) => (
        postClickReadCount === 1 ? [pendingEntry] : []
      ),
    });

    await expect(submitPreparedGeneration(page, ASSET_ID, {
      timeoutMs: 100,
      pollIntervalMs: 50,
    })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
    expect(page.readNetworkCapture).toHaveBeenCalledTimes(2);
    expect(page.readCount).toBe(2);
  });

  it('classifies timeout as unconfirmed when stream is truncated before completion', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [{
        url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
        method: 'POST',
        status: 200,
        requestBody: JSON.stringify({ prompt: `资产编号：${ASSET_ID}` }),
        responseBody: `event: handshake\ndata: {"thread_id":"7488349283742819842"}\n\n`,
      }],
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 100, pollIntervalMs: 50 })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
  });

  it('identifies safe not-sent state when 0 requests captured and prompt remains in composer', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [],
      pageState: { assetIdInComposer: true, assetIdOutsideComposer: false },
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 100, pollIntervalMs: 50 })).rejects.toMatchObject({
      phase: 'submit-not-sent',
      retryable: true,
    });
  });

  it('identifies unconfirmed state when 0 requests captured but prompt appeared outside composer', async () => {
    const page = createSubmitPageMock({
      capturedEntries: [],
      pageState: { assetIdInComposer: false, assetIdOutsideComposer: true },
    });
    await expect(submitPreparedGeneration(page, ASSET_ID, { timeoutMs: 100, pollIntervalMs: 50 })).rejects.toMatchObject({
      phase: 'submit-unconfirmed',
      retryable: false,
    });
  });
});

const CREDIT_WORKSPACE = '11718040705548';
const CREDIT_ASSET_ID = 'b7e4f19a2c0d5e68';
const CREDIT_WORKSPACE_URL = buildWorkspaceUrl(CREDIT_WORKSPACE);

function creditCard(count = 1, total = '90', attrs = '') {
  return `<section class="group-Abc123"><div class="header-Abc123">将生成以下视频（<span>${count}</span>）</div>
    <p>本次消耗 0 积分</p><div role="button" data-control="credit" ${attrs}><span>${total} 全部生成</span></div></section>`;
}

function chatTurn(id, reply, marker = `资产编号：${id}`) {
  return `<div data-generated-record-key="record-${id}" class="record-Qwerty"><div class="agentic-record-content-K4ET6s">
    <div class="user-message-TbhCkq"><div class="bubble-KT43nF"><span>生成视频\n\n${marker}\n\n---\n\n用户提示词</span></div></div>
    <div class="operations-rE6f8Z user-message-operation-Ab12Cd"><button>修改提示词</button></div>
    <div class="last-assistant-output-Q3v4hK"><p>收到</p>${reply}</div>
  </div></div>`;
}

async function createCreditPage(reply, { other = '', afterClick = reply } = {}) {
  const chatHtml = (body) => `<div class="record-list-Abc123">${chatTurn(CREDIT_ASSET_ID, body)}${other}</div>`;
  const result = createPreferencePage({
    collapseInnerText: true,
    chatHtml: chatHtml(reply),
    onClick: (control) => { if (control === 'credit') result.state.chatHtml = chatHtml(afterClick); },
  });
  await result.page.goto(CREDIT_WORKSPACE_URL);
  return result;
}

describe('jimeng-agent — credit confirmation', () => {
  it.each([
    ['within budget', creditCard(), 100, 'queued', 90, true, 1],
    ['equal to budget', creditCard(), 90, 'queued', 90, true, 1],
    ['two matching labels share a button', creditCard().replace('</span></div>', '</span><span>90 全部生成</span></div>'), 90, 'queued', 90, true, 1],
    ['over budget', creditCard(), 89, 'over_budget', 90, false, 1],
    ['no budget', creditCard(), null, 'card_pending', 90, false, 1],
    ['two videos', creditCard(2), 90, 'card_mismatch', 90, false, 2],
    ['two buttons', `${creditCard()}<button>90 全部生成</button>`, 90, 'card_mismatch', null, false, 2],
    ['unsafe integer total', creditCard(1, '9007199254740992'), 90, 'card_mismatch', null, false, 2],
    ['already queueing', '<p>排队加速中</p>', 0, 'queued', null, false, 0],
    ['already submitted with a stale card', `<p>已提交 ✅</p>${creditCard()}`, 90, 'queued', 90, false, 0],
    ['title but no button', '<div>将生成以下视频（1）</div>', 90, 'unknown', null, false, 120],
    ['hidden button and queue status', `<div style="display:none">已提交 ✅${creditCard()}</div>`, 90, 'unknown', null, false, 120],
    ['disabled or loading button', creditCard(1, '90', 'aria-busy="true" class="submit-loading-AbCd12"'), 90, 'card_pending', 90, false, 120],
  ])('reports the matching record when %s', async (_label, reply, maxCredits, generation, credits, cardClicked, seconds) => {
    // A different asset has its own live card; the matching turn alone determines the result.
    const { page, clicks } = await createCreditPage(reply, {
      other: chatTurn('1111111111111111', creditCard()), afterClick: '<p>排队中</p>',
    });
    const start = Date.now();
    expect(await observeGeneration(page, { assetId: CREDIT_ASSET_ID, maxCredits }, CREDIT_WORKSPACE_URL)).toEqual({
      generation, credits, cardClicked, maxCredits,
      // Neither case renders a visible confirm control in the matching record.
      ...(generation === 'unknown' ? { generationDetail: 'no-card' } : {}),
    });
    expect(Date.now() - start).toBe(seconds * 1000);
    expect(clicks).toEqual(cardClicked ? ['credit'] : []);
  });

  // Live Jimeng card (2026-12-01): the button computes to visibility:hidden and
  // its content layer paints the credits and label; the user sees and can press it.
  it('clicks the live card whose button is visibility:hidden behind a visible content layer', async () => {
    const liveCard = `<div class="form-Ab12Cd"><div class="groups-Ab12Cd"><div class="group-Ab12Cd">
      <div class="header-R6SIDK">将生成以下视频（1）</div></div></div>
      <div class="actions-Ab12Cd">
        <button class="lv-btn lv-btn-secondary action-button-_wTDQc" style="visibility:hidden"><span class="content-nGDqzJ" style="visibility:visible">取消</span></button>
        <button class="lv-btn lv-btn-primary action-button-_wTDQc" data-control="credit" style="visibility:hidden"><span class="content-nGDqzJ" style="visibility:visible"><span class="credit-price-display-cAQlkg credit-hkoxx4"><svg></svg><span class="actual-credits-dVXVG2">54</span></span><span class="label-Za8CRn">全部生成</span></span></button>
      </div></div>`;
    const { page, clicks } = await createCreditPage(liveCard, { afterClick: '<p>已提交 ✅</p>' });
    expect(await observeGeneration(page, { assetId: CREDIT_ASSET_ID, maxCredits: 54 }, CREDIT_WORKSPACE_URL)).toEqual({
      generation: 'queued', credits: 54, cardClicked: true, maxCredits: 54,
    });
    expect(clicks).toEqual(['credit']);
  });

  // Live (2026-12-01): in a covered automation window requestAnimationFrame
  // stalled and the virtual list mounted the newest record only after a
  // screenshot forced a frame.
  it('forces frames until a late record mounts', async () => {
    const { page, state, render, clicks } = await createCreditPage(creditCard(1, '54'), { afterClick: '<p>已提交 ✅</p>' });
    state.chatHtml = chatTurn('1111111111111111', '<p>已提交 ✅</p>');
    render();
    const frames = [];
    page.screenshot = async (options) => {
      frames.push(options);
      if (frames.length === 2) {
        state.chatHtml = chatTurn(CREDIT_ASSET_ID, creditCard(1, '54'));
        render();
      }
      return '';
    };
    expect(await observeGeneration(page, { assetId: CREDIT_ASSET_ID, maxCredits: 54 }, CREDIT_WORKSPACE_URL)).toEqual({
      generation: 'queued', credits: 54, cardClicked: true, maxCredits: 54,
    });
    expect(frames.slice(0, 2)).toEqual([{ format: 'jpeg', quality: 1 }, { format: 'jpeg', quality: 1 }]);
    expect(clicks).toEqual(['credit']);
  });

  it.each([
    ['marker only in assistant content', chatTurn('other', `<p>\n资产编号：${CREDIT_ASSET_ID}\n</p>${creditCard()}`, '没有资产编号')],
    ['nested record', chatTurn(CREDIT_ASSET_ID, `${creditCard()}${chatTurn('other', '')}`)],
    ['duplicate record', chatTurn(CREDIT_ASSET_ID, creditCard()).repeat(2)],
    ['card text only in the user content', chatTurn(CREDIT_ASSET_ID, '', `资产编号：${CREDIT_ASSET_ID}\n\n${creditCard()}`)],
  ])('does not click with %s', async (_label, html) => {
    // A click requires both one unambiguous record and evidence outside its user content.
    const { page, state, render, clicks } = await createCreditPage('');
    state.chatHtml = html;
    render();
    const row = await observeGeneration(page, { assetId: CREDIT_ASSET_ID, maxCredits: 90 }, CREDIT_WORKSPACE_URL);
    expect(row.generation).toBe('unknown');
    expect(clicks).toEqual([]);
  });

  it('waits for the same price on consecutive polls before clicking', async () => {
    const { page, state, render, clicks } = await createCreditPage(creditCard(1, '88'), { afterClick: '<p>已提交 ✅</p>' });
    const sleep = page.sleep;
    const start = Date.now();
    let waits = 0;
    page.sleep = async (seconds) => {
      // The first ready price is replaced before the next poll. Only the third
      // poll may click, once the replacement price has persisted for a second.
      expect(clicks).toEqual([]);
      await sleep(seconds);
      if (++waits === 1) {
        state.chatHtml = chatTurn(CREDIT_ASSET_ID, creditCard(1, '89'));
        render();
      }
    };
    expect(await observeGeneration(page, { assetId: CREDIT_ASSET_ID, maxCredits: 90 }, CREDIT_WORKSPACE_URL)).toEqual({
      generation: 'queued', credits: 89, cardClicked: true, maxCredits: 90,
    });
    expect(Date.now() - start).toBe(2_000);
    expect(clicks).toEqual(['credit']);
  });

  it('waits while the record is hidden or shows only a title, then observes the queue', async () => {
    const title = '<div>将生成以下视频（1）</div>';
    const { page, state, render, clicks } = await createCreditPage(title);
    state.chatHtml = `<div style="visibility:hidden">${chatTurn(CREDIT_ASSET_ID, creditCard())}</div>`;
    render();
    const sleep = page.sleep;
    let waits = 0;
    page.sleep = async (seconds) => {
      await sleep(seconds);
      state.chatHtml = chatTurn(CREDIT_ASSET_ID, ++waits < 4 ? title : `${title}<p>已提交 ✅</p>`);
      render();
    };
    expect(await observeGeneration(page, { assetId: CREDIT_ASSET_ID, maxCredits: 90 }, CREDIT_WORKSPACE_URL)).toEqual({
      generation: 'queued', credits: null, cardClicked: false, maxCredits: 90,
    });
    expect(waits).toBe(4);
    expect(clicks).toEqual([]);
  });

  it('does not bind a quote of the target asset id in another prompt', async () => {
    const { page, state, render, clicks } = await createCreditPage('');
    state.chatHtml = chatTurn(`1111111111111111\n---\n资产编号：${CREDIT_ASSET_ID}`, creditCard());
    render();
    const row = await observeGeneration(page, { assetId: CREDIT_ASSET_ID, maxCredits: 90 }, CREDIT_WORKSPACE_URL);
    expect(row.generation).toBe('unknown');
    expect(clicks).toEqual([]);
  });

  it('never repeats an unverified click or uses another turn to verify it', async () => {
    // The target card remains clickable after dispatch, but only a later turn has 已提交.
    const { page, clicks } = await createCreditPage(creditCard(), {
      other: chatTurn('1111111111111111', '<p>已提交 ✅</p>'),
    });
    const evaluateOnce = page.evaluateOnce.bind(page);
    page.evaluateOnce = vi.fn(async (expr) => {
      await evaluateOnce(expr);
      throw new Error('bridge lost the reply after dispatch');
    });
    const start = Date.now();
    expect(await observeGeneration(page, { assetId: CREDIT_ASSET_ID, maxCredits: 90 }, CREDIT_WORKSPACE_URL)).toEqual({
      generation: 'click_unverified', credits: 90, cardClicked: true, maxCredits: 90,
    });
    expect(clicks).toEqual(['credit']);
    expect(page.evaluateOnce).toHaveBeenCalledTimes(1);
    expect(Date.now() - start).toBe(91_000); // One stabilizing poll, then the 90-second verification window.
  });

  it('revalidates the total if the DOM changes just before the click', async () => {
    const { page, state, render, clicks } = await createCreditPage(creditCard());
    const oldEvaluateOnce = page.evaluateOnce.bind(page);
    page.evaluateOnce = (expr) => {
      state.chatHtml = chatTurn(CREDIT_ASSET_ID, creditCard(1, '89'));
      render();
      return oldEvaluateOnce(expr);
    };
    expect(await observeGeneration(page, { assetId: CREDIT_ASSET_ID, maxCredits: 90 }, CREDIT_WORKSPACE_URL)).toEqual({
      generation: 'card_pending', credits: 89, cardClicked: false, maxCredits: 90,
    });
    expect(clicks).toEqual([]);
  });

  it('leaves the card pending if the bridge cannot guarantee a non-replayed click', async () => {
    const { page, clicks } = await createCreditPage(creditCard());
    delete page.evaluateOnce;
    expect(await observeGeneration(page, { assetId: CREDIT_ASSET_ID, maxCredits: 90 }, CREDIT_WORKSPACE_URL)).toEqual({
      generation: 'card_pending', credits: 90, cardClicked: false, maxCredits: 90,
    });
    expect(clicks).toEqual([]);
  });

  it.each([
    [creditCard(), 'queued', 90, true, undefined],
    ['<p>已提交 ✅</p>', 'queued', null, false, undefined],
    ['', 'unknown', null, false, 'no-card'],
  ])('confirm returns a CLI row for an existing turn without using the composer', async (reply, generation, credits, clicked, detail) => {
    const { page, clicks } = await createCreditPage(reply, { afterClick: '<p>已提交 ✅</p>' });
    const args = { workspace: CREDIT_WORKSPACE, 'asset-id': CREDIT_ASSET_ID, 'max-credits': '90' };
    expect(await confirmCommand.func(page, args)).toEqual([{
      workspace: CREDIT_WORKSPACE, 'workspace-url': CREDIT_WORKSPACE_URL, 'asset-id': CREDIT_ASSET_ID,
      generation, credits, 'card-clicked': clicked, 'max-credits': 90,
      ...(detail ? { 'generation-detail': detail } : {}),
    }]);
    expect(clicks).toEqual(clicked ? ['credit'] : []);
  });

  it('confirm rejects missing budget and invalid asset ids before navigation', async () => {
    const page = { goto: vi.fn() };
    const args = { workspace: CREDIT_WORKSPACE, 'asset-id': CREDIT_ASSET_ID };
    await expect(confirmCommand.func(page, args)).rejects.toThrow(/--max-credits/);
    await expect(confirmCommand.func(page, { ...args, 'asset-id': 'invalid', 'max-credits': 90 })).rejects.toThrow(/--asset-id/);
    expect(page.goto).not.toHaveBeenCalled();
  });
});

// The header history search does not index Agent turns (live, 2026-12-01), so
// status resolves an asset id through its conversation record.
describe('jimeng-agent — status through the conversation record', () => {
  const canonical = { workspace: CREDIT_WORKSPACE, searchKey: CREDIT_ASSET_ID, download: false, maxPages: 2 };
  const videoCard = (inner) => `<div class="slot-card-container-atCTDD"><div class="video-card-container-HI8Osu">${inner}</div></div>`;
  const statusPage = async (chatHtml) => {
    const result = createPreferencePage({ chatHtml });
    await result.page.goto(CREDIT_WORKSPACE_URL);
    return result;
  };

  it.each([
    ['ready', `<p>已提交 ✅ 视频正在生成中</p>${videoCard('<video src="https://v3-artist.vlabvod.com/a.mp4"></video>')}`],
    ['generating', `<p>已提交 ✅</p>${videoCard('<div>排队加速中</div>')}`],
    ['generating', '<p>已提交 ✅</p>'],
    ['card_pending', creditCard(1, '54')],
    ['cancelled', '<p>已提交 ✅</p><p>生成已取消。积分已返还</p>'],
    ['failed', `<p>已提交 ✅</p>${videoCard('<div>生成失败</div>')}`],
  ])('reports %s from what Jimeng rendered', async (status, reply) => {
    // The prompt quotes words from every state; only the reply may decide.
    const prompt = `资产编号：${CREDIT_ASSET_ID}\n\n---\n\n已提交 生成失败 生成已取消 <video src="https://x"></video>`;
    const { page } = await statusPage(chatTurn('1111111111111111', '<p>已提交 ✅</p>') + chatTurn(CREDIT_ASSET_ID, reply, prompt));
    const [row] = await runRecordStatus(page, canonical);
    expect(row).toMatchObject({ status, dataId: CREDIT_ASSET_ID, source: 'conversation', matchCount: 1, downloaded: false });
  });

  it('waits out the brief duplicate render of the first viewport', async () => {
    const { page, state, render } = await statusPage(chatTurn(CREDIT_ASSET_ID, creditCard()).repeat(2));
    const sleep = page.sleep.bind(page);
    page.sleep = async (seconds) => {
      state.chatHtml = chatTurn(CREDIT_ASSET_ID, creditCard());
      render();
      return sleep(seconds);
    };
    const [row] = await runRecordStatus(page, canonical);
    expect(row.status).toBe('card_pending');
  });

  it('returns null when no record carries the asset id so the history search can run', async () => {
    const { page } = await statusPage(chatTurn('1111111111111111', '<p>已提交 ✅</p>'));
    expect(await runRecordStatus(page, canonical)).toBeNull();
  });

  it('skips the download when the record is not ready', async () => {
    const { page } = await statusPage(chatTurn(CREDIT_ASSET_ID, creditCard()));
    const [row] = await runRecordStatus(page, { ...canonical, download: true, outputDir: '/nonexistent' });
    expect(row).toMatchObject({ status: 'card_pending', downloaded: false, downloadSkipped: 'card_pending' });
  });

  // Ensure Jimeng's own reply text (such as the chosen model line) is exposed
  // separately from the prompt-leading `text` field so callers can detect model downgrades.
  it('exposes the assistant reply text without including the user prompt', async () => {
    const longPrompt = `资产编号：${CREDIT_ASSET_ID}\n\n---\n\n${'长提示词内容'.repeat(80)}`;
    const reply = '<p>已提交生成任务</p><p>模型：Seedance2.0 Fast VIP</p><p>排队加速中</p>';
    const { page } = await statusPage(chatTurn(CREDIT_ASSET_ID, reply, longPrompt));
    const [row] = await runRecordStatus(page, canonical);
    expect(row.status).toBe('generating');
    expect(row.reply).toContain('模型：Seedance2.0 Fast VIP');
    expect(row.reply).not.toContain('长提示词内容');
  });
});

describe('jimeng-agent/agent-dom — prepareJimengAgentAsk submit orchestration', () => {
  const ASSET_ID = CREDIT_ASSET_ID;

  function createOrchestrationPageMock({
    networkEntries = [],
    mediaVisibility = null,
    tabVisibility = () => 'visible',
    tabLocation = (url) => url,
    uploadSnapshot = null,
    pickerReferences = null,
    generationPage = null,
    surfaceReady = () => true,
    modalOnAttempts = [],
  } = {}) {
    let modalOpen = false;
    let uploadCount = 0;
    let uploadPoll = 0;
    let referenceCount = 0;
    let pickerOpen = false;
    let submitAttempts = 0;
    let captureReadCount = 0;
    let mediaVisibilityProbes = 0;
    const clicks = [];
    const openWorkspaceCalls = [];
    let workspaceWindow = {};
    let simulatedTime = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => simulatedTime);

    const page = {
      getActivePage: vi.fn(() => 'leased-generate'),
      selectTab: vi.fn(async () => {}),
      goto: vi.fn(async (url) => {
        openWorkspaceCalls.push(url);
        workspaceWindow = {};
        modalOpen = modalOnAttempts.includes(openWorkspaceCalls.length);
      }),
      sleep: vi.fn(async (seconds) => {
        simulatedTime += Math.max(10, Math.round((seconds || 0.5) * 1000));
      }),
      click: vi.fn(async (sel) => {
        clicks.push(sel);
        if (sel.includes('mention-at-')) pickerOpen = true;
        if (sel.includes('close-reference-picker-')) pickerOpen = false;
        if (sel.includes('blocking-modal-')) modalOpen = false;
        return { ok: true };
      }),
      nativeClick: vi.fn(async () => ({})),
      nativeKeyPress: vi.fn(async () => ({})),
      nativeType: vi.fn(async () => ({})),
      insertText: vi.fn(async () => ({})),
      setFileInput: vi.fn(async () => {
        uploadCount += 1;
        uploadPoll = 0;
      }),
      cdp: vi.fn(async () => ({})),
      startNetworkCapture: vi.fn(async () => {
        captureReadCount = 0;
        return true;
      }),
      readNetworkCapture: vi.fn(async () => {
        captureReadCount += 1;
        if (captureReadCount === 1) return [];
        if (typeof networkEntries === 'function') {
          return networkEntries(submitAttempts);
        }
        return networkEntries;
      }),
      evaluateOnce: vi.fn(async (expr) => generationPage?.evaluateOnce(expr)),
      evaluate: vi.fn(async (expr) => {
        if (expr.includes('__opencliJimengWorkspace_')) {
          return Function('window', 'document', `return ${expr}`)(workspaceWindow, { readyState: 'complete' });
        }
        if (expr.includes('.lv-modal-wrapper')) {
          const texts = modalOpen ? ['桌面端全能画布 立即体验'] : [];
          return { texts, marked: modalOpen && expr.includes('jimeng-blocking-modal-') ? texts[0] : null };
        }
        if (pickerReferences && expr.includes('const referenceLists')) {
          return pickerOpen ? pickerReferences(uploadCount) : [];
        }
        if (uploadSnapshot && expr.includes('const stripCandidates')) {
          const { cards, alerts = [], groupStyle } = uploadSnapshot(uploadCount, ++uploadPoll);
          referenceCount = cards.filter((card) => !card.hasUploadSlot).length;
          return { ok: true, editorFound: true, strips: [{ descendants: cards, groupStyle }], alerts };
        }
        if (uploadSnapshot && expr.includes('const preferred = inputs.filter')) {
          return { ok: true, selector: '#reference-upload' };
        }
        if (uploadSnapshot && expr.includes('const registry = Object.create(null)')) return [];
        if (expr.startsWith('(function inspectRecord(')) return generationPage?.evaluate(expr);
        // The workspace probe runs on the leased page; the media-decode probe
        // happens later, just before uploads, when visibility can have changed.
        if (expr === 'document.visibilityState') {
          mediaVisibilityProbes += 1;
          return mediaVisibility;
        }
        if (expr.includes('document.visibilityState')) {
          return Function('document', 'location', `return ${expr}`)(
            { visibilityState: tabVisibility() }, { href: tabLocation(openWorkspaceCalls.at(-1)) },
          );
        }
        // Surface probe
        if (expr.includes('FILE_INPUT_SELECTOR') || expr.includes('dockScope') || (expr.includes('editors') && expr.includes('fileInputs'))) {
          return {
            modeText: 'Agent 模式',
            dockText: 'Agent 模式 自动',
            agentSelected: true,
            autoEnabled: true,
            videoSelected: true,
            autoFromDock: true,
            autoPopupOpen: false,
            editorCount: 1,
            editorReady: surfaceReady(openWorkspaceCalls.length),
            fileInputCount: 1,
            ready: surfaceReady(openWorkspaceCalls.length),
            referenceCount: 0,
          };
        }
        // Draft clear
        if (expr.includes('data-opencli-jimeng-upload-slot')) {
          return { cleared: true, slotCount: 0 };
        }
        // Checkpoint snapshot
        if (expr.includes('observedMentionLabels') || expr.includes('submitCandidates')) {
          return {
            surfaceReady: true,
            referenceCount,
            mentionCount: 0,
            observedMentionLabels: [],
            observedMentionSources: [],
            rawAt: false,
            menuVisible: pickerOpen,
            editorLines: ['prompttext资产编号：' + ASSET_ID],
            editorTextNormalized: 'prompttext资产编号：' + ASSET_ID,
            submitEnabled: true,
          };
        }
        // Composer clear
        if (expr.includes('data-rich-placeholder') || expr.includes('ProseMirror-separator') || expr.includes("nativeKeyPress('a'") || expr.includes('composerClearState')) {
          return { empty: true, textLength: 0, mentionCount: 0 };
        }
        // Dock reference snapshot
        if (expr.includes('stripCandidates') || expr.includes('reference-group')) {
          return { ok: true, editorFound: true, strips: [], alerts: [] };
        }
        // Submit button marking
        if (expr.includes('submit-button')) {
          submitAttempts += 1;
          return { ok: true, count: 1 };
        }
        // AssetId in composer check
        if (expr.includes('assetIdInComposer')) {
          return { assetIdInComposer: true, assetIdOutsideComposer: false };
        }
        return { ok: true };
      }),
      get clicks() { return clicks; },
      get openWorkspaceCalls() { return openWorkspaceCalls; },
      get submitAttempts() { return submitAttempts; },
      get mediaVisibilityProbes() { return mediaVisibilityProbes; },
    };
    return page;
  }

  function mediaAssets() {
    return [
      {
        kind: 'image',
        label: '图片1',
        filename: 'hero.png',
        mentionName: 'hero',
        browserPath: 'C:\\assets\\hero.png',
      },
      {
        kind: 'video',
        label: '视频1',
        filename: 'move.mp4',
        mentionName: 'move',
        browserPath: 'C:\\assets\\move.mp4',
      },
    ];
  }

  const SUCCESS_ENTRY = {
    url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
    method: 'POST',
    status: 200,
    requestBody: JSON.stringify({
      conversation_id: '7488349283742819840',
      prompt: `资产编号：${ASSET_ID}`,
    }),
    responseBody: `event: handshake\ndata: {"thread_id":"7488349283742819842","conversation_id":"7488349283742819840"}\n\nevent: stream_complete\ndata: {"success":true,"error_code":0}\n\n`,
  };

  it('runs --submit 0 without starting network capture or clicking generate', async () => {
    const page = createOrchestrationPageMock();
    delete page.startNetworkCapture;
    delete page.readNetworkCapture;

    const result = await prepareJimengAgentAsk(page, {
      workspace: '11718040705548',
      assetId: ASSET_ID,
      agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
      submit: false,
      retry: 0,
    }, []);

    expect(result).toMatchObject({
      status: 'prepared',
      submitted: false,
      checkpointOk: true,
      confirmation: 'none',
      threadId: '',
      conversationId: '',
      submitRequestCount: 0,
      generation: 'not_submitted',
      credits: null,
      cardClicked: false,
      maxCredits: null,
    });
    expect(page.evaluate.mock.calls.some(([expr]) => expr.startsWith('(function inspectRecord('))).toBe(false);
    expect(page.clicks.some((c) => c.includes('submit'))).toBe(false);
    expect(page.selectTab).not.toHaveBeenCalled(); // Already visible: leave tab selection alone.
  });

  // Live (2026-12-03): the promotion modal mounts seconds after load, after
  // the first check, and takes the clicks of whatever step runs then.
  it('closes a modal found after a failed step and restarts once outside the retry budget', async () => {
    const page = createOrchestrationPageMock({ surfaceReady: (attempt) => attempt > 1, modalOnAttempts: [1] });
    const result = await prepareJimengAgentAsk(page, {
      workspace: '11718040705548',
      assetId: ASSET_ID,
      agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
      submit: false,
      retry: 0,
    }, []);
    expect(result).toMatchObject({ status: 'prepared', retryUsed: 0, checkpointOk: true });
    expect(page.openWorkspaceCalls).toHaveLength(2);
    expect(page.clicks.filter((c) => c.includes('blocking-modal-'))).toHaveLength(1);
  });

  it('uses the modal restart only once', async () => {
    const page = createOrchestrationPageMock({ surfaceReady: () => false, modalOnAttempts: [1, 2] });
    await expect(prepareJimengAgentAsk(page, {
      workspace: '11718040705548',
      assetId: ASSET_ID,
      agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
      submit: false,
      retry: 0,
    }, [])).rejects.toThrow(/JIMENG_PREPARE_FAILED/);
    expect(page.openWorkspaceCalls).toHaveLength(2);
  });

  function imageUploadCards(count, { emptyLast = false } = {}) {
    return Array.from({ length: count }, (_, i) => ({
      classes: ['reference-item-test'],
      dataIndex: String(i),
      mediaSrc: emptyLast && i === count - 1 ? null : `blob:image-${i}`,
      hasUploadSlot: emptyLast && i === count - 1,
    }));
  }

  function prepareImageSequence(page) {
    const assets = Array.from({ length: 4 }, (_, i) => ({
      kind: 'image', label: `图片${i + 1}`, filename: `hero-${i}.png`, browserPath: `/fixtures/hero-${i}.png`,
    }));
    const prepared = prepareJimengAgentAsk(page, {
      workspace: '11718040705548',
      assetId: ASSET_ID,
      agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
      submit: false,
      retry: 1,
    }, assets);
    return { prepared, assets };
  }

  it.each([
    ['a preview inside a slot', [{ ...imageUploadCards(1)[0], hasUploadSlot: true }], undefined],
    ['hidden cards in a collapsed dock', imageUploadCards(1, { emptyLast: true }), '--reference-count: 3'],
  ])('stops before uploading with %s left over after cleanup', async (_label, cards, groupStyle) => {
    // An equal card/slot count used to pass; recreate the stale dock after cleanup, including after refresh.
    const page = createOrchestrationPageMock({
      uploadSnapshot: (_count, poll) => (poll % 3 === 0 ? { cards, groupStyle } : { cards: [] }),
    });
    const { prepared } = prepareImageSequence(page);
    await expect(prepared).rejects.toThrow(/leftover reference media; stopped before uploading/);
    expect(page.setFileInput).not.toHaveBeenCalled();
  });

  it('prepares four images when the third card briefly becomes an empty slot after stability', async () => {
    // Replay the slot observed immediately after the original settling wait.
    const page = createOrchestrationPageMock({
      uploadSnapshot: (count, poll) => ({
        cards: imageUploadCards(count, { emptyLast: count === 3 && poll === 4 }),
      }),
    });
    const { prepared, assets } = prepareImageSequence(page);

    await expect(prepared).resolves.toMatchObject({
      status: 'prepared', checkpointOk: true, submitted: false, submitRequestCount: 0,
      retryUsed: 0, uploaded: assets.map((asset) => asset.filename),
    });
    expect(page.setFileInput.mock.calls.map(([files]) => files)).toEqual(assets.map((asset) => [asset.browserPath]));
    expect(page.startNetworkCapture).not.toHaveBeenCalled();
  });

  it('continues to the next upload when the picker confirms images hidden by the compact dock', async () => {
    // The last preview is replaced after every upload beyond the second.
    // Probe the same ordered aliases before attaching image 4 and at the final gate.
    const pickerReferences = vi.fn((count) => Array.from({ length: count }, (_, i) => ({
      label: `图片${i + 1}`, previewSrc: `blob:image-${i}`,
    })));
    const page = createOrchestrationPageMock({
      uploadSnapshot: (count) => {
        const cards = imageUploadCards(count + 1, { emptyLast: true });
        const last = count - 1;
        return { cards: count < 3 ? cards : [cards[0], { ...cards[last], dataIndex: '1' }, { ...cards[count], dataIndex: '2' }] };
      },
      pickerReferences,
    });
    const { prepared, assets } = prepareImageSequence(page);
    await expect(prepared).resolves.toMatchObject({
      status: 'prepared', checkpointOk: true, submitted: false, retryUsed: 0,
      uploaded: assets.map(({ filename }) => filename),
    });
    expect(pickerReferences.mock.calls).toEqual([[3], [4]]);
    expect(page.setFileInput.mock.calls.map(([files]) => files)).toEqual(assets.map((asset) => [asset.browserPath]));
    expect(page.startNetworkCapture).not.toHaveBeenCalled();
  });

  it('stops on a moderation alert shown after stability without uploading that image again', async () => {
    // The alert arrives while the third card is turning back into a slot.
    const page = createOrchestrationPageMock({
      uploadSnapshot: (count, poll) => {
        const rejected = count === 3 && poll >= 4;
        return {
          cards: imageUploadCards(count, { emptyLast: rejected }),
          alerts: rejected ? [{ text: '素材审核未通过' }] : [],
        };
      },
    });
    const { prepared } = prepareImageSequence(page);

    await expect(prepared).rejects.toThrow('Jimeng rejected 图片3 (hero-2.png): 素材审核未通过');
    expect(page.setFileInput).toHaveBeenCalledTimes(3);
    expect(page.startNetworkCapture).not.toHaveBeenCalled();
  });

  it('recovers from a transient navigation rejection before preparing', async () => {
    const page = createOrchestrationPageMock();
    const gotoOnce = page.goto;
    let navigations = 0;
    page.goto = vi.fn(async (url) => {
      navigations += 1;
      // The first navigation of a run can be rejected while the previous one is
      // still settling; the run must continue without a second invocation.
      if (navigations === 1) throw new Error('Navigation rejected.');
      return gotoOnce(url);
    });

    const result = await prepareJimengAgentAsk(page, {
      workspace: '11718040705548',
      assetId: ASSET_ID,
      agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
      submit: false,
      retry: 0,
    }, []);

    expect(result).toMatchObject({ status: 'prepared', submitted: false, retryUsed: 0 });
    expect(navigations).toBe(2);
  });

  it('runs credit confirmation only after the original send receives an ACK', async () => {
    const chat = await createCreditPage(creditCard(), { afterClick: '<span>已提交 ✅</span>' });
    const page = createOrchestrationPageMock({
      networkEntries: [SUCCESS_ENTRY],
      generationPage: chat.page,
    });

    const result = await prepareJimengAgentAsk(page, {
      workspace: '11718040705548',
      assetId: ASSET_ID,
      agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
      submit: true,
      retry: 1,
      maxCredits: 90,
    }, []);

    expect(result).toMatchObject({
      status: 'submitted',
      submitted: true,
      checkpointOk: true,
      confirmation: 'ack_confirmed',
      threadId: '7488349283742819842',
      conversationId: '7488349283742819840',
      submitRequestCount: 1,
      generation: 'queued',
      credits: 90,
      cardClicked: true,
      maxCredits: 90,
    });
    expect(page.submitAttempts).toBe(1);
    expect(chat.clicks).toEqual(['credit']);
    expect(page.evaluateOnce).toHaveBeenCalledTimes(1);
    const firstCardProbe = page.evaluate.mock.calls.findIndex(([expr]) => expr.startsWith('(function inspectRecord('));
    expect(page.evaluate.mock.invocationCallOrder[firstCardProbe])
      .toBeGreaterThan(page.readNetworkCapture.mock.invocationCallOrder.at(-1));
  });

  it('stops immediately when submit is unconfirmed even if retry budget > 0, warning against duplicate submission', async () => {
    const page = createOrchestrationPageMock({
      networkEntries: [{
        url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
        method: 'POST',
        status: 200,
        requestBody: JSON.stringify({ prompt: `资产编号：${ASSET_ID}` }),
        responseBody: null, // response never arrives
      }],
    });

    try {
      await prepareJimengAgentAsk(page, {
        workspace: '11718040705548',
        assetId: ASSET_ID,
        agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
        submit: true,
        retry: 3,
      }, []);
      expect.unreachable('Should have thrown CommandExecutionError');
    } catch (err) {
      expect(err).toBeInstanceOf(CommandExecutionError);
      expect(err.message).toContain('JIMENG_SUBMIT_UNCONFIRMED');
      expect(err.hint).toContain('可能已受理时不要重试');
      expect(page.submitAttempts).toBe(1);
    }
  });

  it('stops immediately when server explicitly rejects without retrying', async () => {
    const page = createOrchestrationPageMock({
      networkEntries: [{
        url: 'https://jimeng.jianying.com/mweb/v1/creation_agent/v2/conversation',
        method: 'POST',
        status: 200,
        requestBody: JSON.stringify({ prompt: `资产编号：${ASSET_ID}` }),
        responseBody: `event: stream_complete\ndata: {"success":false,"error_code":10403,"error_msg":"Account quota limit"}\n\n`,
      }],
    });

    try {
      await prepareJimengAgentAsk(page, {
        workspace: '11718040705548',
        assetId: ASSET_ID,
        agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
        submit: true,
        retry: 2,
      }, []);
      expect.unreachable('Should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(CommandExecutionError);
      expect(err.message).toContain('JIMENG_SUBMIT_REJECTED');
      expect(err.hint).toContain('服务端已明确拒绝');
    }
  });

  it('retries safely when submit was proven not-sent and succeeds on second attempt', async () => {
    const page = createOrchestrationPageMock({
      networkEntries: () => {
        if (page.submitAttempts <= 1) {
          // First prepare/submit attempt: no network request sent
          return [];
        }
        // Second prepare/submit attempt: succeeds with ACK
        return [SUCCESS_ENTRY];
      },
    });

    const result = await prepareJimengAgentAsk(page, {
      workspace: '11718040705548',
      assetId: ASSET_ID,
      agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
      submit: true,
      retry: 2,
    }, []);

    expect(result).toMatchObject({
      status: 'submitted',
      submitted: true,
      checkpointOk: true,
      confirmation: 'ack_confirmed',
      retryUsed: 1,
    });
    expect(page.openWorkspaceCalls.length).toBeGreaterThan(1);
  });

  it('refuses video/audio references when the tab becomes hidden before media decoding', async () => {
    const page = createOrchestrationPageMock({ mediaVisibility: 'hidden' });

    try {
      await prepareJimengAgentAsk(page, {
        workspace: '11718040705548',
        assetId: ASSET_ID,
        agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
        submit: false,
        retry: 0,
      }, mediaAssets());
      expect.unreachable('Should have thrown CommandExecutionError');
    } catch (err) {
      expect(err).toBeInstanceOf(CommandExecutionError);
      expect(err.code).toBe('COMMAND_EXEC');
      // Names the pending media reference and explains the hidden-tab decode stall.
      expect(err.message).toContain('JIMENG_PREPARE_FAILED');
      expect(err.message).toContain('视频1');
      expect(err.message).toContain('hidden');
      expect(err.message).not.toContain('图片1');
      // The fix is a foreground window, not a blind retry.
      expect(err.hint).toContain('--window foreground');
      expect(err.hint).toContain('No generation was submitted');
    }
    expect(page.mediaVisibilityProbes).toBe(1);
    // A hidden tab can never acknowledge the reference, so no file is offered.
    expect(page.setFileInput).not.toHaveBeenCalled();
  });

  const draft = {
    workspace: '11718040705548', assetId: ASSET_ID, agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
    submit: false, retry: 0,
  };

  it('reactivates only the leased Generate tab and waits for visibility before native input', async () => {
    // Status is the active tab. Selecting the draft is acknowledged before
    // its document becomes visible; the first native key must wait for both.
    let selected = false;
    let readsAfterSelect = 0;
    let visible = false;
    const page = createOrchestrationPageMock({
      tabVisibility: () => {
        if (selected && ++readsAfterSelect >= 2) visible = true;
        return visible ? 'visible' : 'hidden';
      },
      uploadSnapshot: (count) => ({ cards: imageUploadCards(count) }),
    });
    page.selectTab.mockImplementation(async (id) => { selected = id === 'leased-generate'; });
    page.nativeKeyPress.mockImplementation(async () => {
      if (!visible) throw new Error('Native input requires a visible browser page');
    });
    const [image] = mediaAssets();
    await expect(prepareJimengAgentAsk(page, draft, [image])).resolves.toMatchObject({
      status: 'prepared', retryUsed: 0, submitted: false, uploaded: [image.filename],
    });
    expect(page.selectTab.mock.calls).toEqual([['leased-generate']]);
    expect(page.mediaVisibilityProbes).toBe(0); // Image upload itself still does not probe media decoding.
    expect(page.startNetworkCapture).not.toHaveBeenCalled();
  });

  it.each([
    ['unreadable', /could not read.*visibility/i, 0],
    ['unbound', /no bound.*target/i, 0],
    ['select rejected', /could not select.*bound/i, 1],
    ['stays hidden', /still hidden/i, 1],
    ['binding changed', /target changed/i, 1],
    ['history route', /requested workspace is not open/i, 0],
  ])('stops before editing or submitting when tab verification fails: %s', async (scenario, reason, selections) => {
    // A failed read is not evidence of a hidden tab. A stale/missing identity
    // is never recovered by index or by finding another tab in this workspace.
    const page = createOrchestrationPageMock({
      tabVisibility: () => {
        if (scenario === 'unreadable') throw new Error('probe failed');
        return scenario === 'history route' ? 'visible' : 'hidden';
      },
      tabLocation: url => scenario === 'history route' ? `${url}&type=video` : url,
    });
    if (scenario === 'unbound') page.getActivePage.mockReturnValue(undefined);
    if (scenario === 'select rejected') page.selectTab.mockRejectedValue(new Error('target gone'));
    if (scenario === 'binding changed') page.selectTab.mockImplementation(async () => {
      page.getActivePage.mockReturnValue('history-target');
    });
    await expect(prepareJimengAgentAsk(page, { ...draft, submit: true, retry: 2 }, [])).rejects.toThrow(reason);
    expect(page.selectTab.mock.calls).toEqual(selections ? [['leased-generate']] : []);
    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(page.nativeKeyPress).not.toHaveBeenCalled();
    expect(page.setFileInput).not.toHaveBeenCalled();
    expect(page.clicks).toEqual([]);
    expect(page.startNetworkCapture).not.toHaveBeenCalled();
  });

  it('does not submit if the draft becomes hidden during preparation and cannot be reactivated', async () => {
    // The first focus check passes; the one before the final content gate
    // must not trust an earlier visible state or start a second paid attempt.
    const page = createOrchestrationPageMock({ tabVisibility: () =>
      page.nativeType.mock.calls.length ? 'hidden' : 'visible',
    });
    await expect(prepareJimengAgentAsk(page, { ...draft, submit: true, retry: 1 }, []))
      .rejects.toThrow(/still hidden/i);
    expect(page.nativeType).toHaveBeenCalled();
    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(page.selectTab.mock.calls).toEqual([['leased-generate']]);
    expect(page.startNetworkCapture).not.toHaveBeenCalled();
    expect(page.submitAttempts).toBe(0);
  });

  it('leaves visible tabs on the normal upload path for media references', async () => {
    const page = createOrchestrationPageMock({ mediaVisibility: 'visible' });

    let message = '';
    try {
      await prepareJimengAgentAsk(page, {
        workspace: '11718040705548',
        assetId: ASSET_ID,
        agentPrompt: `prompt text 资产编号：${ASSET_ID}`,
        submit: false,
        retry: 0,
      }, mediaAssets());
    } catch (err) {
      message = String(err?.message || '');
    }

    expect(page.mediaVisibilityProbes).toBe(1);
    expect(message).not.toContain('while the browser tab is hidden');
  });
});

describe('jimeng-agent/agent-dom — workspace navigation', () => {
  const WORKSPACE_URL = 'https://jimeng.jianying.com/ai-tool/generate?workspace=11718040705548';

  // `failures[i]` is thrown by the i-th `goto`; `null` means that attempt
  // navigates successfully. Attempts and requested backoff are recorded so the
  // bounded budget is asserted without a browser.
  function navigationPage(failures = [], { reloadsOnGoto = true, hasPage = true } = {}) {
    const attempts = [];
    const sleeps = [];
    const document = { readyState: 'complete' };
    let window = hasPage ? {} : null;
    const reload = (readyState = 'complete') => {
      window = {};
      document.readyState = readyState;
    };
    const newTab = vi.fn(async () => 'second-tab');
    const page = {
      async goto(url) {
        attempts.push(url);
        const failure = failures[attempts.length - 1];
        if (failure) throw failure;
        if (reloadsOnGoto) reload();
      },
      async evaluate(expression) {
        if (!window) throw new Error('No page yet');
        return Function('window', 'document', `return ${expression}`)(window, document);
      },
      async sleep(seconds) {
        sleeps.push(seconds);
      },
      newTab,
    };
    return { page, attempts, sleeps, newTab, document, reload };
  }

  // A replaced window loses the nonce, even when the target id and route stay the same.
  it.each([true, false])('accepts a fresh goto without forcing reload (existing page: %s)', async (hasPage) => {
    const { page, attempts, sleeps } = navigationPage([], { hasPage });
    page.cdp = vi.fn();
    page.evaluateOnce = vi.fn();
    page.getActivePage = () => 'leased-generate';
    await expect(openWorkspace(page, WORKSPACE_URL)).resolves.toBe('leased-generate');
    expect(attempts).toEqual([WORKSPACE_URL]);
    expect(page.cdp).not.toHaveBeenCalled();
    expect(page.evaluateOnce).not.toHaveBeenCalled();
    expect(sleeps).toEqual([]);
  });

  // Browser Bridge returns early from navigate when the tab already shows the
  // URL and rejects Page.reload over CDP, so the reload runs inside the page.
  // A same-document goto is not enough; even a new window must finish loading.
  it.each(['evaluateOnce', 'evaluate'])('forces a same-document goto to reload via %s', async (method) => {
    const { page, attempts, sleeps, document, reload } = navigationPage([], { reloadsOnGoto: false });
    page.getActivePage = () => 'leased-generate';
    page.cdp = vi.fn(async () => { throw new Error('CDP method not permitted: Page.reload'); });
    const evaluate = page.evaluate;
    const reloads = [];
    const scheduleReload = async (expression) => {
      if (expression !== SCHEDULED_RELOAD_EXPRESSION) return evaluate(expression);
      reloads.push(expression);
      reload('loading');
      return true;
    };
    if (method === 'evaluateOnce') page.evaluateOnce = vi.fn(scheduleReload);
    else page.evaluate = scheduleReload;
    const sleep = page.sleep;
    page.sleep = async (seconds) => {
      await sleep(seconds);
      if (sleeps.length === 2) document.readyState = 'complete';
    };

    await expect(openWorkspace(page, WORKSPACE_URL)).resolves.toBe('leased-generate');
    expect(attempts).toEqual([WORKSPACE_URL]);
    expect(sleeps).toEqual([0.5, 0.5]);
    expect(reloads).toEqual([SCHEDULED_RELOAD_EXPRESSION]);
    expect(page.cdp).not.toHaveBeenCalled();
  });

  it('accepts a fresh document that is still interactive when the wait ends', async () => {
    const { page, sleeps, reload } = navigationPage([], { reloadsOnGoto: false });
    page.getActivePage = () => 'leased-generate';
    page.evaluateOnce = vi.fn(async () => { reload('interactive'); return true; });
    await expect(openWorkspace(page, WORKSPACE_URL)).resolves.toBe('leased-generate');
    expect(page.evaluateOnce).toHaveBeenCalledExactlyOnceWith(SCHEDULED_RELOAD_EXPRESSION);
    expect(sleeps.length).toBe(60);
  });

  // A reload response alone is not evidence that the old composer went away.
  it('fails within the wait budget when the reload leaves the original document', async () => {
    const { page } = navigationPage([], { reloadsOnGoto: false });
    page.evaluateOnce = vi.fn(async () => true);
    page.sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    vi.useFakeTimers();
    try {
      const result = expect(openWorkspace(page, WORKSPACE_URL)).rejects.toMatchObject({
        code: 'COMMAND_EXEC',
        message: expect.stringContaining('JIMENG_NAVIGATION_FAILED'),
        hint: expect.stringContaining('No generation was submitted'),
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await result;
      expect(page.evaluateOnce).toHaveBeenCalledExactlyOnceWith(SCHEDULED_RELOAD_EXPRESSION);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries the transient "Navigation rejected" answer once and stays in the current tab', async () => {
    const { page, attempts, sleeps, newTab } = navigationPage([new Error('Navigation rejected.'), null]);
    await expect(openWorkspace(page, WORKSPACE_URL)).resolves.toBeUndefined();
    expect(attempts).toEqual([WORKSPACE_URL, WORKSPACE_URL]);
    expect(sleeps).toEqual([0.5]);
    // The retry keeps the existing contract: fresh reload in the current tab.
    expect(newTab).not.toHaveBeenCalled();
  });

  it('survives repeated transients within the bounded ~5s budget', async () => {
    const { page, attempts, sleeps } = navigationPage([
      new Error('Navigation rejected.'),
      new Error('Navigation rejected.'),
      new Error('Navigation rejected.'),
      null,
    ]);
    await expect(openWorkspace(page, WORKSPACE_URL)).resolves.toBeUndefined();
    expect(attempts).toHaveLength(4);
    // Backoff covers the observed ~2s in-flight navigation and stops near 5s.
    expect(sleeps).toEqual([0.5, 1.5, 3]);
    expect(sleeps.reduce((total, seconds) => total + seconds, 0)).toBe(5);
  });

  it('throws an unrelated navigation failure immediately without retrying', async () => {
    const refused = new Error('net::ERR_CONNECTION_REFUSED');
    const refusedRun = navigationPage([refused]);
    await expect(openWorkspace(refusedRun.page, WORKSPACE_URL)).rejects.toBe(refused);
    expect(refusedRun.attempts).toHaveLength(1);
    expect(refusedRun.sleeps).toEqual([]);

    // A near-miss message must not be treated as the transient class either.
    const aborted = new Error('Navigation aborted.');
    const abortedRun = navigationPage([aborted]);
    await expect(openWorkspace(abortedRun.page, WORKSPACE_URL)).rejects.toBe(aborted);
    expect(abortedRun.attempts).toHaveLength(1);
    expect(abortedRun.sleeps).toEqual([]);
  });

  it('reports an exhausted retry budget as a COMMAND_EXEC error stating nothing was submitted', async () => {
    const { page, attempts, sleeps } = navigationPage([
      new Error('Navigation rejected.'),
      new Error('Navigation rejected.'),
      new Error('Navigation rejected.'),
      new Error('Navigation rejected.'),
    ]);
    try {
      await openWorkspace(page, WORKSPACE_URL);
      expect.unreachable('Should have thrown CommandExecutionError');
    } catch (err) {
      expect(err).toBeInstanceOf(CommandExecutionError);
      expect(err.code).toBe('COMMAND_EXEC');
      expect(err.message).toContain('JIMENG_NAVIGATION_FAILED');
      expect(err.message).toContain('Navigation rejected.');
      expect(err.hint).toContain('No generation was submitted');
    }
    expect(attempts).toHaveLength(4);
    expect(sleeps).toEqual([0.5, 1.5, 3]);
  });
});
