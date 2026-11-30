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

Both commands download all distinct Slack-hosted images in the target Bot's first image-bearing reply in the original Thread. They do not interpret the reply text or wait for subsequent batches. A request ID on the sent message distinguishes concurrent identical prompts.

Like `chatgpt-agent ask`, `generate` and `wait` use ephemeral browser sessions: OpenCLI assigns separate tabs to overlapping runs, reusing a released tab when available. Hub selects the profile and limits concurrency. The plugin does not lock Bots. Run parallel `generate` requests against different DMs or signed-in Slack accounts. Serialize writes to the same account and DM, even across Chrome profiles: Slack syncs that DM's draft between tabs, and a separate tab does not isolate it.

The Thread is checked every 8 seconds for up to 300 seconds. `--timeout` caps the overall run (default 420 seconds). If Slack shows a different Thread in the side panel, the plugin reloads the exact Thread URL once and keeps waiting. If the verified Thread still shows no image near the deadline, it refreshes that Thread once to catch replies missing from the live page. If sending is uncertain, inspect the DM before retrying; if it was sent, recover with `wait` instead of resending.

`generate` verifies the DM and account in its assigned tab, clears old text and attachments, types its prompt, and attaches the requested images. Use a DM dedicated to automation. Preparation can reload the page once. If staging detects different text or unexpected attachments, it stops instead of reloading and clearing them. The final check and click run together: the prompt and attachments must match this request, and exactly one Send button must be enabled.

Send is clicked at most once. If the sending tab does not show the new message, `generate` checks the same DM using a separate read-only tab lease and matches the request ID and sender. The confirmation tab gets its own short inspection window after navigation and can refresh the verified DM at most once. If that still does not confirm the send, it does not reload or edit the sending tab and reports the request ID. OpenCLI releases the tab for reuse when the command ends. If the message was sent, use its link with `wait`.

`--op` selects the output directory, defaulting to the current directory. Hub injects its per-execution resource directory; API callers omit `--op`. The logged-in Slack tab reads the original attachment from files.slack.com and transfers it to the worker in chunks. The worker validates each raster image (64 MiB maximum) and never overwrites existing files. Use `files[].path` for CLI output or the execution's resources in Hub.
