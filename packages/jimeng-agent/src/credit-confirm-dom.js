import { ASSET_ID_LINE_PREFIX } from './contract.js';

const POLLS = 25;
const POLL_SECONDS = 0.4;

export function generationResult(generation, maxCredits = null, credits = null, cardClicked = false) {
  return { generation, credits, cardClicked, maxCredits };
}

// Runs in the page. Both inspection and the optional click use the same
// lookup, so a re-render cannot redirect a previously found button to a
// different turn or total. Do not infer message roles from card/prose text.
function inspectTurn(workspaceUrl, assetMarker, maxCredits, click) {
  const unknown = { generation: 'unknown' };
  const current = new URL(location.href);
  const expected = new URL(workspaceUrl);
  if (current.origin !== expected.origin || current.pathname !== expected.pathname
    || current.searchParams.get('workspace') !== expected.searchParams.get('workspace')
    || current.searchParams.get('type') !== expected.searchParams.get('type')
    || document.visibilityState !== 'visible') return unknown;

  const visible = (el) => {
    if (el.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    for (let node = el; node; node = node.parentElement) {
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden'
        || style.visibility === 'collapse' || style.opacity === '0') return false;
    }
    return true;
  };
  const text = (el) => (el.innerText ?? el.textContent ?? '').replace(/[０-９（）：]/g,
    (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0));
  const roleSelector = '[data-message-role], [data-author-role], [data-role="user"], [data-role="assistant"]';
  const role = (el) => el.getAttribute('data-message-role') ?? el.getAttribute('data-author-role') ?? el.getAttribute('data-role');
  const messages = [...document.querySelectorAll(roleSelector)].filter((el) => (
    !el.parentElement?.closest(roleSelector) && !el.closest('[contenteditable="true"]')
  ));
  const marker = assetMarker.normalize('NFKC').toLowerCase();
  // The adapter's anchor precedes caller-supplied prompt text. A later line
  // quoting another asset's anchor must not make this that asset's message.
  const ownMarker = (el) => text(el).toLowerCase().split(/\r?\n/).map((line) => line.trim())
    .find((line) => /^资产编号:[a-f0-9]{16}$/.test(line));
  const users = messages.filter((el) => role(el) === 'user' && visible(el)
    && !el.querySelector(roleSelector) && ownMarker(el) === marker);
  if (users.length !== 1) return unknown;
  const user = users[0];
  // A role=log identifies a transcript. Without one, require message siblings
  // rather than guessing whether separate containers are the same chat.
  const next = messages[messages.indexOf(user) + 1];
  if (!next || role(next) !== 'assistant' || !visible(next)) return unknown;
  const transcript = user.closest('[role="log"]');
  if (next.closest('[role="log"]') !== transcript
    || (!transcript && user.parentElement !== next.parentElement)) return unknown;
  // Never inspect content in a nested message, even if the outer message is
  // marked assistant. The boundary must be unambiguous before any paid click.
  if (next.querySelector(roleSelector)) return unknown;

  const cleanText = (el) => text(el).replace(/\s+/g, ' ').trim();
  const content = [next, ...next.querySelectorAll('*')];
  const queued = /^(?:已提交(?:生成)?\s*[✅✔✓️]*|(?:视频)?\s*(?:正在)?排队(?:加速)?中|(?:已加入|已进入)(?:生成)?队列|队列中)[.…。]*$/;
  const isQueued = content.some((el) => queued.test(cleanText(el)) && visible(el));

  const titles = content.filter((el) => /^将生成以下视频\s*\(/.test(cleanText(el)) && visible(el));
  // Match a title even when its text is split over nested spans. Keep only
  // the innermost title candidate rather than also counting its wrappers.
  const headings = titles.filter((el) => !titles.some((child) => child !== el && el.contains(child)));
  const buttons = [...next.querySelectorAll('button, [role="button"]')].filter((el) => (
    cleanText(el).endsWith('全部生成') && visible(el)
  ));
  const count = headings.length === 1 ? /^将生成以下视频\s*\(\s*(\d+)\s*\)$/.exec(cleanText(headings[0])) : null;
  const button = buttons.length === 1 ? buttons[0] : null;
  const total = button ? /^(\d+)\s*全部生成$/.exec(cleanText(button)) : null;
  const parsed = total ? Number(total[1]) : null;
  const credits = Number.isSafeInteger(parsed) ? parsed : null;
  if (isQueued) return { generation: 'queued', credits };
  if (!headings.length && !buttons.length) return unknown;
  if (Number(count?.[1]) !== 1 || credits === null || !button) return { generation: 'card_mismatch', credits };
  if (maxCredits === null) return { generation: 'card_pending', credits };
  if (!Number.isSafeInteger(maxCredits) || credits > maxCredits) return { generation: 'over_budget', credits };
  const ready = typeof button.click === 'function' && !button.closest(':disabled, [aria-disabled="true"]');
  if (click && ready) {
    button.click();
    return { generation: 'card_pending', credits, clicked: true };
  }
  return { generation: 'card_pending', credits, ready };
}

export async function observeGeneration(page, { assetId, maxCredits = null }, workspaceUrl, targetId) {
  const args = [workspaceUrl, `${ASSET_ID_LINE_PREFIX}${assetId}`, maxCredits].map((value) => JSON.stringify(value)).join(', ');
  const canClick = typeof page.evaluateOnce === 'function';
  const probe = (click = false) => {
    if (page.getActivePage?.() !== targetId) return null;
    const expression = `(${inspectTurn.toString()})(${args}, ${click})`;
    // OpenCLI retries evaluate() on navigation errors. Never use it to click.
    return click ? page.evaluateOnce(expression) : page.evaluate(expression);
  };
  const poll = async (done) => {
    let state = null;
    for (let attempt = 0; attempt < POLLS; attempt += 1) {
      try {
        state = await probe();
        if (done(state)) break;
        if (attempt + 1 < POLLS) await page.sleep(POLL_SECONDS);
      } catch {
        break;
      }
    }
    return state;
  };
  const state = await poll((observed) => observed?.generation === 'queued'
    || observed?.generation === 'over_budget'
    || (observed?.generation === 'card_pending' && (maxCredits === null || observed.ready)));
  if (!state?.ready || !canClick) return generationResult(state?.generation ?? 'unknown', maxCredits, state?.credits);

  let clicked;
  try {
    clicked = await probe(true);
  } catch {
    // The bridge could have lost the response after dispatch; check the UI
    // but never replay the click.
    clicked = { clicked: true, credits: state.credits };
  }
  if (!clicked?.clicked) return generationResult(clicked?.generation ?? 'unknown', maxCredits, clicked?.credits);
  const after = await poll((observed) => observed?.generation === 'queued');
  return generationResult(after?.generation === 'queued' ? 'queued' : 'click_unverified', maxCredits, clicked.credits, true);
}
