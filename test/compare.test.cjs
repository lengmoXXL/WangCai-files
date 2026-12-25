const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { columnOf, cursor, entry, filesTab, held, lists, machine, openFilesWorkspace, revealFile, shownPanel, waitForPath, withWindow } = require('./files-ui.cjs');

test('C selects two files for comparison and opens them through the editor diff protocol', { timeout: 180000 }, () => withWindow('wangcai-compare', lists, async ({ home, page, errors }) => {
  writeFileSync(join(home, 'old.ts'), 'const value = 1;\n');
  writeFileSync(join(home, 'new.ts'), 'const value = 2;\n');
  const git = (...args) => execFileSync('git', args, { cwd: home, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(home, '.git/info/exclude'), 'electron/\n');
  await openFilesWorkspace(page);
  const directory = columnOf(page, home);
  await entry(directory, 'new.ts').waitFor();
  await until(async () => (await cursor(page).count()) === 1);
  // A directory is not a file to compare.
  await page.keyboard.press('C');
  assert.equal(await page.locator('.file-compare-footer').count(), 0);
  // The first C marks the file, and the same key on it again clears the mark.
  await revealFile(page, { type: 'file', machine, path: join(home, 'old.ts') });
  await until(async () => (await held(page))[0] === 'old.ts');
  await page.keyboard.press('C');
  await page.locator('.cm-line[data-compare]').waitFor();
  assert.equal(await page.locator('.cm-line[data-compare]').textContent(), 'old.ts');
  await page.locator('.file-compare-footer').waitFor();
  await page.keyboard.press('C');
  await until(async () => (await page.locator('.cm-line[data-compare]').count()) === 0);
  assert.equal(await page.locator('.file-compare-footer').count(), 0);
  // Marking the first file and then choosing the second opens the pair in the editor.
  await page.keyboard.press('C');
  await page.locator('.cm-line[data-compare]').waitFor();
  await revealFile(page, { type: 'file', machine, path: join(home, 'new.ts') });
  await until(async () => (await held(page))[0] === 'new.ts');
  await page.keyboard.press('C');
  const uri = `git://${join(home, 'new.ts')}@:worktree~:worktree?old=${join(home, 'old.ts')}`;
  await page.locator('.editor-diff').waitFor();
  await waitForPath(shownPanel(page), uri);
  await until(async () => (await page.locator('.editor-diff').innerText()).includes('const value = 1;') &&
    (await page.locator('.editor-diff').innerText()).includes('const value = 2;'));
  assert.equal(await page.locator('.cm-line[data-compare]').count(), 0, 'the pair clears the mark');
  assert.equal(await page.locator('.file-compare-footer').count(), 0);
  // The right-click menu carries the same selection and comparison actions.
  await filesTab(page).click();
  await page.locator('.file-compare-footer').waitFor({ state: 'detached' });
  await entry(directory, 'old.ts').click({ button: 'right' });
  const menu = page.getByRole('menu');
  await menu.getByRole('menuitem', { name: '选择以比较' }).click();
  await page.locator('.cm-line[data-compare]').waitFor();
  await entry(directory, 'new.ts').click({ button: 'right' });
  await menu.getByRole('menuitem', { name: '与已选文件比较' }).click();
  await page.locator('.editor-diff').waitFor();
  await waitForPath(shownPanel(page), uri);
  assert.deepEqual(errors, []);
}));
