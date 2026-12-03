/**
 * Status and official download for Agent-mode submissions.
 *
 * `jimeng-agent video` prefixes every prompt with `资产编号：<16-hex>`, and
 * Jimeng shows the whole submission as one conversation record. The header
 * history search does not index these turns (live, 2026-12-01: the asset id,
 * a prompt snippet and "奥利奥" all returned the empty state while the records
 * were on screen), so an asset id is resolved through its record instead:
 *
 *   open workspace -> find the record whose user message carries the id
 *   (paging up through older records when needed) -> classify it -> optionally
 *   download through the card's official button.
 */

import { CommandExecutionError } from '@jackwener/opencli/errors';

import { buildWorkspaceUrl, ensureGenerateTabVisible, openWorkspace } from './agent-dom.js';
import { forceFrame } from './credit-confirm-dom.js';
import { clipText, downloadTaskVideo } from './status-dom.js';

const ASSET_ID_RE = /^[0-9a-f]{16}$/i;
// The newest records sit at the bottom; give them time to mount before paging.
const LOCATE_SECONDS = 12;
const PAGE_SETTLE_SECONDS = 2;
// A ready card mounts its <video> lazily once it is on screen.
const CLASSIFY_SECONDS = 8;

export function isAssetIdKey(value) {
  return ASSET_ID_RE.test(String(value ?? '').trim());
}

// Runs in the page. mode: 'locate' | 'page-up' | 'reveal'.
function inspectAssetRecord(assetId, mode) {
  const recordSelector = '[data-generated-record-key]';
  const matches = [];
  for (const record of document.querySelectorAll(recordSelector)) {
    const candidates = [...record.querySelectorAll('[class*="user-message-"]')].filter((el) => (
      el.closest(recordSelector) === record && [...el.classList].some((token) => (
        token.startsWith('user-message-') && !token.startsWith('user-message-operation')
      ))
    ));
    const roots = candidates.filter((el) => !candidates.some((other) => el !== other && other.contains(el)));
    if (roots.length !== 1) continue;
    // Only the first marker belongs to this submission; innerText loses newlines.
    const id = roots[0].textContent.normalize('NFKC').split(/\r?\n/)
      .map((line) => /^资产编号[:：]\s*([a-f0-9]{16})$/i.exec(line.trim())).find(Boolean)?.[1];
    if (id?.toLowerCase() === assetId) matches.push({ record, userRoot: roots[0] });
  }
  if (matches.length > 1) return { kind: 'ambiguous' };
  if (matches.length === 0) {
    if (mode !== 'page-up') return { kind: 'missing' };
    // Older records mount above the newest ones.
    const first = document.querySelector(recordSelector);
    let list = null;
    for (let node = first && first.parentElement; node && !list; node = node.parentElement) {
      const style = window.getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) list = node;
    }
    if (!list || list.scrollTop <= 0) return { kind: 'missing', top: true };
    list.scrollTop = Math.max(0, list.scrollTop - Math.round(list.clientHeight * 0.8));
    return { kind: 'missing', top: false };
  }
  const { record, userRoot } = matches[0];
  if (record.querySelector(recordSelector)) return { kind: 'ambiguous' };

  // Same locator convention as the history scan, so the official download
  // can find this exact record again.
  let locatorId = record.getAttribute('data-opencli-jimeng-record') || '';
  if (!/^jm-\d+$/.test(locatorId)) {
    window.__opencliJimengRecordSeq = (window.__opencliJimengRecordSeq || 0) + 1;
    locatorId = `jm-${window.__opencliJimengRecordSeq}`;
    record.setAttribute('data-opencli-jimeng-record', locatorId);
  }
  const card = record.querySelector('[class*="slot-card-container"], [class*="agentic-video-card"], [class*="video-card-container"]');
  // The list mounts a record's video card only while the record is on screen
  // (live, 2026-12-01); the card sits at the end of the record.
  const target = card || record;
  if (mode === 'reveal' && typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ block: card ? 'center' : 'end', behavior: 'instant' });
  }
  // The prompt may contain any words, so classify only what Jimeng wrote.
  const textOutside = (node) => {
    if (node === userRoot) return '';
    if (node.nodeType === 3) return node.textContent || '';
    if (node.nodeType !== 1) return '';
    return [...node.childNodes].map(textOutside).join('');
  };
  const reply = textOutside(record);
  const cardText = card ? card.textContent || '' : '';
  const hasVideo = Boolean(card) && [...card.querySelectorAll('video')]
    .some((video) => /^https?:/i.test(video.currentSrc || video.src || video.getAttribute('src') || ''));
  let status = 'unknown';
  if (/生成已取消|已取消生成|任务已取消/.test(reply)) status = 'cancelled';
  else if (/失败|出错|违规|未通过/.test(cardText) || /生成失败/.test(reply)) status = 'failed';
  else if (hasVideo && !/\d\s*%|排队|生成中|加速|处理中|预计/.test(cardText)) status = 'ready';
  else if (card || /已提交|排队|生成中|加速中/.test(reply)) status = 'generating';
  else if (/将生成以下视频/.test(reply) && /全部生成/.test(reply)) status = 'card_pending';
  return {
    kind: 'found', locatorId, status, hasCard: Boolean(card), hasVideo,
    reply: String(reply || '').replace(/\s+/g, ' ').trim(),
    text: String(record.innerText || record.textContent || '').trim(),
  };
}

function inspectExpression(assetId, mode) {
  return `(${inspectAssetRecord.toString()})(${JSON.stringify(assetId)}, ${JSON.stringify(mode)})`;
}

// While the first viewport hands over to the virtual list, Jimeng briefly
// renders every record twice (live, 2026-12-01), so a duplicate is only an
// error when it outlasts the wait.
async function locateAssetRecord(page, assetId, maxPages) {
  const deadline = Date.now() + LOCATE_SECONDS * 1000;
  let ambiguous = false;
  for (let attempt = 0; Date.now() <= deadline; attempt += 1) {
    if (attempt % 2 === 0) await forceFrame(page);
    const state = await page.evaluate(inspectExpression(assetId, 'locate')).catch(() => null);
    if (state?.kind === 'found') return state;
    ambiguous = state?.kind === 'ambiguous';
    await page.sleep(1);
  }
  if (ambiguous) throw ambiguousError();
  for (let pageNum = 0; pageNum < maxPages; pageNum += 1) {
    const state = await page.evaluate(inspectExpression(assetId, 'page-up')).catch(() => null);
    if (state?.kind === 'ambiguous') throw ambiguousError();
    if (state?.kind === 'found') return state;
    if (state?.top !== false) return null;
    await forceFrame(page);
    await page.sleep(PAGE_SETTLE_SECONDS);
    const settled = await page.evaluate(inspectExpression(assetId, 'locate')).catch(() => null);
    if (settled?.kind === 'ambiguous') throw ambiguousError();
    if (settled?.kind === 'found') return settled;
  }
  return null;
}

// Terminal states must repeat; `generating` is reported only after the card
// had the whole window to mount its video.
async function settleAssetRecord(page, assetId, located) {
  let last = located;
  let previous = null;
  const deadline = Date.now() + CLASSIFY_SECONDS * 1000;
  for (let attempt = 0; Date.now() <= deadline; attempt += 1) {
    await forceFrame(page);
    const state = await page.evaluate(inspectExpression(assetId, 'reveal')).catch(() => null);
    if (state?.kind === 'found') {
      if (previous?.status === state.status && state.status !== 'generating' && state.status !== 'unknown') return state;
      previous = state;
      last = state;
    }
    await page.sleep(1);
  }
  return last;
}

function ambiguousError() {
  return new CommandExecutionError(
    'JIMENG_STATUS_RECORD_AMBIGUOUS: more than one conversation record carries this asset id',
    'Check the workspace manually; the asset id must identify exactly one submission.',
  );
}

/**
 * Resolve an asset id through its conversation record. Returns null when no
 * record carries the id so the caller can fall back to the history search.
 */
export async function runRecordStatus(page, canonical) {
  const assetId = canonical.searchKey.trim().toLowerCase();
  const workspaceUrl = buildWorkspaceUrl(canonical.workspace);
  const targetId = await openWorkspace(page, workspaceUrl);
  await ensureGenerateTabVisible(page, workspaceUrl, targetId);
  const located = await locateAssetRecord(page, assetId, canonical.maxPages);
  if (!located) return null;
  const record = await settleAssetRecord(page, assetId, located);
  const row = {
    status: record.status,
    workspace: canonical.workspace,
    searchKey: canonical.searchKey,
    dataId: assetId,
    taskType: 'video',
    reply: clipText(record.reply, 240),
    text: clipText(record.text, 240),
    cancelled: record.status === 'cancelled',
    downloaded: false,
    path: '',
    matchCount: 1,
    rank: 0,
    source: 'conversation',
    mediaUrl: '',
  };
  if (!canonical.download) return [row];
  if (record.status !== 'ready') return [{ ...row, downloadSkipped: record.status }];
  const match = { dataId: assetId, locatorId: record.locatorId, identityKind: 'asset', text: record.text, mediaUrl: '' };
  const downloaded = await downloadTaskVideo(page, match, assetId, canonical.outputDir);
  return [{
    ...row,
    downloaded: downloaded.ok === true,
    path: downloaded.path || '',
    collected: downloaded.collected === true,
    collectedFrom: downloaded.collectedFrom || '',
    downloadError: downloaded.error || '',
    downloadNote: downloaded.note || '',
    ...(downloaded.ok ? { downloadVariant: downloaded.variant } : {}),
    downloadBytes: downloaded.bytes || 0,
    downloadWarning: downloaded.warning || '',
  }];
}
