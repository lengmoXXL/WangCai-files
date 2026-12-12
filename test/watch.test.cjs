const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { until, withWindow } = require('@lengmoxxl/wangcai-testkit');
const { columnOf, entry, held, lists, openFilesWorkspace } = require('./files-ui.cjs');

test('a column follows the machine without a refresh', { timeout: 180000 }, () => withWindow('wangcai-files-watch', lists, async ({ home, page, errors }) => {
  writeFileSync(join(home, 'line\nbreak.txt'), 'newline');
  writeFileSync(join(home, String.raw`line\nbreak.txt`), 'backslash');
  writeFileSync(join(home, 'sample.ts'), 'const first = 1;\n');
  await openFilesWorkspace(page);
  const directory = columnOf(page, home);
  await entry(directory, String.raw`line\nbreak.txt`).waitFor();
  await entry(directory, String.raw`line\\nbreak.txt`).waitFor();
  await entry(directory, 'sample.ts').waitFor();
  await page.keyboard.press('G');
  assert.deepEqual(await held(page), ['sample.ts', home]);
  const appeared = entry(directory, 'appeared.md');
  const renamed = entry(directory, 'renamed.md');
  await until(() => appeared.isVisible(), { act: () => writeFileSync(join(home, 'appeared.md'), '# appeared\n') });
  assert.deepEqual(await held(page), ['sample.ts', home], 'inserting a row above the cursor keeps the selected file');
  renameSync(join(home, 'appeared.md'), join(home, 'renamed.md'));
  await renamed.waitFor();
  await appeared.waitFor({ state: 'detached' });
  rmSync(join(home, 'renamed.md'));
  await renamed.waitFor({ state: 'detached' });
  // The directory the panel walks into is watched as well, not only the one it started at.
  mkdirSync(join(home, 'sub'));
  await entry(directory, 'sub/').click();
  const sub = columnOf(page, join(home, 'sub'));
  await until(() => entry(sub, 'deep.txt').isVisible(), { act: () => writeFileSync(join(home, 'sub', 'deep.txt'), 'deep\n') });
  assert.deepEqual(errors, []);
}));

async function leaveSubdirectory(page, home, name, contents) {
  const sub = join(home, 'sub');
  mkdirSync(sub);
  writeFileSync(join(sub, name), contents);
  await openFilesWorkspace(page);
  const enter = () => entry(columnOf(page, home), 'sub/').click();
  const column = columnOf(page, sub);
  await enter();
  await entry(column, name).waitFor();
  await page.keyboard.press('H');
  await column.waitFor({ state: 'detached' });
  return { sub, column, enter };
}

test('returning to a directory reads changes made while it was outside the column chain', () =>
  withWindow('wangcai-files-return', lists, async ({ home, page, errors }) => {
    const { sub, column, enter } = await leaveSubdirectory(page, home, 'before.txt', 'before');
    renameSync(join(sub, 'before.txt'), join(sub, 'after.txt'));
    await enter();
    await entry(column, 'after.txt').waitFor();
    assert.equal(await entry(column, 'before.txt').count(), 0);
    assert.deepEqual(errors, []);
  }));

test('a returning column accepts edits before its fresh listing arrives and keeps them on retry', () =>
  withWindow('wangcai-files-cached-edit', lists, async ({ home, page, errors }) => {
    const { sub, column, enter } = await leaveSubdirectory(page, home, 'inside.md', 'original');
    chmodSync(sub, 0o000);
    try {
      await enter();
      const retry = column.getByRole('button', { name: '读取失败，点击刷新重试' });
      await retry.waitFor();
      await page.keyboard.type('idraft-');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '预览', exact: true }).waitFor();
      chmodSync(sub, 0o755);
      await retry.dispatchEvent('click');
      await retry.waitFor({ state: 'detached' });
      await column.getByText('draft-inside.md', { exact: true }).waitFor();
      assert.equal(readFileSync(join(sub, 'inside.md'), 'utf8'), 'original');
      assert.deepEqual(errors, []);
    } finally { chmodSync(sub, 0o755); }
  }));

test('a closed watch never reports a late change to a different tab on the same path', async () => {
  const { activate } = require('../main.cjs');
  const handlers = new Map();
  const events = [];
  const callbacks = [];
  let released = 0;
  const dispose = await activate({
    ui: {
      handle(name, action) { handlers.set(name, action); return () => handlers.delete(name); },
      publish(topic, data) { events.push([topic, data]); },
    },
    connect: async () => ({
      fs: { watch: async (_path, _options, callback) => { callbacks.push(callback); return () => {}; } },
      disconnect: () => released++,
    }),
  });
  const watch = handlers.get('watch');
  const a = { holder: 'a', machine: { id: 'one' }, paths: ['/project'] };
  const b = { holder: 'b', machine: { id: 'two' }, paths: ['/project'] };
  await watch(a);
  await watch(b);
  await watch({ ...a, paths: [] });
  callbacks[0]();
  callbacks[1]();
  await dispose();
  callbacks[1]();
  assert.equal(released, 2);
  assert.deepEqual(events, [['changed', { holder: 'b', path: '/project' }]]);
});
