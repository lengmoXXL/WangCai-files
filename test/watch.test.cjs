const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { columnOf, entry, held, lists, openFilesWorkspace, refreshFiles, withWindow } = require('./files-ui.cjs');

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
      await page.locator('.notification.error', { hasText: '读取目录失败' }).waitFor();
      await page.keyboard.type('idraft-');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '预览', exact: true }).waitFor();
      chmodSync(sub, 0o755);
      await refreshFiles(page).click();
      await until(() => refreshFiles(page).isEnabled());
      await column.getByText('draft-inside.md', { exact: true }).waitFor();
      assert.equal(readFileSync(join(sub, 'inside.md'), 'utf8'), 'original');
      assert.deepEqual(errors, []);
    } finally { chmodSync(sub, 0o755); }
  }));

test('a watch timeout notifies without duplicating registrations or losing healthy watches', async () => {
  const { activate } = require('../main.cjs');
  const events = [];
  const errors = [];
  const attempts = [];
  const stopped = [];
  let watch;
  const dispose = await activate({
    notify: { error(message) { errors.push(message); } },
    ui: {
      handle(name, action) { if (name === 'watch') watch = action; return () => {}; },
      publish(topic, data) { events.push([topic, data]); },
    },
    connect: async () => ({
      state: { status: 'connected', generation: 1 },
      onState: () => () => {},
      fs: { watch: async path => {
        attempts.push(path);
        if (path === '/timeout') throw new Error('watch timed out; it was not retried.');
        if (path === '/locked') throw new Error('Permission denied');
        return () => stopped.push(path);
      } },
      disconnect() {},
    }),
  });
  await watch({ holder: 'a', machine: { id: 'one', name: '本机' }, paths: ['/ok', '/locked', '/timeout'] });
  await dispose();
  assert.deepEqual(attempts, ['/ok', '/locked', '/timeout']);
  assert.deepEqual(errors, ['本机 监听目录超时，请稍后刷新']);
  assert.deepEqual(events, []);
  assert.deepEqual(stopped, ['/ok']);
});

test('a closed watch never reports a late change to a different tab on the same path', async () => {
  const { activate } = require('../main.cjs');
  const handlers = new Map();
  const events = [];
  const callbacks = [];
  const states = [];
  let released = 0;
  let unsubscribed = 0;
  const dispose = await activate({
    ui: {
      handle(name, action) { handlers.set(name, action); return () => handlers.delete(name); },
      publish(topic, data) { events.push([topic, data]); },
    },
    connect: async () => ({
      state: { status: 'connected', generation: 1 },
      onState(callback) {
        callback(this.state);
        states.push(callback);
        return () => unsubscribed++;
      },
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
  states[0]({ status: 'connected', generation: 2 });
  states[1]({ status: 'connecting', generation: 1 });
  states[1]({ status: 'connected', generation: 2 });
  states[1]({ status: 'connected', generation: 2 });
  await dispose();
  callbacks[1]();
  states[1]({ status: 'connected', generation: 3 });
  assert.equal(released, 2);
  assert.equal(unsubscribed, 2);
  assert.deepEqual(events, [['changed', { holder: 'b', path: '/project' }], ['changed', { holder: 'b' }]]);
});
