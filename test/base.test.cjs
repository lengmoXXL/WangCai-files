const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { openView, run, until, withWindow } = require('@lengmoxxl/wangcai-testkit');
const { basePath, columnOf, columns, createWorkspace, entry, held, lists, resetBase } = require('./files-ui.cjs');

test('the path bar names the base path, `H` raises it above the workspace, and the button puts it back', { timeout: 180000 }, () => withWindow('wangcai-base', lists, async ({ home, page, errors }) => {
  const workspace = join(home, 'working');
  mkdirSync(join(workspace, 'sub'), { recursive: true });
  await createWorkspace(page);
  await run(page, 'cd working');
  const workspacePath = () => page.evaluate(async () => {
    const { active } = await window.wangcai.call('request', 'terminal-agent', 'config');
    return window.wangcai.call('request', 'terminal-agent', 'cwd', { workspaceId: active });
  });
  await until(async () => await workspacePath() === workspace);
  await openView(page, '文件');
  const directory = columnOf(page, workspace);
  await entry(directory, 'sub/').waitFor();
  assert.equal(await basePath(page).innerText(), workspace, 'the workspace is the base until something else is asked for');
  assert.equal(await resetBase(page).isDisabled(), true);
  assert.equal(await columns(page).count(), 1);
  await page.keyboard.press('H');
  const raised = columnOf(page, home);
  await raised.waitFor();
  assert.equal(await basePath(page).innerText(), home);
  assert.equal(await columns(page).count(), 1, 'the view went up a level rather than growing a column');
  assert.deepEqual(await held(page), ['working/', home], 'the cursor holds what it left');
  // Going down again keeps the raised base as the first column.
  await page.keyboard.press('L');
  await directory.waitFor();
  assert.equal(await columns(page).count(), 2);
  assert.equal(await basePath(page).innerText(), home);
  await page.screenshot({ path: 'test/output/screenshots/base-path.png' });
  await page.keyboard.press('H');
  await directory.waitFor({ state: 'detached' });
  const renamed = join(home, 'renamed');
  await page.keyboard.type('ccrenamed/');
  await page.keyboard.press('Escape');
  await entry(raised, 'renamed/').waitFor();
  // The button drops the columns above the workspace with the base it resets.
  await resetBase(page).click();
  await raised.waitFor({ state: 'detached' });
  assert.equal(await basePath(page).innerText(), workspace);
  assert.equal(await columns(page).count(), 1);
  assert.equal(await resetBase(page).isDisabled(), true);
  const review = page.getByRole('dialog', { name: '文件变更预览' });
  await page.keyboard.press('=');
  await review.getByText(`重命名 ./ → ${renamed}/`, { exact: true }).waitFor();
  await page.keyboard.press('Enter');
  await review.waitFor({ state: 'detached' });
  await entry(columnOf(page, renamed), 'sub/').waitFor();
  assert.equal(await basePath(page).innerText(), renamed);
  assert.equal(await resetBase(page).isDisabled(), true);
  assert.equal(await columns(page).count(), 1);
  assert.deepEqual(errors, []);
}));
