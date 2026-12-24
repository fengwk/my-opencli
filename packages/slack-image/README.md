# slack-image

Send prompts and download images in a Slack Bot DM using the Slack login in the Chrome profile selected by OpenCLI or Hub. Sign in to Slack in that profile. There is no Slack App, OAuth token, extra plugin environment variable, or exported browser credential.

Requires OpenCLI fork `2.0.2-fengwk.2` or later with a compatible Browser Bridge. The worker reads input paths for uploads; downloads do not require a shared Chrome download directory.

```bash
opencli plugin install /home/fengwk/proj/my-opencli/packages/slack-image
opencli adapter check slack-image

opencli slack-image generate '创建一张超写实中国女侠客图。图片比例 9:16' \
  --bot fengwk94-dot --op ./images
opencli slack-image generate '保留橘猫睡姿和构图，背景换成窗边。' \
  --bot fengwk94-dot --image ./orange-cat.png --op ./images
opencli slack-image wait "$MESSAGE_LINK" --op ./recovered
```

Open the Bot's DM once in the selected Slack workspace. Pass its exact sidebar name to `--bot`, or use its `https://app.slack.com/client/T…/D…` DM URL if the name is not visible or is ambiguous. To recover with `wait`, copy the link to the original prompt you sent in that Chrome profile. `wait` does not send a message.

Both commands download all distinct Slack-hosted images in the target Bot's first image-bearing reply in the original Thread. They do not interpret the reply text or wait for subsequent batches. Each prompt starts with a unique asset ID so it can be distinguished from identical prompts and found in Slack.

Like `chatgpt-agent ask`, `generate` and `wait` use ephemeral browser sessions: OpenCLI assigns separate tabs to overlapping runs, reusing a released tab when available. Hub selects the profile and limits concurrency. The plugin does not lock Bots. Run parallel `generate` requests against different DMs or signed-in Slack accounts. Serialize writes to the same account and DM, even across Chrome profiles: Slack syncs that DM's draft between tabs, and a separate tab does not isolate it.

The plugin opens the Thread from the original message when it is visible in the DM. It verifies the original message in the side panel, even if the address bar stays on the DM. Opening the exact Thread URL and refreshing it are fallbacks when the panel does not open or misses a reply. While waiting for images, the plugin can bring its own hidden tab to the foreground and recheck the panel before falling back. If the original DM message shows more replies than the verified panel renders for a full poll, the plugin checks the original permalink early instead of waiting until the last 30 seconds. A reply count is only a loading hint, never proof of an image. Recovery stays on the original message, with at most one refresh. If replies are still missing after that refresh, for example when a text reply arrived first and the image came later, the plugin reopens the DM and the same Thread, at most once every 45 seconds until the reply deadline. The plugin normally checks every 8 seconds for up to 300 seconds; the overall `--timeout` defaults to 420 seconds.

If the timeout hint reports a DM/Thread count discrepancy, check the original Thread for a loading problem. Use `wait` on that same prompt link after it loads; do not resend or substitute a different message with the same text or asset ID.

`generate` verifies the DM and account in its assigned tab, clears old text and attachments, types its prompt, and attaches the requested images. Use a DM dedicated to automation. Preparation can reload the page once. If staging detects different text or unexpected attachments, it stops instead of reloading and clearing them. Slack's web composer rewrites straight and curly quotes and apostrophes. The plugin treats those characters as equivalent when verifying the prompt, so the sent message shows Slack's quote marks. Other text differences still stop before Send, and the error identifies the first differing character when the composer can be read. The final check and click run together: the prompt and attachments must match this request, and exactly one Send button must be enabled.

Send is clicked at most once. `generate` checks the original tab for a message with the asset ID and sender for up to 30 seconds. If it still cannot confirm the send, it reloads the same verified DM once and checks for up to 30 more seconds, including page load. It never opens a second tab. If confirmation fails, it reports the asset ID without resending. OpenCLI releases the tab for reuse when the command ends. If the message was sent, use its link with `wait`.

`--op` selects the output directory, defaulting to the current directory. Hub injects its per-execution resource directory; API callers omit `--op`. The logged-in Slack tab reads the original attachment from files.slack.com and transfers it to the worker in chunks. The worker validates each raster image (64 MiB maximum) and never overwrites existing files. Use `files[].path` for CLI output or the execution's resources in Hub.
