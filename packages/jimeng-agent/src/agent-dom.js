/**
 * Visible-UI Jimeng Agent preparation, checkpoint, and optional submit.
 *
 * Flow:
 *   clear draft
 *   -> Agent/Auto/video configuration
 *   -> pre-input controls check (mode/preference only)
 *   -> upload refs -> write prompt/mentions
 *   -> content checkpoint (references + prompt only)
 *   -> optional formal submit (--submit 1) only when content checkpoint passes
 *
 * Mention selection atomically revalidates and clicks one unique candidate.
 * Generation is never submitted unless the content checkpoint is green and
 * the caller explicitly requests submit.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';

import {
  buildCheckpointExpectations,
  evaluateContentCheckpoint,
  evaluatePreInputControls,
  normalizePromptValidationLines as normalizeCheckpointLines,
  normalizePromptValidationText as normalizeCheckpointText,
} from './checkpoint.js';

import { forceFrame, generationResult, observeGeneration } from './credit-confirm-dom.js';

import {
  JIMENG_CONVERSATION_PATH,
  classifySubmitAck,
  isConversationUrl,
  normalizeCaptureEntry,
} from './submit-ack.js';

import {
  cardIdentity,
  countVisibleMediaReferences,
  evaluateUploadPoll,
  hasCollapsedReferenceMore,
  isProcessingCard,
  isUploadSlotEntry,
  observeCurrentUploadFailure,
  parseReferenceCountStyle,
} from './upload-state.js';

export const JIMENG_DOMAIN = 'jimeng.jianying.com';
export const JIMENG_GENERATE_URL = `https://${JIMENG_DOMAIN}/ai-tool/generate`;

const EDITOR_SELECTOR = '.tiptap.ProseMirror[contenteditable="true"]';
const FILE_INPUT_SELECTOR = 'input[type="file"]';
/**
 * Reference upload entry. Current Jimeng renders a composer "+" tile
 * (`<div class="reference-upload-<hash>">`) that asks the site to open its file
 * chooser; older builds kept a persistent hidden `<input type="file">` in the
 * dock instead. The adapter accepts either contract.
 */
const UPLOAD_TILE_SELECTOR = '[class*="reference-upload-"]';
/**
 * Reference remove control. Legacy builds carry
 * `[data-reference-remove-button="true"]`; current builds render
 * `.remove-button-<hash>` nested inside `.remove-button-container-<hash>`.
 */
const REMOVE_CONTROL_SELECTOR = [
  '[data-reference-remove-button="true"]',
  '[class*="remove-button-"]:not([class*="remove-button-container"])',
].join(', ');
const UPLOAD_BRIDGE_KEY = '__opencliJimengUploadBridge';
/**
 * Budget for the on-demand upload input to appear after the composer "+" tile
 * is clicked (current Jimeng creates it lazily; legacy builds already have it).
 */
const UPLOAD_INPUT_WAIT_MS = 20_000;
const MENTION_NODE_SELECTOR = [
  '[contenteditable="false"]',
  '[data-type*="mention"]',
  '[data-node-type*="mention"]',
  '[class*="mention"]',
].join(', ');
// TipTap renamed the reference node view from kebab-case to camelCase.
// Count only these chip roots for ordered commits/checkpoints, not every
// non-editable widget (placeholders and nested node-view elements included).
const RICH_MENTION_SELECTOR = '.node-reference-mention-tag, .node-referenceMentionTag';
const MENTION_OPTION_SELECTOR = [
  'li[role="option"]',
  '.lv-select-option',
  '[class*="option-item"]',
  '[class*="mention-item"]',
].join(', ');
const LEADING_MENTION_GUARD = '\u200b';
const UPLOAD_SLOT_ATTR = 'data-opencli-jimeng-upload-slot';
const UPLOAD_ALERT_BASELINE_ATTR = 'data-opencli-jimeng-upload-alert-baseline';
const UPLOAD_ALERT_ID_ATTR = 'data-opencli-jimeng-upload-alert-id';
const UPLOAD_ALERT_REGISTRY_KEY = '__opencliJimengUploadAlertBaselineRegistry';
const TARGET_ATTR = 'data-opencli-jimeng-target';
const MENTION_DEBUG_ENABLED_ENV = 'OPENCLI_JIMENG_MENTION_DEBUG';
const MENTION_DEBUG_SLEEP_ENV = 'OPENCLI_JIMENG_MENTION_DEBUG_SLEEP_MS';
const MENTION_DEBUG_ROOT_ENV = 'OPENCLI_JIMENG_MENTION_DEBUG_ROOT';
const MENTION_DEBUG_STOP_ENV = 'OPENCLI_JIMENG_MENTION_DEBUG_STOP';

export function resolveMentionDebugOptions(env = process.env) {
  const enabled = /^(?:1|true|yes|on)$/i.test(String(env[MENTION_DEBUG_ENABLED_ENV] ?? '').trim());
  if (!enabled) {
    return {
      enabled: false,
      sleepMs: 0,
      artifactRoot: null,
    };
  }

  const rawSleep = String(env[MENTION_DEBUG_SLEEP_ENV] ?? '3000').trim();
  const sleepMs = Number(rawSleep);
  if (!Number.isSafeInteger(sleepMs) || sleepMs < 0 || sleepMs > 30_000) {
    throw new ArgumentError(
      `${MENTION_DEBUG_SLEEP_ENV} must be an integer in [0, 30000]`,
      `Set ${MENTION_DEBUG_SLEEP_ENV}=3000 for a three-second visual pause.`,
    );
  }

  const configuredRoot = String(env[MENTION_DEBUG_ROOT_ENV] ?? '').trim();
  const stopPhase = String(env[MENTION_DEBUG_STOP_ENV] ?? 'after-click').trim();
  if (!['before-click', 'after-click'].includes(stopPhase)) {
    throw new ArgumentError(
      `${MENTION_DEBUG_STOP_ENV} must be 'before-click' or 'after-click'`,
      `Set ${MENTION_DEBUG_STOP_ENV}=before-click to leave the candidate open for a manual click.`,
    );
  }
  return {
    enabled: true,
    sleepMs,
    artifactRoot: configuredRoot ? path.resolve(configuredRoot) : os.tmpdir(),
    stopPhase,
  };
}

export function buildWorkspaceUrl(workspace) {
  if (typeof workspace !== 'string' || workspace.trim() === '') {
    throw new ArgumentError(
      'Jimeng workspace must be a non-empty string',
      'Pass --workspace <workspace-id>.',
    );
  }
  return `${JIMENG_GENERATE_URL}?workspace=${encodeURIComponent(workspace.trim())}`;
}

/**
 * Split the exact agent prompt into text and rich-mention operations.
 * `normalizeAskArgs` already validates every placeholder; this defensive
 * lookup prevents accidental plaintext fallback if a caller bypasses it.
 */
export function buildMentionSegments(agentPrompt, assets) {
  if (typeof agentPrompt !== 'string') {
    throw new ArgumentError('agentPrompt must be a string', 'Use normalizeAskArgs before DOM preparation.');
  }
  if (!Array.isArray(assets)) {
    throw new ArgumentError('assets must be an array', 'Use prepareBrowserReferenceAssets before DOM preparation.');
  }

  const byLabel = new Map(assets.map((asset) => [asset.label, asset]));
  const parts = [];
  const appendText = (value) => {
    const lines = value.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]) parts.push({ type: 'text', value: lines[i] });
      if (i + 1 < lines.length) parts.push({ type: 'newline', value: '\n' });
    }
  };
  const tokenPattern = /@(图片|视频|音频)([1-9]\d*)/g;
  let cursor = 0;
  let match;
  while ((match = tokenPattern.exec(agentPrompt)) !== null) {
    if (match.index > cursor) {
      appendText(agentPrompt.slice(cursor, match.index));
    }
    const label = `${match[1]}${match[2]}`;
    const asset = byLabel.get(label);
    if (!asset) {
      throw new ArgumentError(
        `Prompt references '${label}' but no prepared upload matches it`,
        'Ensure every @图片N / @视频N / @音频N reference has a corresponding local asset.',
      );
    }
    parts.push({ type: 'mention', label, asset });
    cursor = tokenPattern.lastIndex;
  }
  if (cursor < agentPrompt.length) {
    appendText(agentPrompt.slice(cursor));
  }
  return parts;
}

export function mentionTextMatchesVariant(name, variant) {
  const compact = (value) => String(value || '').replace(/[\s\u00a0\u200b]/g, '').toLocaleLowerCase();
  const haystack = compact(name);
  const needle = compact(variant);
  if (!haystack || !needle) return false;
  if (haystack === needle) return true;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Jimeng option text is often compacted to "图片1hero.png". Treat 图片1 as a
  // match there, but reject 图片10 because the label continues with a digit.
  return new RegExp(`${escaped}(?!\\p{N})`, 'u').test(haystack);
}

/**
 * Retry decisions are pure to make the "avoid refresh when possible" policy
 * auditable. An in-page retry is allowed once for a healthy failed upload;
 * any later retry opens a fresh workspace and starts from the first asset.
 *
 * Clear/mention/prompt/surface failures always prefer a full page reload —
 * in-page resume is too weak when reference cards are stuck or the composer
 * is in an unknown state.
 */
export function chooseRetryPlan({
  retriesUsed,
  retryBudget,
  priorInPlaceRetry,
  errorPhase,
  failedAssetIndex,
  surface,
  retryable,
}) {
  if (retriesUsed >= retryBudget) return { kind: 'stop' };
  if (retryable === false) return { kind: 'stop' };

  if (
    errorPhase === 'submit'
    || errorPhase === 'submit-unconfirmed'
    || errorPhase === 'submit-rejected'
    || errorPhase === 'submit-capture-unavailable'
  ) {
    return { kind: 'stop' };
  }

  if (errorPhase === 'submit-not-sent' || errorPhase === 'submit-button-missing') {
    return { kind: 'fresh', startAssetIndex: 0 };
  }

  const forceFreshPhases = new Set([
    'clear-initial',
    'clear-references',
    'clear-after-upload',
    'mention',
    'prompt',
    'surface',
  ]);
  if (forceFreshPhases.has(errorPhase)) {
    return { kind: 'fresh', startAssetIndex: 0 };
  }

  if (
    errorPhase === 'upload'
    && !priorInPlaceRetry
    && Number.isInteger(failedAssetIndex)
    && failedAssetIndex >= 0
    // `ready` already folds in the legacy file input and the current "+" tile
    // contract, so no separate file-input check is needed here.
    && surface?.ready === true
  ) {
    return { kind: 'resume', startAssetIndex: failedAssetIndex };
  }
  return { kind: 'fresh', startAssetIndex: 0 };
}

/**
 * Navigate, configure Agent + Auto/video preference, upload all references,
 * and populate the prompt with rich mention nodes. Optionally submit after
 * the checkpoint and observe generation only after a confirmed ACK.
 */
export async function prepareJimengAgentAsk(page, canonical, preparedAssets, options = {}) {
  assertPageCapabilities(page);
  if (!canonical || typeof canonical !== 'object') {
    throw new ArgumentError('canonical ask payload is required', 'Use normalizeAskArgs before browser preparation.');
  }
  if (!Array.isArray(preparedAssets)) {
    throw new ArgumentError(
      'preparedAssets must be an array',
      'Use prepareBrowserReferenceAssets before browser preparation.',
    );
  }

  const workspaceUrl = buildWorkspaceUrl(canonical.workspace);
  const uploads = [];
  let retriesUsed = 0;
  let priorInPlaceRetry = false;
  let startAssetIndex = 0;
  let clearRefreshUsed = false;
  let modalRecoveryUsed = false;
  let submitAttempted = false;
  const mentionDebug = createMentionDebugSession(resolveMentionDebugOptions());

  // Always start with a fresh reload: chat history + leftover reference cards
  // are otherwise invisible to clearReferenceAssets (X only on hover) and
  // would inflate the referenceCount for the next upload.
  let workspaceTarget = await openWorkspace(page, workspaceUrl);
  let prepared;

  while (true) {
    try {
      await ensureGenerateTabVisible(page, workspaceUrl, workspaceTarget);
      await waitForAgentSurface(page);
      if (process.env.OPENCLI_JIMENG_SURFACE_VERBOSE) {
        const s = await probeJimengAgentSurface(page);
        console.error(`[jimeng-agent] surface modeText=${JSON.stringify(s.modeText)} dockText=${JSON.stringify(s.dockText)} agentSelected=${s.agentSelected} autoEnabled=${s.autoEnabled} videoSelected=${s.videoSelected} autoFromDock=${s.autoFromDock} autoPopupOpen=${s.autoPopupOpen} editorReady=${s.editorReady} fileInputs=${s.fileInputCount}`);
      }
      await closeBlockingModals(page);
      if (startAssetIndex === 0) {
        await clearInitialDraftState(page);
      }
      await selectAgentMode(page);
      const preference = await configureAutoVideoPreference(page);
      // Preference panel is still the source of truth for Auto/Video. Verify it
      // here, then close it before any upload/prompt typing.
      await runPreInputControlsCheck(page, preference);
      await closeVisiblePreferenceTooltip(page);
      await uploadReferenceAssets(page, preparedAssets, uploads, startAssetIndex);
      if (preparedAssets.length) await ensureGenerateTabVisible(page, workspaceUrl, workspaceTarget);
      await closeBlockingModals(page);
      // Jimeng may insert an uploaded reference chip at the document start.
      // Match the established flow: clear that platform-added draft state
      // before writing the canonical prompt and its explicit @ mentions.
      await clearComposer(page, 'clear-after-upload');
      await fillPromptWithRichMentions(page, canonical.agentPrompt, preparedAssets, mentionDebug);

      // If activation re-renders the draft, validate its contents afterwards,
      // never switch tabs or replay a click as part of submit/ACK recovery.
      await ensureGenerateTabVisible(page, workspaceUrl, workspaceTarget);
      const checkpoint = await runContentCheckpoint(
        page,
        canonical.agentPrompt,
        preparedAssets,
        { requireSubmitArmed: !!canonical.submit, uploads },
      );
      let submitted = false;
      let submitResult = null;
      if (canonical.submit) {
        submitAttempted = true;
        submitResult = await submitPreparedGeneration(page, canonical, options);
        submitted = submitResult?.confirmation === 'ack_confirmed';
        if (!submitted) {
          const err = new Error('Submit helper returned without an explicit confirmed ACK');
          err.phase = 'submit-unconfirmed';
          err.retryable = false;
          err.nonRetryable = true;
          err.hint = 'Generation state is uncertain. Do not automatically retry.';
          throw err;
        }
      }

      prepared = {
        status: submitted ? 'submitted' : 'prepared',
        workspace: canonical.workspace,
        workspaceUrl,
        uploaded: uploads.map((asset) => asset.filename),
        mentions: checkpoint.expected.mentions,
        assetId: canonical.assetId,
        retryUsed: retriesUsed,
        submitted,
        checkpointOk: true,
        confirmation: submitResult?.confirmation ?? (submitted ? 'ack_confirmed' : 'none'),
        threadId: submitResult?.threadId ?? '',
        conversationId: submitResult?.conversationId ?? '',
        submitRequestCount: submitResult?.submitRequestCount ?? (submitted ? 1 : 0),
      };
      break;
    } catch (err) {
      const failure = normalizePreparationError(err, uploads.length);
      // A promotion modal can mount seconds after load, between two checks,
      // and take the clicks of whatever step runs then. If one is open now,
      // close it (this browser profile then stops showing it) and restart
      // from a fresh reload once, outside the caller's retry budget. Once the
      // submit step has started, its own rules decide: a paid send must never
      // be repeated from here.
      if (!modalRecoveryUsed && !submitAttempted) {
        const { dismissed } = await dismissBlockingModals(page).catch(() => ({ dismissed: [] }));
        if (dismissed.length) {
          modalRecoveryUsed = true;
          priorInPlaceRetry = false;
          startAssetIndex = 0;
          uploads.splice(0);
          workspaceTarget = await openWorkspace(page, workspaceUrl);
          continue;
        }
      }
      // Only an upload resume needs surface evidence. A tab-identity failure,
      // in particular, must not read the editor on an unverified target.
      const surface = failure.phase === 'upload' && failure.retryable && retriesUsed < (canonical.retry ?? 0)
        ? await probeJimengAgentSurface(page).catch(() => null)
        : null;

      // Clear-path failures: always hard-reload (not soft same-URL skip).
      if (
        (failure.phase === 'clear-initial'
          || failure.phase === 'clear-references'
          || failure.phase === 'clear-after-upload')
        && !clearRefreshUsed
      ) {
        clearRefreshUsed = true;
        priorInPlaceRetry = false;
        startAssetIndex = 0;
        uploads.splice(0);
        workspaceTarget = await openWorkspace(page, workspaceUrl);
        continue;
      }

      const plan = chooseRetryPlan({
        retriesUsed,
        retryBudget: canonical.retry ?? 0,
        priorInPlaceRetry,
        errorPhase: failure.phase,
        failedAssetIndex: failure.failedAssetIndex,
        surface,
        retryable: failure.retryable,
      });

      if (plan.kind === 'stop') {
        const isUnconfirmed = failure.phase === 'submit-unconfirmed';
        const isRejected = failure.phase === 'submit-rejected';
        const isSubmitFailure = typeof failure.phase === 'string' && failure.phase.startsWith('submit');

        let errPrefix = 'JIMENG_PREPARE_FAILED';
        let hint = '';

        if (isUnconfirmed) {
          errPrefix = 'JIMENG_SUBMIT_UNCONFIRMED';
          hint = `${failure.hint} 可能已受理时不要重试，请手动检查 Jimeng 任务列表。`;
        } else if (isRejected) {
          errPrefix = 'JIMENG_SUBMIT_REJECTED';
          hint = `${failure.hint} 服务端已明确拒绝，请勿盲目重试。`;
        } else if (isSubmitFailure) {
          errPrefix = 'JIMENG_SUBMIT_FAILED';
          hint = `No generation was submitted. ${failure.hint} Inspect the visible Jimeng workspace and retry.`;
        } else if (failure.retryable === false) {
          hint = failure.hint.startsWith('No generation was submitted.')
            ? failure.hint
            : `No generation was submitted. ${failure.hint}`;
        } else {
          hint = `No generation was submitted. ${failure.hint} Retry with --retry ${Number(canonical.retry ?? 0) + 1} after checking the visible Jimeng workspace.`;
        }

        throw new CommandExecutionError(
          `${errPrefix}: ${failure.message}`,
          hint,
        );
      }

      retriesUsed += 1;
      if (plan.kind === 'resume') {
        priorInPlaceRetry = true;
        startAssetIndex = plan.startAssetIndex;
        uploads.splice(startAssetIndex);
        continue;
      }

      priorInPlaceRetry = false;
      startAssetIndex = 0;
      uploads.splice(0);
      workspaceTarget = await openWorkspace(page, workspaceUrl);
    }
  }

  // An ACK is final for the send path. Card observation/clicking must never
  // enter the preparation retry loop, even if the tab or bridge fails.
  const generation = prepared.submitted
    ? await observeGeneration(page, canonical, workspaceUrl, workspaceTarget)
    : generationResult('not_submitted', canonical.maxCredits);
  return { ...prepared, ...generation };
}

/**
 * Collect raw reference-strip facts from the visible dock.
 *
 * The dock reference strip (`references-<hash>`) only renders while cards
 * exist, so an absent strip means zero cards. History-message chips use
 * different classes and are excluded by filtering candidates to the dock
 * band around the prompt editor and away from history containers.
 *
 * Returns plain data; the stable derivations (card count / identity /
 * processing) are computed here in Node from the pure helpers so the
 * decisions are unit-testable.
 */
async function collectDockReferenceSnapshot(page, alertBaselineMarker = '') {
  const raw = await page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    // \`visible\` comes from buildPromptEditorLocatorScript().
    const editor = findPromptEditor();
    const editorRect = editor ? editor.getBoundingClientRect() : null;
    const editorTop = editorRect ? editorRect.top : -1;
    const editorBottom = editorRect ? editorRect.bottom : -1;
    const stripCandidates = [...document.querySelectorAll('[class]')]
      .filter((el) => [...el.classList].some((c) => /^references-[A-Za-z0-9_-]+$/.test(c)));
    const strips = stripCandidates
      .filter((strip) => {
        if (!visible(strip)) return false;
        const rect = strip.getBoundingClientRect();
        // The dock strip sits on the same row as the composer, never far
        // above it (history bubbles sit much higher).
        if (editorTop >= 0 && (rect.top < editorTop - 220 || rect.top > editorBottom + 60)) {
          return false;
        }
        // Skip strips nested inside obvious history containers.
        for (let node = strip.parentElement; node; node = node.parentElement) {
          if (/record|message|history/i.test(String(node.className || '')) && !node.querySelector('.tiptap')) {
            return false;
          }
        }
        return true;
      })
      .map((strip) => ({
        classes: [...strip.classList],
        groupStyle: (() => {
          const group = [...strip.querySelectorAll('[class]')].find((el) =>
            [...el.classList].some((c) => /^reference-group-[A-Za-z0-9_-]+$/.test(c)));
          return group ? group.getAttribute('style') || '' : '';
        })(),
        descendants: [...strip.querySelectorAll('[class]')].map((el) => {
          const media = el.querySelector('img[src], video[src], audio[src]')
            || el.querySelector('video source[src], audio source[src], video[poster]');
          const rect = el.getBoundingClientRect();
          return {
            classes: [...el.classList],
            dataIndex: el.getAttribute('data-index'),
            text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
            hasSpin: !!el.querySelector('.spin, [class*="spin-"]'),
            hasMask: !!el.querySelector('[class*="mask-"]'),
            hasRemoveBtn: !!el.querySelector(${JSON.stringify(REMOVE_CONTROL_SELECTOR)}),
            hasUploadSlot: !!el.querySelector(${JSON.stringify(UPLOAD_TILE_SELECTOR)}),
            hasMoreEntry: !!el.querySelector('[class*="collapsed-more-entry-"]'),
            mediaSrc: media
              ? media.getAttribute('src') || media.getAttribute('poster') || null
              : null,
            top: Math.round(rect.top),
            left: Math.round(rect.left),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
        }),
      }));
    // Capture visible live toasts/alerts separately from chat history. Upload
    // callers compare them with their pre-upload baseline before attribution.
    const scopedAlerts = [...document.querySelectorAll('[role="alert"], [class*="toast-"], [class^="toast"], [class*="Toast"]')]
      .filter(visible)
      .map((el) => {
        const id = el.getAttribute(${JSON.stringify(UPLOAD_ALERT_ID_ATTR)}) || '';
        const registry = window[${JSON.stringify(UPLOAD_ALERT_REGISTRY_KEY)}]?.[${JSON.stringify(alertBaselineMarker)}];
        return {
          text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim(),
          baselineId: (
            el.getAttribute(${JSON.stringify(UPLOAD_ALERT_BASELINE_ATTR)}) === ${JSON.stringify(alertBaselineMarker)}
            && id
            && registry?.[id] === el
          ) ? id : '',
        };
      })
      .filter((alert) => alert.text);
    return { ok: true, editorFound: !!editor, editorTop, alerts: scopedAlerts, strips };
  })()`);

  if (!raw?.ok) {
    return {
      ok: false,
      editorTop: -1,
      alerts: [],
      strips: 0,
      count: 0,
      cards: [],
      hasCollapsedMoreEntry: false,
      busy: false,
    };
  }

  const cards = [];
  for (const strip of raw.strips || []) {
    for (const entry of strip.descendants || []) {
      let isCard = false;
      for (const name of entry.classes || []) {
        if (name.startsWith('reference-item-content-')) {
          isCard = false;
          break;
        }
        if (name.startsWith('reference-item-')) {
          isCard = true;
          break;
        }
      }
      if (isCard) cards.push({ ...entry, identity: cardIdentity(entry) });
    }
  }

  const count = cards.length;
  const hasCollapsedMoreEntry = hasCollapsedReferenceMore(cards);
  const processingCards = cards.filter((card) => isProcessingCard(card));
  const busy = processingCards.length > 0;
  const countFromStyle = raw.strips
    .map((strip) => parseReferenceCountStyle(strip.groupStyle))
    .find((value) => value !== null);

  return {
    ok: true,
    editorFound: raw.editorFound,
    editorTop: raw.editorTop,
    alerts: raw.alerts || [],
    strips: raw.strips.length,
    count,
    countFromStyle,
    cards,
    hasCollapsedMoreEntry,
    processing: processingCards.length,
    busy,
  };
}

/**
 * Shared browser-side locator for both observed preference card generations.
 * The current card requires a model listbox AND both media tabs; its smart
 * controls are checked separately so an incomplete card cannot look valid.
 */
function buildPreferencePanelLocatorScript() {
  return `
    const preferenceText = (el) => (el.innerText || el.textContent || '').replace(/\\s+/g, '').trim();
    const preferencePanels = () => [...document.querySelectorAll('[role="tooltip"]')]
      .filter(visible)
      .map((tip) => {
        const switches = [...tip.querySelectorAll('button[role="switch"]')].filter(visible);
        const imageRadios = [...tip.querySelectorAll('input[type="radio"][value="image"]')];
        const videoRadios = [...tip.querySelectorAll('input[type="radio"][value="video"]')];
        if (switches.length && imageRadios.length && videoRadios.length) {
          return { kind: 'legacy', tip, switches, imageRadios, videoRadios };
        }
        const lists = [...tip.querySelectorAll('[role="listbox"][aria-label="模型"]')].filter(visible);
        const buttons = [...tip.querySelectorAll('button')].filter(visible);
        const videoTabs = buttons.filter((el) => preferenceText(el) === '视频');
        const imageTabs = buttons.filter((el) => preferenceText(el) === '图片');
        if (lists.length && videoTabs.length && imageTabs.length) {
          return { kind: 'current', tip, lists, videoTabs, imageTabs };
        }
        return null;
      })
      .filter(Boolean);
    const preferenceTabSelected = (el) => !!el && (
      el.getAttribute('aria-selected') === 'true'
      || el.getAttribute('aria-pressed') === 'true'
      || [...el.classList].some((name) => name.startsWith('active-'))
    );
    const preferenceState = (panel) => {
      if (!panel) return {};
      if (panel.kind === 'legacy') {
        return {
          autoEnabled: panel.switches.length === 1
            && panel.switches[0].getAttribute('aria-checked') === 'true',
          videoSelected: panel.videoRadios.length === 1 && !!panel.videoRadios[0].checked,
        };
      }
      const list = panel.lists.length === 1 ? panel.lists[0] : null;
      const models = list ? [...list.querySelectorAll('button[role="option"]')]
        .filter(visible)
        .filter((el) => /^(?:模型[·・]智能|智能)$/.test(preferenceText(el))) : [];
      const ratios = [...panel.tip.querySelectorAll('button[aria-pressed]')]
        .filter(visible)
        .filter((el) => !panel.lists.some((list) => list.contains(el)) && preferenceText(el) === '智能');
      const resolutions = [...panel.tip.querySelectorAll('input[type="radio"][value="__agentic_resolution_auto__"]')];
      const videoTab = panel.videoTabs.length === 1 ? panel.videoTabs[0] : null;
      const imageTab = panel.imageTabs.length === 1 ? panel.imageTabs[0] : null;
      const model = models.length === 1 ? models[0] : null;
      const ratio = ratios.length === 1 ? ratios[0] : null;
      const resolution = resolutions.length === 1 ? resolutions[0] : null;
      const smartModelSelected = !!model && model.getAttribute('aria-selected') === 'true';
      const smartRatioSelected = !!ratio && ratio.getAttribute('aria-pressed') === 'true';
      const smartResolutionSelected = !!resolution && !!resolution.checked;
      return {
        videoTab, imageTab, model, ratio, resolution,
        smartModelSelected, smartRatioSelected, smartResolutionSelected,
        autoEnabled: smartModelSelected && smartRatioSelected && smartResolutionSelected,
        videoSelected: !!videoTab && !!imageTab
          && preferenceTabSelected(videoTab) && !preferenceTabSelected(imageTab),
      };
    };
  `;
}

/**
 * Visible page health snapshot. It intentionally exposes only UI state and
 * does not call hidden application endpoints or inspect internal stores.
 */
export async function probeJimengAgentSurface(page) {
  const surface = await page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    ${buildPreferencePanelLocatorScript()}
    const readable = (el) => ((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || el.textContent || ''))
      .replace(/\\s+/g, ' ')
      .trim();
    const editors = [...document.querySelectorAll(${JSON.stringify(EDITOR_SELECTOR)})].filter(visible);
    const editor = findPromptEditor();
    const fileInputs = [...document.querySelectorAll(${JSON.stringify(FILE_INPUT_SELECTOR)})];
    // Current Jimeng keeps no file input in the DOM; the composer "+" tile
    // (reference-upload-*) asks the site to open a chooser on demand. Older
    // builds instead keep a hidden file input permanently available, so either
    // contract satisfies an "upload entry exists" readiness check.
    const uploadTiles = [...document.querySelectorAll(${JSON.stringify(UPLOAD_TILE_SELECTOR)})].filter(visible);
    const comboboxes = [...document.querySelectorAll('[role="combobox"]')].filter(visible);
    const modeText = comboboxes.map(readable).join(' | ');

    // Current Jimeng dock: "Agent 模式" combobox + standalone preference button
    // (not a second combobox). Collect dock control text near the editor.
    const dockRoots = [];
    if (editor) {
      let node = editor.parentElement;
      for (let i = 0; node && i < 10; i += 1, node = node.parentElement) dockRoots.push(node);
    }
    // The first probe can run before navigation creates <body>.
    const dockScope = dockRoots[dockRoots.length - 1] || document.body || document;
    const dockElements = [...dockScope.querySelectorAll('button, [role="button"], [role="combobox"]')]
      .filter(visible)
      .filter((el) => !el.closest('[role="tooltip"]'));
    const dockControls = dockElements
      .map(readable)
      .filter(Boolean);
    const dockText = dockControls.join(' | ');

    const panels = preferencePanels();
    const panel = panels.length === 1 ? panels[0] : null;
    const preference = preferenceState(panel);
    const alertTexts = [...document.querySelectorAll('[role="alert"]')]
      .filter(visible)
      .map(readable)
      .filter(Boolean);
    const mentionNodes = editor
      ? [...editor.querySelectorAll(${JSON.stringify(MENTION_NODE_SELECTOR)})]
        .filter(visible)
        .filter((node) => {
          const compact = readable(node).replace(/\\s+/g, '');
          const metadata = [
            node.className,
            node.getAttribute('data-type'),
            node.getAttribute('data-node-type'),
          ].join(' ');
          return /(?:图片|视频|音频)\\d+/.test(compact) || /mention/i.test(metadata);
        })
      : [];
    // Preserve the legacy closed 自动 dock signal; an open card is read from
    // its own selected controls instead.
    const autoFromDock = /(?:^|[|\\s])自动(?:$|[|\\s])/.test(dockText.replace(/\\s+/g, ''))
      || dockControls.some((t) => t.replace(/\\s+/g, '') === '自动' || /^自动/.test(t.replace(/\\s+/g, '')));
    // Unlike legacy 自动, 智能 alone does not identify the media type.
    const smartFromDock = dockElements.some((el) => el.getAttribute('aria-expanded') !== null
      && /^智能/.test(preferenceText(el) || (el.getAttribute('aria-label') || '').replace(/\\s+/g, '')));
    const imageFromDock = dockElements.some((el) => /^(?:图片|图片模式)$/.test(preferenceText(el)));
    // An expanded trigger still blocks the composer even if a partial or
    // changed tooltip no longer matches either supported card structure.
    const preferenceControlExpanded = dockElements.some((el) => el.getAttribute('aria-expanded') === 'true'
      && /^(?:自动|智能)/.test(preferenceText(el) || (el.getAttribute('aria-label') || '').replace(/\\s+/g, '')))
      || comboboxes.some((combobox) => {
        if (!/Agent\\s*模式/i.test(readable(combobox))) return false;
        const siblings = [...(combobox.parentElement?.children || [])];
        const next = siblings[siblings.indexOf(combobox) + 1];
        return !!next && next.matches('button, [role="button"]') && visible(next)
          && next.getAttribute('aria-expanded') === 'true';
      });
    const popupOpen = panels.length > 0 || preferenceControlExpanded;
    const legacyAutoFromDock = autoFromDock && !smartFromDock && !imageFromDock && !popupOpen;
    return {
      url: location.href,
      editorCount: editors.length,
      editorReady: !!editor,
      editorText: editor ? (editor.innerText || editor.textContent || '').replace(/\\u00a0/g, ' ') : '',
      fileInputCount: fileInputs.length,
      fileInputs: fileInputs.map((input, index) => ({
        id: input.id || '',
        accept: input.accept || '',
        multiple: !!input.multiple,
        index,
      })),
      uploadTileCount: uploadTiles.length,
      modeText,
      dockText,
      agentSelected: /Agent\\s*模式/i.test(modeText) || /Agent\\s*模式/i.test(dockText),
      autoPopupOpen: popupOpen,
      preferencePopupCount: panels.length,
      preferenceKind: panel?.kind || null,
      autoEnabled: preference.autoEnabled === true || legacyAutoFromDock,
      videoSelected: preference.videoSelected === true || legacyAutoFromDock,
      smartModelSelected: preference.smartModelSelected === true,
      smartRatioSelected: preference.smartRatioSelected === true,
      smartResolutionSelected: preference.smartResolutionSelected === true,
      autoFromDock: legacyAutoFromDock,
      smartFromDock,
      imageFromDock,
      mentionCount: mentionNodes.length,
      alerts: alertTexts,
      // An upload entry is ready when the composer exposes either contract:
      // the legacy persistent file input, or the current "+" tile that asks
      // the site to open a chooser on demand.
      ready: !!editor && (fileInputs.length > 0 || uploadTiles.length > 0),
    };
  })()`);

  const dock = await collectDockReferenceSnapshot(page);
  return {
    ...surface,
    // Reference cards are counted from the dock reference strip, never from
    // remove-button attributes (those only exist/hover on some UI versions).
    referenceCount: dock.count,
    referenceMoreEntry: dock.hasCollapsedMoreEntry === true,
    referenceStripFound: dock.strips > 0,
    referenceProcessingCount: dock.processing,
    uploadBusy: dock.busy,
  };
}

/**
 * Bounded retry budget for the transient "Navigation rejected" answer of the
 * browser bridge. Four attempts with 0.5s + 1.5s + 3s of backoff cover the
 * observed ~2s in-flight navigation and stay near a ~5s worst case.
 */
const WORKSPACE_NAVIGATION_ATTEMPTS = 4;
const WORKSPACE_NAVIGATION_BACKOFF_MS = [500, 1_500, 3_000];

/**
 * Open the Jimeng workspace in the current tab.
 *
 * Every prepare path reloads (`fresh`) so Jimeng's server-side draft
 * (reference cards + composer text) is re-rendered deterministically before
 * clear/upload. Never opens a new tab.
 *
 * The browser bridge intermittently answers a navigation with
 * "Navigation rejected" while the previous navigation of the same target is
 * still settling; retrying a few seconds later is the same recovery the canvas
 * navigation paths use. Only that exact transient class is retried (the lease
 * may still be in flight), so any other navigation failure is thrown as-is and
 * is never masked by extra attempts. Exhausting the budget raises a structured
 * COMMAND_EXEC error instead of leaking an UNKNOWN bridge error.
 */
export async function openWorkspace(page, workspaceUrl) {
  const marker = `window[${JSON.stringify(`__opencliJimengWorkspace_${randomUUID()}`)}]`;
  // A same-URL goto can reuse a warm document. Mark it before navigating;
  // a cold session may not have an evaluable page yet.
  await page.evaluate(`${marker} = true`).catch(() => null);
  let lastError = null;
  for (let attempt = 0; attempt < WORKSPACE_NAVIGATION_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      const backoffMs = WORKSPACE_NAVIGATION_BACKOFF_MS[
        Math.min(attempt - 1, WORKSPACE_NAVIGATION_BACKOFF_MS.length - 1)
      ];
      await page.sleep(backoffMs / 1000);
    }
    try {
      await page.goto(workspaceUrl);
    } catch (error) {
      if (!/Navigation rejected/i.test(describeError(error))) throw error;
      lastError = error;
      continue;
    }
    const targetId = page.getActivePage?.();
    await waitForFreshWorkspaceDocument(page, marker);
    return targetId;
  }
  throw new CommandExecutionError(
    `JIMENG_NAVIGATION_FAILED: ${describeError(lastError)}`,
    `No generation was submitted. The automation tab rejected the Jimeng workspace navigation ${WORKSPACE_NAVIGATION_ATTEMPTS} times in a row; reload the visible Jimeng workspace manually, then retry.`,
  );
}

const FRESH_DOCUMENT_SECONDS = 30;
const FRESH_DOCUMENT_POLL_SECONDS = 0.5;
// Browser Bridge rejects Page.reload over CDP (not in its allowlist), and its
// navigate command returns early when the tab already shows the URL. Reload
// from the page, deferred so this evaluate returns before the old context is
// destroyed.
export const SCHEDULED_RELOAD_EXPRESSION = '(setTimeout(() => location.reload(), 0), true)';

async function waitForFreshWorkspaceDocument(page, marker) {
  const expression = `({ sameDocument: ${marker} === true, readyState: document.readyState })`;
  const deadline = Date.now() + FRESH_DOCUMENT_SECONDS * 1000;
  const maxPolls = Math.ceil(FRESH_DOCUMENT_SECONDS / FRESH_DOCUMENT_POLL_SECONDS);
  let expired = false;
  // A heavy page may stay 'interactive' for long; a new document is what
  // matters here, and later steps wait for their own controls.
  let freshInteractive = false;
  let timer;
  const poll = async () => {
    let reloadRequested = false;
    // Bound the loop by poll count and Date.now as well as the timer: a sleep
    // that resolves immediately would otherwise spin in microtasks and starve
    // the timer forever.
    for (let attempt = 0; attempt < maxPolls && !expired && Date.now() <= deadline; attempt += 1) {
      const state = await page.evaluate(expression).catch(() => null);
      if (expired) break;
      if (state?.sameDocument === false) {
        if (state.readyState === 'complete') return true;
        if (state.readyState === 'interactive') freshInteractive = true;
      }
      if (state?.sameDocument === true && !reloadRequested) {
        reloadRequested = true;
        const evaluateOnce = typeof page.evaluateOnce === 'function' ? page.evaluateOnce : page.evaluate;
        try {
          await evaluateOnce.call(page, SCHEDULED_RELOAD_EXPRESSION);
        } catch {
          // Navigation may destroy the execution context before the reply.
          // Only a subsequent document probe can confirm the reload.
        }
      }
      if (!expired) await page.sleep(FRESH_DOCUMENT_POLL_SECONDS);
    }
    return freshInteractive;
  };
  // The bridge's own command timeout can exceed the navigation budget.
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve(freshInteractive);
      }, FRESH_DOCUMENT_SECONDS * 1000);
    });
    if (await Promise.race([timeout, poll()])) return;
  } finally {
    clearTimeout(timer);
  }
  throw new CommandExecutionError(
    'JIMENG_NAVIGATION_FAILED: a fresh Jimeng workspace document did not finish loading within 30 seconds',
    'No generation was submitted. Reload the visible Jimeng workspace manually, then retry.',
  );
}

/**
 * A foreground window can still be showing the status tab. Activate only the
 * target bound by goto(), never a tab found by index, title or matching URL.
 * An unreadable document during navigation is not evidence that it is hidden.
 */
export async function ensureGenerateTabVisible(page, workspaceUrl, targetId) {
  const probe = `(() => {
    const expected = new URL(${JSON.stringify(workspaceUrl)});
    const current = new URL(location.href);
    if (current.origin !== expected.origin || current.pathname !== expected.pathname
      || current.searchParams.get('workspace') !== expected.searchParams.get('workspace')
      || current.searchParams.get('type') !== expected.searchParams.get('type')) return 'wrong-workspace';
    return document.visibilityState;
  })()`;
  const failure = (reason) => {
    const err = phaseError('tab-visibility', `Jimeng Generate: ${reason}.`,
      'Check the assigned workspace tab and Browser Bridge connection; restore the window if minimized.');
    err.retryable = false;
    return err;
  };
  // Older fixed-page drivers may lack identity/selection support. Never
  // guess a target for them; a visible document on the expected route is OK.
  if (typeof page.getActivePage === 'function' && (typeof targetId !== 'string' || !targetId)) {
    throw failure('no bound Generate target after navigation');
  }
  const settleMs = 2_000;
  let selected = false;
  let deadline = Date.now() + settleMs;
  for (;;) {
    if (page.getActivePage?.() !== targetId) throw failure('bound page target changed');
    const state = await page.evaluate(probe).catch(() => null);
    if (page.getActivePage?.() !== targetId) throw failure('bound page target changed');
    if (state === 'visible') return;
    if (state === 'hidden' && !selected) {
      if (typeof targetId !== 'string' || !targetId || typeof page.selectTab !== 'function') {
        throw failure('no bound selectable target for the hidden tab');
      }
      try {
        await page.selectTab(targetId);
      } catch {
        throw failure('could not select the bound tab');
      }
      selected = true;
      deadline = Date.now() + settleMs;
      continue; // A successful select is not proof that Chrome has made the document visible.
    }
    if (Date.now() >= deadline) {
      if (state === 'hidden') throw failure('bound tab still hidden after selection');
      if (state === 'wrong-workspace') throw failure('requested workspace is not open in the bound tab');
      throw failure('could not read the bound tab visibility');
    }
    await page.sleep(0.2);
  }
}

async function waitForAgentSurface(page, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await probeJimengAgentSurface(page);
    if (last.ready) return last;
    await page.sleep(0.35);
  }
  throw phaseError(
    'surface',
    `Jimeng Agent composer did not become ready (editor=${last?.editorCount ?? 0}, fileInputs=${last?.fileInputCount ?? 0})`,
    'Open the Jimeng workspace in the automation tab, finish any interstitial, then retry.',
  );
}

async function selectAgentMode(page) {
  const before = await probeJimengAgentSurface(page);
  if (before.agentSelected) {
    await closeVisibleListbox(page);
    return;
  }

  const marker = nextMarker('mode');
  const marked = await page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return { ok: false, reason: 'editor-not-found' };
    const ancestors = [];
    let node = editor.parentElement;
    for (let i = 0; node && i < 8; i += 1, node = node.parentElement) ancestors.push(node);
    const combobox = ancestors
      .flatMap((root) => [...root.querySelectorAll('[role="combobox"]')])
      .find(visible)
      || [...document.querySelectorAll('[role="combobox"]')].find(visible);
    if (!combobox) return { ok: false, reason: 'combobox-not-found' };
    combobox.setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
    return { ok: true };
  })()`);
  if (!marked?.ok) {
    throw phaseError('mode', 'Could not locate Jimeng creation-mode combobox', 'Verify that the visible composer is loaded.');
  }
  await page.click(`[${TARGET_ATTR}="${marker}"]`);

  const optionMarker = nextMarker('agent-option');
  const option = await waitForMarker(page, optionMarker, `(() => {
    const visible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const candidates = [...document.querySelectorAll('[role="listbox"] [role="option"], li[role="option"]')]
      .filter(visible)
      .filter((el) => {
        const name = ((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || el.textContent || ''))
          .replace(/\\s+/g, ' ')
          .trim();
        return name === 'Agent 模式' || name.startsWith('Agent 模式 ');
      });
    if (candidates.length !== 1) return { ok: false, count: candidates.length };
    candidates[0].setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(optionMarker)});
    return { ok: true };
  })()`, 8_000);
  if (!option.ok) {
    throw phaseError('mode', 'Could not find the Agent mode option in the creation-mode listbox', 'Confirm this account has Agent mode available.');
  }
  await page.click(`[${TARGET_ATTR}="${optionMarker}"]`);

  await waitForCondition(page, async () => (await probeJimengAgentSurface(page)).agentSelected, 8_000, 'Agent mode did not become selected');
  await closeVisibleListbox(page);
}

export async function configureAutoVideoPreference(page) {
  // One-shot configuration of Auto + Video; avoid fragile re-open loops of
  // the preference dropdown.
  let surface = await probeJimengAgentSurface(page);

  // Fast path: dock already shows Agent + 自动. Do NOT open the preference
  // dropdown just to re-read radios (Hub flaky / blank-page side effects).
  if (!surface.autoPopupOpen && surface.agentSelected && (surface.autoFromDock || surface.autoEnabled)) {
    return { kind: 'legacy-dock' };
  }

  if (!surface.autoPopupOpen) {
    const marker = nextMarker('auto');
    const marked = await markPreferenceControl(page, marker);
    if (!marked?.ok) {
      throw phaseError('preference', 'Could not locate the Auto preference control', 'Verify that Agent mode is selected and the visible composer is complete.');
    }
    await page.click(`[${TARGET_ATTR}="${marker}"]`);
    await page.sleep(0.25);
    surface = await probeJimengAgentSurface(page);
  }
  if (!surface.preferencePopupCount) {
    await waitForCondition(page, async () => (await probeJimengAgentSurface(page)).preferencePopupCount > 0, 8_000, 'Auto preference popup did not expose a supported card', 'preference');
    surface = await probeJimengAgentSurface(page);
  }

  if (surface.preferencePopupCount !== 1 || !surface.preferenceKind) {
    throw phaseError('preference', 'Could not uniquely identify the Auto/video preference card');
  }
  if (surface.preferenceKind === 'current') {
    await configureSmartVideoPreference(page);
    // Keep the verified card open for the pre-input gate; the caller closes it
    // immediately afterwards, before upload or prompt input.
    return { kind: 'current', autoEnabled: true, videoSelected: true };
  }

  if (!surface.autoEnabled) {
    const switchMarker = nextMarker('auto-switch');
    const switchState = await page.evaluate(`(() => {
      ${buildPromptEditorLocatorScript()}
      ${buildPreferencePanelLocatorScript()}
      const panels = preferencePanels();
      if (panels.length !== 1 || panels[0].kind !== 'legacy') return { ok: false, popupCount: panels.length };
      const controls = panels[0].switches;
      if (controls.length !== 1) return { ok: false, switchCount: controls.length };
      const control = controls[0];
      const rect = control.getBoundingClientRect();
      control.setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(switchMarker)});
      return {
        ok: true,
        enabled: control.getAttribute('aria-checked') === 'true',
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    })()`);
    if (!switchState?.ok) {
      throw phaseError('preference', 'Auto preference switch disappeared before it could be enabled');
    }
    if (!switchState.enabled) {
      if (typeof page.nativeClick === 'function' && switchState.x && switchState.y) {
        await page.nativeClick(switchState.x, switchState.y);
      } else {
        await page.click(`[${TARGET_ATTR}="${switchMarker}"]`);
      }
      await page.sleep(0.25);
      await waitForCondition(
        page,
        async () => {
          const current = await probeJimengAgentSurface(page);
          return current.preferenceKind === 'legacy' && current.autoEnabled;
        },
        8_000,
        'Auto preference switch did not enable',
        'preference',
      );
    }
  }

  surface = await probeJimengAgentSurface(page);
  if (!surface.videoSelected) {
    const radioMarker = nextMarker('video-radio');
    const radioFound = await page.evaluate(`(() => {
      ${buildPromptEditorLocatorScript()}
      ${buildPreferencePanelLocatorScript()}
      const panels = preferencePanels();
      if (panels.length !== 1 || panels[0].kind !== 'legacy' || panels[0].videoRadios.length !== 1) return { ok: false };
      const input = panels[0].videoRadios[0];
      const clickTarget = input.closest('label') || input;
      const rect = clickTarget.getBoundingClientRect();
      clickTarget.setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(radioMarker)});
      return {
        ok: true,
        x: Math.round(rect.left + Math.max(8, rect.width / 2)),
        y: Math.round(rect.top + Math.max(6, rect.height / 2)),
      };
    })()`);
    if (!radioFound?.ok) {
      throw phaseError(
        'preference',
        'Video output preference is not available in the visible Auto popup',
        'This workspace/account may not have Jimeng Agent video capability enabled.',
      );
    }
    // Prefer nativeClick: DOM click on hidden radio / label can be a no-op.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (typeof page.nativeClick === 'function' && radioFound.x && radioFound.y) {
        await page.nativeClick(radioFound.x, radioFound.y);
      } else {
        await page.click(`[${TARGET_ATTR}="${radioMarker}"]`);
      }
      await page.sleep(0.3);
      const current = await probeJimengAgentSurface(page);
      if (current.preferenceKind === 'legacy' && current.videoSelected) break;
    }
    await waitForCondition(page, async () => {
      const current = await probeJimengAgentSurface(page);
      return current.preferenceKind === 'legacy' && current.videoSelected;
    }, 5_000, 'Video output preference did not become selected', 'preference');
  }

  surface = await probeJimengAgentSurface(page);
  if (surface.preferenceKind !== 'legacy' || !surface.autoEnabled || !surface.videoSelected) {
    throw phaseError('preference', 'Auto/video preference did not remain selected');
  }
  return { kind: 'legacy', autoEnabled: true, videoSelected: true };
}

async function configureSmartVideoPreference(page) {
  const steps = [
    ['videoTab', 'videoSelected', 'video'],
    ['model', 'smartModelSelected', 'smart model'],
    ['ratio', 'smartRatioSelected', 'smart ratio'],
    ['resolution', 'smartResolutionSelected', 'smart resolution'],
  ];
  for (const [controlName, stateName, description] of steps) {
    const marker = nextMarker(`preference-${controlName}`);
    // Every selection can replace the card's DOM nodes. Resolve a fresh,
    // unique control on each step, and read back its state after clicking.
    const control = await page.evaluate(`(() => {
      ${buildPromptEditorLocatorScript()}
      ${buildPreferencePanelLocatorScript()}
      const panels = preferencePanels();
      if (panels.length !== 1 || panels[0].kind !== 'current') return { ok: false };
      const state = preferenceState(panels[0]);
      const input = state[${JSON.stringify(controlName)}];
      if (!input) return { ok: false };
      if (state[${JSON.stringify(stateName)}] === true) return { ok: true, selected: true };
      const target = ${JSON.stringify(controlName)} === 'resolution'
        ? (input.closest('label') || (input.labels?.length === 1 ? input.labels[0] : null) || input)
        : input;
      if (!visible(target)) return { ok: false };
      target.setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
      return { ok: true, selected: false };
    })()`);
    if (!control?.ok) {
      throw phaseError('preference', `Could not uniquely locate the ${description} control in the preference card`);
    }
    if (!control.selected) {
      // Resolve the marked element at click time instead of reusing stale
      // coordinates: a re-render must not redirect a model click to VIP.
      try {
        await page.click(`[${TARGET_ATTR}="${marker}"]`);
      } catch (error) {
        throw phaseError('preference', `Could not click the ${description} control: ${describeError(error)}`);
      }
      await page.sleep(0.25);
      await waitForCondition(page, async () => {
        const current = await probeJimengAgentSurface(page);
        return current.preferenceKind === 'current' && current[stateName] === true;
      }, 5_000, `The ${description} preference did not become selected`, 'preference');
    }
  }
  const final = await probeJimengAgentSurface(page);
  if (final.preferenceKind !== 'current' || !final.autoEnabled || !final.videoSelected) {
    throw phaseError('preference', 'Smart/video preferences did not remain selected together');
  }
}

async function markPreferenceControl(page, marker) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return { ok: false, reason: 'editor-not-found' };
    const roots = [];
    let node = editor.parentElement;
    for (let i = 0; node && i < 10; i += 1, node = node.parentElement) roots.push(node);
    const scope = roots[roots.length - 1] || document.body;
    const preferenceLabel = (el) => [el.innerText || el.textContent || '', el.getAttribute('aria-label') || '']
      .map((value) => value.replace(/\\s+/g, '').trim());

    // Current UI: the expandable preference trigger immediately follows the
    // Agent combobox, including when its label is no longer 智能.
    const agentComboboxes = [...new Set(roots.flatMap((root) => [...root.querySelectorAll('[role="combobox"]')]))]
      .filter(visible)
      .filter((el) => preferenceLabel(el).some((text) => /Agent模式/i.test(text)));
    const triggers = [...new Set(agentComboboxes.map((combobox) => {
      const siblings = [...(combobox.parentElement?.children || [])];
      const next = siblings[siblings.indexOf(combobox) + 1];
      return next && next.matches('button, [role="button"]') && visible(next)
        && next.getAttribute('aria-expanded') !== null ? next : null;
    }).filter(Boolean))];
    if (triggers.length > 1) return { ok: false, reason: 'trigger-match-count', count: triggers.length };
    if (triggers.length === 1) {
      triggers[0].setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
      return { ok: true, via: 'agent-trigger' };
    }

    // Standalone 自动 / 智能 button next to the Agent 模式 combobox.
    const autoButtons = [...scope.querySelectorAll('button, [role="button"]')]
      .filter(visible)
      .filter((el) => !el.closest('[role="tooltip"]'))
      .filter((el) => preferenceLabel(el).some((t) => t.startsWith('自动') || t.startsWith('智能')));
    if (autoButtons.length >= 1) {
      // Prefer the observed expandable trigger, then the smallest dock leaf.
      autoButtons.sort((a, b) => {
        const expandedRank = Number(b.getAttribute('aria-expanded') !== null)
          - Number(a.getAttribute('aria-expanded') !== null);
        if (expandedRank) return expandedRank;
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        return (ar.width * ar.height) - (br.width * br.height);
      });
      autoButtons[0].setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
      return { ok: true, via: 'auto-button' };
    }

    // Legacy UI: combobox + sibling button + following combobox structure.
    const comboboxes = [...new Set(roots.flatMap((root) => [...root.querySelectorAll('[role="combobox"]')]))]
      .filter(visible);
    const candidates = [...new Set(comboboxes.flatMap((combobox) => {
      const parent = combobox.parentElement;
      if (!parent) return [];
      const siblings = [...parent.children];
      const index = siblings.indexOf(combobox);
      const button = siblings[index + 1];
      if (!(button instanceof HTMLButtonElement) || !visible(button)) return [];
      const hasFollowingCombobox = siblings.slice(index + 2).some((sibling) => {
        if (sibling.matches('[role="combobox"]') && visible(sibling)) return true;
        const nested = sibling.querySelector('[role="combobox"]');
        return !!nested && visible(nested);
      });
      return hasFollowingCombobox ? [button] : [];
    }))];
    if (candidates.length !== 1) {
      return { ok: false, reason: 'structural-match-count', count: candidates.length };
    }
    candidates[0].setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
    return { ok: true, via: 'legacy-structure' };
  })()`);
}

async function clearInitialDraftState(page) {
  await clearComposer(page, 'clear-initial');
  await clearReferenceAssets(page);
  const composer = await getComposerClearState(page);
  if (!composer.empty) {
    throw phaseError(
      'clear-initial',
      `Jimeng initial draft cleanup was incomplete (${composer.textLength} text character(s), ${composer.mentionCount} mention node(s))`,
      'No generation was submitted. Inspect the visible composer before retrying.',
    );
  }
  assertNoDraftReferences(await collectDockReferenceSnapshot(page));
}

function assertNoDraftReferences(dock) {
  // An empty upload slot is acceptable, but a preview, in-flight card or more
  // entry is not. Never treat a missing/failed probe as an empty composer.
  if (dock.ok && dock.editorFound && !dock.hasCollapsedMoreEntry && !(dock.countFromStyle > dock.count)
    && dock.cards.every((card) => isUploadSlotEntry(card) && !card.mediaSrc && !card.hasSpin && !card.hasMask)) return;
  throw phaseError(
    'clear-references',
    'Could not verify that the Jimeng composer has no leftover reference media; stopped before uploading.',
    'No generation was submitted. Remove any remaining reference media from the visible draft before retrying.',
  );
}

/**
 * Remove removable reference cards from the dock strip.
 *
 * Jimeng renders the remove button only after the reference group and specific
 * card are hovered. After CDP hover, the card-scoped control is checked; only
 * if it remains hidden are page-context mouse events dispatched to the unique
 * group and card before a bounded re-check. The control is matched through
 * {@link REMOVE_CONTROL_SELECTOR} so both the legacy
 * `[data-reference-remove-button="true"]` attribute and the current
 * `.remove-button-<hash>` element resolve.
 *
 * Empty upload slots (draft references whose media is gone) expose no remove
 * control and cannot be cleared; they expose no asset to the mention picker
 * and do not shift @图片N numbering.
 */
function referenceCardsAtPoint(x, y) {
  return [...document.querySelectorAll('[class*="reference-item-"]')].filter((el) => {
    const r = el.getBoundingClientRect();
    return [...el.classList].some((name) => (
      !name.startsWith('reference-item-content-') && /^reference-item-[A-Za-z0-9_-]+$/.test(name)
    ))
      && r.width > 0 && r.height > 0
      && Math.abs((r.left + r.width / 2) - x) < 12
      && Math.abs((r.top + r.height / 2) - y) < 12;
  });
}

async function markReferenceRemoveControl(page, marker, cardX, cardY) {
  return page.evaluate(`(() => {
    const cards = (${referenceCardsAtPoint.toString()})(${cardX}, ${cardY});
    if (cards.length !== 1) return { ok: false, cardCount: cards.length };
    // The button may still be opacity-0 / zero-sized until the hover CSS
    // transition finishes; only exclude controls not rendered at all.
    const candidates = [...cards[0].querySelectorAll(${JSON.stringify(REMOVE_CONTROL_SELECTOR)})]
      .filter((el) => {
        if (!(el instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
      });
    if (candidates.length !== 1) return { ok: false, count: candidates.length };
    candidates[0].setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
    return { ok: true, count: candidates.length };
  })()`);
}

export async function dispatchReferenceHoverEvents(page, cardX, cardY) {
  return page.evaluate(`(() => {
    const x = ${cardX};
    const y = ${cardY};
    const cards = (${referenceCardsAtPoint.toString()})(x, y);
    if (cards.length !== 1) return { ok: false, cardCount: cards.length };
    const card = cards[0];
    const groups = [...document.querySelectorAll('[class*="reference-group-"]')].filter((el) =>
      [...el.classList].some((name) => /^reference-group-[A-Za-z0-9_-]+$/.test(name))
      && el.contains(card));
    if (groups.length !== 1) return { ok: false, cardCount: cards.length, groupCount: groups.length };
    const init = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
    for (const target of [groups[0], card]) {
      target.dispatchEvent(new MouseEvent('mouseenter', init));
      target.dispatchEvent(new MouseEvent('mouseover', init));
      target.dispatchEvent(new MouseEvent('mousemove', init));
    }
    return { ok: true };
  })()`);
}

export async function clearReferenceAssets(page) {
  const maxReferences = 24;
  for (let removed = 0; removed < maxReferences; removed += 1) {
    const before = await collectDockReferenceSnapshot(page);
    if (before.count === 0) return;

    const removable = before.cards.find((entry) => (
      entry.identity
      && entry.width > 0
      && entry.height > 0
      && !isUploadSlotEntry(entry)
    ));
    if (!removable) return; // The caller verifies that only empty slots remain.

    const marker = nextMarker(`reference-remove-${removed}`);
    let marked = { ok: false };
    const hoverDeadline = Date.now() + 2_000;
    for (let attempt = 0; attempt < 8 && Date.now() < hoverDeadline && !marked?.ok; attempt += 1) {
      // Re-read the card's current position each pass: the reference strip can
      // re-render or shift while hover state is being applied.
      const current = attempt === 0 ? before : await collectDockReferenceSnapshot(page);
      const target = (current.cards || []).find((entry) => entry.identity === removable.identity);
      let cardX;
      let cardY;
      if (target && target.width > 0 && target.height > 0) {
        cardX = Math.round(target.left + target.width / 2);
        cardY = Math.round(target.top + target.height / 2);
        await page.cdp('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: cardX,
          y: cardY,
        }).catch(() => null);
        // Check the control after real hover first. Synthetic events are the
        // recovery path only when CDP hover left it hidden.
        marked = await markReferenceRemoveControl(page, marker, cardX, cardY);
        if (!marked?.ok) {
          await dispatchReferenceHoverEvents(page, cardX, cardY).catch(() => null);
          await page.sleep(0.2);
          // Re-render can move the card while hover state is applied; re-find
          // the same identity and check the control at its latest center.
          const afterHover = await collectDockReferenceSnapshot(page);
          const refreshed = (afterHover.cards || []).find((entry) => entry.identity === removable.identity);
          if (refreshed && refreshed.width > 0 && refreshed.height > 0) {
            cardX = Math.round(refreshed.left + refreshed.width / 2);
            cardY = Math.round(refreshed.top + refreshed.height / 2);
            marked = await markReferenceRemoveControl(page, marker, cardX, cardY);
          }
        }
      }
      if (!marked?.ok) await page.sleep(0.2);
    }
    if (!marked?.ok) {
      const diagnostics = (before.cards || []).map((card) => ({
        id: card.identity,
        cls: (card.classes || []).join(' ').slice(0, 80),
        w: card.width,
        h: card.height,
        img: !!card.mediaSrc,
        spin: card.hasSpin,
        mask: card.hasMask,
        remove: card.hasRemoveBtn,
        slot: card.hasUploadSlot,
      }));
      throw phaseError(
        'clear-references',
        `Jimeng reference card remove control stayed hidden after hover (${before.count} card(s)): ${JSON.stringify(diagnostics)}`,
        'No generation was submitted. Inspect the visible reference strip and clear stale cards manually.',
      );
    }

    // Click via synthetic events (mousedown/mouseup/click). The remove
    // button sits under a hover-trigger overlay, so a coordinate click would
    // hit the overlay; React's delegated listeners respond to bubbled events.
    await page.evaluate(`(() => {
      const button = document.querySelector('[${TARGET_ATTR}="${marker}"]');
      if (!button) return;
      const init = { bubbles: true, cancelable: true, view: window };
      button.dispatchEvent(new MouseEvent('mousedown', init));
      button.dispatchEvent(new MouseEvent('mouseup', init));
      button.dispatchEvent(new MouseEvent('click', init));
    })()`);
    const deadline = Date.now() + 3_000;
    let after = before;
    while (Date.now() < deadline) {
      after = await collectDockReferenceSnapshot(page);
      const removedIdentity = removable.identity;
      const identityStillVisible = (after.cards || []).some(
        (card) => card.identity === removedIdentity,
      );
      // In a collapsed reference strip, removing one hidden/visible resource
      // can replace it with another visible resource, so the DOM card count
      // stays constant even though the targeted identity is gone.
      if (after.count < before.count || !identityStillVisible) break;
      await page.sleep(0.25);
    }
    const identityStillVisible = (after.cards || []).some(
      (card) => card.identity === removable.identity,
    );
    if (after.count >= before.count && identityStillVisible) {
      throw phaseError(
        'clear-references',
        `Jimeng reference identity remained after clicking a remove control (${removable.identity}; ${before.count} card(s))`,
        'No generation was submitted. Inspect the visible reference strip and retry.',
      );
    }
    // Keep the pointer away from the strip/history between deletions so no
    // prompt-tooltip overlay can cover the next card's hover target.
    await parkMouseAtComposer(page);
  }

  throw phaseError(
    'clear-references',
    `Jimeng still exposes reference cards after ${maxReferences} removal attempts`,
    'No generation was submitted. The reference strip exceeded the safe cleanup bound.',
  );
}

/**
 * Park the mouse over the prompt editor (safe zone). CDP mouse moves leave the
 * pointer parked at the last hovered element; if that is a reference/history
 * card, Jimeng raises its prompt-tooltip overlay which covers the composer and
 * breaks later hover/click work. Moving to the editor keeps the overlay away
 * without changing focus (move only, never click).
 */
async function parkMouseAtComposer(page) {
  const rect = await page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return null;
    const r = editor.getBoundingClientRect();
    return { x: Math.round(r.left + Math.min(r.width / 2, 200)), y: Math.round(r.top + Math.min(r.height / 2, 24)) };
  })()`).catch(() => null);
  if (!rect) return;
  await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y }).catch(() => null);
}

/**
 * Reference kinds whose upload depends on local media decoding.
 *
 * Jimeng reads duration/poster metadata from a `blob:` URL in a hidden media
 * element before it uploads a video/audio reference. Chrome suspends media
 * loading while the document is hidden, so the site's pipeline stops after the
 * local preview URL and never creates a card. Images only need a bitmap decode
 * and are unaffected.
 */
const MEDIA_DECODE_REFERENCE_KINDS = new Set(['video', 'audio']);

/**
 * Refuse media reference uploads the hidden tab cannot complete.
 *
 * A hidden document can never produce the card for a video/audio reference:
 * the site waits for local media metadata that Chrome will not load in the
 * background, so the upload would burn its whole wait budget and then report a
 * misleading "no card" timeout. Failing here keeps the message actionable.
 *
 * Silent unless the document explicitly reports `hidden`, so an unsupported or
 * failed probe (and every image-only request) falls back to the normal wait.
 */
async function assertMediaReferenceVisibility(page, assets, startAssetIndex) {
  const pending = assets
    .slice(startAssetIndex)
    .filter((asset) => MEDIA_DECODE_REFERENCE_KINDS.has(asset?.kind));
  if (pending.length === 0) return;
  const visibilityState = await page.evaluate('document.visibilityState').catch(() => null);
  if (visibilityState !== 'hidden') return;
  const labels = pending.map((asset) => asset.label || asset.filename || asset.kind).join(', ');
  const err = phaseError(
    'upload',
    `Jimeng cannot upload ${labels} while the browser tab is hidden: the site decodes local media metadata before uploading, and Chrome stops media loading in hidden tabs, so no reference card can appear.`,
    'Retry with a foreground browser window (opencli jimeng-agent video ... --window foreground) or keep the automation window visible and unminimized.',
  );
  err.nonRetryable = true;
  throw err;
}

async function uploadReferenceAssets(page, assets, uploads, startAssetIndex) {
  await assertMediaReferenceVisibility(page, assets, startAssetIndex);
  for (let index = startAssetIndex; index < assets.length; index += 1) {
    const asset = assets[index];
    const before = await collectDockReferenceSnapshot(page);
    if (index === 0) assertNoDraftReferences(before);
    const mediaCardCount = countVisibleMediaReferences(before.cards);
    const hiddenImages = getHiddenImageSources(before, mediaCardCount, assets.slice(0, index), uploads);
    const prefixConfirmed = hiddenImages
      ? await confirmImagesInMentionPicker(page, hiddenImages)
      : mediaCardCount === index || (before.hasCollapsedMoreEntry && mediaCardCount < index);
    if (!prefixConfirmed) {
      const cardDump = (before.cards || []).map((card) => ({
        id: card.identity,
        slot: card.hasUploadSlot,
        img: !!card.mediaSrc,
        spin: card.hasSpin,
        mask: card.hasMask,
        remove: card.hasRemoveBtn,
        cls: (card.classes || []).join(' ').slice(0, 50),
      }));
      throw phaseError(
        'upload',
        `Expected ${index} confirmed Jimeng media card(s) before ${asset.label} (${index} upload(s)), found ${mediaCardCount}`
        + ` (slots=${before.count - mediaCardCount}, pickerConfirmed=${hiddenImages ? false : 'not checked'}`
        + `${hiddenImages ? `, picker=${describeMentionPickerCheck()}` : ''}, details=${JSON.stringify(cardDump)})`,
        'No generation was submitted. The upload sequence stopped before writing the prompt.',
        index,
      );
    }

    // The upload entry is resolved lazily: current Jimeng has no file input in
    // the DOM until its composer "+" tile is clicked, and the bridge keeps that
    // click free of a blocking native chooser.
    const slot = await acquireUploadSlot(page, nextMarker(`upload-${index}`));
    if (!slot.ok) {
      throw phaseError(
        'upload',
        `Could not locate an active Jimeng reference file input before ${asset.label}`
        + ` (reason=${slot.reason || 'unknown'}, attempts=${slot.attempts ?? 0})`,
        'Reload the visible Jimeng workspace manually and retry.',
        index,
      );
    }
    const alertBaselineMarker = nextMarker(`upload-alerts-${index}`);
    const baselineAlerts = await markVisibleUploadAlertBaseline(page, alertBaselineMarker);

    let previewSrc;
    try {
      try {
        // Assign exactly one file per change event. Jimeng can silently discard a
        // heterogeneous multi-file assignment, so every card is acknowledged
        // before the next resource is offered.
        await page.setFileInput([asset.browserPath], slot.selector);
      } catch (err) {
        throw phaseError(
          'upload',
          `setFileInput failed for ${asset.label} (${asset.filename}): ${describeError(err)}`,
          'Verify the file is readable by the browser host and no native file chooser is open.',
          index,
        );
      }

      previewSrc = await waitForUploadCompletion(
        page,
        asset,
        index,
        before.cards,
        before.count,
        alertBaselineMarker,
        baselineAlerts,
      );
    } finally {
      await clearUploadAlertBaseline(page, alertBaselineMarker);
    }
    // The upload-wait loop never moves the mouse; it stays parked where the
    // last clear hover ended. Move it to the composer so no history-card
    // tooltip overlay can rise during the next upload's wait.
    await parkMouseAtComposer(page);
    uploads[index] = { ...asset, previewSrc };
    uploads.length = index + 1;
  }
}

/**
 * Mark an already-present Jimeng reference file input.
 *
 * Legacy builds keep a hidden `<input type="file">` in the dock; current builds
 * append an equivalent input only while an upload is being negotiated, so the
 * same marker contract is reused for both.
 */
async function markUploadFileInput(page, marker) {
  return page.evaluate(`(() => {
    const inputs = [...document.querySelectorAll(${JSON.stringify(FILE_INPUT_SELECTOR)})];
    const preferred = inputs.filter((input) => /reference-upload/i.test(input.id || ''));
    // When the strip renders an upload slot it carries the real per-card file
    // input; prefer the newest slot, otherwise fall back to the dock input.
    const candidates = preferred.length > 0
      ? preferred
      : inputs.filter((input) => input.multiple || input.accept.includes('image') || input.accept.includes('video') || input.accept.includes('audio'));
    if (candidates.length === 0) {
      return { ok: false, count: 0, ids: [] };
    }
    const input = candidates[candidates.length - 1];
    input.setAttribute(${JSON.stringify(UPLOAD_SLOT_ATTR)}, ${JSON.stringify(marker)});
    return {
      ok: true,
      selector: '[${UPLOAD_SLOT_ATTR}="${marker}"]',
    };
  })()`);
}

/**
 * Prepare the browser page for a current-Jimeng on-demand upload.
 *
 * Current Jimeng asks the site to open a file chooser when the composer "+"
 * tile is clicked: it calls `window.showOpenFilePicker` (File System Access
 * API), which CDP cannot feed, and falls back to a real `<input type="file">`
 * when that API is unavailable. Removing the API therefore routes the site
 * through its own fallback, which produces the input `DOM.setFileInputFiles`
 * can fill.
 *
 * The fallback then tries to open the native chooser (`showPicker` / `click`).
 * A native dialog cannot be fed from CDP and would stay open across the next
 * upload, so file-input picker calls are made silent; assigning files through
 * CDP still fires the `change` event the site waits for.
 *
 * Idempotent: repeated calls reuse the same page-side patch. Fails closed when
 * the chooser cannot be suppressed, so a click never opens a blocking dialog.
 */
async function installUploadBridge(page) {
  // Prefer CDP's native chooser interception: the site's input.click() still
  // runs, so its own file-selection lifecycle stays intact, while Chrome does
  // not open a blocking operating-system dialog. The shipped Browser Bridge
  // (verified v1.0.32) rejects this probe with "CDP method not permitted:
  // Page.setInterceptFileChooserDialog", so the in-page suppression below is
  // what actually runs today; the probe stays for bridges that permit it.
  const chooserIntercepted = typeof page?.cdp === 'function'
    ? await page.cdp('Page.setInterceptFileChooserDialog', { enabled: true })
      .then(() => true)
      .catch(() => false)
    : false;
  const result = await page.evaluate(`(() => {
    const key = ${JSON.stringify(UPLOAD_BRIDGE_KEY)};
    const chooserIntercepted = ${JSON.stringify(chooserIntercepted)};
    const bridge = window[key] || (window[key] = {
      fsaDisabled: false,
      chooserIntercepted: false,
      pickerSuppressed: false,
    });
    if (typeof window.showOpenFilePicker === 'function') {
      try {
        delete window.showOpenFilePicker;
        bridge.fsaDisabled = true;
      } catch (_) {
        // Fall through to the capability check below.
      }
    }
    if (typeof window.showOpenFilePicker === 'function') {
      return { ok: false, reason: 'file-system-access-not-suppressed', fsaDisabled: false };
    }
    bridge.chooserIntercepted = chooserIntercepted;
    if (chooserIntercepted) {
      return {
        ok: true,
        fsaDisabled: bridge.fsaDisabled,
        chooserIntercepted: true,
        pickerSuppressed: false,
      };
    }
    const proto = HTMLInputElement.prototype;
    if (!proto.__opencliJimengFilePickerSuppressed) {
      const originalShowPicker = typeof proto.showPicker === 'function' ? proto.showPicker : null;
      const originalClick = proto.click;
      Object.defineProperty(proto, '__opencliJimengFilePickerSuppressed', { value: true, configurable: true });
      proto.showPicker = function (...args) {
        if (this instanceof HTMLInputElement && String(this.type).toLowerCase() === 'file') return undefined;
        return originalShowPicker ? originalShowPicker.apply(this, args) : undefined;
      };
      proto.click = function (...args) {
        if (this instanceof HTMLInputElement && String(this.type).toLowerCase() === 'file') return undefined;
        return originalClick.apply(this, args);
      };
      bridge.pickerSuppressed = true;
    }
    return {
      ok: true,
      fsaDisabled: bridge.fsaDisabled,
      chooserIntercepted: false,
      pickerSuppressed: bridge.pickerSuppressed,
    };
  })()`).catch((err) => ({ ok: false, reason: describeError(err) }));
  if (!result?.ok) {
    throw phaseError(
      'upload',
      `Jimeng upload bridge could not suppress the site file chooser (${result?.reason || 'unknown'})`,
      'No generation was submitted. The visible Jimeng composer changed; verify the reference upload entry before retrying.',
    );
  }
  return result;
}

/** Mark the newest visible composer "+" upload tile. */
async function markUploadTile(page, marker) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const tiles = [...document.querySelectorAll(${JSON.stringify(UPLOAD_TILE_SELECTOR)})].filter(visible);
    if (tiles.length === 0) return { ok: false, count: 0 };
    const tile = tiles[tiles.length - 1];
    tile.setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
    return { ok: true, count: tiles.length, selector: '[${TARGET_ATTR}="${marker}"]' };
  })()`);
}

/**
 * Replay a full pointer/mouse sequence on a marked upload tile.
 *
 * CDP clicks land on the tile but the site drops them while its lazy composer
 * chunks are still settling; React's delegated listeners do accept the bubbled
 * sequence below, so it acts as the retry path inside the acquisition loop.
 */
async function dispatchUploadTileSequence(page, selector) {
  return page.evaluate(`(() => {
    const tile = document.querySelector(${JSON.stringify(selector)});
    if (!tile) return { ok: false, reason: 'tile-missing' };
    const rect = tile.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const init = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: x,
      clientY: y,
      button: 0,
      pointerId: 1,
      isPrimary: true,
      pointerType: 'mouse',
    };
    const fire = (type, Ctor, extra) => {
      try { tile.dispatchEvent(new Ctor(type, { ...init, ...(extra || {}) })); } catch (_) {}
    };
    fire('pointerover', PointerEvent);
    fire('pointerenter', PointerEvent);
    fire('mousedown', MouseEvent, { buttons: 1 });
    fire('pointerdown', PointerEvent, { buttons: 1 });
    fire('pointerup', PointerEvent, { buttons: 0 });
    fire('mouseup', MouseEvent, { buttons: 0 });
    fire('click', MouseEvent, { buttons: 0 });
    return { ok: true, x, y };
  })()`);
}

/**
 * Poll until a reference file input exists and is marked.
 */
async function waitForUploadFileInput(page, marker, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const marked = await markUploadFileInput(page, marker);
    if (marked?.ok) return marked;
    if (Date.now() >= deadline) return marked || { ok: false, count: 0 };
    await page.sleep(0.2);
  }
}

/**
 * Resolve a usable file input for the next reference upload.
 *
 * Legacy builds keep the input permanently available. Current builds create it
 * only after the composer "+" tile is clicked, so acquisition clicks the tile
 * (with a synthetic-event retry) until the input appears. The upload bridge is
 * installed first, which keeps that click free of a blocking native dialog.
 */
async function acquireUploadSlot(page, marker) {
  const existing = await markUploadFileInput(page, marker);
  if (existing?.ok) {
    return { ...existing, via: 'existing-input', attempts: 0 };
  }

  await installUploadBridge(page);
  const deadline = Date.now() + UPLOAD_INPUT_WAIT_MS;
  let attempts = 0;
  let lastReason = 'upload-tile-not-found';
  while (Date.now() < deadline) {
    attempts += 1;
    const tile = await markUploadTile(page, `${marker}-tile-${attempts}`);
    if (!tile?.ok) {
      lastReason = 'upload-tile-not-found';
      await page.sleep(0.4);
      continue;
    }
    await page.click(tile.selector).catch(() => null);
    const afterClick = await waitForUploadFileInput(page, marker, 1_500);
    if (afterClick?.ok) {
      return { ...afterClick, via: 'tile-click', attempts };
    }
    await dispatchUploadTileSequence(page, tile.selector);
    const afterSequence = await waitForUploadFileInput(page, marker, 1_500);
    if (afterSequence?.ok) {
      return { ...afterSequence, via: 'tile-synthetic', attempts };
    }
    lastReason = 'upload-input-missing';
  }
  return { ok: false, count: 0, attempts, reason: lastReason };
}

async function markVisibleUploadAlertBaseline(page, marker) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const registryKey = ${JSON.stringify(UPLOAD_ALERT_REGISTRY_KEY)};
    const registries = window[registryKey] || (window[registryKey] = Object.create(null));
    const registry = Object.create(null);
    registries[${JSON.stringify(marker)}] = registry;
    const alerts = [...document.querySelectorAll(
      '[role="alert"], [class*="toast-"], [class^="toast"], [class*="Toast"]',
    )].filter(visible);
    return alerts.map((el, index) => {
      const id = ${JSON.stringify(marker)} + '-' + index;
      const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      el.setAttribute(${JSON.stringify(UPLOAD_ALERT_BASELINE_ATTR)}, ${JSON.stringify(marker)});
      el.setAttribute(${JSON.stringify(UPLOAD_ALERT_ID_ATTR)}, id);
      registry[id] = el;
      return { id, text };
    }).filter((alert) => alert.text);
  })()`);
}

async function clearUploadAlertBaseline(page, marker) {
  await page.evaluate(`(() => {
    const registryKey = ${JSON.stringify(UPLOAD_ALERT_REGISTRY_KEY)};
    const registries = window[registryKey];
    if (registries) delete registries[${JSON.stringify(marker)}];
    for (const el of document.querySelectorAll(
      '[${UPLOAD_ALERT_BASELINE_ATTR}="${marker}"]',
    )) {
      el.removeAttribute(${JSON.stringify(UPLOAD_ALERT_BASELINE_ATTR)});
      el.removeAttribute(${JSON.stringify(UPLOAD_ALERT_ID_ATTR)});
    }
  })()`).catch(() => null);
}

async function waitForUploadCompletion(
  page,
  asset,
  failedAssetIndex,
  baselineCards,
  baselineCount,
  alertBaselineMarker,
  baselineAlerts = [],
) {
  // Images usually index quickly, but content-moderation can keep the card in
  // the processing state for a while; video/audio often need longer anyway.
  const timeoutMs = asset.kind === 'image' ? 45_000 : 60_000;
  const deadline = Date.now() + timeoutMs;
  // A long reference strip collapses to a fixed set of visible cards, and the
  // collapsed tail card is reused for the newly uploaded asset: its identity
  // (data-index for audio, which has no blob source) stays the same while its
  // visible text switches to the new label. `collapsed` is therefore read from
  // the pre-upload baseline as well, because a tail update can briefly report
  // no collapsed entry after the swap.
  const collapsedBaseline = hasCollapsedReferenceMore(baselineCards);
  let activeBaselineAlertIds = baselineAlerts.map((alert) => alert.id);
  let stablePolls = 0;
  let lastKeys = null;
  while (Date.now() < deadline) {
    const snap = await collectDockReferenceSnapshot(page, alertBaselineMarker);
    // A candidate is a card whose identity is not part of the pre-upload
    // baseline (draft cards restored by Jimeng count as baseline, so leftovers
    // never inflate the upload result), a baseline upload slot that was filled
    // in place (audio cards have no blob source to change identity), or a
    // collapsed tail card whose text changed to the expected asset label.
    const poll = evaluateUploadPoll(snap.cards, {
      baselineCards,
      collapsed: snap.hasCollapsedMoreEntry === true || collapsedBaseline,
      expectedLabel: asset.label,
      previousKeys: lastKeys,
    });
    lastKeys = poll.keys;
    const failureObservation = observeCurrentUploadFailure({
      cards: poll.candidates,
      alerts: snap.alerts,
      baselineAlerts,
      activeBaselineAlertIds,
    });
    activeBaselineAlertIds = failureObservation.activeBaselineAlertIds;
    const { failureText } = failureObservation;
    if (failureText) {
      const moderationHint = /审核|未通过|不通过|违规|敏感|拒绝|content.*review|violat/i.test(
        failureText,
      );
      const failure = phaseError(
        'upload',
        `Jimeng rejected ${asset.label} (${asset.filename}): ${failureText}`,
        moderationHint
          ? 'No generation was submitted. The visible UI rejected this asset — likely by content moderation. Check the file content and retry with a different asset.'
          : 'No generation was submitted. The visible UI rejected this file; check account/workspace entitlement and retry later.',
        failedAssetIndex,
      );
      if (moderationHint) failure.retryable = false;
      throw failure;
    }
    // `confirmed` requires exactly ONE ready candidate: Jimeng can transiently
    // create a duplicate processing card on slow hosts; confirming two cards
    // would shift @图片N numbering and the next pre-upload gate would fail
    // ('found 4' ghost-card pattern). After two stable polls, wait through
    // the settling window and sample again while rejection alerts still belong
    // to this asset. A preview can revert to an empty slot during that window.
    stablePolls = poll.confirmed ? stablePolls + 1 : 0;
    if (stablePolls >= 3) return poll.candidates[0].mediaSrc;
    await page.sleep(stablePolls === 2 ? (asset.kind === 'image' ? 0.8 : 1.2) : 0.5);
  }

  const final = await collectDockReferenceSnapshot(page).catch(() => null);
  const cardDump = (final?.cards || []).map((card) => ({
    id: card.identity,
    slot: card.hasUploadSlot,
    img: !!card.mediaSrc,
    spin: card.hasSpin,
    mask: card.hasMask,
    remove: card.hasRemoveBtn,
    // The collapsed-tail fallback keys on the visible card text, so the text is
    // part of the failure evidence.
    text: String(card.text || '').slice(0, 40),
    cls: (card.classes || []).join(' ').slice(0, 50),
  }));
  throw phaseError(
    'upload',
    `Jimeng did not create a reference card for ${asset.label} (${asset.filename}) within ${Math.round(timeoutMs / 1000)} seconds`
    + ` (baseline=${baselineCount}, cards=${final?.count ?? '?'}, processing=${final?.processing ?? '?'}, busy=${final?.busy ?? '?'}`
    + `, details=${JSON.stringify(cardDump)})`,
    'No generation was submitted. The upload was not acknowledged; verify the visible reference strip and file type.',
    failedAssetIndex,
  );
}

async function fillPromptWithRichMentions(page, agentPrompt, assets, mentionDebug) {
  // Jimeng can re-inject the server-side draft text into the composer after
  // the post-upload clear; typing the canonical prompt on top of that draft
  // shifts the caret and breaks the mention picker. Re-clear until empty.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const state = await getComposerClearState(page);
    if (state.empty) break;
    await clearComposer(page, 'clear-after-upload');
    await page.sleep(0.3);
  }
  const finalState = await getComposerClearState(page);
  if (!finalState.empty) {
    throw phaseError(
      'prompt',
      `Jimeng re-injected draft text into the composer after upload (${finalState.textLength} character(s), ${finalState.mentionCount} mention(s))`,
      'No generation was submitted. Clear the visible composer and retry.',
    );
  }

  // A covered window can stop producing frames; start typing from a fresh one.
  await forceFrame(page);
  const normalizedPrompt = agentPrompt.replace(/\\n/g, '\n');
  const segments = buildMentionSegments(normalizedPrompt, assets);
  let expectedMentionCount = 0;
  let emittedAnyContent = false;
  let lastSegmentType = null;
  let lastTextMayLeaveMentionMenuOpen = false;

  for (const segment of segments) {
    if (segment.type === 'newline') {
      if (lastTextMayLeaveMentionMenuOpen) {
        await page.nativeKeyPress('Escape');
        await page.sleep(0.12);
      }
      await insertSoftBreak(page);
      emittedAnyContent = true;
      lastSegmentType = 'newline';
      lastTextMayLeaveMentionMenuOpen = false;
      continue;
    }

    if (segment.type === 'text') {
      if (segment.value) {
        await ensurePromptEditorCaret(page);
        await insertNativeText(page, segment.value);
        emittedAnyContent = true;
        lastSegmentType = 'text';
        lastTextMayLeaveMentionMenuOpen = /(?:^|\s)@[^\s@]*$/.test(segment.value);
      }
      continue;
    }

    if (!emittedAnyContent) {
      await ensurePromptEditorCaret(page);
      await insertNativeText(page, LEADING_MENTION_GUARD);
      emittedAnyContent = true;
    }
    if (lastSegmentType === 'mention') {
      await ensurePromptEditorCaret(page);
      await insertNativeText(page, ' ');
    }
    expectedMentionCount += 1;
    await insertRichMention(page, segment.asset, expectedMentionCount, mentionDebug);
    lastSegmentType = 'mention';
    lastTextMayLeaveMentionMenuOpen = false;
  }

  if (lastTextMayLeaveMentionMenuOpen) {
    await page.nativeKeyPress('Escape');
    await page.sleep(0.12);
  }

  // Let TipTap merge the final mention commit back into one paragraph before
  // the checkpoint reads the line structure. Right after the last Enter the
  // DOM can briefly show a split/extra block (flaky lineStructure failures);
  // require two identical consecutive polls before proceeding.
  const settleDeadline = Date.now() + 3_000;
  let lastLines = null;
  let settleStable = 0;
  while (Date.now() < settleDeadline) {
    const settleSnapshot = await collectContentCheckpointSnapshot(page);
    const lines = settleSnapshot.editorLines;
    const mentionsOk = settleSnapshot.mentionCount >= expectedMentionCount;
    const sameLines = lastLines !== null && lines.join('|') === lastLines.join('|');
    if (mentionsOk && sameLines) {
      settleStable += 1;
      if (settleStable >= 2) break;
    } else {
      settleStable = 0;
    }
    lastLines = lines;
    await page.sleep(0.25);
  }
  if (settleStable < 2) {
    await page.sleep(0.3);
  }

  // Line structure is re-checked by the mandatory preparation checkpoint.
}

async function clearComposer(page, phase = 'clear-initial') {
  let last = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await focusPromptEditorEnd(page);
    // OpenCLI's CDP helper expects a lowercase printable key for Ctrl+A.
    await page.nativeKeyPress('a', ['Ctrl']);
    await page.nativeKeyPress('Backspace');
    await page.sleep(0.5);

    last = await getComposerClearState(page);
    if (last.empty) return;
  }

  throw phaseError(
    phase,
    `Jimeng prompt editor retained content after keyboard clear (${last?.textLength ?? 0} text character(s), ${last?.mentionCount ?? 0} mention node(s))`,
    phase === 'clear-initial'
      ? 'No generation was submitted. The workspace will be refreshed once before this preparation stops.'
      : 'No generation was submitted. Inspect the uploaded reference chip and retry after clearing the visible composer.',
  );
}

export async function getComposerClearState(page) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return { empty: false, textLength: 0, mentionCount: 0 };

    const clone = editor.cloneNode(true);
    // Current Jimeng uses a document-placeholder widget. Strip the widget,
    // not its data-document-placeholder paragraph, which may hold real input.
    clone.querySelectorAll(
      '[data-rich-placeholder], .rich-placeholder-widget, .document-placeholder-widget, .ProseMirror-separator, .ProseMirror-trailingBreak',
    ).forEach((node) => node.remove());
    const text = (clone.innerText || clone.textContent || '')
      .replace(/[\\u00a0\\u200b\\s]+/g, '');
    const mentionCount = [...clone.querySelectorAll(${JSON.stringify(MENTION_NODE_SELECTOR)})].length;
    return {
      empty: text.length === 0 && mentionCount === 0,
      textLength: text.length,
      mentionCount,
    };
  })()`);
}

function createMentionDebugSession(options) {
  if (!options.enabled) {
    return {
      enabled: false,
      sleepMs: 0,
      directory: null,
      sequence: 0,
      stopPhase: null,
    };
  }

  fs.mkdirSync(options.artifactRoot, { recursive: true });
  const directory = fs.mkdtempSync(path.join(options.artifactRoot, 'jimeng-agent-mention-'));
  console.error(`[jimeng-agent][mention-debug] artifacts=${directory}`);
  return {
    enabled: true,
    sleepMs: options.sleepMs,
    directory,
    sequence: 0,
    stopPhase: options.stopPhase,
  };
}

/**
 * Rewind keystrokes typed in the current mention attempt.
 * phase 'at'    → Backspace x1  (only '@')
 * phase 'label' → Backspace x(label.length + 1)  (label + '@')
 *
 * Escape first to close the picker, then restore caret, then backspace.
 * Does not rely on full-text baseline matching.
 */
/** Small pause between discrete key/input ops so Jimeng can settle. */
const MENTION_KEY_GAP_S = 0.2;

async function pressKeyWithGap(page, key, gapSeconds = MENTION_KEY_GAP_S) {
  await page.nativeKeyPress(key);
  await page.sleep(gapSeconds);
}

async function rewindMentionKeystrokes(page, label, phase) {
  await pressKeyWithGap(page, 'Escape', 0.12);
  try {
    await ensurePromptEditorCaret(page);
  } catch {
    await placeCaretAtPromptEditorEnd(page).catch(() => null);
  }
  await page.sleep(MENTION_KEY_GAP_S);
  let n = 0;
  if (phase === 'at') n = 1;
  else if (phase === 'label') n = 1 + Array.from(String(label || '')).length;
  // Each Backspace is spaced out — rapid-fire deletes race Jimeng's editor.
  for (let i = 0; i < n; i += 1) {
    await pressKeyWithGap(page, 'Backspace');
  }
  // Safety: never leave a bare trailing '@'.
  for (let i = 0; i < 3; i += 1) {
    const endsWithAt = await page.evaluate(`(() => {
      ${buildPromptEditorLocatorScript()}
      const editor = findPromptEditor();
      if (!editor) return false;
      const text = (editor.innerText || editor.textContent || '').replace(/[\\u00a0\\u200b\\s]+$/g, '');
      return /@$/.test(text);
    })()`);
    if (!endsWithAt) break;
    await pressKeyWithGap(page, 'Backspace');
  }
  await page.sleep(MENTION_KEY_GAP_S);
}

/**
 * Pure DOM read of the mention picker.
 *
 * IMPORTANT: This does NOT click, focus, or dispatch input. It only queries
 * option nodes via page.evaluate, so the composer caret and the open picker
 * stay intact (no focus loss from the check itself).
 *
 * A "visible picker" means at least one real 图片N / 视频N / 音频N option is
 * on screen — not arbitrary list widgets.
 */
async function isMentionPickerVisible(page) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const options = [...document.querySelectorAll(${JSON.stringify(MENTION_OPTION_SELECTOR)})]
      .filter(visible)
      .filter((el) => {
        const text = ((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || el.textContent || ''))
          .replace(/\\s+/g, '');
        return /(?:图片|视频|音频)\\d+/.test(text);
      });
    return options.length > 0;
  })()`);
}

/**
 * Poll until the mention picker shows real candidate options.
 *
 * The `.suggestion` decoration appears immediately after '@' (often empty or
 * showing the raw query), so it must NOT count as success — only real
 * 图片N/视频N/音频N options mean the candidate list has loaded.
 */
async function waitForMentionCandidates(page, timeoutMs) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  let lastFramePush = 0;
  const framePath = path.join(os.tmpdir(), `jimeng-agent-poll-frame-${process.pid}.png`);
  while (Date.now() < deadline) {
    if (await isMentionPickerVisible(page)) return true;
    // A hidden/background tab pauses frame-driven React work; capturing a
    // frame lets the mention candidate list finish rendering. 1 Hz while the
    // picker is still missing.
    const now = Date.now();
    if (now - lastFramePush > 1_000) {
      lastFramePush = now;
      await page.screenshot({ path: framePath }).catch(() => null);
    }
    await page.sleep(0.15);
  }
  return isMentionPickerVisible(page);
}

/**
 * Delete every trailing bare '@' at the end of the composer (not chip content).
 * No-op when the composer does not end with '@' — avoids Escape/click thrash.
 * When cleanup is needed, ensure a real caret first (JS place alone can miss).
 */
async function stripTrailingBareAtsAtEnd(page) {
  const endsWithAt = async () => page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return false;
    const text = (editor.innerText || editor.textContent || '')
      .replace(/[\\u00a0\\u200b]+/g, '')
      .replace(/\\s+$/g, '');
    return /@$/.test(text);
  })()`);

  if (!(await endsWithAt())) return;

  // Only when there is a real bare '@' to remove: place caret firmly, then delete.
  try {
    await ensurePromptEditorCaret(page);
  } catch {
    await placeCaretAtPromptEditorEnd(page).catch(() => null);
  }
  for (let i = 0; i < 6; i += 1) {
    if (!(await endsWithAt())) break;
    await pressKeyWithGap(page, 'Backspace');
  }
}

/**
 * Insert one rich @mention chip.
 *
 * Flow:
 *   1. ensure no trailing bare '@', type ONE '@', poll for picker (slow Hub/NAS)
 *      - if still invisible: strip ALL trailing bare '@', re-type ONE '@' (max 3)
 *   2. type label → poll picker still visible
 *      - invisible: rewind (label.length + 1) and full-retry
 *   3. click unique candidate → verify chip; strip orphan bare '@' after commit
 *
 * Critical: never type a second '@' while a bare '@' is still in the composer
 * (that produced the Hub-visible "@@图片1" flash on slow machines).
 */
async function insertRichMention(page, asset, expectedMentionCount, mentionDebug) {
  const maxAtAttempts = mentionDebug.enabled ? 1 : 3;
  const maxFullAttempts = mentionDebug.enabled ? 1 : 3;
  const label = asset.label;
  // Hub/NAS is slower than local; fixed 0.5s after '@' was too short and caused
  // false "picker missing" → re-type '@' → "@@图片1".
  const pickerWaitAfterAtMs = 8_000;
  // Hub/NAS can drop the filtered list briefly after CJK + digit label input.
  const pickerWaitAfterLabelMs = 8_000;

  for (let fullAttempt = 0; fullAttempt < maxFullAttempts; fullAttempt += 1) {
    const before = await getMentionState(page, asset);

    // Do not press Escape when no picker is open: Jimeng may collapse the
    // composer. Failure rewind still closes an actually open picker.
    await ensurePromptEditorCaret(page);
    await page.sleep(MENTION_KEY_GAP_S);
    // Drop any leftover bare '@' from a previous attempt before we type a new one.
    await stripTrailingBareAtsAtEnd(page);

    await captureMentionDebug(page, mentionDebug, 'before-at', asset, {
      fullAttempt: fullAttempt + 1,
      expectedMentionCount,
      before,
    });

    // ---------- Phase 1: open picker via toolbar '@' (keyboard is fallback) ----------
    let atOpened = false;
    for (let atAttempt = 0; atAttempt < maxAtAttempts; atAttempt += 1) {
      // Guard: never stack another '@' on top of an existing bare '@'.
      await stripTrailingBareAtsAtEnd(page);
      const toolbar = await openMentionPickerViaToolbar(page);
      let opened = false;
      if (toolbar?.ok) {
        opened = await waitForMentionCandidates(page, pickerWaitAfterAtMs);
      }
      if (!opened) {
        // Fallback: one typed '@' if the dock button is missing or inert.
        await stripTrailingBareAtsAtEnd(page);
        await typeMentionQuery(page, '@');
        opened = await waitForMentionCandidates(page, pickerWaitAfterAtMs);
      }
      await captureMentionDebug(page, mentionDebug, 'after-at', asset, {
        fullAttempt: fullAttempt + 1,
        atAttempt: atAttempt + 1,
        pickerVisible: opened,
        toolbar,
      });

      if (opened) {
        atOpened = true;
        break;
      }

      // Picker never appeared → aggressively remove bare '@' (trailing + orphan
      // text nodes). endsWith-only strip was leaving "请以@@@" on some hosts.
      await stripTrailingBareAtsAtEnd(page);
      if (await hasOrphanBareAt(page).catch(() => false)) {
        await stripTrailingBareAt(page);
      }
      const caretOk = await isCaretInPromptEditor(page).catch(() => false);
      if (!caretOk) {
        await ensurePromptEditorCaret(page);
        await page.sleep(MENTION_KEY_GAP_S);
      }
    }

    if (!atOpened) {
      await stripTrailingBareAtsAtEnd(page);
      if (await hasOrphanBareAt(page).catch(() => false)) {
        await stripTrailingBareAt(page);
      }
      throw phaseError(
        'mention',
        `Rich @ mention picker did not open after ${maxAtAttempts} toolbar/@ attempt${maxAtAttempts === 1 ? '' : 's'} for ${label} (${asset.filename})`,
        `Ensure Jimeng is focused, the composer '@' button is visible, and reference assets are uploaded before selecting '${label}'.`,
      );
    }

    // ---------- Phase 2: type label only when the unique option is not already visible ----------
    // Do NOT click/refocus the editor here — that can close the picker.
    await page.sleep(MENTION_KEY_GAP_S);
    const uniqueBeforeLabel = await page.evaluate(buildMentionCandidateExpression(asset, nextMarker(`mention-prefilter-${label}`)));
    if (!uniqueBeforeLabel?.ok) {
      await typeMentionQuery(page, label);
    }
    const labelPickerOk = uniqueBeforeLabel?.ok
      ? true
      : await waitForMentionCandidates(page, pickerWaitAfterLabelMs);
    await captureMentionDebug(page, mentionDebug, 'after-label', asset, {
      fullAttempt: fullAttempt + 1,
      expectedMentionCount,
      pickerVisible: labelPickerOk,
      typedLabel: !uniqueBeforeLabel?.ok,
    });

    if (!labelPickerOk) {
      const suggestion = await page.evaluate(`(() => {
        ${buildPromptEditorLocatorScript()}
        const s = document.querySelector('.suggestion, [class*="suggestion"]');
        const opts = [...document.querySelectorAll(${JSON.stringify(MENTION_OPTION_SELECTOR)})]
          .filter(visible)
          .map((el) => (el.innerText || el.textContent || '').replace(/\\s+/g, '').slice(0, 30));
        return {
          suggestion: s ? String(s.className) + ' ' + (s.innerText || '').replace(/\\s+/g, ' ').slice(0, 60) : null,
          opts,
        };
      })()`);
      console.error(
        `[jimeng-agent] mention label picker missing for ${label} suggestion=${JSON.stringify(suggestion)}`,
      );
      // Label typing lost the picker → rewind (label chars + '@') and full-retry.
      await rewindMentionKeystrokes(page, label, 'label');
      continue;
    }

    // ---------- Phase 3: unique candidate + atomic click ----------
    await page.sleep(0.5);
    const marker = nextMarker(`mention-${label}`);
    const candidate = await waitForMarker(
      page,
      marker,
      buildMentionCandidateExpression(asset, marker),
      5_000,
    );

    let committed = false;
    if (candidate.ok) {
      const candidateTarget = await inspectMentionCandidateTarget(page, marker, asset);
      await captureMentionDebug(page, mentionDebug, 'before-click', asset, {
        fullAttempt: fullAttempt + 1,
        expectedMentionCount,
        candidate,
        candidateTarget,
      });
      if (mentionDebug.enabled && mentionDebug.stopPhase === 'before-click') {
        throw phaseError(
          'mention',
          `Mention debug checkpoint reached before selecting ${label}; inspect ${mentionDebug.directory}`,
          'No generation was submitted. The unique candidate remains open for a manual mouse click.',
        );
      }

      // Do not re-focus the editor: the selector revalidates and clicks the
      // marked unique candidate in one browser-side turn.
      if (candidateTarget?.ok || candidateTarget?.reason === 'candidate-center-obscured') {
        try {
          await page.sleep(MENTION_KEY_GAP_S);
          const selection = await page.evaluate(buildMentionCandidateExpression(asset, marker, true));
          // Do NOT Escape after click — picker closes itself; Escape thrashs the dock.
          // Chip rendering can lag behind the click on slow hosts, so poll
          // for the commit instead of a single fixed sleep.
          const commit = await waitForMentionCommit(
            page,
            asset,
            before,
            selection,
            expectedMentionCount,
            6_000,
          );
          await captureMentionDebug(page, mentionDebug, 'after-click', asset, {
            fullAttempt: fullAttempt + 1,
            expectedMentionCount,
            candidate,
            candidateTarget,
            selection,
            before,
            after: commit.after,
          });
          if (mentionDebug.enabled && mentionDebug.stopPhase === 'after-click') {
            throw phaseError(
              'mention',
              `Mention debug checkpoint reached after selecting ${label}; inspect ${mentionDebug.directory}`,
              'No generation was submitted.',
            );
          }
          if (commit.committed) {
            committed = true;
          } else {
            console.error(
              `[jimeng-agent] mention commit not observed for ${label} selection=${selection?.status} `
              + `after=${JSON.stringify(commit.after)}`,
            );
          }
        } catch (err) {
          if (mentionDebug.enabled && mentionDebug.stopPhase === 'after-click') throw err;
          await captureMentionDebug(page, mentionDebug, 'click-failed', asset, {
            fullAttempt: fullAttempt + 1,
            error: err?.message || String(err),
          });
        }
      }
    } else {
      console.error(
        `[jimeng-agent] mention candidate not found for ${label} within timeout: ${JSON.stringify(candidate)}`,
      );
    }

    if (committed) {
      // Only edit when a bare orphan '@' is actually present. No Escape / no click
      // when the commit is already clean — avoids dock shrink/expand thrash.
      if (await hasOrphanBareAt(page)) {
        await stripTrailingBareAt(page);
      }
      await page.sleep(0.2);
      // Soft caret only (JS place). Do not nativeClick unless caret is missing.
      await placeCaretAtPromptEditorEnd(page).catch(() => null);
      if (!(await isCaretInPromptEditor(page).catch(() => false))) {
        await ensurePromptEditorCaret(page).catch(() => null);
      }
      return;
    }

    // Click/commit failed → rewind (label + '@') and full-retry.
    await rewindMentionKeystrokes(page, label, 'label');
  }

  await rewindMentionKeystrokes(page, label, 'label');
  await stripTrailingBareAt(page);
  throw phaseError(
    'mention',
    `Rich @ mention insertion failed after ${maxFullAttempts} full attempt${maxFullAttempts === 1 ? '' : 's'} for ${label} (${asset.filename})`,
    `Ensure Jimeng exposes a unique @ candidate for '${label}'.`,
  );
}

/** True if the composer has an orphan bare '@' text node (not part of a chip). */
async function hasOrphanBareAt(page) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return false;
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const v = walker.currentNode.nodeValue || '';
      const lone = v === '@' || v.trim() === '@';
      const trailing = /@$/.test(v) && !/@(?:图片|视频|音频)\\d*$/.test(v.replace(/\\s+$/, ''));
      if (lone || trailing) return true;
    }
    const text = (editor.innerText || editor.textContent || '')
      .replace(/[\\u00a0\\u200b]+/g, '')
      .replace(/\\s+$/g, '');
    return /@$/.test(text);
  })()`);
}

/**
 * Remove orphan bare '@' text left beside a committed mention chip.
 * Call only when hasOrphanBareAt() is true — no Escape, no no-op edits.
 */
async function stripTrailingBareAt(page) {
  // No Escape here: caller already decided there is a bare '@' to delete.
  await placeCaretAtPromptEditorEnd(page).catch(() => null);

  for (let i = 0; i < 4; i += 1) {
    const selected = await page.evaluate(`(() => {
      ${buildPromptEditorLocatorScript()}
      const editor = findPromptEditor();
      if (!editor) return { ok: false, reason: 'no-editor' };
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const v = node.nodeValue || '';
        // Lone '@' node, or a text node ending with '@' that is not part of a raw @图片N token.
        const lone = v === '@' || v.trim() === '@';
        const trailing = /@$/.test(v) && !/@(?:图片|视频|音频)\\d*$/.test(v.replace(/\\s+$/, ''));
        if (!lone && !trailing) continue;
        const atIndex = v.lastIndexOf('@');
        if (atIndex < 0) continue;
        const range = document.createRange();
        range.setStart(node, atIndex);
        range.setEnd(node, atIndex + 1);
        const sel = window.getSelection();
        if (!sel) return { ok: false, reason: 'no-selection' };
        sel.removeAllRanges();
        sel.addRange(range);
        editor.focus();
        return { ok: true, value: v, atIndex };
      }
      return { ok: false, reason: 'none' };
    })()`);

    if (!selected?.ok) break;
    await pressKeyWithGap(page, 'Backspace');
  }

  // Fallback: if a bare '@' is still the last non-space char, delete from end once.
  await placeCaretAtPromptEditorEnd(page).catch(() => null);
  await page.sleep(MENTION_KEY_GAP_S);
  const endsWithAt = await page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return false;
    const text = (editor.innerText || editor.textContent || '').replace(/[\\u00a0\\u200b\\s]+$/g, '');
    return /@$/.test(text);
  })()`);
  if (endsWithAt) {
    await pressKeyWithGap(page, 'Backspace');
  }
}

async function captureMentionDebug(page, debug, phase, asset, extra = {}) {
  if (!debug.enabled) return;

  debug.sequence += 1;
  const prefix = `${String(debug.sequence).padStart(2, '0')}-${phase}`;
  const screenshotPath = path.join(debug.directory, `${prefix}.png`);
  const statePath = path.join(debug.directory, `${prefix}.json`);
  const state = await page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    const compactText = (node) => (node?.innerText || node?.textContent || '')
      .replace(/\\u00a0/g, ' ')
      .replace(/\\u200b/g, '');
    const nodePath = (node) => {
      if (!node || !editor || !editor.contains(node)) return null;
      const path = [];
      let current = node;
      while (current && current !== editor) {
        const parent = current.parentNode;
        if (!parent) return null;
        path.push([...parent.childNodes].indexOf(current));
        current = parent;
      }
      return path.reverse();
    };
    const rectValue = (rect) => rect
      ? {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        right: Math.round(rect.right),
        bottom: Math.round(rect.bottom),
      }
      : null;
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const selectionInEditor = !!(
      editor
      && selection?.anchorNode
      && selection?.focusNode
      && editor.contains(selection.anchorNode)
      && editor.contains(selection.focusNode)
    );
    const active = document.activeElement;
    const options = [...document.querySelectorAll(${JSON.stringify(MENTION_OPTION_SELECTOR)})]
      .filter(visible)
      .map((option) => {
        const rect = option.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(x, y);
        return {
          tag: option.tagName,
          className: String(option.className || ''),
          text: compactText(option).replace(/\\s+/g, ' ').trim(),
          rect: rectValue(rect),
          centerHitTag: hit?.tagName || null,
          centerHitClass: String(hit?.className || ''),
          centerHitsOption: !!(hit && option.contains(hit)),
          marked: option.hasAttribute(${JSON.stringify(TARGET_ATTR)}),
        };
      });
    // Broad dump of any visible floating layer (mention menus use custom
    // classes that drift between builds; this records their real structure).
    const floating = [...document.querySelectorAll(
      '[role="menu"], [role="listbox"], [role="option"], [class*="popup"], [class*="popper"], [class*="dropdown"], [class*="floating"], [class*="suggestion"]',
    )]
      .filter(visible)
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          className: String(el.className || '').slice(0, 90),
          text: compactText(el).replace(/\\s+/g, ' ').trim().slice(0, 60),
          rect: rectValue(rect),
        };
      })
      .filter((item) => item.text || /menu|option|dropdown|popup|suggestion/i.test(item.className));
    const mentions = editor
      ? [...editor.querySelectorAll(${JSON.stringify(RICH_MENTION_SELECTOR)})].map((node) => ({
        text: compactText(node).replace(/\\s+/g, ' ').trim(),
        blockIndex: [...editor.children].findIndex((block) => block.contains(node)),
        html: node.outerHTML,
      }))
      : [];
    return {
      url: location.href,
      activeElement: {
        tag: active?.tagName || null,
        className: String(active?.className || ''),
        role: active?.getAttribute?.('role') || null,
        isEditor: active === editor,
      },
      editor: editor
        ? {
          text: compactText(editor),
          html: editor.innerHTML,
          blocks: [...editor.children].map((block, index) => ({
            index,
            text: compactText(block),
            html: block.outerHTML,
          })),
        }
        : null,
      selection: {
        exists: !!selection,
        collapsed: !!selection?.isCollapsed,
        inEditor: selectionInEditor,
        anchorPath: nodePath(selection?.anchorNode),
        anchorOffset: selection?.anchorOffset ?? null,
        focusPath: nodePath(selection?.focusNode),
        focusOffset: selection?.focusOffset ?? null,
        rangeRect: rectValue(range?.getBoundingClientRect()),
      },
      options,
      floating,
      mentions,
    };
  })()`);
  const record = {
    phase,
    asset: {
      label: asset.label,
      filename: asset.filename,
      uploadFilename: asset.uploadFilename,
    },
    extra,
    state,
  };
  fs.writeFileSync(statePath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  await page.screenshot({ path: screenshotPath });
  console.error(
    `[jimeng-agent][mention-debug] phase=${phase} screenshot=${screenshotPath} state=${statePath} `
    + `selection=${JSON.stringify(state.selection)} mentions=${state.mentions.length} options=${state.options.length}`,
  );
  if (debug.sleepMs > 0) {
    await page.sleep(debug.sleepMs / 1000);
  }
}

async function dispatchEnterKey(page, modifiers = 0) {
  for (const event of buildEnterKeyEvents(modifiers)) {
    await page.cdp('Input.dispatchKeyEvent', event);
  }
}

/**
 * Chromium Enter descriptor matching Playwright's crInput path.
 * Bare `key: 'Enter'` without code/text is dropped by current Chrome CDP
 * routing; Enter must be `keyDown` with `text: '\r'` (not textless rawKeyDown).
 */
export function buildEnterKeyEvents(modifiers = 0) {
  const base = {
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    modifiers,
  };
  return [
    {
      ...base,
      type: 'keyDown',
      text: '\r',
      unmodifiedText: '\r',
    },
    {
      ...base,
      type: 'keyUp',
    },
  ];
}

async function waitForMarker(page, marker, expression, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = { ok: false };
  while (Date.now() < deadline) {
    last = await page.evaluate(expression);
    if (last?.ok) return last;
    await page.sleep(0.2);
  }
  return last ?? { ok: false };
}

async function waitForCondition(page, check, timeoutMs, failureMessage, phase = 'surface') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await page.sleep(0.2);
  }
  throw phaseError(phase, failureMessage, 'Inspect the visible Jimeng workspace and retry.');
}

async function closeVisibleListbox(page) {
  const open = await page.evaluate(`(() => {
    const visible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    return [...document.querySelectorAll('[role="listbox"]')].some(visible);
  })()`);
  if (!open) return;
  if (typeof page.nativeKeyPress === 'function') {
    await page.nativeKeyPress('Escape');
    await page.sleep(0.1);
    return;
  }
  await page.click(EDITOR_SELECTOR);
  await page.sleep(0.1);
}

// Jimeng announces features in closable Arco modals that mount some seconds
// after load (live 2026-12-03: the desktop canvas / local Agent promotion).
// The mask covers the composer, so clicks meant for the editor land on it and
// the reference picker cannot be closed. A browser profile remembers the
// dismissal only locally; an automation profile that never closes the modal
// sees it again after every reload. Close it with its own close icon. A modal
// that holds a composer or a file input belongs to the flow and is left alone.
const BLOCKING_MODAL_CLOSE_SECONDS = 3;
const BLOCKING_MODAL_ESCAPE_SECONDS = 1.5;
const BLOCKING_MODAL_LIMIT = 3;

const BLOCKING_MODAL_VISIBLE_SCRIPT = `
    const visible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };`;

// Lists the visible closable modals by text and marks the first close icon.
// Closing is judged by the text: a re-render may replace the marked node
// while the modal stays open.
function blockingModalScript(marker) {
  return `(() => {
    ${BLOCKING_MODAL_VISIBLE_SCRIPT}
    const texts = [];
    let marked = null;
    for (const wrapper of document.querySelectorAll('.lv-modal-wrapper')) {
      if (!visible(wrapper)) continue;
      const dialog = wrapper.querySelector('[role="dialog"]');
      const close = wrapper.querySelector('.lv-modal-close-icon');
      if (!dialog || !close || !visible(close)) continue;
      if (wrapper.querySelector(${JSON.stringify(EDITOR_SELECTOR)})
        || wrapper.querySelector(${JSON.stringify(FILE_INPUT_SELECTOR)})) continue;
      const text = (dialog.innerText || dialog.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      texts.push(text);
      if (marked === null && ${JSON.stringify(Boolean(marker))}) {
        close.setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker || '')});
        marked = text;
      }
    }
    return { texts, marked };
  })()`;
}

async function waitForBlockingModalClosed(page, text, seconds) {
  const deadline = Date.now() + seconds * 1000;
  do {
    const state = await page.evaluate(blockingModalScript(null));
    if (!(Array.isArray(state?.texts) && state.texts.includes(text))) return true;
    await page.sleep(0.15);
  } while (Date.now() < deadline);
  return false;
}

/**
 * Close visible, closable Jimeng modals that cover the workspace. Returns the
 * dismissed dialog texts and, when one stays open, its text as `blocked`.
 */
export async function dismissBlockingModals(page) {
  const dismissed = [];
  for (let index = 0; index < BLOCKING_MODAL_LIMIT; index += 1) {
    const marker = nextMarker('blocking-modal');
    const found = await page.evaluate(blockingModalScript(marker));
    const text = found?.marked;
    if (typeof text !== 'string') return { dismissed, blocked: null };
    await page.click(`[${TARGET_ATTR}="${marker}"]`).catch(() => null);
    let closed = await waitForBlockingModalClosed(page, text, BLOCKING_MODAL_CLOSE_SECONDS);
    if (!closed && typeof page.nativeKeyPress === 'function') {
      await page.nativeKeyPress('Escape');
      closed = await waitForBlockingModalClosed(page, text, BLOCKING_MODAL_ESCAPE_SECONDS);
    }
    if (!closed) return { dismissed, blocked: text };
    dismissed.push(text);
  }
  return { dismissed, blocked: null };
}

async function closeBlockingModals(page) {
  const { dismissed, blocked } = await dismissBlockingModals(page);
  if (blocked !== null) {
    throw phaseError(
      'surface',
      `A Jimeng dialog stayed open over the workspace: ${JSON.stringify(blocked)}`,
      'No generation was submitted. Close the visible Jimeng dialog manually, then retry.',
    );
  }
  return dismissed;
}

export async function closeVisiblePreferenceTooltip(page) {
  // Jimeng keeps the preference card open after the switch / radio are
  // configured. That overlays the upload card and the composer, which blocks
  // both `setFileInput` and the `@` mention picker. Close it before upload.
  if (!(await probeJimengAgentSurface(page)).autoPopupOpen) return;

  await page.nativeKeyPress('Escape');
  if (await waitForPreferenceTooltipClosed(page, 1_500)) return;

  const marker = nextMarker('auto-close');
  const marked = await markPreferenceControl(page, marker);
  if (marked?.ok) {
    await page.click(`[${TARGET_ATTR}="${marker}"]`);
    if (await waitForPreferenceTooltipClosed(page, 2_000)) return;
  }

  throw phaseError(
    'preference',
    'Auto/video preference card remained open and would block the composer',
    'Close the visible preference card manually, then retry.',
  );
}

function assertPageCapabilities(page) {
  const missing = ['goto', 'evaluate', 'click', 'setFileInput', 'sleep', 'nativeClick', 'nativeKeyPress', 'cdp']
    .filter((name) => typeof page?.[name] !== 'function');
  if (typeof page?.nativeType !== 'function' && typeof page?.insertText !== 'function') {
    missing.push('nativeType|insertText');
  }
  if (missing.length > 0) {
    throw new CommandExecutionError(
      `JIMENG_BROWSER_UNSUPPORTED: missing page capability ${missing.join(', ')}`,
      'Use the OpenCLI Browser Bridge extension with CDP file-input support.',
    );
  }
}

function buildPromptEditorLocatorScript() {
  return `
    const visible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const findPromptEditor = () => {
      const editors = [...document.querySelectorAll(${JSON.stringify(EDITOR_SELECTOR)})].filter(visible);
      if (editors.length === 0) return null;
      const score = (editor) => {
        let value = document.activeElement === editor ? 20 : 0;
        let node = editor;
        for (let depth = 0; node && depth < 9; depth += 1, node = node.parentElement) {
          // The composer dock is the subtree that owns the reference upload
          // entry — either the current "+" tile or the legacy file input.
          if (
            node.querySelector(${JSON.stringify(FILE_INPUT_SELECTOR)})
            || node.querySelector(${JSON.stringify(UPLOAD_TILE_SELECTOR)})
          ) {
            value += 120 - depth * 8;
            break;
          }
        }
        node = editor;
        for (let depth = 0; node && depth < 9; depth += 1, node = node.parentElement) {
          const comboboxes = [...node.querySelectorAll('[role="combobox"]')].filter(visible);
          const hasPreferenceStructure = comboboxes.some((combobox) => {
            const parent = combobox.parentElement;
            if (!parent) return false;
            const siblings = [...parent.children];
            const index = siblings.indexOf(combobox);
            const button = siblings[index + 1];
            if (!(button instanceof HTMLButtonElement) || !visible(button)) return false;
            return siblings.slice(index + 2).some((sibling) => {
              if (sibling.matches('[role="combobox"]') && visible(sibling)) return true;
              const nested = sibling.querySelector('[role="combobox"]');
              return !!nested && visible(nested);
            });
          });
          if (hasPreferenceStructure) {
            value += 80 - depth * 5;
            break;
          }
        }
        const rect = editor.getBoundingClientRect();
        return value + Math.max(0, Math.min(10, rect.bottom / Math.max(1, window.innerHeight) * 10));
      };
      return editors
        .map((editor) => ({ editor, score: score(editor) }))
        .sort((a, b) => b.score - a.score)[0].editor;
    };
  `;
}

async function isCaretInPromptEditor(page) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    const selection = window.getSelection();
    if (!editor || !selection?.anchorNode || !selection?.focusNode) return false;
    return editor.contains(selection.anchorNode) && editor.contains(selection.focusNode);
  })()`);
}

/**
 * Place the caret at the true end of the ProseMirror editor.
 * Prefer after the last child so we leave mention widgets / placeholders.
 */
async function placeCaretAtPromptEditorEnd(page) {
  const marker = nextMarker('editor');
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return { ok: false, reason: 'editor-not-found' };
    editor.setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
    editor.focus();
    const selection = window.getSelection();
    if (!selection) return { ok: false, reason: 'no-selection' };
    const range = document.createRange();
    // Walk to the last renderable child; after mention chips this is more
    // reliable than collapse(false) on the whole editor contents.
    let node = editor.lastChild;
    while (node && node.nodeType === Node.ELEMENT_NODE && node.lastChild) {
      node = node.lastChild;
    }
    if (node && node.nodeType === Node.TEXT_NODE) {
      const len = node.nodeValue ? node.nodeValue.length : 0;
      range.setStart(node, len);
      range.collapse(true);
    } else if (editor.lastChild) {
      range.setStartAfter(editor.lastChild);
      range.collapse(true);
    } else {
      range.selectNodeContents(editor);
      range.collapse(false);
    }
    selection.removeAllRanges();
    selection.addRange(range);
    return { ok: true };
  })()`);
}

async function focusPromptEditorEnd(page) {
  const result = await placeCaretAtPromptEditorEnd(page);
  if (!result?.ok) {
    throw phaseError('prompt', 'Could not locate the active Jimeng prompt editor');
  }
}

async function computePromptEditorEndClickPoint(page) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return { ok: false, reason: 'editor-not-found' };

    const editorRect = editor.getBoundingClientRect();
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let lastText = null;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const parent = node.parentElement;
      if (!node.nodeValue || !parent) continue;
      if (parent.closest(${JSON.stringify(`.rich-placeholder-widget, .document-placeholder-widget, [data-rich-placeholder], ${RICH_MENTION_SELECTOR}`)})) continue;
      lastText = node;
    }

    // Prefer bottom-right of the editor content box; safer than mid-widget hits
    // after a mention chip re-render.
    let x = editorRect.left + Math.max(16, editorRect.width - 24);
    let y = editorRect.top + Math.max(12, editorRect.height - 18);
    if (lastText) {
      const range = document.createRange();
      const length = lastText.nodeValue.length;
      range.setStart(lastText, Math.max(0, length - 1));
      range.setEnd(lastText, length);
      const rects = [...range.getClientRects()];
      const rect = rects[rects.length - 1] || range.getBoundingClientRect();
      if (rect && rect.height > 0) {
        x = rect.right + 4;
        y = rect.top + rect.height / 2;
      }
    }

    x = Math.max(editorRect.left + 2, Math.min(editorRect.right - 2, x));
    y = Math.max(editorRect.top + 2, Math.min(editorRect.bottom - 2, y));
    return {
      ok: true,
      x: Math.round(x),
      y: Math.round(y),
    };
  })()`);
}

/**
 * Ensure a real caret is inside the prompt editor before typing.
 * Native click is best-effort: Jimeng mention re-renders can swallow the click
 * without leaving a selection. Always re-place the caret via JS afterward and
 * only fail when every strategy leaves the caret outside the editor.
 */
async function ensurePromptEditorCaret(page) {
  await placeCaretAtPromptEditorEnd(page);
  if (await isCaretInPromptEditor(page)) return;

  const target = await computePromptEditorEndClickPoint(page);
  if (target?.ok && typeof page.nativeClick === 'function') {
    await page.nativeClick(target.x, target.y);
    await page.sleep(0.12);
    await placeCaretAtPromptEditorEnd(page);
    if (await isCaretInPromptEditor(page)) return;
  }

  // Last resort: click the editor content box itself, then re-place caret.
  const box = await page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return null;
    const r = editor.getBoundingClientRect();
    return {
      x: Math.round(r.left + Math.min(40, r.width / 3)),
      y: Math.round(r.top + Math.min(28, r.height / 2)),
    };
  })()`);
  if (box && typeof page.nativeClick === 'function') {
    await page.nativeClick(box.x, box.y);
    await page.sleep(0.12);
    await placeCaretAtPromptEditorEnd(page);
  }

  if (!(await isCaretInPromptEditor(page))) {
    throw phaseError(
      'prompt',
      'Could not place a caret inside the Jimeng prompt editor after mention/text updates',
      'No generation was submitted. Inspect the visible editor and retry.',
    );
  }
}

/** @deprecated Prefer ensurePromptEditorCaret — kept as an alias for call sites. */
async function clickPromptEditorEnd(page) {
  await ensurePromptEditorCaret(page);
}

async function insertNativeText(page, text) {
  if (!text) return;
  if (typeof page.nativeType === 'function') {
    await page.nativeType(text);
    return;
  }
  await page.insertText(text);
}

/**
 * Open the mention picker by clicking the composer dock '@' button.
 * This is more reliable than synthesizing '@' / Shift+2, which often inserts
 * the character without triggering Jimeng's mention plugin.
 */
async function openMentionPickerViaToolbar(page) {
  const marker = nextMarker('mention-at');
  const marked = await page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return { ok: false, reason: 'editor-not-found' };
    const roots = [];
    let node = editor.parentElement;
    for (let i = 0; node && i < 10; i += 1, node = node.parentElement) roots.push(node);
    const scope = roots[roots.length - 1] || document.body;
    const readable = (el) => ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '') + ' ' + (el.innerText || el.textContent || ''))
      .replace(/\\s+/g, '')
      .trim();
    const buttons = [...scope.querySelectorAll('button, [role="button"]')].filter(visible);
    const scored = buttons.map((el) => {
      const text = readable(el);
      const cls = String(el.className || '');
      let score = 0;
      if (text === '@' || text.endsWith('@') || text.includes('提及') || text.includes('mention')) score += 80;
      if (cls.includes('toolbar-button') && cls.includes('icon-only') && !text) score += 40;
      if (cls.includes('toolbar-button') && cls.includes('icon-only')) score += 15;
      if (cls.includes('voice-input') || cls.includes('submit-button')) score -= 200;
      if (text === '自动' || text.startsWith('自动') || text.includes('技能') || text.includes('Agent')) score -= 200;
      return { el, score, text };
    }).filter((item) => item.score > 0);
    scored.sort((a, b) => b.score - a.score || (
      a.el.getBoundingClientRect().left - b.el.getBoundingClientRect().left
    ));
    if (scored.length === 0) return { ok: false, reason: 'button-not-found', count: buttons.length };
    scored[0].el.setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
    return { ok: true, via: 'toolbar-at', text: scored[0].text, score: scored[0].score };
  })()`);
  if (!marked?.ok) return marked;
  await page.click(`[${TARGET_ATTR}="${marker}"]`);
  return marked;
}

async function typeMentionQuery(page, text) {
  for (const char of text) {
    if (char === '@' || /^[0-9]$/.test(char)) {
      await typeMentionAsciiKey(page, char);
    } else {
      // Playwright keyboard.type() uses text insertion for non-US-layout CJK
      // characters. Once @ has opened the picker, this updates its filter.
      await insertNativeText(page, char);
    }
    // Space out each character so Jimeng's mention filter can keep up.
    await page.sleep(MENTION_KEY_GAP_S);
  }
}

async function typeMentionAsciiKey(page, char) {
  const isAtSign = char === '@';
  const virtualKeyCode = isAtSign ? 0x32 : char.charCodeAt(0);
  const event = {
    key: char,
    code: isAtSign ? 'Digit2' : `Digit${char}`,
    windowsVirtualKeyCode: virtualKeyCode,
    nativeVirtualKeyCode: virtualKeyCode,
    modifiers: isAtSign ? 8 : 0,
  };
  await page.cdp('Input.dispatchKeyEvent', {
    type: 'keyDown',
    ...event,
    text: char,
    unmodifiedText: isAtSign ? '2' : char,
  });
  await page.cdp('Input.dispatchKeyEvent', {
    type: 'keyUp',
    ...event,
  });
}

// Line breaks in the prompt editor, counted two ways from the DOM (so not
// dependent on painted frames): <br> soft breaks plus paragraph boundaries,
// and newlines in the rendered text. A break has landed when either grows.
export const PROMPT_EDITOR_BREAK_COUNT_SCRIPT = `(() => {
  const editor = findPromptEditor();
  if (!editor) return null;
  const paragraphs = [...editor.children].filter((el) => {
    const cls = String(el.className || '');
    return cls.includes('paragraph') || el.tagName === 'P';
  }).length;
  const breaks = [...editor.querySelectorAll('br')]
    .filter((br) => !br.classList.contains('ProseMirror-trailingBreak')).length;
  return {
    breaks: Math.max(0, paragraphs - 1) + breaks,
    newlines: (String(editor.innerText || '').match(/\\n/g) || []).length,
  };
})()`;
const SOFT_BREAK_ATTEMPTS = 3;
const SOFT_BREAK_LAND_SECONDS = 2;

async function countPromptEditorBreaks(page) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    return ${PROMPT_EDITOR_BREAK_COUNT_SCRIPT};
  })()`);
}

export function softBreakLanded(before, after) {
  return after.breaks > before.breaks || after.newlines > before.newlines;
}

/**
 * Insert one soft line break and prove it landed.
 *
 * Live (2026-12-01, batch submissions): on a busy page every break of the
 * header block was swallowed while text still arrived, and the old check
 * ("two blocks exist") passed anyway once any break existed. Compare the
 * rendered break count before and after instead, wait for it with forced
 * frames, and press again only when the count did not move. Never return
 * silently: a lost break would only surface later as a lineStructure failure.
 */
async function insertSoftBreak(page) {
  const before = await countPromptEditorBreaks(page);
  for (let attempt = 0; attempt < SOFT_BREAK_ATTEMPTS; attempt += 1) {
    await clickPromptEditorEnd(page);
    await focusPromptEditorEnd(page);
    // Shift modifier bit = 8. Do not use bare nativeKeyPress('Enter'): current
    // Chrome drops incomplete Enter descriptors (no code / no text).
    await dispatchEnterKey(page, 8);
    const deadline = Date.now() + SOFT_BREAK_LAND_SECONDS * 1000;
    let poll = 0;
    do {
      await page.sleep(0.15);
      const after = await countPromptEditorBreaks(page);
      // Without an editor the caret helpers above have already thrown.
      if (!before || !after) return;
      if (softBreakLanded(before, after)) return;
      poll += 1;
      if (poll % 3 === 0) await forceFrame(page);
    } while (Date.now() < deadline);
  }
  throw phaseError(
    'prompt',
    `A line break did not land in the Jimeng prompt editor after ${SOFT_BREAK_ATTEMPTS} Shift+Enter presses`,
    'No generation was submitted. Keep the Jimeng window visible and retry.',
  );
}

export function buildMentionCandidateExpression(asset, marker, click = false) {
  return `(() => {
    const visible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const compact = (value) => String(value || '').replace(/\\s+/g, '').toLocaleLowerCase();
    const variants = ${JSON.stringify([asset.label, asset.filename, asset.mentionName])}.map(compact).filter(Boolean);
    const matchesVariant = ${mentionTextMatchesVariant.toString()};
    const registryKey = '__opencliJimengMentionCandidateRegistry';
    let registry = window[registryKey];
    if (!(registry instanceof Map)) {
      registry = new Map();
      window[registryKey] = registry;
    }
    if (!${JSON.stringify(click)}) registry.clear();
    const options = [...document.querySelectorAll(${JSON.stringify(MENTION_OPTION_SELECTOR)})]
      .filter(visible)
      .filter((option) => {
        const rect = option.getBoundingClientRect();
        return rect.height <= 80 && rect.width <= 420;
      });
    const named = options.map((option) => ({
      option,
      name: compact((option.getAttribute('aria-label') || '') + ' ' + (option.innerText || option.textContent || '')),
    }));
    const matches = named.filter(({ name }) => variants.some((variant) => matchesVariant(name, variant)));
    if (matches.length !== 1) {
      if (${JSON.stringify(click)}) {
        registry.delete(${JSON.stringify(marker)});
        document.querySelectorAll('[${TARGET_ATTR}="${marker}"]')
          .forEach((node) => node.removeAttribute(${JSON.stringify(TARGET_ATTR)}));
      }
      const suggestion = document.querySelector('.suggestion, [class*="suggestion"]');
      const menus = [...document.querySelectorAll('[role="listbox"], [role="menu"], [class*="mention"], [class*="suggestion"]')]
        .filter(visible)
        .map((el) => ({
          cls: String(el.className || '').slice(0, 70),
          text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 50),
        }));
      return {
        ok: false,
        count: matches.length,
        options: named.map(({ name }) => name).filter(Boolean).slice(0, 8),
        suggestion: suggestion ? String(suggestion.className) + ' ' + (suggestion.innerText || '').replace(/\\s+/g, ' ').slice(0, 40) : null,
        menus,
      };
    }
    const marked = [...document.querySelectorAll(
      '[${TARGET_ATTR}="${marker}"]',
    )];
    if (${JSON.stringify(click)}) {
      const approved = registry.get(${JSON.stringify(marker)});
      const sameCandidate = approved instanceof HTMLElement
        && approved.isConnected
        && marked.length === 1
        && marked[0] === approved
        && approved === matches[0].option;
      if (!sameCandidate) {
        registry.delete(${JSON.stringify(marker)});
        marked.forEach((node) => node.removeAttribute(${JSON.stringify(TARGET_ATTR)}));
        return {
          ok: false,
          status: 'candidate-changed',
          markedCount: marked.length,
          approvedConnected: approved instanceof HTMLElement && approved.isConnected,
        };
      }
    } else {
      registry.set(${JSON.stringify(marker)}, matches[0].option);
    }
    matches[0].option.setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
    const rect = matches[0].option.getBoundingClientRect();
    if (${JSON.stringify(click)}) {
      try {
        matches[0].option.click();
      } finally {
        registry.delete(${JSON.stringify(marker)});
        matches[0].option.removeAttribute(${JSON.stringify(TARGET_ATTR)});
      }
    }
    return {
      ok: true,
      status: ${JSON.stringify(click)} ? 'clicked' : 'ready',
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      text: matches[0].name,
    };
  })()`;
}

async function inspectMentionCandidateTarget(page, marker, asset) {
  const result = await page.evaluate(`(() => {
    const visible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const compact = (value) => String(value || '').replace(/\\s+/g, '').toLocaleLowerCase();
    const variants = ${JSON.stringify([asset.label, asset.filename, asset.mentionName])}.map(compact).filter(Boolean);
    const option = document.querySelector('[${TARGET_ATTR}="${marker}"]');
    if (!visible(option)) return { ok: false, reason: 'candidate-not-visible' };
    const name = compact(
      (option.getAttribute('aria-label') || '') + ' ' + (option.innerText || option.textContent || ''),
    );
    const matchesVariant = ${mentionTextMatchesVariant.toString()};
    if (!variants.some((variant) => matchesVariant(name, variant))) {
      return { ok: false, reason: 'candidate-text-changed', name };
    }
    const rect = option.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const hit = document.elementFromPoint(x, y);
    // Center-obscured is non-fatal for DOM click selection; report it but
    // still mark ok when the unique candidate is visible and text-matched.
    const centerClear = !!(hit && option.contains(hit));
    return {
      ok: true,
      x,
      y,
      centerClear,
      reason: centerClear ? null : 'candidate-center-obscured',
      hitTag: hit?.tagName || null,
      hitClass: String(hit?.className || ''),
    };
  })()`);
  // Soft result for the attempt loop. Hard failures only when missing/mismatched.
  if (!result?.ok) {
    return result || { ok: false, reason: 'inspect-failed' };
  }
  return result;
}

export async function getMentionState(page, asset) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    // \`visible\` comes from buildPromptEditorLocatorScript().
    const editor = findPromptEditor();
    if (!editor) {
      return {
        hasRaw: false,
        matchingMentionCount: 0,
        menuVisible: false,
        mentionLabels: [],
      };
    }
    const compact = (value) => String(value || '').replace(/\\u200b/g, '').replace(/\\s+/g, '').toLocaleLowerCase();
    const read = (node) => {
      let text = node.innerText || node.textContent || '';
      if (!text.trim()) {
        const child = node.querySelector('[title], [aria-label], img[alt]');
        if (child) text = child.getAttribute('title') || child.getAttribute('aria-label') || child.getAttribute('alt') || '';
      }
      return text;
    };
    const variants = ${JSON.stringify([asset.label, asset.filename, asset.mentionName])}.map(compact).filter(Boolean);
    const editorText = (editor.innerText || editor.textContent || '').replace(/\\u00a0/g, ' ');
    const tail = compact(editorText.slice(-Math.max(160, ${JSON.stringify(asset.label)}.length * 8)));
    const mentionNodes = [...editor.querySelectorAll(${JSON.stringify(RICH_MENTION_SELECTOR)})].filter(visible);
    const mentionLabels = mentionNodes
      .map((node) => compact(read(node)))
      .filter(Boolean);
    const matchesVariant = ${mentionTextMatchesVariant.toString()};
    const matchingMentionCount = mentionNodes.filter((node) => {
      const text = compact(read(node));
      return variants.some((variant) => matchesVariant(text, variant));
    }).length;
    const menuVisible = [...document.querySelectorAll(${JSON.stringify(MENTION_OPTION_SELECTOR)})]
      .filter(visible)
      .some((node) => {
        const text = String(read(node) || '').replace(/\\s+/g, '');
        return /(?:图片|视频|音频)\\d+/.test(text);
      });
    return {
      hasRaw: tail.includes(compact('@' + ${JSON.stringify(asset.label)})),
      matchingMentionCount,
      menuVisible,
      mentionLabels,
    };
  })()`);
}

export function isMentionChipAppended(before, after, asset, expectedMentionCount) {
  if (!Array.isArray(before?.mentionLabels) || !Array.isArray(after?.mentionLabels)) {
    return false;
  }
  if (
    before.mentionLabels.length !== expectedMentionCount - 1
    || after.mentionLabels.length !== expectedMentionCount
  ) {
    return false;
  }
  for (let i = 0; i < before.mentionLabels.length; i += 1) {
    if (before.mentionLabels[i] !== after.mentionLabels[i]) return false;
  }
  const compact = (value) => String(value || '').replace(/\s+/g, '').toLocaleLowerCase();
  const appended = after.mentionLabels[after.mentionLabels.length - 1] || '';
  return appended === compact(asset?.label);
}

export function isStrictMentionCommit(before, after, selection, asset, expectedMentionCount) {
  if (selection?.status !== 'clicked' || after?.hasRaw !== false || after?.menuVisible !== false) {
    return false;
  }
  return isMentionChipAppended(before, after, asset, expectedMentionCount);
}

/**
 * Locate `@图片N` even when Jimeng wraps/breaks the typed query (`@图` + newline + `片2`).
 * Returns the last match so leftover query after a chip is preferred.
 */
export function findSpacedNeedleRange(joined, needle) {
  const compactNeedle = String(needle || '').replace(/[\s\u00a0\u200b]/g, '');
  if (!compactNeedle) return null;
  const ignorable = /[\s\u00a0\u200b]/;
  let best = null;
  for (let i = 0; i < joined.length; i += 1) {
    let needleIndex = 0;
    let start = -1;
    for (let j = i; j < joined.length && needleIndex < compactNeedle.length; j += 1) {
      const ch = joined[j];
      if (ignorable.test(ch)) continue;
      if (ch !== compactNeedle[needleIndex]) break;
      if (start < 0) start = j;
      needleIndex += 1;
      if (needleIndex === compactNeedle.length) {
        best = { start, end: j + 1 };
      }
    }
  }
  return best;
}

/**
 * Poll after the atomic candidate click until the mention commit is observable:
 * - the click ran;
 * - exactly one ordered rich reference chip was appended for this asset;
 * - the raw query is gone and the mention menu is closed.
 * Chip rendering can lag behind the click on slow hosts.
 */
async function waitForMentionCommit(
  page,
  asset,
  before,
  selection,
  expectedMentionCount,
  timeoutMs,
) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  let after = before;
  let stripAttempts = 0;
  while (Date.now() < deadline) {
    after = await getMentionState(page, asset);
    if (isStrictMentionCommit(before, after, selection, asset, expectedMentionCount)) {
      await page.sleep(0.15);
      return { committed: true, after };
    }
    // Hub/toolbar flow can insert the chip while leaving the typed filter
    // ("@图片N" or just "图片N") in the composer. Strip leftover text once
    // the ordered chip is visible, then re-read.
    if (
      stripAttempts < 3
      && after?.menuVisible === false
      && isMentionChipAppended(before, after, asset, expectedMentionCount)
    ) {
      stripAttempts += 1;
      await stripLeftoverRawMentionQuery(page, asset);
      continue;
    }
    await page.sleep(0.25);
  }
  return { committed: false, after };
}

/**
 * Delete leftover "@图片N" / "@视频N" / "@音频N" text that sits outside mention
 * chips after Jimeng inserts the chip without consuming the typed query.
 */
async function stripLeftoverRawMentionQuery(page, asset) {
  const label = String(asset?.label || '');
  if (!label) return;
  const removed = await page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    if (!editor) return { ok: false, reason: 'no-editor' };
    const needles = ${JSON.stringify(['@' + label, label])};
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    const chunks = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.parentElement?.closest(${JSON.stringify(`${RICH_MENTION_SELECTOR}, [data-type*="mention"], [data-node-type*="mention"]`)})) {
        continue;
      }
      chunks.push({ node, value: node.nodeValue || '' });
    }
    let joined = '';
    const spans = [];
    for (const chunk of chunks) {
      spans.push({
        node: chunk.node,
        start: joined.length,
        end: joined.length + chunk.value.length,
      });
      joined += chunk.value;
    }
    const findSpacedNeedleRange = ${findSpacedNeedleRange.toString()};
    let hit = null;
    for (const needle of needles) {
      const candidate = findSpacedNeedleRange(joined, needle);
      if (candidate && (!hit || candidate.start >= hit.start)) hit = candidate;
    }
    if (!hit) return { ok: false, reason: 'not-found' };
    const startSpan = spans.find((span) => hit.start >= span.start && hit.start < span.end);
    const endSpan = spans.find((span) => hit.end > span.start && hit.end <= span.end) || startSpan;
    if (!startSpan || !endSpan) return { ok: false, reason: 'span-mismatch' };
    const range = document.createRange();
    range.setStart(startSpan.node, hit.start - startSpan.start);
    range.setEnd(endSpan.node, hit.end - endSpan.start);
    range.deleteContents();
    return { ok: true, start: hit.start, end: hit.end };
  })()`);
  if (removed?.ok) {
    await placeCaretAtPromptEditorEnd(page).catch(() => null);
    await page.sleep(MENTION_KEY_GAP_S);
  }
}

/**
 * Pre-input gate: Agent mode + dock readiness.
 *
 * Does NOT reopen the Auto preference dropdown. Opening that panel was flaky
 * on Hub (wrong target / blank page side-effects) and is not required after
 * configureAutoVideoPreference already applied Auto/Video once.
 *
 * The legacy closed 自动 dock retains its compatibility signal. A closed
 * 智能 dock is accepted only with a verified current-card result from this
 * configuration, never as evidence of video on its own.
 */
export async function runPreInputControlsCheck(page, preference = null) {
  const surface = await probeJimengAgentSurface(page);
  const verifiedSmart = !surface.autoPopupOpen
    && surface.preferencePopupCount === 0
    && surface.smartFromDock === true
    && surface.imageFromDock !== true
    && preference?.kind === 'current'
    && preference.autoEnabled === true
    && preference.videoSelected === true;
  const snapshot = {
    surfaceReady: surface.ready === true || (surface.editorReady === true
      && (surface.fileInputCount > 0 || surface.uploadTileCount > 0)),
    agentSelected: surface.agentSelected === true,
    autoEnabled: surface.autoEnabled === true || verifiedSmart,
    videoSelected: surface.videoSelected === true || verifiedSmart,
  };

  const report = evaluatePreInputControls(snapshot);
  if (!report.ok) {
    throw phaseError(
      'pre-input',
      `Pre-input controls check failed: ${report.failures.join(', ')}`,
      'No generation was submitted. Fix Agent/Auto/Video controls before uploading references or typing the prompt.',
    );
  }
  return report;
}

/**
 * A compact dock can show the first and latest uploads plus an empty slot,
 * without a "more" control. Never count the slot or infer uploads from CSS.
 * Only the picker can prove the full set, using exact labels and the distinct
 * preview sources of the cards acknowledged by this attempt.
 */
function getHiddenImageSources(dock, visibleCount, assets, uploads = []) {
  if (visibleCount >= assets.length || dock.hasCollapsedMoreEntry || dock.strips !== 1
      || dock.busy || uploads.length !== assets.length) return null;
  const sources = new Map();
  for (const [index, asset] of assets.entries()) {
    const upload = uploads[index];
    if (asset.kind !== 'image' || upload?.label !== asset.label || !upload.previewSrc) return null;
    sources.set(asset.label, upload.previewSrc);
  }
  return sources.size === assets.length && new Set(sources.values()).size === assets.length ? sources : null;
}

async function collectMentionPickerReferences(page) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const referenceLists = [...document.querySelectorAll('.lv-select-popup-inner[role="listbox"]')].filter(visible)
      .map((list) => [...list.querySelectorAll('li.lv-select-option[role="option"]')].filter(visible)
        .filter((option) => !option.matches('[aria-disabled="true"], .lv-select-option-wrapper-disabled')))
      .filter((options) => options.length);
    if (referenceLists.length !== 1) return [];
    return referenceLists[0].map((option) => ({
      label: (option.innerText || option.textContent || '').trim(),
      previewSrc: option.querySelector('img[src]')?.getAttribute('src') || null,
    }));
  })()`);
}

// Live (2026-12-01): the compact-dock picker check failed intermittently on a
// busy page while later attempts of the same request passed. Poll longer and
// force frames so the picker list can render; keep the last attempt's facts
// for the failure message.
const MENTION_PICKER_CONFIRM_SECONDS = 6;
let lastMentionPickerCheck = null;

function describeMentionPickerCheck() {
  return lastMentionPickerCheck ? JSON.stringify(lastMentionPickerCheck) : 'none';
}

async function confirmImagesInMentionPicker(page, sources) {
  lastMentionPickerCheck = { expected: sources.size, opened: false, options: null, matched: false, closed: false };
  const before = await collectContentCheckpointSnapshot(page);
  if (!before.surfaceReady || before.menuVisible) {
    lastMentionPickerCheck.blocked = before.surfaceReady ? 'menu-already-open' : 'surface-not-ready';
    return false;
  }
  const opened = await openMentionPickerViaToolbar(page);
  if (!opened?.ok) return false;
  lastMentionPickerCheck.opened = true;
  let matched = false;
  let closed = false;
  try {
    const deadline = Date.now() + MENTION_PICKER_CONFIRM_SECONDS * 1000;
    let poll = 0;
    do {
      const options = await collectMentionPickerReferences(page);
      lastMentionPickerCheck.options = options.map(({ label, previewSrc }) => ({
        label,
        src: !previewSrc ? 'none' : sources.get(label) === previewSrc ? 'same' : previewSrc.split(':')[0],
      }));
      matched = options.length === sources.size
        && new Set(options.map(({ label }) => label)).size === sources.size
        && options.every(({ label, previewSrc }) => sources.has(label) && sources.get(label) === previewSrc);
      if (matched) break;
      poll += 1;
      if (poll % 4 === 0) await forceFrame(page);
      await page.sleep(0.15);
    } while (Date.now() < deadline);
    lastMentionPickerCheck.matched = matched;
  } finally {
    // Clicking the editor closes the toolbar picker without selecting an
    // asset, typing a query or activating the adjacent Generate control.
    for (let round = 0; round < 2; round += 1) {
      if (round > 0) {
        // A modal that mounted while the picker was open takes the editor
        // click on its mask. Close it, then click the editor once more.
        const { dismissed } = await dismissBlockingModals(page);
        if (!dismissed.length) break;
        lastMentionPickerCheck.dismissedModals = dismissed;
      }
      const marker = nextMarker('close-reference-picker');
      const marked = await page.evaluate(`(() => {
        ${buildPromptEditorLocatorScript()}
        const editor = findPromptEditor();
        if (!editor) return false;
        editor.setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
        return true;
      })()`);
      if (!marked) break;
      await page.click(`[${TARGET_ATTR}="${marker}"]`);
      let menuOpen = true;
      const deadline = Date.now() + 1_500;
      do {
        const after = await collectContentCheckpointSnapshot(page);
        if (!after.menuVisible) {
          menuOpen = false;
          closed = after.surfaceReady && after.rawAt === before.rawAt
            && JSON.stringify(after.editorLines) === JSON.stringify(before.editorLines)
            && JSON.stringify(after.observedMentionLabels) === JSON.stringify(before.observedMentionLabels);
          break;
        }
        await page.sleep(0.15);
      } while (Date.now() < deadline);
      if (!menuOpen) break;
    }
    lastMentionPickerCheck.closed = closed;
  }
  return matched && closed;
}

/**
 * Post-input content gate: references + prompt only.
 * Does not reopen preference panels.
 */
export async function runContentCheckpoint(page, agentPrompt, assets, options = {}) {
  const expectations = buildCheckpointExpectations(agentPrompt, assets);
  await closeBlockingModals(page);
  const dock = await collectDockReferenceSnapshot(page);
  const visibleReferenceCount = countVisibleMediaReferences(dock.cards);
  const hiddenImages = getHiddenImageSources(dock, visibleReferenceCount, assets, options.uploads);
  const pickerConfirmed = hiddenImages ? await confirmImagesInMentionPicker(page, hiddenImages) : null;
  const snapshot = await collectContentCheckpointSnapshot(page);
  const chipSourcesMatch = pickerConfirmed === true
    && snapshot.observedMentionSources?.length === expectations.expectedMentions
    && snapshot.observedMentionLabels.every((label, index) =>
      hiddenImages.has(label) && hiddenImages.get(label) === snapshot.observedMentionSources[index]);
  const legacyCollapsed = dock.hasCollapsedMoreEntry === true
    && visibleReferenceCount < expectations.expectedReferences
    && snapshot.mentionCount === expectations.expectedMentions;
  snapshot.referenceCount = chipSourcesMatch || legacyCollapsed
    ? expectations.expectedReferences
    : visibleReferenceCount;
  snapshot.requireSubmitArmed = options.requireSubmitArmed === true;
  const report = evaluateContentCheckpoint(snapshot, expectations);
  if (!report.ok) {
    const diagnostic = {
      failures: report.failures,
      expectedLines: expectations.expectedLines,
      observedLines: snapshot.editorLines,
      expectedMentions: expectations.expectedMentions,
      observedMentions: snapshot.mentionCount,
      expectedReferences: expectations.expectedReferences,
      observedReferences: snapshot.referenceCount,
      pickerConfirmed,
      chipSourcesMatch,
      observedLabels: snapshot.observedMentionLabels,
      rawAt: snapshot.rawAt,
      menuVisible: snapshot.menuVisible,
      picker: hiddenImages ? lastMentionPickerCheck : null,
    };
    throw phaseError(
      'checkpoint',
      `Content checkpoint failed: ${report.failures.join(', ')} (${JSON.stringify(diagnostic)})`,
      'No generation was submitted. Inspect uploaded references and the composed prompt/mentions.',
    );
  }
  return report;
}

export async function collectContentCheckpointSnapshot(page) {
  return page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const editor = findPromptEditor();
    // The composer is usable with either upload contract: the current "+" tile
    // or the legacy persistent file input.
    const surfaceReady = !!editor
      && (
        document.querySelectorAll(${JSON.stringify(FILE_INPUT_SELECTOR)}).length > 0
        || [...document.querySelectorAll(${JSON.stringify(UPLOAD_TILE_SELECTOR)})].some(visible)
      );
    const editorText = editor
      ? (editor.innerText || editor.textContent || '').replace(/\\u00a0/g, ' ')
      : '';
    const editorLines = editor
      ? [...editor.children].flatMap((block) => {
        const clone = block.cloneNode(true);
        clone.querySelectorAll(${JSON.stringify(RICH_MENTION_SELECTOR)}).forEach((mention) => {
          mention.replaceWith(document.createTextNode(mention.innerText || mention.textContent || ''));
        });
        clone.querySelectorAll(
          '[data-rich-placeholder], .rich-placeholder-widget, .document-placeholder-widget, .ProseMirror-separator, .ProseMirror-trailingBreak',
        ).forEach((node) => node.remove());
        clone.querySelectorAll('br').forEach((br) => br.replaceWith(document.createTextNode('\\n')));
        return String(clone.textContent || '').split('\\n');
      })
      : [];
    const observedMentions = editor
      ? [...editor.querySelectorAll(${JSON.stringify(RICH_MENTION_SELECTOR)})]
        .map((node) => ({
          label: (node.innerText || node.textContent || '').replace(/\\s+/g, '').trim(),
          previewSrc: node.querySelector('img[src]')?.getAttribute('src') || null,
        }))
        .filter(({ label }) => label)
      : [];
    const observedMentionLabels = observedMentions.map(({ label }) => label);
    const menuVisible = [...document.querySelectorAll(${JSON.stringify(MENTION_OPTION_SELECTOR)})]
      .some((el) => {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      });
    const submitCandidates = [...document.querySelectorAll(
      'button[class*="submit-button"], button[class*="submit"], button.lv-btn-primary.lv-btn-shape-circle',
    )].filter((el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && rect.width > 0
        && rect.height > 0
        && !el.disabled
        && el.getAttribute('aria-disabled') !== 'true'
        && !el.className.toString().includes('disabled');
    });
    return {
      surfaceReady,
      // Overridden by runContentCheckpoint with the verified reference count.
      referenceCount: 0,
      mentionCount: observedMentionLabels.length,
      observedMentionLabels,
      observedMentionSources: observedMentions.map(({ previewSrc }) => previewSrc),
      rawAt: editorText.includes('@'),
      menuVisible,
      editorLines: editorLines.map((line) => String(line || '')
        .replace(/@/g, '')
        .replace(/[\\u00a0\\u200b\\s]+/g, '')),
      editorTextNormalized: editorText
        .replace(/@/g, '')
        .replace(/[\\u00a0\\u200b\\s]+/g, ''),
      submitEnabled: submitCandidates.length > 0,
    };
  })()`);
}

export function assertSubmitCapabilities(page) {
  const missing = [];
  if (typeof page?.startNetworkCapture !== 'function') missing.push('startNetworkCapture');
  if (typeof page?.readNetworkCapture !== 'function') missing.push('readNetworkCapture');
  if (missing.length > 0) {
    const err = new Error(`Missing page capability for submit: ${missing.join(', ')}`);
    err.phase = 'submit-capture-unavailable';
    err.retryable = false;
    err.nonRetryable = true;
    err.hint = 'Formal submit requires network capture support in the browser driver.';
    throw err;
  }
}

export async function inspectComposerAssetIdState(page, assetId) {
  if (typeof page?.evaluate !== 'function') {
    return { assetIdInComposer: false, assetIdOutsideComposer: false, error: 'page.evaluate unavailable' };
  }
  return await page.evaluate(`(() => {
    ${buildPromptEditorLocatorScript()}
    const assetId = ${JSON.stringify(String(assetId || ''))};
    if (!assetId) return { assetIdInComposer: false, assetIdOutsideComposer: false };

    const editor = findPromptEditor();
    if (!editor) {
      return {
        assetIdInComposer: false,
        assetIdOutsideComposer: false,
        error: 'prompt editor not found',
      };
    }
    const editorText = editor ? (editor.innerText || editor.textContent || '') : '';
    const assetIdInComposer = editorText.includes(assetId);

    let assetIdOutsideComposer = false;
    const candidates = [...document.querySelectorAll('div, p, span, li')];
    for (const el of candidates) {
      if (editor && editor.contains(el)) continue;
      if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
      const text = el.innerText || el.textContent || '';
      if (text.includes(assetId)) {
        if (!el.contains(editor)) {
          assetIdOutsideComposer = true;
          break;
        }
      }
    }

    return {
      assetIdInComposer,
      assetIdOutsideComposer,
    };
  })()`).catch(() => ({ assetIdInComposer: false, assetIdOutsideComposer: false, error: 'evaluate failed' }));
}

/**
 * Click the visible generate control only after a green checkpoint and verify
 * server reception via SSE ACK matching canonical assetId.
 */
export async function submitPreparedGeneration(page, canonicalOrAssetId, options = {}) {
  const assetId = (
    typeof canonicalOrAssetId === 'string'
      ? canonicalOrAssetId
      : (canonicalOrAssetId?.assetId || options?.assetId || '')
  );
  if (!assetId) {
    const err = new Error('assetId is required for submit ACK validation');
    err.phase = 'submit';
    err.retryable = false;
    err.nonRetryable = true;
    err.hint = 'Ensure canonical assetId is passed to submitPreparedGeneration.';
    throw err;
  }

  // 1. Page capabilities check for submit
  assertSubmitCapabilities(page);
  // A modal mounted after the checkpoint would take the generate click on its
  // mask. Nothing has been sent yet, so a stuck modal fails as not submitted.
  await closeBlockingModals(page);

  // 2. Start network capture for conversation endpoint
  const captureStarted = await page.startNetworkCapture(JIMENG_CONVERSATION_PATH).catch(() => false);
  if (!captureStarted) {
    const err = new Error('Network capture could not be started for conversation submit ACK');
    err.phase = 'submit-capture-unavailable';
    err.retryable = false;
    err.nonRetryable = true;
    err.hint = 'Network capture is required before clicking submit to verify server receipt.';
    throw err;
  }

  // 3. Clear/drain pre-click network capture entries
  let drainedEntries;
  try {
    const raw = await page.readNetworkCapture();
    if (!Array.isArray(raw)) {
      throw new Error('network capture drain returned a non-array payload');
    }
    drainedEntries = raw;
  } catch (drainErr) {
    const err = new Error(`Pre-click network capture drain failed: ${drainErr.message || drainErr}`);
    err.phase = 'submit-capture-unavailable';
    err.retryable = false;
    err.nonRetryable = true;
    err.hint = 'Network capture could not be drained before clicking submit. Check browser driver capabilities.';
    throw err;
  }

  // A delayed response from a prior proven-not-sent retry may arrive before
  // the next click. Never discard matching evidence and click again.
  const normalizedDrainedEntries = drainedEntries.map(normalizeCaptureEntry);
  if (normalizedDrainedEntries.some((entry) => entry.captureMalformed)) {
    const err = new Error('Pre-click network capture drain contained malformed entries without a usable URL');
    err.phase = 'submit-capture-unavailable';
    err.retryable = false;
    err.nonRetryable = true;
    err.hint = 'Network capture returned malformed data before clicking submit. Check browser driver compatibility.';
    throw err;
  }
  const priorEndpointEntries = normalizedDrainedEntries.filter((entry) => (
    isConversationUrl(entry.url)
  ));
  if (priorEndpointEntries.length > 0) {
    const priorAck = classifySubmitAck({
      entries: priorEndpointEntries,
      assetId,
      timedOut: true,
    });
    if (priorAck.kind === 'confirmed') {
      return {
        accepted: true,
        confirmation: 'ack_confirmed',
        threadId: priorAck.threadId || '',
        conversationId: priorAck.conversationId || '',
        submitRequestCount: priorAck.matchingRequestCount || 1,
      };
    }

    const err = new Error(`JIMENG_SUBMIT_UNCONFIRMED: Conversation endpoint evidence appeared before the next submit click (${priorAck.reason || priorAck.kind})`);
    err.phase = 'submit-unconfirmed';
    err.retryable = false;
    err.nonRetryable = true;
    err.hint = 'A previous submit attempt may have reached the server. Do not click again or automatically retry.';
    throw err;
  }

  // 4. Locate and mark submit button
  const marker = nextMarker('submit');
  const marked = await page.evaluate(`(() => {
    const visible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && rect.width > 0
        && rect.height > 0;
    };
    const candidates = [...document.querySelectorAll(
      'button[class*="submit-button"], button[class*="submit"], button.lv-btn-primary.lv-btn-shape-circle'
    )].filter((el) => (
      visible(el)
      && !el.disabled
      && el.getAttribute('aria-disabled') !== 'true'
      && !String(el.className || '').includes('disabled')
    ));
    if (candidates.length === 0) return { ok: false, count: 0 };
    candidates.sort((a, b) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      return (br.bottom - ar.bottom) || (br.right - ar.right);
    });
    candidates[0].setAttribute(${JSON.stringify(TARGET_ATTR)}, ${JSON.stringify(marker)});
    return { ok: true, count: candidates.length };
  })()`);

  if (!marked?.ok) {
    const err = new Error('Could not locate an enabled Jimeng generate/submit control after checkpoint');
    err.phase = 'submit-button-missing';
    err.retryable = true;
    err.nonRetryable = false;
    err.hint = 'Checkpoint passed but formal submission is blocked until the generate button is visible and enabled.';
    throw err;
  }

  // 5. Click the submit button (unconditional Escape removed; capture click error)
  let clickError = null;
  try {
    await page.click(`[${TARGET_ATTR}="${marker}"]`);
  } catch (clickErr) {
    clickError = clickErr;
  }

  // 6. Keep the destructive capture buffer intact for the full ACK window.
  // DOM polling only preserves the latest fallback state; it cannot prove the
  // SSE stream has completed, so it must not shorten the network wait.
  const requestedTimeoutMs = Number(options.timeoutMs ?? 15_000);
  const requestedPollIntervalMs = Number(options.pollIntervalMs ?? 500);
  const timeoutMs = Number.isFinite(requestedTimeoutMs)
    ? Math.max(0, requestedTimeoutMs)
    : 15_000;
  const pollIntervalMs = Number.isFinite(requestedPollIntervalMs)
    ? Math.max(50, requestedPollIntervalMs)
    : 500;
  const deadline = Date.now() + timeoutMs;
  let pageState = null;

  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    try {
      await page.sleep(Math.min(pollIntervalMs, remainingMs) / 1000);
    } catch (sleepErr) {
      const err = new Error(`Submit ACK wait failed after the generate click: ${sleepErr.message || sleepErr}`);
      err.phase = 'submit-unconfirmed';
      err.retryable = false;
      err.nonRetryable = true;
      err.hint = 'The paid submit state is unknown after the click. Do not automatically retry.';
      throw err;
    }
    pageState = await inspectComposerAssetIdState(page, assetId);
  }

  let capturedEntries;
  try {
    const raw = await page.readNetworkCapture();
    if (!Array.isArray(raw)) {
      throw new Error('network capture read returned a non-array payload');
    }
    capturedEntries = raw;
  } catch (readErr) {
    const err = new Error(`Network capture read failed after submit click: ${readErr.message || readErr}`);
    err.phase = 'submit-unconfirmed';
    err.retryable = false;
    err.nonRetryable = true;
    err.hint = 'Request may have been sent, but network capture could not be read. Do not automatically retry.';
    throw err;
  }

  // 7. Classify the one-shot capture. A pending or malformed response is
  // unconfirmed at this point and must never enter the automatic retry path.
  if (!pageState) {
    pageState = await inspectComposerAssetIdState(page, assetId);
  }
  let finalAck;
  try {
    finalAck = classifySubmitAck({
      entries: capturedEntries,
      assetId,
      timedOut: true,
      pageState,
    });
  } catch (classifyErr) {
    const err = new Error(`Submit ACK classification failed after the generate click: ${classifyErr.message || classifyErr}`);
    err.phase = 'submit-unconfirmed';
    err.retryable = false;
    err.nonRetryable = true;
    err.hint = 'The paid submit state is unknown after the click. Do not automatically retry.';
    throw err;
  }

  if (finalAck.kind === 'confirmed') {
    return {
      accepted: true,
      confirmation: 'ack_confirmed',
      threadId: finalAck.threadId || '',
      conversationId: finalAck.conversationId || '',
      submitRequestCount: finalAck.matchingRequestCount || 1,
    };
  }

  if (finalAck.kind === 'rejected') {
    const err = new Error(`JIMENG_SUBMIT_REJECTED: Server rejected conversation request (code: ${finalAck.errorCode}, msg: ${finalAck.errorMsg || 'none'}, http: ${finalAck.httpStatus ?? 'unknown'})`);
    err.phase = 'submit-rejected';
    err.retryable = false;
    err.nonRetryable = true;
    err.errorCode = finalAck.errorCode;
    err.errorMsg = finalAck.errorMsg;
    err.hint = `Server rejected the generation request: ${finalAck.errorMsg || 'rejected'}. Do not automatically retry.`;
    throw err;
  }

  if (finalAck.kind === 'not_sent') {
    const err = clickError
      ? new Error(`JIMENG_SUBMIT_NOT_SENT: Submit click threw error (${clickError.message || clickError}), no conversation request was sent, and prompt remains in composer`)
      : new Error('JIMENG_SUBMIT_NOT_SENT: Submit click did not trigger a conversation request and prompt remains in composer');
    err.phase = 'submit-not-sent';
    err.retryable = true;
    err.nonRetryable = false;
    err.hint = 'Submit click did not produce a network request. Safe to retry with a fresh workspace.';
    throw err;
  }

  const err = new Error(`JIMENG_SUBMIT_UNCONFIRMED: ${finalAck.reason || 'Conversation request or page state could not be confirmed safely'}`);
  err.phase = 'submit-unconfirmed';
  err.retryable = false;
  err.nonRetryable = true;
  err.hint = 'Generation state is uncertain. Do not automatically retry to avoid duplicate charges; check workspace status manually.';
  throw err;
}

export function normalizePromptValidationLines(value) {
  return normalizeCheckpointLines(value);
}

export function normalizePromptValidationText(value) {
  return normalizeCheckpointText(value);
}

export {
  buildCheckpointExpectations,
  evaluateContentCheckpoint,
  evaluatePreInputControls,
  evaluatePreparationCheckpoint,
} from './checkpoint.js';

async function waitForPreferenceTooltipClosed(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await probeJimengAgentSurface(page)).autoPopupOpen) return true;
    await page.sleep(0.1);
  }
  return false;
}

function phaseError(phase, message, hint = 'Inspect the visible Jimeng workspace and retry.', failedAssetIndex) {
  const err = new Error(message);
  err.phase = phase;
  err.hint = hint;
  if (Number.isInteger(failedAssetIndex)) err.failedAssetIndex = failedAssetIndex;
  return err;
}

function normalizePreparationError(err, fallbackFailedAssetIndex) {
  if (err && typeof err === 'object' && typeof err.message === 'string') {
    return {
      message: err.message,
      hint: typeof err.hint === 'string' ? err.hint : 'Inspect the visible Jimeng workspace and retry.',
      phase: typeof err.phase === 'string' ? err.phase : 'surface',
      failedAssetIndex: Number.isInteger(err.failedAssetIndex)
        ? err.failedAssetIndex
        : fallbackFailedAssetIndex,
      retryable: err.retryable !== false && !err.nonRetryable,
    };
  }
  return {
    message: describeError(err),
    hint: 'Inspect the visible Jimeng workspace and retry.',
    phase: 'surface',
    failedAssetIndex: fallbackFailedAssetIndex,
    retryable: true,
  };
}

function describeError(err) {
  if (err instanceof Error && err.message) return err.message;
  return String(err ?? 'unknown error');
}

function nextMarker(prefix) {
  return `jimeng-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
