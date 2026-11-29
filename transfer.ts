import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { MachineConnection } from '@lengmoxxl/sdk';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import { blockSize, localStorage, remoteStorage, resumeOffset, sourceChanged, type FileVersion, type TransferStorage } from './transfer-io';
import type { FileClick, TransferDirection, TransferState, TransferStatus } from './shared';

type Machine = FileClick['machine'];
type UseConnection = <T>(machine: Machine, run: (connection: MachineConnection) => Promise<T>) => Promise<T>;
type Job = {
  id: string;
  direction: TransferDirection;
  machine: Pick<Machine, 'id' | 'name' | 'host'> & { env?: { PATH: string } };
  source: string;
  destination: string;
  name: string;
  version: FileVersion;
  candidate?: { index: number; path: string };
  leftovers?: string[];
  published?: string;
};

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

async function clipboardContent(id: string) {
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

const stagingDirectory = (job: Job) => posix.join(job.destination, `.wangcai-transfer-${job.id}`);
const transferId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

export async function createTransfers(context: MainContext, withConnection: UseConnection) {
  const stateDirectory = join(context.host.dataDirectory, 'transfer');
  const statePath = join(stateDirectory, 'current.json');
  const snapshotPath = (id: string) => join(stateDirectory, `${id}.source`);
  let job: Job | undefined;
  let restoreNotice: string | undefined;
  try {
    const saved = JSON.parse(await readFile(statePath, 'utf8')) as Job | null;
    if (!saved || !transferId.test(saved.id) || (saved.direction !== 'upload' && saved.direction !== 'download') ||
      typeof saved.machine?.id !== 'string' || typeof saved.machine.name !== 'string' ||
      (saved.machine.host !== undefined && typeof saved.machine.host !== 'string') ||
      (saved.machine.env !== undefined && typeof saved.machine.env?.PATH !== 'string') ||
      !posix.isAbsolute(saved.source) || !posix.isAbsolute(saved.destination) ||
      !saved.name || saved.name === '.' || saved.name === '..' || posix.basename(saved.name) !== saved.name ||
      !Number.isSafeInteger(saved.version?.size) || saved.version.size < 0 || typeof saved.version.stamp !== 'string' ||
      (saved.candidate !== undefined && (!Number.isSafeInteger(saved.candidate?.index) || saved.candidate.index < 0 ||
        posix.dirname(saved.candidate.path) !== saved.destination)) ||
      (saved.leftovers !== undefined && (!Array.isArray(saved.leftovers) || saved.leftovers.some((name) => typeof name !== 'string'))) ||
      (saved.published !== undefined && posix.dirname(saved.published) !== saved.destination)) throw new Error('无效的传输记录');
    job = saved;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') restoreNotice = '无法恢复上次传输记录';
  }
  // A crash between staging clipboard data and saving its job can leave a private snapshot without an owner.
  for (const name of await readdir(stateDirectory).catch(() => [])) {
    if (!name.endsWith('.source') || !transferId.test(name.slice(0, -'.source'.length))) continue;
    const path = join(stateDirectory, name);
    if (path !== job?.source) await rm(path, { force: true }).catch(() => undefined);
  }
  let writtenBytes = job?.published ? job.version.size : undefined;
  if (job && !job.published && (job.direction === 'download' || !job.machine.host)) {
    const partial = await localStorage.inspect(posix.join(stagingDirectory(job), 'data')).catch(() => null);
    const saved = partial?.size ?? 0;
    if (partial !== null && saved <= job.version.size) writtenBytes = resumeOffset(saved, job.version.size);
  }
  let status = job ? describe(job, 'paused') : undefined;
  let running: Promise<void> | undefined;
  let pauseRequested = false;
  const disposal = new AbortController();
  let notice: ReturnType<typeof setTimeout> | undefined;

  function describe(current: Job, phase: TransferStatus['phase'], problem?: string): TransferStatus {
    return {
      direction: current.direction, phase, name: current.published ? posix.basename(current.published) : current.name,
      destination: current.destination, destinationMachine: current.direction === 'upload' && current.machine.host ? current.machine.name : undefined,
      bytes: writtenBytes, total: current.version.size, path: current.published, problem,
    };
  }

  function show(next?: TransferStatus) {
    clearTimeout(notice);
    restoreNotice = undefined;
    status = next;
    context.ui.publish('transfer', next ?? null);
    if (next?.phase === 'done' && !next.problem) notice = setTimeout(() => show(), 4000);
  }

  async function save(current: Job) {
    await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
    const temporary = `${statePath}.tmp`;
    await writeFile(temporary, JSON.stringify(current), { mode: 0o600 });
    await rename(temporary, statePath);
  }

  function exclusive(action: () => Promise<void>) {
    if (running) throw new Error('正在传输一个文件');
    pauseRequested = false;
    running = Promise.resolve().then(action).finally(() => { running = undefined; });
    return running;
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

  async function removeSnapshot(path: string, id: string) {
    if (path !== snapshotPath(id)) return;
    return rm(path, { force: true }).then(() => undefined, () => `剪贴板临时文件未能清理 ${path}`);
  }

  async function clear(current: Job, destination?: TransferStorage) {
    const stage = stagingDirectory(current);
    const reserved = current.candidate?.path;
    const problems: string[] = [];
    const clean = async (storage: TransferStorage) => {
      if (reserved && await storage.unfinished(stage, reserved)) {
        const name = posix.basename(reserved);
        if (!current.leftovers?.includes(name)) (current.leftovers ??= []).push(name);
        // Keep the residual name before deleting its reservation record from staging.
        await save(current);
      }
      await storage.clean(stage);
    };
    try {
      if (destination) await clean(destination);
      else if (current.direction === 'upload') await useStorage(current.machine, clean);
      else await clean(localStorage);
    } catch {
      const remote = current.direction === 'upload' && current.machine.host;
      problems.push(remote
        ? `远端可能留有临时目录 ${posix.basename(stage)}，重新连接后可删除`
        : `可能留有临时目录 ${posix.basename(stage)}`);
      if (reserved) problems.push(`请同时检查 ${posix.basename(reserved)} 是否完整`);
    }
    if (current.leftovers?.length) problems.push(`目标目录可能留有未完成的文件 ${current.leftovers.join('、')}`);
    const leftover = await removeSnapshot(current.source, current.id);
    if (leftover) problems.push(leftover);
    await rm(statePath, { force: true });
    job = undefined;
    return problems.join('。') || undefined;
  }

  async function copy(current: Job, remote: TransferStorage) {
    const download = current.direction === 'download';
    const source = download ? remote : localStorage;
    const destination = download ? localStorage : remote;
    const stage = stagingDirectory(current);
    const part = posix.join(stage, 'data');
    if (!current.published && !current.candidate) {
      const checkSource = async () => {
        const now = await source.inspect(current.source);
        if (now?.size !== current.version.size || now.stamp !== current.version.stamp) {
          throw new Error(sourceChanged);
        }
      };
      await checkSource();
      if (download) await mkdir(current.destination, { recursive: true });
      await destination.prepare(stage);
      const size = current.version.size;
      const partial = await destination.inspect(part);
      if (!partial || partial.size > size) throw new Error('传输临时文件已变化');
      writtenBytes = resumeOffset(partial.size, size);
      show(describe(current, pauseRequested ? 'pausing' : 'running'));
      let reported = 0;
      while (writtenBytes < size && !pauseRequested) {
        const length = Math.min(blockSize, size - writtenBytes);
        const block = await source.read(current.source, writtenBytes, length, current.version);
        if (block.length !== length) throw new Error('源文件大小已变化');
        if (pauseRequested) break;
        await destination.write(part, writtenBytes, block);
        writtenBytes += length;
        if (Date.now() - reported >= 100 || writtenBytes === size) {
          show(describe(current, pauseRequested ? 'pausing' : 'running'));
          reported = Date.now();
        }
      }
      if (!pauseRequested) await checkSource();
      if (pauseRequested) {
        show(describe(current, 'paused'));
        return;
      }
    } else if (!current.published) {
      writtenBytes = current.version.size;
    }
    show(describe(current, 'saving'));
    if (!current.published) {
      for (let number = current.candidate?.index ?? 0; !current.published; number++) {
        if (current.candidate?.index !== number) {
          const name = numberedName(current.name, number);
          let path = posix.join(current.destination, name);
          if (Buffer.byteLength(name) > portableNameBytes && !await destination.fitsName(path)) {
            path = posix.join(current.destination, numberedName(current.name, number, portableNameBytes));
          }
          current.candidate = { index: number, path };
        }
        // If publication succeeds but its reply is lost, retry this exact name.
        await save(current);
        const target = current.candidate.path;
        const result = await destination.publish(part, target, current.version.size, disposal.signal);
        if (result === 'saved') {
          current.published = target;
          delete current.candidate;
        } else if (result === 'unclaimed') {
          (current.leftovers ??= []).push(posix.basename(target));
        }
      }
    }
    // Keep the saved name before removing the staging file, including on retry.
    await save(current);
    const problem = await clear(current, destination);
    show(describe(current, 'done', problem));
  }

  function interrupted(current: Job, error: unknown) {
    show(describe(current, 'paused', pauseRequested ? undefined : (error as Error).message));
  }

  function start(direction: TransferDirection, machine: Machine, path: string) {
    return exclusive(async () => {
      if (job) throw new Error('请先继续或放弃当前传输');
      if (!posix.isAbsolute(path)) throw new Error('传输路径必须是绝对路径');
      const { id: machineId, host, name: machineName } = machine;
      const commandPath = machine.env?.PATH;
      // A restarted transfer still uses the configured lookup path for remote utilities.
      const owner = { id: machineId, host, name: machineName, env: host && commandPath !== undefined ? { PATH: commandPath } : undefined };
      const download = direction === 'download';
      const destination = download ? join(homedir(), 'Downloads') : posix.resolve(path);
      const id = randomUUID();
      let source = path;
      let name = download ? posix.basename(source) : '剪贴板';
      let snapshot: Buffer | undefined;
      writtenBytes = 0;
      show({ direction, phase: 'preparing', name, destination, destinationMachine: !download && host ? machineName : undefined, bytes: writtenBytes });
      try {
        if (!download) {
          const item = await clipboardContent(id);
          name = item.name;
          if (item.path !== undefined) source = item.path;
          else {
            source = snapshotPath(id);
            snapshot = item.data;
          }
        }
        await useStorage(machine, async (remote) => {
          if (snapshot) {
            await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
            await writeFile(source, snapshot, { flag: 'wx', mode: 0o600 });
          }
          const version = await (download ? remote : localStorage).inspect(source);
          if (!version || !Number.isSafeInteger(version.size)) throw new Error('无法读取源文件大小');
          const current: Job = { id, direction, machine: owner, source, destination, name, version };
          await save(current);
          job = current;
          try { await copy(current, remote); }
          catch (error) { interrupted(current, error); }
        });
      } catch (error) {
        const leftover = await removeSnapshot(source, id);
        show();
        if (leftover) throw new Error(`${(error as Error).message}。${leftover}`, { cause: error });
        throw error;
      }
    });
  }

  return {
    start,
    status: (): TransferState => status ?? (restoreNotice ? { notice: restoreNotice } : null),
    pause() {
      if (job && status?.phase === 'running') {
        pauseRequested = true;
        show(describe(job, 'pausing'));
      }
    },
    resume: () => exclusive(async () => {
      const current = job;
      if (!current) return;
      show(describe(current, 'preparing'));
      try { await useStorage(current.machine, (remote) => copy(current, remote)); }
      catch (error) { interrupted(current, error); }
    }),
    discard: () => exclusive(async () => {
      const current = job;
      if (!current) return;
      show(describe(current, 'discarding'));
      try {
        const problem = await clear(current);
        show(problem ? describe(current, 'discarded', problem) : undefined);
      } catch (error) {
        show(describe(current, 'paused', (error as Error).message));
      }
    }),
    async dispose() {
      pauseRequested = true;
      disposal.abort();
      await running?.catch(() => undefined);
      clearTimeout(notice);
    },
    hiddenEntry(machine: FileClick['machine'], directory: string) {
      if (!job || job.destination !== directory) return;
      const host = job.direction === 'upload' ? job.machine.host : undefined;
      if ((host || undefined) === (machine.host || undefined)) {
        return posix.basename(stagingDirectory(job));
      }
    },
  };
}
