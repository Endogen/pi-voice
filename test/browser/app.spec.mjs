import { test, expect, fail } from './fixture.mjs';
import { fileURLToPath } from 'node:url';

const localRow = (page) => page.locator('#model-list .option-row').filter({ hasText: 'Local text' });
async function chooseLocal(page) {
  await expect(page.locator('#open-model')).toHaveText('Cloud visionMed');
  await page.locator('#open-model').click();
  await expect(localRow(page)).toContainText('Text only');
  await localRow(page).click();
  await expect(page.locator('#confirm-dialog')).toBeVisible();
  await expect(page.locator('#confirm-title')).toHaveText('Use Local text?');
  await page.locator('#confirm-accept').click();
}

test('page-drawn dialogs, image decoding and Enter preserve the draft across a model change', async ({ page, app }) => {
  await page.locator('#draft').fill('Keep this draft');
  await page.locator('#draft').press('Enter');
  await expect(page.locator('#draft')).toHaveValue('Keep this draft\n');
  expect(app.requests.filter((r) => r.path === '/api/prompt')).toHaveLength(0);
  await page.locator('#image-input').setInputFiles(fileURLToPath(new URL('../../public/icon-192.png', import.meta.url)));
  await expect(page.locator('#attachments img')).toBeVisible();
  await chooseLocal(page);
  await expect(page.locator('#model-status')).toContainText('Using local/');
  await expect(localRow(page)).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#thinking-status')).toContainText('no thinking levels');
  await page.locator('#close-model').click();
  await expect(page.locator('#model-chip-label')).toHaveText('Local text');
  await expect(page.locator('#model-chip-level')).toBeHidden();
  await expect(page.locator('#draft')).toHaveValue('Keep this draft\n');
  await expect(page.locator('#attachments img')).toBeVisible();
  await expect(page.locator('#send')).toBeDisabled();
  expect(app.requests.filter((r) => r.path === '/api/model')).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a delayed state response cannot undo a session switch or lose a draft', async ({ page, app }) => {
  await page.locator('#draft').fill('Unsent across sessions');
  const held = app.holdNextState(app.state.handle);
  await held.started;
  await page.locator('#open-sessions').click();
  await page.locator('#session-list .session-row').filter({ hasText: 'Second session' }).click();
  held.release();
  await expect(page.locator('#session-title')).toHaveText('Second session');
  await expect(page.locator('#draft')).toHaveValue('Unsent across sessions');
  await expect.poll(() => app.selected).toBe('session-second');
  expect(app.requests.filter((r) => r.path === '/api/prompt')).toHaveLength(0);
});

test('a lost model acknowledgement waits for a fresh poll and never repeats the mutation', async ({ page, app }) => {
  await page.locator('#draft').fill('Wait for the model');
  const held = app.holdNextState(app.state.handle);
  await held.started;
  app.onModel = async (_body, state) => { state.modelSwitching = true; throw fail(502, 'Acknowledgement lost'); };
  await chooseLocal(page);
  await expect.poll(() => app.requests.filter((r) => r.path === '/api/model').length).toBe(1);
  await expect(page.locator('#send')).toBeDisabled();
  held.release();
  await expect(page.locator('#model-status')).toContainText('model change is in progress');
  await expect(page.locator('#send')).toBeDisabled();
  app.choose(app.state, app.models[1]);
  await expect(page.locator('#model-status')).toContainText('Pi confirms');
  await page.locator('#close-model').click();
  await expect(page.locator('#send')).toBeEnabled();
  expect(app.requests.filter((r) => r.path === '/api/model')).toHaveLength(1);
});

test('Read aloud follows the selected conversation and skips partial failures', async ({ page, app }) => {
  const speaker = page.locator('#read-aloud');
  app.state.messages = [{ role: 'assistant', id: 'previous', text: 'Previous reply' }];
  await expect(speaker).toBeVisible();
  const next = app.states[1];
  next.messages = [{ role: 'assistant', id: 'partial', text: 'Incomplete reply', stopReason: 'error' }];
  const held = app.holdNextState(next.handle);
  await page.locator('#open-sessions').click();
  await page.locator('#session-list .session-row').filter({ hasText: 'Second session' }).click();
  await held.started;
  await expect(speaker).toBeHidden();
  held.release();
  await expect(page.locator('#latest-answer')).toContainText('Incomplete reply');
  await expect(speaker).toBeHidden();
  next.messages.push({ role: 'assistant', id: 'finished', text: 'Finished reply' });
  await expect(page.locator('#latest-answer')).toContainText('Finished reply');
  await expect(speaker).toBeVisible();
});

test('a failed model turn is visible instead of silently dropping back to an idle screen', async ({ page, app }) => {
  app.state.messages = [
    { id: 'user-one', role: 'user', text: 'Continue the task' },
    { id: 'error-one', role: 'assistant', text: '', stopReason: 'error', error: 'Connection reset while the screen was off' },
  ];
  await expect(page.locator('#latest-answer')).toContainText('Pi could not finish this reply');
  await expect(page.locator('#latest-answer')).toContainText('Connection reset');
  await expect(page.locator('#thinking')).toBeHidden();
  await page.locator('#open-history').click();
  await expect(page.locator('#messages')).toContainText('Connection reset');
  expect(app.requests.filter((r) => r.path === '/api/prompt')).toHaveLength(0);
});

test('a notification switches to its exact conversation using the native callback without sending the draft', async ({ page, app }) => {
  await page.locator('#draft').fill('Do not send while opening notification');
  await page.locator('#open-settings').click();
  const target = app.states[1];
  const accepted = await page.evaluate(({ handle, sessionId }) => window.__piVoiceOpenSession(handle, sessionId), target);
  expect(accepted).toBe(true);
  await expect(page.locator('#settings-dialog')).not.toBeVisible();
  await expect(page.locator('#session-title')).toHaveText('Second session');
  await expect(page.locator('#draft')).toHaveValue('Do not send while opening notification');
  await expect.poll(() => app.selected).toBe(target.handle);
  expect(app.requests.filter((r) => r.path === '/api/prompt')).toHaveLength(0);
});

test('Android Back cancels the top confirmation and leaves the underlying sheet open', async ({ page, app }) => {
  await page.locator('#open-model').click();
  await page.locator('#compact').click();
  await expect(page.locator('#confirm-dialog')).toBeVisible();
  // The Android 3.x shell closes the first open dialog in document order.
  const back = () => page.evaluate(() => document.querySelector('dialog[open]').close());
  await back();
  await expect(page.locator('#model-dialog')).toBeVisible();
  await expect(page.locator('#confirm-dialog')).toBeHidden();
  await back();
  await expect(page.locator('#model-dialog')).toBeHidden();
  expect(app.requests.filter((r) => r.path === '/api/compact')).toHaveLength(0);
});

test('thinking level and compaction use page-drawn controls, and declining a question changes nothing', async ({ page, app }) => {
  await page.locator('#open-model').click();
  await expect(page.locator('#context-usage')).toHaveText('8K of 128K tokens used · 6%');
  await page.locator('#thinking-levels button', { hasText: /^High$/ }).click();
  await expect(page.locator('#model-chip-level')).toHaveText('High');
  await page.locator('#compact').click();
  await page.locator('#confirm-cancel').click();
  await expect(page.locator('#confirm-dialog')).toBeHidden();
  expect(app.requests.filter((r) => r.path === '/api/compact')).toHaveLength(0);
  await page.locator('#compact').click();
  await page.locator('#confirm-accept').click();
  await expect(page.locator('#compact')).toBeDisabled();
  await expect(page.locator('#connection')).toContainText('Compacting');
  app.state.compaction = { status: 'done', tokensBefore: 64000, ended: 1 };
  await expect(page.locator('#notice')).toContainText('Conversation compacted from about 64K tokens');
  await expect(page.locator('#compact')).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('opening Settings during a voice countdown keeps the transcript for review', async ({ page, app }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pi-voice-auto-send', 'true');
    window.SpeechRecognition = class {
      start() {
        this.onresult({ results: [Object.assign([{ transcript: 'Review these words' }], { isFinal: true })] });
        this.onend();
      }
    };
  });
  await page.clock.install();
  await page.reload();
  await expect(page.locator('#connection')).toContainText('Ready');
  await page.locator('#microphone').click();
  await expect(page.locator('#auto-send-edit')).toBeVisible();
  await page.locator('#open-settings').click();
  await expect(page.locator('#settings-dialog')).toBeVisible();
  await page.clock.fastForward(3000);
  await page.locator('#close-settings').click();
  await expect(page.locator('#auto-send-edit')).toBeHidden();
  await expect(page.locator('#draft')).toHaveValue('Review these words');
  expect(app.requests.filter((r) => r.path === '/api/prompt')).toHaveLength(0);
});
