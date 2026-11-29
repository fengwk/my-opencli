import { CommandExecutionError } from '@jackwener/opencli/errors';

// Only activate the target assigned by OpenCLI/Hub. Never search for a different Slack tab.
export async function activateOwnTab(page) {
  const id = page.getActivePage?.();
  if (!id || typeof page.selectTab !== 'function') return;
  if (await page.evaluate('document.visibilityState') !== 'hidden') return;
  if (page.getActivePage() !== id) throw new CommandExecutionError('The assigned Slack tab changed during activation.');
  await page.selectTab(id);
}
