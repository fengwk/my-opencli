const OBSERVE_SECONDS = 120;
const VERIFY_SECONDS = 90;

// generationDetail explains an `unknown` result (why no card or queue signal
// was observed) so a live failure can be diagnosed from the CLI row alone.
export function generationResult(generation, maxCredits = null, credits = null, cardClicked = false, detail = null) {
  const result = { generation, credits, cardClicked, maxCredits };
  if (generation === 'unknown') result.generationDetail = detail ?? 'no-observation';
  return result;
}

// Runs in the page. A paid click rechecks the record, target and stable total
// atomically rather than retaining a DOM handle across polls.
function inspectRecord(workspaceUrl, assetId, maxCredits, stableCredits) {
  const waiting = { generation: 'waiting' };
  const current = new URL(location.href);
  const expected = new URL(workspaceUrl);
  if (current.origin !== expected.origin || current.pathname !== expected.pathname
    || current.searchParams.get('workspace') !== expected.searchParams.get('workspace')
    || current.searchParams.get('type') !== expected.searchParams.get('type')) return { ...waiting, reason: 'wrong-page' };
  if (document.visibilityState !== 'visible') return { ...waiting, reason: 'page-hidden' };

  const recordSelector = '[data-generated-record-key]';
  const innermost = (elements) => elements.filter((el) => !elements.some((other) => el !== other && el.contains(other)));
  const matches = [];
  for (const record of document.querySelectorAll(recordSelector)) {
    const candidates = [...record.querySelectorAll('[class*="user-message-"]')].filter((el) => (
      el.closest(recordSelector) === record && [...el.classList].some((token) => (
        token.startsWith('user-message-') && !token.startsWith('user-message-operation')
      ))
    ));
    const roots = candidates.filter((el) => !candidates.some((other) => el !== other && other.contains(el)));
    if (roots.length !== 1) continue;
    // Only the first anchor belongs to this submission. The caller's prompt
    // may quote other asset IDs after the separator. innerText loses newlines.
    const id = roots[0].textContent.normalize('NFKC').split(/\r?\n/)
      .map((line) => /^资产编号[:：]\s*([a-f0-9]{16})$/i.exec(line.trim())).find(Boolean)?.[1];
    if (id?.toLowerCase() === assetId) matches.push({ record, userRoot: roots[0] });
  }
  if (matches.length !== 1) return { ...waiting, reason: matches.length ? 'ambiguous-record' : 'no-record' };
  const { record, userRoot } = matches[0];
  if (record.querySelector(recordSelector)) return { ...waiting, reason: 'nested-record' };

  // display:none and opacity:0 hide every descendant. visibility is inherited
  // but a descendant may override it: Jimeng's confirm button computes to
  // visibility:hidden while its visible content layer paints the label. So
  // only an element's own computed visibility counts.
  const suppressedCache = new Map();
  const suppressed = (el) => {
    if (!el) return false;
    if (!suppressedCache.has(el)) {
      const style = window.getComputedStyle(el);
      suppressedCache.set(el, style.display === 'none' || style.opacity === '0' || suppressed(el.parentElement));
    }
    return suppressedCache.get(el);
  };
  const visibleCache = new Map();
  const visible = (el) => {
    if (!visibleCache.has(el)) {
      let shown = !suppressed(el);
      if (shown) {
        const { visibility } = window.getComputedStyle(el);
        shown = visibility !== 'hidden' && visibility !== 'collapse';
      }
      const rect = shown ? el.getBoundingClientRect() : null;
      visibleCache.set(el, !!rect && rect.width > 0 && rect.height > 0);
    }
    return visibleCache.get(el);
  };
  const inScope = (el) => el !== record && record.contains(el) && !userRoot.contains(el);
  const elements = [...record.querySelectorAll('*')].filter((el) => inScope(el) && visible(el));
  const textCache = new Map();
  const visibleText = (el) => {
    if (el === userRoot || suppressed(el)) return '';
    if (!textCache.has(el)) {
      // Exclude the prompt and hidden descendants even when inspecting a
      // wrapper that contains them. A visibility:hidden element hides only its
      // own text nodes; descendants may override it and stay visible.
      const { visibility } = window.getComputedStyle(el);
      const ownText = visibility !== 'hidden' && visibility !== 'collapse';
      textCache.set(el, Array.from(el.childNodes, (node) => (
        node.nodeType === 1 ? visibleText(node) : node.nodeType === 3 && ownText ? node.textContent : ''
      )).join(''));
    }
    return textCache.get(el);
  };
  const cleanText = (el) => visibleText(el).normalize('NFKC').replace(/\s+/g, ' ').trim();
  const queuedPattern = /^(?:已提交(?:生成)?\s*[✅✔✓️]*|(?:视频)?\s*(?:正在)?排队(?:加速)?中|(?:已加入|已进入)(?:生成)?队列|队列中)[.…。]*$/;
  const isQueued = elements.some((el) => queuedPattern.test(cleanText(el)));

  const totalPattern = /^(\d+)\s*全部生成$/;
  const buttons = new Map();
  for (const el of innermost(elements.filter((el) => totalPattern.test(cleanText(el))))) {
    const control = el.closest('button,[role="button"]');
    const target = control && inScope(control) ? control : el;
    const total = Number(totalPattern.exec(cleanText(el))[1]);
    const entry = buttons.get(target) ?? { totals: new Set(), labels: [] };
    entry.totals.add(total);
    entry.labels.push(el);
    buttons.set(target, entry);
  }
  const [button, entry] = buttons.size === 1 ? buttons.entries().next().value : [];
  const total = entry?.totals.size === 1 ? entry.totals.values().next().value : null;
  const credits = Number.isSafeInteger(total) ? total : null;
  if (isQueued) return { generation: 'queued', credits };
  if (!buttons.size) return { ...waiting, reason: 'no-card' };

  const titlePattern = /^将生成以下视频\s*\(\s*(\d+)\s*\)$/;
  const titles = innermost(elements.filter((el) => titlePattern.test(cleanText(el))));
  if (!button || credits === null || titles.length !== 1 || Number(titlePattern.exec(cleanText(titles[0]))[1]) !== 1) {
    return { generation: 'card_mismatch', credits };
  }
  if (maxCredits === null) return { generation: 'card_pending', credits };
  if (!Number.isSafeInteger(maxCredits) || credits > maxCredits) return { generation: 'over_budget', credits };
  // Only the control itself can be disabled or busy; layout wrappers up to the
  // record may carry unrelated loading/disabled class tokens.
  const blocked = (el) => {
    for (let node = el; node && button.contains(node); node = node.parentElement) {
      if (node.matches(':disabled, [disabled], [aria-disabled="true"], [aria-busy="true"]')
        || [...node.classList].some((token) => /disabled|loading/i.test(token))) return true;
    }
    return false;
  };
  // The control itself may compute to visibility:hidden; its visible label is
  // the evidence that the user can see and press it.
  const ready = entry.labels.some(visible) && typeof button.click === 'function' && !entry.labels.some(blocked);
  if (ready && credits === stableCredits) {
    button.click();
    return { generation: 'ready', credits, clicked: true };
  }
  return { generation: ready ? 'ready' : 'card_pending', credits };
}

// After a reload Jimeng may show a cached first-viewport snapshot without the
// newest records (live, 2026-12-01) and offers a "回到底部" control that jumps to
// the latest turn. Prefer that control; otherwise alternate scrolling the
// record list to its top and bottom so either edge can trigger loading.
export const NUDGE_EVERY_POLLS = 3;
export function recordListNudgeExpression(toTop) {
  return `(() => {
    const jump = [...document.querySelectorAll('button, [role="button"], div, span')]
      .filter((el) => (el.textContent || '').replace(/\\s+/g, '') === '回到底部')
      .find((el) => ![...el.children].some((child) => (child.textContent || '').replace(/\\s+/g, '') === '回到底部'));
    if (jump && typeof jump.click === 'function') {
      (jump.closest('button, [role="button"]') || jump).click();
      return 'jump';
    }
    const record = document.querySelector('[data-generated-record-key]');
    let list = document.querySelector('[data-generated-record-first-viewport]');
    for (let node = record && record.parentElement; !list && node; node = node.parentElement) {
      const style = window.getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) list = node;
    }
    if (!list) return false;
    list.scrollTop = ${toTop ? '0' : 'list.scrollHeight'};
    return true;
  })()`;
}

export async function observeGeneration(page, { assetId, maxCredits = null }, workspaceUrl, targetId) {
  const canClick = typeof page.evaluateOnce === 'function';
  const probe = (stableCredits = null) => {
    if (page.getActivePage?.() !== targetId) return null;
    const args = JSON.stringify([workspaceUrl, assetId, maxCredits, stableCredits]);
    const expression = `(${inspectRecord.toString()})(...${args})`;
    // OpenCLI retries evaluate() on navigation errors. Never use it to click.
    return stableCredits === null ? page.evaluate(expression) : page.evaluateOnce(expression);
  };
  let nudges = 0;
  const poll = async (seconds, done) => {
    const deadline = Date.now() + seconds * 1000;
    let state = null;
    let missing = 0;
    for (let attempt = 0; attempt <= seconds && Date.now() <= deadline; attempt += 1) {
      let observed;
      try { observed = await probe(); } catch { observed = { generation: 'waiting' }; }
      if (Date.now() > deadline) break;
      state = observed;
      if (state === null || done(state)) break;
      if (attempt === seconds || Date.now() + 1000 > deadline) break;
      missing = state?.reason === 'no-record' ? missing + 1 : 0;
      if (missing > 0 && missing % NUDGE_EVERY_POLLS === 0) {
        nudges += 1;
        await page.evaluate(recordListNudgeExpression(nudges % 2 === 1)).catch(() => null);
      }
      try { await page.sleep(1); } catch { break; }
    }
    return state;
  };
  const publicResult = (state) => {
    const generation = state?.generation;
    const detail = state === null ? 'tab-switched' : state?.reason ?? null;
    return generationResult(generation === 'ready' ? 'card_pending'
      : !generation || generation === 'waiting' ? 'unknown' : generation, maxCredits, state?.credits, false, detail);
  };

  let previous = null;
  let consecutive = 0;
  let stableReady = false;
  const state = await poll(OBSERVE_SECONDS, (current) => {
    if (current?.generation === 'queued') return true;
    const same = current?.generation === previous?.generation
      && (current?.generation !== 'ready' || current.credits === previous.credits);
    consecutive = same ? consecutive + 1 : 1;
    previous = current;
    const generation = current?.generation;
    stableReady = generation === 'ready' && consecutive >= 2;
    return stableReady
      || (consecutive >= 2 && (generation === 'over_budget' || (generation === 'card_pending' && maxCredits === null)))
      || (consecutive >= 3 && generation === 'card_mismatch');
  });
  if (!stableReady || !canClick) return publicResult(state);

  let clicked;
  try {
    clicked = await probe(state.credits);
  } catch {
    // The bridge could have lost the response after dispatch; verify in the
    // UI but never replay the click.
    clicked = { clicked: true, credits: state.credits };
  }
  if (!clicked?.clicked) return publicResult(clicked);
  const after = await poll(VERIFY_SECONDS, (observed) => observed?.generation === 'queued');
  return generationResult(after?.generation === 'queued' ? 'queued' : 'click_unverified', maxCredits, clicked.credits, true);
}
