# my-opencli

Personal OpenCLI plugins, installed via the official plugin mechanism.

## v0.1.92

- `slack-image generate` and `wait` no longer time out when an image arrives after the single Thread refresh was already spent. On 2026-12-24 a request timed out after 301s with `DM reports 2 replies; Thread displayed 0`, although Slack timestamps put the image reply 137 seconds after the prompt and a separate `wait` fetched it in 21 seconds. When the original DM message still shows more replies than the Thread for a full poll after the refresh, the plugin now reopens the DM and the same Thread, as `wait` does, at most once every 45 seconds. The 300-second reply limit is unchanged, and it never resends or switches to another message.
- The stall is reproduced in fixtures, with the Thread panel both stuck and closed; it has not been caught again live. All six plugins are aligned at `0.1.92`; only `slack-image` behavior changes. Update the installed plugins on Hub and refresh the command catalog.

## v0.1.91

- `slack-image generate` and `wait` recover earlier when the original DM shows replies missing from the Thread. After a full poll without progress the plugin revisits the original permalink and can refresh once. Persistent discrepancies are reported in the timeout hint. It never resends or switches to another message.
- Local validation: 72 test files, 1314 tests passed. Two read-only `wait` calls on previously generated images retrieved files with the expected SHA-256 hashes. The intermittent stall was reproduced in fixtures rather than the live rerun.
- All six plugins are aligned at `0.1.91`; only `slack-image` behavior changes. Update the installed plugins on Hub and refresh the command catalog.

## v0.1.90

- `jimeng-agent video` closes promotion modals that cover the Agent composer. On 2026-12-03 Jimeng began showing a closable full-screen promotion (`桌面端全能画布、本地 Agent 、直连本地文件夹` / `立即体验`) a few seconds after each load. Only the browser profile remembers that it was closed, so the Hub automation profile, which never closed it, saw it after every reload. Its mask took the editor click that closes the reference picker, so every submission with three or more images failed the content checkpoint with `referenceCount, noMentionMenu` (`pickerConfirmed: false`, `menuVisible: true`), and an earlier click could also miss the preference card. Nothing was submitted and no credits were spent.
- The command now closes a visible Arco modal by its own close icon (Escape as fallback) at the start of each attempt, after uploads, before the content checkpoint, when the reference picker stays open, and before the generate click. A modal that holds the composer or a file input is left alone. If a step fails while such a modal is open, the command closes it and restarts once from a fresh reload without using `--retry`; it never does this after the submit step has started. A modal that cannot be closed fails as not submitted with the dialog text. The content checkpoint failure now includes the picker check (opened, options, matched, closed).
- Verified with full repository validation and the Vitest suite (72 test files, 1310 tests), and live in a local foreground profile with the promotion re-enabled: a three-image `--submit 0` run prepared with `checkpointOk: true` and `retryUsed: 0`, and the profile then recorded the promotion as closed. All six plugins are aligned at `0.1.90`; only `jimeng-agent` behavior changes. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.89

- `slack-image generate` no longer refuses prompts that contain quotes. Slack's web composer rewrites straight and curly quotes and apostrophes as text is typed: on 2026-12-03 in the automation DM, `大字“哈尔滨站”与"长白山"` became `大字“哈尔滨站“与”长白山“` and `don't` became `don’t`, while `「」`, `--`, `—`, `...` and `…` stayed unchanged. The composer check compared the text exactly, so every prompt with a quote or apostrophe stopped before Send with `The Slack composer no longer held exactly this run's prompt and attachments.`, and the hint wrongly blamed concurrent requests in the same DM. The check now treats `"`, `'`, `‘`, `’`, `“` and `”` as the same character at every stage (typing, attachment marking, readiness and the final check-and-click). The prompt is typed unchanged, so the sent message shows Slack's quote marks.
- Any other composer difference still stops before Send, and the error now names the first differing character with code points and nearby text, e.g. `at character 4: expected "站" U+7AD9, Slack shows "长" U+957F`. Unexpected attachments get their own message. The hint keeps `No message was sent.` and mentions running one request per DM at a time only as the fix for a draft that belongs to another request.
- Verified with full repository validation and the Vitest suite (72 test files, 1302 tests), including replays of both observed rewrites through the whole send path; live Slack verification pending Hub upgrade to `0.1.89`. All six plugins are aligned at `0.1.89`; only `slack-image` behavior changes. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.88

- `jimeng-agent` pins explicit model identifiers in the Agent prompt header for `seedance2.0_vip` and `seedance2.0fast_vip` (e.g. ``模型标识参数必须严格设置为 `seedance2.0fast_vip` `` and prohibiting fallback to non-VIP identifiers). On live Jimeng Agent turns (2026-12-03), the weaker parenthetical `(必须使用 Seedance2.0 Fast VIP 模型）` was ignored and Jimeng submitted ordinary `Seedance2.0 Fast` instead.
- `jimeng-agent status` now returns a `reply` field containing the clipped assistant/card reply text (excluding the user prompt) on conversation records, so callers can inspect the model and queue message Jimeng rendered instead of seeing only the prompt prefix in `text`.
- Verified with full repository validation and Vitest suite; live Jimeng verification pending Hub upgrade to `0.1.88`. All six plugins are aligned at `0.1.88`; only `jimeng-agent` behavior changes. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.87

- `jimeng-agent` proves each prompt line break landed. It counts the editor's breaks before and after each Shift+Enter, waits up to 2 seconds with forced frames, presses again only when the count did not move, and stops before submitting if a break never lands. Before, a busy page could swallow the header breaks while the old check still passed, so the prompt failed `lineStructure` only at the content checkpoint. The compact-dock picker check now polls up to 6 seconds with forced frames, and its failure message says whether the picker opened, matched and closed.
- `jimeng-agent status --download 1` waits up to 5 minutes for the official download. The 下载 button fetches the whole MP4 in page script before Chrome sees a blob download. On a slow CDN an 11.6 MB video took 4.8 minutes, and a later retry of the same video did not land within 5 minutes, so the old 30-second wait reported `No download matched` while the file was still coming. Give the whole command a browser budget above the wait, e.g. `OPENCLI_BROWSER_COMMAND_TIMEOUT=420`; the 60-second default ends it first. A download that still misses the wait is collected by running `status` again; nothing is resubmitted.
- Verified live in the local foreground: before the line-break fix, 9 of 13 batch submissions failed preparation (6 `lineStructure`, 2 picker checks, 1 without a recorded reason); with it, the next 19 submissions all prepared on the first try. The longer download wait has run live only on downloads that finished within 21 seconds. All six plugins are aligned at `0.1.87`; only `jimeng-agent` behavior changes. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.86

- `jimeng-agent` handles Jimeng's credit confirmation card. `video --max-credits N` and the new `confirm --asset-id ID --max-credits N` act only on the card in the record that carries this submission's asset ID. They click `全部生成` at most once, and only when the card offers one video for N credits or fewer; then they wait for the queue signal. Results report `generation` (`queued`, `card_pending`, `over_budget`, `card_mismatch`, `click_unverified`, `unknown`), `credits` and `card-clicked`; `unknown` adds `generation-detail`. Nothing is resubmitted. While waiting, the plugin takes small screenshots, because Chrome stops rendering a covered automation window and Jimeng then never shows the newest record.
- `jimeng-agent status` finds a 16-hex asset ID through its conversation record, because the header history search does not index Agent turns. It reports `ready`, `generating`, `card_pending`, `cancelled`, `failed` or `unknown` with `source: conversation`, and downloads ready videos through the official button (`download-variant: official-button`, `AIGC` tag kept). Other search keys still use the history search. `video` accepts a caller-supplied `--asset-id`, and stops before uploading if earlier reference media cannot be cleared.
- Verified live in the local foreground: a 54-credit card was left alone with `--max-credits 0`, clicked once and queued with `--max-credits 54`, then reported as generating, ready and officially downloaded. All six plugins are aligned at `0.1.86`; only `jimeng-agent` behavior changes. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.85

- `slack-image` restores its own hidden tab whenever an unresolved Thread poll needs it, including a matched panel that has stopped updating. After activation it lets Slack render and verifies the panel again before deciding to navigate or refresh. This fixes missed foreground recovery during same-profile concurrent runs without adding clicks, tabs, resends or refreshes.
- All six plugins are aligned at `0.1.85`; only `slack-image` behavior changes. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.84

- `slack-image` can still open the original message's Thread if the reply button appears after the first hover and navigation fallback. A hover that does not find a button no longer counts as a click. The plugin still clicks the Thread button at most once and does not open more tabs or resend the prompt.
- All six plugins are aligned at `0.1.84`; only `slack-image` behavior changes. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.83

- `slack-image generate` adds a searchable asset UUID above a separator, then opens the Thread from the matching message in the original tab. It checks the Thread panel even if the address bar stays on the DM. Navigation and at most one Thread refresh are fallbacks; the prompt is never resent.
- All six plugins are aligned at `0.1.83`. This release retains the reviewed `jimeng-agent` behavior from `0.1.82`. Update the installed plugins on Hub and refresh the command catalog.

## v0.1.82

- `slack-image generate` now gives the original tab up to 30 seconds to confirm the send, then reloads it once if needed and checks for up to 30 more seconds. It does not open another tab or resend. The overall command and image-reply time limits are unchanged.
- All six plugins are aligned at `0.1.82`; only `slack-image` behavior changed. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.81

- `slack-image generate` confirms Slack sends in the original tab. It checks for up to 15 seconds, reloads the verified DM once if needed, and checks for up to 15 more seconds. If it still cannot confirm the send, it reports an unknown result without opening another tab or resending the prompt.
- Verified all three outcomes in parallel with an isolated Chrome profile, with one tab per task. All six plugin versions are aligned at `0.1.81`; only `slack-image` behavior changed. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.80

- `slack-image generate` gives its separate read-only confirmation tab up to 24 seconds to inspect messages after navigation. Slow navigation no longer consumes that window. If the verified DM history is still stale, the plugin can refresh the confirmation tab once without touching the sending tab or resending the prompt.
- Verified with two parallel slow navigations in an isolated Chrome profile: both confirmations succeeded. All six plugin versions are aligned at `0.1.80`; only `slack-image` behavior changed. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.79

- If the verified Slack Thread still shows no image near the deadline, `slack-image` refreshes that Thread once to catch replies missing from the live page. The 8-second polling and 300-second reply limit are unchanged. No prompt is resent.
- Check that the requested Bot DM is ready after navigation, rather than spending the readiness budget during navigation. DM verification errors now distinguish a workspace or conversation mismatch from missing Bot controls.
- All six plugin versions are aligned at `0.1.79`. Only `slack-image` behavior changed. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.78

- `slack-image generate` now uses the same ephemeral tab allocation as `chatgpt-agent ask`: overlapping requests get separate tabs, and later requests can reuse idle tabs. On Hub, concurrency remains subject to the profile's configured limit. Use different Bot DMs for parallel tests; prepare requests to the same Slack account and DM one at a time because Slack syncs that draft across tabs.
- Clear stale composer text and attachments before preparing a request. Stop if another draft is detected during preparation. Send at most once; when the sending tab does not show the message, confirm the exact request in a separately leased tab without modifying the sending tab. Recover a sent request with `wait`, not a second send.
- Verified tab isolation and reuse with an isolated browser fixture, and downloaded images from two existing Slack Threads in parallel without sending a message to real Slack. Align all six plugin versions at `0.1.78`; only `slack-image` behavior changes. Update the installed plugin on Hub and refresh the command catalog.

## v0.1.77

- Fix `slack-image` missing an image reply that Slack had already posted. A tab can show a different Thread in the side panel while the address and reply button are correct, so the old wait only re-clicked until its 300-second limit. The plugin now opens the exact Thread URL, clicks the reply button once, and reloads that exact URL once if another Thread is still shown. The 8-second polling and 300-second reply limit are unchanged, and the prompt is never resent.
- Check the composer before `slack-image generate` clicks Send. In one page task it verifies the visible tab, DM, account, draft, attachments and exactly one enabled Send button, then clicks at most once. If a check fails it sends nothing and reports why. It never overwrites a draft it did not create, and re-enters its own unchanged draft at most once before uploading attachments. The page state behind the earlier "Send not ready" timeout could not be reproduced, so this is a fail-closed guard, not a proven root-cause fix.
- Verified with read-only `slack-image wait` on two earlier failing Threads, three runs each: all succeeded in 16-19 seconds with identical image hashes per Thread, each recovering through the reload. A read-only inspection of a real Bot DM passed the new composer checks. No Slack message was sent, and Send recovery is covered by unit tests only.
- All six plugin versions are aligned at `0.1.77`. Only `slack-image` behavior changed. Update the installed plugin on Hub and refresh the command catalog; no Hub, CLI or Bridge upgrade is required.

## v0.1.76

- Fix `jimeng-agent video` failing on native input when a status check leaves the history tab selected. The plugin selects only its own hidden Generate tab and verifies the workspace and visibility before continuing; it does not look for a similarly named tab or replay a submission.
- Verified with two local fixture tabs through the real OpenCLI Browser Bridge: navigating back to the leased URL alone left the draft hidden; after the fix, native input reached the draft and the history tab stayed untouched. No Jimeng generation was submitted for this check.
- All six plugin versions are aligned at `0.1.76`. Only Jimeng Generate behavior changed. Update the installed plugin on Hub and refresh the command catalog; no Hub, CLI or Bridge upgrade is required for this fix.

## v0.1.75

- Add browser-only `slack-image generate` and `wait`. Both use the Slack account signed in to the selected Chrome profile, without a Slack App, token configuration or cookie export. `wait` recovers images from the target Bot's first image-bearing reply in the original thread without sending a message. Omit `--op` on Hub; use the execution resources instead.
- Fix `jimeng-agent video` rejecting five-image drafts when the compact dock shows only two previews. Where the image count is short and there is no explicit “more” entry, verify the picker labels and preview sources against this run's uploads and the prompt's rich mentions. Recheck after upload settling and stop automatic retries on explicit moderation rejection.
- Align all six plugins at `0.1.75`. Local live checks covered Jimeng five-image preparation without submission and Slack recovery from an existing thread, not a fresh Slack send or a production Hub run. Explicitly update installed plugins on Hub, add `slack-image` to the target instance, and refresh the command catalog. No Hub code change is needed.

## v0.1.73

- Fix generated-image native-download compatibility: arm the Chrome waiter before activating `Download`, accept a direct image receipt, or wait for an asynchronously populated menu and click only the exact single-image item. Recognize a unique expanded portal menu without `aria-controls`; never select a series/bulk download.
- Replace raw whitespace-scope attribute matching with normalized message-ID token selectors. Rediscover a same-identity preview before activation; preserve its proven source when opening the viewer unmounts the gallery. Completed files survive the one allowed conversation remount, without resending a prompt.
- Stop the sequence after an unconfirmed download so a late receipt cannot be counted as a different image. Image bytes still stay in native Chrome downloads; no Base64 fallback or daemon-limit change.
- Wait up to 30 seconds for a scoped gallery to mount before attempting one conversation remount. Real remote pages expose message placeholders before their generated images; the old ~6-second window could reset that loading prematurely.
- Add read-only `chatgpt-agent inspect` metadata diagnostics and `chatgpt-agent images` recovery with explicit conversation/message IDs and image count. Image-export failures now retain those recovery identifiers. Neither command sends a prompt, modifies a draft, or regenerates an image.
- Classify SSE arm failures using safe fixed diagnostic tokens (`method-not-found`, `arm-timeout`, `resource-gone`, `target-detached`, `unknown`) without returning raw browser errors or URLs. This improves diagnosis; it does not bypass an incomplete response or claim that every search-capture failure is fixed.
- Align all five plugin versions at `0.1.73`; other plugins' business logic and the OpenCLI `.6` / published Bridge `1.0.39` pairing are unchanged. Update persisted Hub plugins explicitly; a plugin-only fix does not require rebuilding the Hub image.
- Verification: remote ordinary QA and official-source search passed; recovery from existing remote conversations downloaded one `1536×1024` single image, three distinct `1672×941` images (including the formerly missing first image), and one `1672×941` edited image. All five Chrome receipts and local file hashes were checked without regeneration. A new multi-image ask and a new edit ask stopped **before submission** with `PAGE_BROKEN` during the bounded smoke run; their fresh-generation end-to-end path is not claimed as passed.

## v0.1.72

- Align all five plugin versions at `0.1.72`; only ChatGPT image download logic changes.
- Replace generated-image Blob/Base64 export with real browser file downloads: select each current-turn gallery image, open its viewer, choose `Download` → `Download image`, wait for Chrome completion and collect the receipt-proven file into `--op`. Image bytes no longer traverse the daemon request or response. No Base64 fallback and no daemon size-limit increase.
- Use protocol message IDs and ordered gallery controls; never enumerate the viewer's history-wide image rail as output. Preserve completed files on partial failure and allow one bounded conversation remount without resubmitting a prompt.
- Handle zero-layout virtualized galleries, select each exact source inside the viewer and verify its decoded full image before downloading. Do not trust main-gallery selection or count a stale/repeated preview as another image.
- Require forked OpenCLI `2.0.2-fengwk.6` or later for the ancestor-overlay click repair. Older versions can report a successful click without activating the button; update the CLI as well as the persisted Hub plugin. Browser Bridge `1.0.39` is unchanged.
- Live-verified three native Chrome download receipts and three distinct `1672×941` PNGs (`2,656,621`, `2,416,232`, `2,731,298` bytes), copied into the managed output directory without generating new images.

## v0.1.71

- Align all five plugin versions at `0.1.71`; retain the Jimeng fixes through `v0.1.70`. Only ChatGPT image-export logic changes in this release.
- Export every image in the current turn's `Generated images` side rail instead of only the selected main preview. Preserve order and exclude history/user uploads; handle lazy side-rail blobs using decoded image dimensions.
- Wait for the protocol-reported image count within the existing time budget. Report incomplete exports explicitly, preserve downloaded files, and permit one conversation remount without resubmitting the prompt. Reuse saved files by SHA-256 across that recovery.
- Keep image inspection in the page: commands carry Blob/HTTP URLs or an inline image digest, never the image's Base64 contents. No Hub or OpenCLI daemon body-limit changes are required. Input attachments still use Hub multipart upload and path-based native CDP upload.
- Live-verified a three-image production prompt end to end: three protocol images and three full-size `1672×941` image exports. File downloads may additionally contain copies of those same images; file count is not image count.
- Update installed plugins explicitly on Hub; publishing this release does not update persisted plugin code.

## v0.1.70

- Align all five plugin versions at `0.1.70`; only the shared `jimeng-agent` model prompt changes.
- Add the requested legacy-compatibility notice to `seedance2.0fast` and `seedance2.0`: the model may be absent from the latest model list, but the Agent must pass the exact identifier unchanged. Keep each notice tied to its selected model and preserve the prohibition on substituting VIP or other models.
- Correct the `seedance2.0` display name from Fast to the regular model. Preserve prompt-body content, asset-id and blank-line layout across Generate and both Canvas contracts.
- Keep the existing per-line native-text insertion and explicit line breaks. Batching multiline text between mentions is deferred until newline rendering and caret placement are verified; no input-path or submit-policy change ships here.

## v0.1.69

- Align all five plugin versions at `0.1.69`; only `jimeng-agent` page logic changes.
- Fix rich-reference insertion falsely failing after a successful picker click: current Jimeng uses `.node-referenceMentionTag` instead of `.node-reference-mention-tag`. Recognize both chip roots consistently in commit checks, caret targeting, leftover-query cleanup, diagnostics and content checkpoints.
- Preserve exact mention order/count and raw-query/menu checks. Do not replace chip matching with generic non-editable-node matching, which also includes placeholder widgets.
- Live-verified the complete V01 draft with six image references and its full prompt: content checkpoint passed with zero retries. This verification used `submit=0`; no generation was submitted and formal submission on Hub remains unverified.
- Update installed plugins explicitly on Hub; publishing this release does not update persisted plugin code.

## v0.1.68

- Align all five plugin versions at `0.1.68`; only `jimeng-agent` changes its page logic this release.
- Fix the Jimeng AI-Agent prompt-composer clear false failure (`retained content after keyboard clear`): Jimeng migrated the composer placeholder from the legacy `rich-placeholder` markup to a `data-document-placeholder` paragraph containing a `.document-placeholder-widget` span, which the adapter misread as real input (36 text characters + 1 false mention node) and aborted every prepare before any submission.
- Filter only the placeholder widget in the affected composer paths (clear state, prompt caret end point, content checkpoint). A `data-document-placeholder` paragraph that also holds real prompt text or `@图片N` mention chips still counts as non-empty, so no clear-safety check is relaxed.
- Verified against the live Jimeng page (an empty composer now reads `0 text / 0 mention`) and by regression tests reproducing both placeholder DOM shapes; real-text and mention fixtures still fail the clear check as before.

## v0.1.67

- Align all five plugin versions at `0.1.67`; other plugin business logic is unchanged.
- Enrich each `douyin-ext user-videos` item with creation time, short title, raw description, author, duration in milliseconds, dimensions, cover, music, and comment/favorite/share counts using the existing single-page request.
- **Output correction:** missing or invalid engagement counts and duration now return `null`, not a fabricated `0`; real zero counts remain `0`. Keep IDs as strings and preserve pagination and image-gallery flags.
- Mark the known platform description-truncation notice without claiming complete captions or trustworthy playback counts.
- Update installed plugins explicitly; rebuilding the Hub image alone does not update persisted plugin code.

## v0.1.66

- Align all five plugin versions at `0.1.66`, including the `utils scrape` output-directory fix and the Douyin filename fix already integrated on main.
- Add optional `utils scrape --op <directory>` for all saved artifacts: markdown/links, screenshots, and direct media. Without `--op`, keep using the system temporary `opencli-scrape/` directory and preserve existing inline text and long-content behavior.
- OpenCLI Hub can discover `op` in the command manifest and inject its per-execution resource directory. After updating installed plugins and refreshing the Catalog, callers omit `--op`; files become available through execution `resources` without Hub, CLI, or extension changes.
- An invalid or unwritable output directory fails explicitly instead of falling back to temporary storage. Existing explicitly selected directory permissions are preserved.
- Keep Douyin download filenames within 255 UTF-8 bytes while preserving complete video IDs, extensions, collision counters, and whole Unicode code points.
- ChatGPT attachment reliability findings and the deferred Gemini WebChannel adaptation are not addressed by this release.

## v0.1.65

- Align all five plugin versions at `0.1.65`, retaining the Douyin cursor pagination shipped in `v0.1.64`.
- Fix ChatGPT modern composer uploads, assistant-turn file scoping, resource-row downloads, and download waiter ordering.
- Export modern generated-image galleries even when loaded previews have zero layout size. Match protocol message IDs to avoid exporting historical or uploaded images, with one bounded conversation remount retry.
- Live-verified ChatGPT text, continuation, attachments, CSV downloads, and generated/edited image exports.
- **Gemini remains on the legacy StreamGenerate implementation.** The newer `processSession` WebChannel is not supported in this release; live requests returned `400 FAILED_PRECONDITION`, so successful response decoding could not be verified. Experimental host/extension changes are not included or required by this release.

## Plugins

| Name | Path | Description |
|------|------|-------------|
| `utils` | `packages/utils` | Host-Chrome utilities; `opencli utils scrape` fetches pages in the background by default with my-mcp HTML/markdown cleaning |
| `chatgpt-agent` | `packages/chatgpt-agent` | Protocol-stream ChatGPT agent (HTTP-stream text/sources + WS image/file messages, sequential upload, DOM file download, official-style image export) |
| `douyin-ext` | `packages/douyin-ext` | Douyin video downloader (in-page read-only metadata fetch + Node streaming MP4 download, bypassing third-party extensions) |
| `gemini-agent` | `packages/gemini-agent` | Protocol-stream Gemini agent (StreamGenerate text/images, sequential upload, native generated-image download) |
| `jimeng-agent` | `packages/jimeng-agent` | Jimeng Agent video drafts on Generate and AI Canvas (checkpointed prepare/`--submit`, exact resource correlation, status search, official download) |
| `slack-image` | [`packages/slack-image`](packages/slack-image/README.md) | Slack Bot DM image generation and editing, with original-thread recovery and downloads |

## Requirements (fork)

These plugins **require an OpenCLI fork**, not stock upstream alone:

| Component | Minimum | Current verified release | Why |
|-----------|---------|--------------------------|-----|
| Node.js | **`>=20.18.1`** | `24.14.0` | Matches OpenCLI and Cheerio runtime engines |
| CLI (`@jackwener/opencli`) | **`>=1.8.7`** (shared baseline; per-plugin floors below) | package `2.0.2-fengwk.6` (git tag `fork-v2.0.2-fengwk.6`) | Browser window/session controls, network/frame APIs, SSE/WS capture, hardened file input, `Arg.repeatable`, full Hub catalog export |
| Browser Bridge / Extension | **`>=1.0.32`** (shared baseline) | published paired Extension **`1.0.39`** | Browser/frame/CDP/SSE/WS capture, tab-scoped downloads, and context-scoped adapter tab reclamation |

`chatgpt-agent ask` requires fork CLI `>=2.0.2-fengwk.6` for reliable native image activation and Browser Bridge `>=1.0.35` for HTTP SSE capture and scoped composer submission. `douyin-ext download` requires CLI `>=2.0.2-fengwk.1`; use the current paired release above for OpenCLI Hub, which additionally requires `list --manifest`. Other plugins retain their existing compatibility floors; each manifest entry declares its own minimum.

Minimum ranges are the compatibility floor; the release columns name the paired fork Release used for repository checks, not proof of a remote deployment. Package version (`2.0.2-fengwk.6`) and git tag (`fork-v2.0.2-fengwk.6`) are related but not the same string — do not treat the package version as a tag name.

Install and reload **both** the forked CLI and its matching Browser Bridge / Extension. Mismatched CLI/extension pairs will fail at runtime even if the plugin installs cleanly.
`gemini-agent` specifically requires Browser Bridge `1.0.30` for raw CDP input, network capture, hardened file input, and download lifecycle support.

See your OpenCLI fork’s `FORK.md` for packaging details.

## Install

### Local (development)

Exact local install from the subplugin package path:

```bash
# from this repo root (adjust clone path if different)
REPO="$(pwd)"

opencli plugin uninstall chatgpt-agent 2>/dev/null || true
opencli plugin uninstall douyin-ext 2>/dev/null || true
opencli plugin uninstall gemini-agent 2>/dev/null || true
opencli plugin uninstall jimeng-agent 2>/dev/null || true
opencli plugin uninstall slack-image 2>/dev/null || true
opencli plugin uninstall utils 2>/dev/null || true
# Local installs use the standalone subplugin path (not the monorepo root).
opencli plugin install "${REPO}/packages/chatgpt-agent"
opencli plugin install "${REPO}/packages/douyin-ext"
opencli plugin install "${REPO}/packages/gemini-agent"
opencli plugin install "${REPO}/packages/jimeng-agent"
opencli plugin install "${REPO}/packages/slack-image"
opencli plugin install "${REPO}/packages/utils"

# verify
opencli plugin list
opencli chatgpt-agent ask --help
opencli douyin-ext download --help
opencli gemini-agent ask --help
opencli jimeng-agent video --help
opencli jimeng-agent canvas-create --help
opencli jimeng-agent canvas-video --help
opencli jimeng-agent canvas-v0-create --help
opencli jimeng-agent canvas-v0-video --help
opencli jimeng-agent canvas-status --help
opencli slack-image generate --help
opencli utils scrape --help
```

Re-install after plugin code changes when not using a live local path (see `opencli plugin list`).

### Hub / remote (GitHub)

Install individual subplugins from this GitHub repo:

```bash
opencli plugin uninstall chatgpt-agent 2>/dev/null || true
opencli plugin install github:fengwk/my-opencli/chatgpt-agent
opencli plugin uninstall douyin-ext 2>/dev/null || true
opencli plugin install github:fengwk/my-opencli/douyin-ext
opencli plugin uninstall gemini-agent 2>/dev/null || true
opencli plugin install github:fengwk/my-opencli/gemini-agent
opencli plugin uninstall jimeng-agent 2>/dev/null || true
opencli plugin install github:fengwk/my-opencli/jimeng-agent
opencli plugin install github:fengwk/my-opencli/slack-image
opencli plugin uninstall utils 2>/dev/null || true
opencli plugin install github:fengwk/my-opencli/utils

opencli plugin list
opencli chatgpt-agent ask --help
opencli douyin-ext download --help
opencli gemini-agent ask --help
opencli jimeng-agent video --help
opencli jimeng-agent canvas-create --help
opencli jimeng-agent canvas-video --help
opencli jimeng-agent canvas-v0-create --help
opencli jimeng-agent canvas-v0-video --help
opencli jimeng-agent canvas-status --help
opencli slack-image wait --help
opencli utils scrape --help
```

Equivalent monorepo install (all enabled subplugins):

```bash
opencli plugin install github:fengwk/my-opencli
```

### Version pinning limitation (important)

Official OpenCLI `plugin install` / `plugin update` currently clones/pulls the remote **default branch** only. There is **no supported way yet to pin a git tag or ref** for plugin sources.

Consequences:

- A Hub/remote install always tracks whatever is currently on the default branch tip.
- **Fresh deployments are not reproducible** from a release tag alone until OpenCLI gains ref/tag support for plugins.
- GitHub Releases / `v*` tags in this repo document a known-good tree for humans and CI, but they are **not** consumable as install pins today.

Prefer a **local path install** when you need a fixed tree for development or production.

### `plugins.lock.json`

After install/update, OpenCLI records sources and the resolved **git commit** under `~/.opencli/plugins.lock.json`. `opencli plugin list` may show a short commit hash when that metadata exists.

Notes:

- The lock file is **host-local** (under `~/.opencli/`), not something this plugin repo publishes.
- Commit hashes are observational — they describe what landed on the machine after following the default branch. They do **not** restore reproducibility across machines until install can target a ref.
- Do not treat lock entries as a substitute for pinning; reinstall/update can move with the remote default branch.

## Usage

For `slack-image`, see [Slack setup and commands](packages/slack-image/README.md).

```bash
# scrape a URL in the host Chrome without stealing the current tab
opencli utils scrape https://example.com --only-main-content true --window background

# Douyin video download (short link, official URL, or numeric ID)
opencli douyin-ext download "https://v.douyin.com/xxxx/" --op ./videos --quality best
opencli douyin-ext download 7701962254330128228 --op ./videos --quality 1080p --timeout 60

# text
opencli chatgpt-agent ask '用一句话说明今天天气如何' --timeout 180

# continue session
opencli chatgpt-agent ask '继续' --session <conversationId>

# Gemini text / image (protocol StreamGenerate)
opencli gemini-agent ask '用一句话说明 Docker 是做什么的' --timeout 180
opencli gemini-agent ask '画一只坐在窗台上的橘猫' --op "/absolute/path/to/gemini-output"
opencli gemini-agent ask '概括附件' --file "/absolute/path/to/notes.txt"
opencli gemini-agent ask '继续补充两点' --session "<conversationId>"

# multi file (repeatable flags)
opencli chatgpt-agent ask '读这两个附件并概括' \
  --file ./a.txt \
  --file ./b.png

# images export dir
opencli chatgpt-agent ask '画一只猫' --op ~/Pictures/chatgpt-agent

# prepare a Jimeng Agent video draft (default --submit 0); result includes auto asset-id
opencli jimeng-agent video \
  --workspace <workspace-id> \
  --image ./人物.png \
  --prompt '请以@图片1作为人物形象参考。' \
  --duration 5 \
  --ratio 16:9 \
  --model-version seedance2.0

# optional formal submit after checkpoint, then search/download by asset-id
opencli jimeng-agent video ... --submit 1
opencli jimeng-agent status --workspace <workspace-id> --search-key <asset-id> --download 1

# create a blank AI Canvas only and keep its project id for later runs
opencli jimeng-agent canvas-create --title '人物镜头测试'

# prepare inside the canvas created above (several clips can reuse one canvas)
opencli jimeng-agent canvas-video \
  --canvas <project-id> \
  --image ./人物.png \
  --prompt '请以@图片1作为人物形象参考。' \
  --ratio 16:9 \
  --model-version seedance2.0

# prepare in a newly created AI Canvas (default --submit 0) and optionally name it
opencli jimeng-agent canvas-video \
  --canvas new \
  --title '人物镜头测试' \
  --image ./人物.png \
  --prompt '请以@图片1作为人物形象参考。' \
  --ratio 16:9 \
  --model-version seedance2.0

# inspect every Canvas resource, or correlate one canvas-video asset-id exactly
opencli jimeng-agent canvas-status --canvas <project-id>
opencli jimeng-agent canvas-status --canvas <project-id> --asset-id <asset-id>
```

### WSL + Windows Chrome

- Uploads under `/home/...` are **auto-staged** to `C:\Users\<user>\Downloads\opencli-upload\` so `setFileInput` can read them.
- Native Linux Chrome: no staging; paths used as-is.
- Override: `OPENCLI_UPLOAD_STAGE=0` disable / `=1` force.

## Develop / verify this repo

Root is a **private** workspace package (not published to npm). Node `>=20.18.1`.

```bash
npm ci
npm run check          # manifest + syntax validation, then unit tests
npm test               # vitest only
npm run validate       # opencli-plugin.json + package contracts + JS syntax
npm run validate:manifest
npm run validate:syntax
```

Release process (maintainers):

1. Keep the root package, lockfile, manifest, and all plugin package versions aligned.
2. Push tag **`v<opencli-plugin.json version>`** exactly (e.g. `v0.1.19`). Do **not** move an existing published tag such as `v0.1.0`.
3. GitHub Actions `release.yml` runs the same checks, verifies the tag string, then creates a **GitHub Release with generated notes**.
4. No `npm publish` and no binary artifacts — consumers install from git/path only. Remote install still follows the default branch (see **Version pinning limitation** above); tags document known-good trees but are not install pins.

## Relation to OpenCLI fork

Core runtime changes (WS capture, HTTP SSE stream capture, setFileInput harden, `repeatable` args) live in the OpenCLI **fork**.

This repo only holds **adapter plugins** that should stay out of upstream `clis/` when possible.
