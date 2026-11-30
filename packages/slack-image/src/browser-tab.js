import { CommandExecutionError } from '@jackwener/opencli/errors';

// Without a lease, the first newTab can claim a warm tab rather than allocate a new one.
export async function openFreshTab(page) {
  const previous = page.getActivePage() || (await page.tabs())[0]?.page || await page.newTab();
  if (!previous) throw new CommandExecutionError('Could not establish the OpenCLI automation tab.');
  const id = await page.newTab();
  if (!id || id === previous) throw new CommandExecutionError('OpenCLI did not create a fresh Slack tab.');
  await page.selectTab(id);
  assertActiveTab(page, id);
  return { id, previous };
}

export function assertActiveTab(page, id) {
  if (page.getActivePage() !== id) throw new CommandExecutionError('The fresh Slack tab is no longer selected.');
}

// Close only the tab created by this run. Re-selecting the previous tab first keeps its lease intact.
export async function closeFreshTab(page, { id, previous }) {
  if (page.getActivePage() !== id) return;
  try {
    await page.selectTab(previous);
    if (page.getActivePage() === previous) await page.closeTab(id);
  } catch {
    // Best effort: a cleanup error must not mask a failure or turn a finished request into a retry.
  }
}

// Only activate the selected automation tab. Never search for a different Slack tab.
export async function activateOwnTab(page) {
  const id = page.getActivePage?.();
  if (!id || typeof page.selectTab !== 'function') return;
  if (await page.evaluate('document.visibilityState') !== 'hidden') return;
  if (page.getActivePage() !== id) throw new CommandExecutionError('The assigned Slack tab changed during activation.');
  await page.selectTab(id);
}
