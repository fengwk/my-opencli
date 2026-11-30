import { randomUUID } from 'node:crypto';
import { Page } from '@jackwener/opencli/browser/page';
import { CommandExecutionError } from '@jackwener/opencli/errors';

// Slack may not render its message list in a hidden tab. Only activate the tab this run already owns.
export async function activateOwnTab(page) {
  const id = page.getActivePage?.();
  if (!id || typeof page.selectTab !== 'function' || await page.evaluate('document.visibilityState') !== 'hidden') return false;
  if (page.getActivePage() !== id) throw new CommandExecutionError('The assigned Slack tab changed during activation.');
  await page.selectTab(id);
  return true;
}

// An independent read-only lease, not a tab switch on the active sending lease. Switching the
// sending lease would make its original tab available to other runs before this one finishes.
export function confirmationPage(page) {
  return new Page(`site:slack-image:${randomUUID()}`, undefined, page.contextId, 'background', 'adapter', 'ephemeral', page.preferredContextId);
}
