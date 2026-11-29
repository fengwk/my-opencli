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

Both commands download all distinct Slack-hosted images in the target Bot's first image-bearing reply in the original Thread. They do not interpret the reply text or wait for subsequent batches. A request ID on the sent message distinguishes concurrent identical prompts. The plugin neither locks Bots nor assigns browser slots; Hub controls profile selection, concurrency and tab lifecycle.

The Thread is checked every 8 seconds for up to 300 seconds. `--timeout` caps the overall run (default 420 seconds). If Slack shows a different Thread in the side panel, the plugin reloads the exact Thread URL once and keeps waiting. If sending is uncertain, inspect the DM before retrying; if it was sent, recover with `wait` instead of resending.

Before clicking Send, the plugin checks the DM, account, draft, attachments and that exactly one Send button is enabled. If any check fails it sends nothing, and it never overwrites a draft it did not create. Slack syncs a composer draft to every client signed in to the account, so a draft left behind would make every later run on that DM refuse to start. When preparation fails before any click, the run therefore removes the draft it typed, but only if the composer still holds exactly that text and has no attachments. If a click may have happened, or attachments were added, it leaves the composer alone and the error says so; delete that draft in Slack before retrying.

`--op` selects the output directory, defaulting to the current directory. Hub injects its per-execution resource directory; API callers omit `--op`. The logged-in Slack tab reads the original attachment from files.slack.com and transfers it to the worker in chunks. The worker validates each raster image (64 MiB maximum) and never overwrites existing files. Use `files[].path` for CLI output or the execution's resources in Hub.
