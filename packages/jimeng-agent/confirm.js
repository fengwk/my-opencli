import { cli, Strategy } from '@jackwener/opencli/registry';

import { buildWorkspaceUrl, ensureGenerateTabVisible, JIMENG_DOMAIN, openWorkspace } from './src/agent-dom.js';
import { cliColumns, fromCliArgs, toCliRow } from './src/cli-public.js';
import { normalizeConfirmArgs } from './src/contract.js';
import { observeGeneration } from './src/credit-confirm-dom.js';

export const confirmCommand = cli({
  site: 'jimeng-agent',
  name: 'confirm',
  access: 'write',
  description: 'Confirm an existing Jimeng one-video credit card within budget; never send a new message',
  domain: JIMENG_DOMAIN,
  strategy: Strategy.COOKIE,
  browser: true,
  siteSession: 'persistent',
  navigateBefore: false,
  defaultWindowMode: 'foreground',
  args: [
    { name: 'workspace', valueRequired: true, required: true, help: 'Jimeng workspace id' },
    { name: 'asset-id', valueRequired: true, required: true, help: 'Asset id returned by jimeng-agent video' },
    { name: 'max-credits', valueRequired: true, required: true, help: 'Maximum credits for confirmation (integer >= 0)' },
  ],
  columns: cliColumns(['workspace', 'workspaceUrl', 'assetId', 'generation', 'generationDetail', 'credits', 'cardClicked', 'maxCredits']),
  validateArgs: (kwargs) => { normalizeConfirmArgs(fromCliArgs(kwargs)); },
  func: async (page, kwargs) => {
    const args = normalizeConfirmArgs(fromCliArgs(kwargs));
    const workspaceUrl = buildWorkspaceUrl(args.workspace);
    const targetId = await openWorkspace(page, workspaceUrl);
    await ensureGenerateTabVisible(page, workspaceUrl, targetId);
    const { workspace, assetId } = args;
    const result = await observeGeneration(page, args, workspaceUrl, targetId);
    return [toCliRow({ workspace, workspaceUrl, assetId, ...result })];
  },
});
