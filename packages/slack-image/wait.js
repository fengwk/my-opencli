import { cli, Strategy } from '@jackwener/opencli/registry';
import { normalizeArgs, runtimeArgs } from './src/options.js';
import { parseMessageLink } from './src/slack.js';
import { imageColumns, recoverImages } from './src/workflow.js';

export const waitCommand = cli({
  site: 'slack-image',
  name: 'wait',
  access: 'read',
  description: 'Use the logged-in Slack profile to download the first image reply without sending a message',
  domain: 'app.slack.com',
  strategy: Strategy.UI,
  browser: true,
  navigateBefore: false,
  siteSession: 'ephemeral',
  defaultWindowMode: 'foreground',
  defaultFormat: 'json',
  args: [
    { name: 'message-link', positional: true, required: true, help: 'Slack link to your original DM prompt, not a reply' },
    ...runtimeArgs,
  ],
  columns: imageColumns,
  validateArgs: args => { normalizeArgs(args); parseMessageLink(args['message-link']); },
  func: (page, args) => recoverImages(page, parseMessageLink(args['message-link']), normalizeArgs(args)),
});
