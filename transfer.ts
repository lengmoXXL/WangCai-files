import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { MachineConnection } from '@lengmoxxl/sdk';
import { notifyLife } from '@lengmoxxl/sdk/bridge';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import { blockSize, localStorage, remoteStorage, sourceChanged, type TransferStorage } from './transfer-io';
import type { FileClick, TransferDirection, TransferStatus } from './shared';

type Machine = FileClick['machine'];
type UseConnection = <T>(machine: Machine, run: (connection: MachineConnection) => Promise<T>) => Promise<T>;
type TransferInput = { path: string; name: string } | { data: Buffer; name: string };

// Electron reads only the first item of a format. AppKit counts Finder selections and resolves file references.
const clipboardFileOnMac = `
ObjC.import('AppKit');
function run([url]) {
  const items = $.NSPasteboard.generalPasteboard.pasteboardItems;
  let count = 0;
  for (let i = 0; i < items.count; i++) {
    if (items.objectAtIndex(i).types.containsObject('public.file-url') && ++count > 1) return 'multiple';
  }
  const pathURL = $.NSURL.URLWithString(url).filePathURL;
  return pathURL.isNil() ? '' : ObjC.unwrap(pathURL.absoluteString);
}
`;
const exec = promisify(execFile);

async function clipboardContent(id: string): Promise<TransferInput> {
  const { clipboard } = require('electron') as { clipboard: {
    readBuffer(format: string): Buffer;
    readImage(): { isEmpty(): boolean; toPNG(): Buffer };
    readText(): string;
  } };
  let url: string | undefined;
  for (const format of ['public.file-url', 'text/uri-list']) {
    const urls = clipboard.readBuffer(format).toString('utf8').split(/[\r\n\0]+/).filter((line) => line.startsWith('file:'));
    if (urls.length > 1) throw new Error('请复制一个文件');
    url ??= urls[0];
  }
  if (url) {
    const unavailable = '剪贴板里的文件已不可用，请重新复制';
    if (process.platform === 'darwin') {
      const { stdout } = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', clipboardFileOnMac, url], { timeout: 5000 })
        .catch((cause) => { throw new Error(unavailable, { cause }); });
      url = stdout.trim();
      if (url === 'multiple') throw new Error('请复制一个文件');
    }
    let path: string;
    let entry;
    try {
      path = fileURLToPath(url);
      entry = await stat(path);
    } catch (cause) {
      throw new Error(unavailable, { cause });
    }
    if (!entry.isFile()) throw new Error('请复制一个文件');
    return { path, name: posix.basename(path) };
  }
  const image = clipboard.readImage();
  const name = `clipboard-${id.slice(0, 8)}`;
  if (!image.isEmpty()) return { data: image.toPNG(), name: `${name}.png` };
  const text = clipboard.readText();
  if (text) return { data: Buffer.from(text), name: `${name}.txt` };
  throw new Error('剪贴板里没有可上传的文件、图片或文字');
}

const portableNameBytes = 255;

function numberedName(name: string, number: number, limit = Infinity) {
  const suffix = number ? `-${number}` : '';
  const extension = posix.extname(name);
  const keepExtension = Buffer.byteLength(extension) + suffix.length < limit;
  const ending = keepExtension ? `${suffix}${extension}` : suffix;
  const stem = keepExtension ? name.slice(0, name.length - extension.length) : name;
  if (Buffer.byteLength(name) + suffix.length <= limit) return `${stem}${ending}`;
  let bytes = Buffer.byteLength(ending);
  let end = 0;
  for (const character of stem) {
    bytes += Buffer.byteLength(character);
    if (bytes > limit) break;
    end += character.length;
  }
  return `${stem.slice(0, end)}${ending}`;
}

// The failure text as the user reads it: a lost connection says what to do.
function transferMessage(message: string) {
  for (const disconnected of ['Machine is not connected.', 'Disconnected. Reconnecting…', 'Connection lost; input was not replayed.']) {
    if (message === disconnected || message.startsWith(`${disconnected}。`)) return `连接已断开，请重连后重试${message.slice(disconnected.length)}`;
  }
  return message;
}

export function createTransfers(context: MainContext, withConnection: UseConnection) {
  let status: TransferStatus | null = null;
  let running: Promise<void> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let stageEntry: { directory: string; host?: string; name: string } | undefined;
  const disposal = new AbortController();
  const { signal } = disposal;

  function show(next: TransferStatus | null) {
    clearTimeout(hideTimer);
    status = next && { ...next };
    context.ui.publish('transfer', status);
    // A finished transfer's result stays as long as a notification does, then the bar goes away.
    if (next?.phase === 'done') hideTimer = setTimeout(() => show(null), notifyLife);
  }

  async function useStorage<T>(machine: Machine, action: (storage: TransferStorage) => Promise<T>) {
    if (!machine.host) return action(localStorage);
    let connected = false;
    try {
      return await withConnection(machine, (connection) => {
        connected = true;
        return action(remoteStorage(connection));
      });
    } catch (error) {
      if (connected) throw error;
      throw new Error('无法连接远端机器，请检查连接');
    }
  }

  async function transfer(direction: TransferDirection, machine: Machine, path: string, workspaceId?: string) {
    const download = direction === 'download';
    const id = randomUUID();
    const destination = download ? join(homedir(), 'Downloads') : posix.resolve(path);
    const stageName = `.wangcai-transfer-${id}`;
    const stage = posix.join(destination, stageName);
    const part = posix.join(stage, 'data');
    const progress: TransferStatus = {
      direction, phase: 'running', workspaceId, name: download ? posix.basename(path) : '剪贴板', destination,
      destinationMachine: !download && machine.host ? machine.name : undefined, bytes: 0,
    };
    show(progress);
    try {
      const input: TransferInput = download ? { path, name: progress.name } : await clipboardContent(id);
      progress.name = input.name;
      const saved = await useStorage(machine, async (machineStorage) => {
        const source = download ? machineStorage : localStorage;
        const target = download ? localStorage : machineStorage;
        const size = 'path' in input ? await source.fileSize(input.path) : input.data.length;
        if (size === undefined || !Number.isSafeInteger(size)) throw new Error('无法读取源文件大小');
        progress.total = size;
        signal.throwIfAborted();
        if (download) await mkdir(destination, { recursive: true });
        stageEntry = { directory: destination, host: download ? undefined : machine.host, name: stageName };
        await target.prepare(stage);
        try {
          show(progress);
          let reported = 0;
          while (progress.bytes < size) {
            signal.throwIfAborted();
            const offset = progress.bytes;
            const length = Math.min(blockSize, size - offset);
            const block = 'path' in input ? await source.read(input.path, offset, length) : input.data.subarray(offset, offset + length);
            if (block.length !== length) throw new Error(sourceChanged);
            signal.throwIfAborted();
            await target.write(part, offset, block);
            progress.bytes = offset + length;
            if (Date.now() - reported >= 100 || progress.bytes === size) {
              show(progress);
              reported = Date.now();
            }
          }
          if (size === 0) await target.write(part, 0, new Uint8Array());
          if ('path' in input && await source.fileSize(input.path) !== size) throw new Error(sourceChanged);
          show({ ...progress, phase: 'saving' });
          for (let number = 0; ; number++) {
            const name = numberedName(input.name, number);
            let candidate = posix.join(destination, name);
            if (Buffer.byteLength(name) > portableNameBytes && !await target.fitsName(candidate)) {
              candidate = posix.join(destination, numberedName(input.name, number, portableNameBytes));
            }
            if (await target.publish(part, candidate, size, signal)) return candidate;
          }
        } finally {
          try { await target.clean(stage); }
          catch { context.notify.warn(`临时目录未能清理 ${stage}`); }
        }
      });
      show({ ...progress, phase: 'done', name: posix.basename(saved), path: saved });
    } catch (error) {
      context.notify.error(transferMessage((error as Error).message));
      show(null);
    }
  }

  return {
    start(direction: TransferDirection, machine: Machine, path: string, workspaceId?: string) {
      if (running) { context.notify.warn('正在传输一个文件'); return; }
      if (!posix.isAbsolute(path)) { context.notify.warn('传输路径必须是绝对路径'); return; }
      running = Promise.resolve().then(() => transfer(direction, machine, path, workspaceId)).finally(() => {
        running = undefined;
        stageEntry = undefined;
      });
      return running;
    },
    status: () => status,
    async dispose() {
      disposal.abort();
      await running?.catch(() => undefined);
      // A transfer past its last abort checkpoint can still finish during that await and arm a fresh hide.
      clearTimeout(hideTimer);
    },
    hiddenEntry(machine: Machine, directory: string) {
      if (stageEntry?.directory === directory && (stageEntry.host || undefined) === (machine.host || undefined)) {
        return stageEntry.name;
      }
    },
  };
}
