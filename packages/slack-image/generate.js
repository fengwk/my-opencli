import { cli, Strategy } from '@jackwener/opencli/registry';
import { normalizeArgs, runtimeArgs } from './src/options.js';
import { generateImages, imageColumns } from './src/workflow.js';

// UI_SELECTOR, visible-ui: use the logged-in Slack composer and verified Thread download controls.
export const generateCommand = cli({
  site: 'slack-image',
  name: 'generate',
  access: 'write',
  description: 'Send a prompt to a Slack Bot DM and download the first image reply in its original thread',
  domain: 'app.slack.com',
  strategy: Strategy.UI,
  browser: true,
  navigateBefore: false,
  siteSession: 'persistent',
  defaultWindowMode: 'foreground',
  defaultFormat: 'json',
  args: [
    { name: 'prompt', positional: true, required: true, help: 'Prompt to send to the Slack bot' },
    { name: 'bot', required: true, valueRequired: true, help: 'Exact Bot name visible in the Slack sidebar, or its Slack app DM URL' },
    { name: 'image', valueRequired: true, repeatable: true, help: 'Local reference image for editing (repeatable)' },
    ...runtimeArgs,
  ],
  columns: imageColumns,
  validateArgs: args => { normalizeArgs(args, true); },
  func: (page, args) => generateImages(page, normalizeArgs(args, true)),
});
