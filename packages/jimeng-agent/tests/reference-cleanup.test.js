import { describe, expect, it } from 'vitest';
import { load } from 'cheerio';

import { clearReferenceAssets, dispatchReferenceHoverEvents } from '../src/agent-dom.js';

function createPage(html) {
  const $ = load(html);
  const wrappers = new WeakMap();
  const dispatched = [];
  class MouseEventFixture {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  }
  function wrap(node) {
    if (!wrappers.has(node)) {
      wrappers.set(node, {
        get classList() { return (node.attribs.class || '').split(/\s+/).filter(Boolean); },
        getBoundingClientRect() {
          const cls = node.attribs.class || '';
          return cls.includes('reference-item-')
            ? { left: 20, top: 30, width: 80, height: 40 }
            : { left: 0, top: 0, width: 120, height: 60 };
        },
        contains(other) {
          return node === other.node || $(node).find('*').toArray().includes(other.node);
        },
        dispatchEvent(event) {
          dispatched.push({ target: node.attribs.class, event });
          return true;
        },
        node,
      });
    }
    return wrappers.get(node);
  }
  const document = {
    querySelectorAll(selector) {
      return $(selector).toArray().map(wrap);
    },
  };
  return {
    dispatched,
    async evaluate(expression) {
      return new Function('document', 'window', 'MouseEvent', `return ${expression}`)(
        document,
        {},
        MouseEventFixture,
      );
    },
  };
}

function createCleanupPage() {
  const $ = load(`
    <button class="remove-button-unrelated"></button>
    <div class="reference-group-a1b2c3">
      <div class="reference-item-d4e5f6" data-index="1">
        <img src="blob:reference-fixture">
        <button class="remove-button-abc123"></button>
      </div>
    </div>
  `);
  const state = {
    revealed: false,
    removed: false,
    groupEvents: [],
    cardEvents: [],
    cdpMoves: [],
    visibilityChecks: [],
    clicked: [],
    wrongTargetClicks: [],
  };
  const wrappers = new WeakMap();
  class MouseEventFixture {
    constructor(type, init) { this.type = type; Object.assign(this, init); }
  }
  class ElementFixture {
    constructor(node) { this.node = node; }
    get classList() { return (this.node.attribs.class || '').split(/\s+/).filter(Boolean); }
    get className() { return this.node.attribs.class || ''; }
    querySelectorAll(selector) { return $(this.node).find(selector).toArray().map(wrap); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    contains(other) { return this.node === other.node || $(this.node).find('*').toArray().includes(other.node); }
    getBoundingClientRect() {
      return this.className.includes('reference-item-')
        ? { left: 114, top: 206, width: 72, height: 48 }
        : { left: 100, top: 190, width: 110, height: 90 };
    }
    getAttribute(name) { return this.node.attribs[name] ?? null; }
    setAttribute(name, value) { this.node.attribs[name] = String(value); }
    dispatchEvent(event) {
      if (this.className.includes('reference-group-')) state.groupEvents.push(event);
      if (this.className.includes('reference-item-d4e5f6')) state.cardEvents.push(event);
      if (this.className.includes('remove-button-unrelated')) state.wrongTargetClicks.push(event.type);
      if (this.className.includes('remove-button-') && !this.className.includes('unrelated')) {
        state.clicked.push(event.type);
        if (event.type === 'click') {
          state.removed = true;
          $(this.node).closest('.reference-item-d4e5f6').remove();
        }
      }
      if (state.groupEvents.some((e) => e.type === 'mousemove')
        && state.cardEvents.some((e) => e.type === 'mousemove')) state.revealed = true;
      return true;
    }
  }
  function wrap(node) {
    if (!node) return null;
    if (!wrappers.has(node)) wrappers.set(node, new ElementFixture(node));
    return wrappers.get(node);
  }
  const document = {
    querySelectorAll(selector) { return $(selector).toArray().map(wrap); },
    querySelector(selector) { return wrap($(selector).toArray()[0]); },
  };
  const window = {
    getComputedStyle(element) {
      const visible = state.revealed && element.className.includes('remove-button-');
      state.visibilityChecks.push(visible);
      return { display: 'block', visibility: visible ? 'visible' : 'hidden' };
    },
  };
  const snapshot = () => ({
    ok: true,
    editorFound: true,
    editorTop: 190,
    alerts: [],
    strips: state.removed ? [] : [{
      classes: ['references-a1b2c3'],
      groupStyle: '',
      descendants: [{
        classes: ['reference-item-d4e5f6'],
        dataIndex: '1',
        text: '',
        hasSpin: false,
        hasMask: false,
        hasRemoveBtn: true,
        hasUploadSlot: false,
        hasMoreEntry: false,
        mediaSrc: 'blob:reference-fixture',
        top: 206,
        left: 114,
        width: 72,
        height: 48,
      }],
    }],
  });
  return {
    state,
    async cdp(method, params) {
      expect(method).toBe('Input.dispatchMouseEvent');
      state.cdpMoves.push(params);
      // The simulated real pointer move is deliberately insufficient to show the control.
    },
    async sleep() {},
    async evaluate(expression) {
      if (expression.includes('const stripCandidates')) return snapshot();
      if (expression.includes('const groups =')) {
        return new Function('document', 'window', 'MouseEvent', `return ${expression}`)(document, window, MouseEventFixture);
      }
      if (expression.includes('const candidates = [...cards[0]')) {
        return new Function('document', 'window', 'MouseEvent', 'HTMLElement', `return ${expression}`)(document, window, MouseEventFixture, ElementFixture);
      }
      if (expression.includes('const button = document.querySelector(')) {
        return new Function('document', 'window', 'MouseEvent', `return ${expression}`)(document, window, MouseEventFixture);
      }
      if (expression.includes('findPromptEditor()')) return null;
      throw new Error(`Unexpected page expression: ${expression.slice(0, 100)}`);
    },
  };
}

describe('reference cleanup hover recovery', () => {
  it('dispatches bubbled page mouse events on the unique group and card at the card centre', async () => {
    // The HTML-backed fixture models the current nested group/card structure and records real expression events.
    const page = createPage(`
      <div class="reference-group-a1b2c3">
        <div class="reference-item-d4e5f6">
          <div class="reference-item-content-abc123"></div>
        </div>
      </div>
    `);

    expect(await dispatchReferenceHoverEvents(page, 60, 50)).toEqual({ ok: true });
    expect(page.dispatched.map(({ target, event }) => [target, event.type])).toEqual([
      ['reference-group-a1b2c3', 'mouseenter'],
      ['reference-group-a1b2c3', 'mouseover'],
      ['reference-group-a1b2c3', 'mousemove'],
      ['reference-item-d4e5f6', 'mouseenter'],
      ['reference-item-d4e5f6', 'mouseover'],
      ['reference-item-d4e5f6', 'mousemove'],
    ]);
    expect(page.dispatched.every(({ event }) => (
      event.bubbles && event.clientX === 60 && event.clientY === 50
    ))).toBe(true);
  });

  it('reveals, targets, and removes the correct card through the cleanup flow when CDP hover is insufficient', async () => {
    const page = createCleanupPage();

    await expect(clearReferenceAssets(page)).resolves.toBeUndefined();
    expect(page.state.cdpMoves).toEqual([{ type: 'mouseMoved', x: 150, y: 230 }]);
    expect(page.state.visibilityChecks).toEqual([false, true]);
    expect(page.state.groupEvents.map((event) => [event.type, event.clientX, event.clientY])).toEqual([
      ['mouseenter', 150, 230], ['mouseover', 150, 230], ['mousemove', 150, 230],
    ]);
    expect(page.state.cardEvents.map((event) => [event.type, event.clientX, event.clientY])).toEqual([
      ['mouseenter', 150, 230], ['mouseover', 150, 230], ['mousemove', 150, 230],
    ]);
    expect(page.state.removed).toBe(true);
    expect(page.state.clicked).toEqual(['mousedown', 'mouseup', 'click']);
    expect(page.state.wrongTargetClicks).toEqual([]);
  });

  it('does not dispatch against ambiguous card matches', async () => {
    const page = createPage(`
      <div class="reference-group-a1b2c3">
        <div class="reference-item-d4e5f6"></div>
        <div class="reference-item-g7h8i9"></div>
      </div>
    `);

    expect(await dispatchReferenceHoverEvents(page, 60, 50)).toEqual({ ok: false, cardCount: 2 });
    expect(page.dispatched).toHaveLength(0);
  });
});
