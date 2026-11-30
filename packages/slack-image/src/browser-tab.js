import { CommandExecutionError } from '@jackwener/opencli/errors';

// Slack may not render its message list in a hidden tab. Only activate the tab this run already owns.
export async function activateOwnTab(page) {
  const id = page.getActivePage?.();
  if (!id || typeof page.selectTab !== 'function' || await page.evaluate('document.visibilityState') !== 'hidden') return false;
  if (page.getActivePage() !== id) throw new CommandExecutionError('The assigned Slack tab changed during activation.');
  await page.selectTab(id);
  return true;
}
