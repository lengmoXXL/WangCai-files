import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { constants, link, lstat, mkdir, open, readFile, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import type { MachineConnection } from '@lengmoxxl/sdk';

// An agent exec reply can hold up to 8 MiB. Keep every read and write bounded below that.
export const blockSize = 4 * 1024 * 1024;
export const sourceChanged = '源文件已变化，请放弃这次传输后重新开始';
// Retry the last block if a disconnected write ended partway through it.
export const resumeOffset = (saved: number, total: number) => saved === total ? saved : Math.floor(saved / blockSize) * blockSize;

export type FileVersion = { size: number; stamp: string };

export interface TransferStorage {
  inspect(path: string): Promise<FileVersion | undefined>;
  prepare(directory: string): Promise<void>;
  read(path: string, offset: number, length: number, version: FileVersion): Promise<Uint8Array>;
  write(path: string, offset: number, data: Uint8Array): Promise<void>;
  fitsName(path: string): Promise<boolean>;
  publish(path: string, target: string, size: number, signal: AbortSignal): Promise<'saved' | 'occupied' | 'unclaimed'>;
  unfinished(directory: string, target: string): Promise<boolean>;
  clean(directory: string): Promise<void>;
}

const copyOwner = (directory: string, target: string) =>
  posix.join(directory, `copy-${createHash('sha256').update(target).digest('hex')}`);
const fileIdentity = (info: BigIntStats) => `${info.dev}:${info.ino}`;
const fileVersion = (info: BigIntStats): FileVersion => ({
  size: Number(info.size), stamp: [fileIdentity(info), info.mtimeNs, info.ctimeNs].join(':'),
});
const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
};

async function openRegular(path: string, flags: number) {
  // Check the opened file because the name can be replaced after inspect().
  const file = await open(path, flags | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile()) throw new Error('只能传输普通文件');
    return { file, info };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function readAt(file: FileHandle, offset: number, length: number) {
  const data = Buffer.allocUnsafe(length);
  let count = 0;
  while (count < length) {
    const { bytesRead } = await file.read(data, count, length - count, offset + count);
    if (!bytesRead) break;
    count += bytesRead;
  }
  return data.subarray(0, count);
}

async function writeAt(file: FileHandle, offset: number, data: Uint8Array) {
  let count = 0;
  while (count < data.length) {
    const { bytesWritten } = await file.write(data, count, data.length - count, offset + count);
    if (!bytesWritten) throw new Error('无法写入文件');
    count += bytesWritten;
  }
}

export const localStorage: TransferStorage = {
  async inspect(path) {
    const info = await stat(path, { bigint: true }).catch(missing);
    if (!info) return;
    if (!info.isFile()) throw new Error('只能传输普通文件');
    return fileVersion(info);
  },
  async prepare(directory) {
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await lstat(directory)).isDirectory()) throw new Error('传输临时目录不可用');
    const part = posix.join(directory, 'data');
    await open(part, 'ax', 0o600).then((file) => file.close(), (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await lstat(part)).isFile()) throw new Error('传输临时文件不可用');
  },
  async read(path, offset, length, version) {
    const { file, info } = await openRegular(path, constants.O_RDONLY);
    try {
      const opened = fileVersion(info);
      if (opened.size !== version.size || opened.stamp !== version.stamp) throw new Error(sourceChanged);
      return await readAt(file, offset, length);
    } finally { await file.close(); }
  },
  async write(path, offset, data) {
    const { file } = await openRegular(path, constants.O_RDWR | constants.O_NOFOLLOW);
    try { await writeAt(file, offset, data); }
    finally { await file.close(); }
  },
  async fitsName(path) {
    return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENAMETOOLONG');
  },
  async publish(path, target, size, signal) {
    signal.throwIfAborted();
    const marker = copyOwner(posix.dirname(path), target);
    const part = await stat(path, { bigint: true }).catch(missing);
    const existing = await lstat(target, { bigint: true }).catch(missing);
    let owner: string | void = undefined;
    if (existing) {
      if (!existing.isFile()) return 'occupied';
      if (part && fileIdentity(part) === fileIdentity(existing)) return 'saved';
      owner = await readFile(marker, 'utf8').catch(missing);
      if (owner !== fileIdentity(existing)) {
        return !owner && existing.size === 0n && await lstat(`${marker}.reserve`).catch(missing) ? 'unclaimed' : 'occupied';
      }
      if (await readFile(`${marker}.done`, 'utf8').catch(missing) === owner) return 'saved';
    }
    if (!part || !part.isFile() || Number(part.size) !== size) throw new Error('传输临时文件已变化');
    let file: FileHandle | void;
    let info: BigIntStats | undefined;
    if (owner) {
      ({ file, info } = await openRegular(target, constants.O_RDWR | constants.O_NOFOLLOW));
    } else {
      try {
        await link(path, target);
        return 'saved';
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') return 'occupied';
        if (code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EPERM' && code !== 'ENOSYS') throw error;
      }
      await writeFile(`${marker}.reserve`, '', { mode: 0o600 });
      file = await open(target, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    if (!file) return 'occupied';
    let staged: FileHandle | undefined;
    try {
      const opened = info ?? await file.stat({ bigint: true });
      const identity = fileIdentity(opened);
      if (owner && owner !== identity) return 'occupied';
      if (!owner) await writeFile(marker, identity, { mode: 0o600 });
      if (opened.size > size) throw new Error('传输目标已变化');
      // Keep writing the file we reserved, even if its path is replaced while a block is being read.
      const retained = resumeOffset(Number(opened.size), size);
      staged = (await openRegular(path, constants.O_RDONLY)).file;
      for (let offset = 0; offset < size; offset += blockSize) {
        signal.throwIfAborted();
        const length = Math.min(blockSize, size - offset);
        const block = await readAt(staged, offset, length);
        if (block.length !== length) throw new Error('传输临时文件已变化');
        if (offset < retained && (await readAt(file, offset, length)).equals(block)) continue;
        signal.throwIfAborted();
        await writeAt(file, offset, block);
      }
      const saved = await lstat(target, { bigint: true });
      if (!saved.isFile() || fileIdentity(saved) !== identity || Number(saved.size) !== size) throw new Error('传输目标已变化');
      await writeFile(`${marker}.done`, identity, { mode: 0o600 });
      return 'saved';
    } finally { await Promise.all([file.close(), staged?.close()]); }
  },
  async unfinished(directory, target) {
    const marker = copyOwner(directory, target);
    const owner = await readFile(marker, 'utf8').catch(missing);
    if (!owner && !await lstat(`${marker}.reserve`).catch(missing)) return false;
    const file = await lstat(target, { bigint: true }).catch(missing);
    return Boolean(file && file.isFile() && (owner
      ? fileIdentity(file) === owner && await readFile(`${marker}.done`, 'utf8').catch(missing) !== owner
      : file.size === 0n));
  },
  clean: (directory) => rm(directory, { recursive: true, force: true }),
};

const linkOnMac = `
ObjC.import('Foundation');
function run([source, target]) {
  if (!$.NSFileManager.defaultManager.linkItemAtPathToPathError(source, target, null)) throw new Error('无法保存文件');
}
`;
// macOS gives /dev/fd entries the devfs device number, even when the inode belongs to a different volume.
const remoteIdentity = `
  system=$(uname -s)
  identity() {
    if [ "$system" = Darwin ]; then
      stat -L -f '%i:%.9FB' "$1"
    else
      stat -L -c '%d:%i' -- "$1"
    fi
  }
  size() {
    if [ "$system" = Darwin ]; then stat -L -f '%z' "$1"; else stat -L -c '%s' -- "$1"; fi
  }
`;
const remoteVersion = `
  version() {
    if [ "$(uname -s)" = Darwin ]; then
      stat -L -f '%z %i:%.9FB:%.9Fm:%.9Fc' "$1"
    else
      stat -L -c '%s %d:%i:%y:%z' -- "$1"
    fi
  }
`;
const checkCopyOwner = `
  [ -f "$2" ] && [ ! -L "$2" ] || exit 1
  owner=$(cat "$3") || exit 1
  current=$(identity "$2") || exit 1
  [ -n "$owner" ] && [ "$owner" = "$current" ] || exit 1
`;
const openCopyTarget = `
  ${remoteIdentity}
  ${checkCopyOwner}
  [ -f /dev/fd/3 ] || exit 1
  opened=$(identity /dev/fd/3) || exit 1
  [ "$owner" = "$opened" ] || exit 1
`;
// Darwin duplicates /dev/fd entries with their original access mode.
const openCopyOnMac = `
  use Fcntl qw(O_RDWR O_NOFOLLOW O_NONBLOCK);
  use POSIX qw(dup2);
  my ($path, $script, @args) = @ARGV;
  $^F = 3;
  sysopen(my $file, $path, O_RDWR | O_NOFOLLOW | O_NONBLOCK) or die "$path: $!";
  dup2(fileno($file), 3) >= 0 or die "dup2: $!";
  exec '/bin/sh', '-c', $script, 'sh', @args;
  die $!;
`;

export function remoteStorage(connection: MachineConnection): TransferStorage {
  const run = async (program: string, args: string[], accepted: number[] = []) => {
    const result = await connection.subprocess.exec(program, args, { cwd: '/', env: { LC_ALL: 'C', TZ: 'UTC0' } });
    if (result.code !== 0 && !accepted.includes(result.code)) {
      throw new Error(Buffer.from(result.stderr).toString().trim() || '远端文件操作失败');
    }
    return result;
  };
  const shell = (script: string, args: string[], accepted?: number[]) => run('/bin/sh', ['-c', script, 'sh', ...args], accepted);
  const onCopyTarget = (script: string, args: string[], accepted?: number[]) => shell(`
    [ -f "$2" ] && [ ! -L "$2" ] || exit 1
    if [ "$(uname -s)" = Darwin ]; then
      exec /usr/bin/perl -e "$6" "$2" "$5" "$1" "$2" "$3" "$4"
    fi
    exec 4<"$2"
    [ -f /dev/fd/4 ] || exit 1
    exec 3<>/dev/fd/4
    exec /bin/sh -c "$5" sh "$1" "$2" "$3" "$4"
  `, [...args, `${openCopyTarget}\n${script}`, openCopyOnMac], accepted);
  return {
    async inspect(path) {
      const result = await shell(`
        ${remoteVersion}
        [ -e "$1" ] || exit 3
        [ -f "$1" ] || { echo '只能传输普通文件' >&2; exit 1; }
        version "$1"
      `, [path], [3]);
      if (result.code === 3) return;
      const value = Buffer.from(result.stdout).toString().trim();
      const space = value.indexOf(' ');
      const size = Number(value.slice(0, space));
      if (space < 1 || !Number.isSafeInteger(size) || size < 0) throw new Error('无法读取远端文件大小');
      return { size, stamp: value.slice(space + 1) };
    },
    async prepare(directory) {
      await shell(`
        umask 077
        [ -d "$1" ] || mkdir -- "$1" || exit 1
        [ ! -L "$1" ] && [ ! -L "$1/data" ] || exit 1
        if [ ! -e "$1/data" ]; then (set -C; : > "$1/data") || exit 1; fi
        [ -f "$1/data" ]
      `, [directory]);
    },
    async read(path, offset, _length, expected) {
      return (await shell(`
        ${remoteVersion}
        [ -f "$1" ] || { echo '${sourceChanged}' >&2; exit 1; }
        exec 3<"$1"
        [ -f /dev/fd/3 ] && [ "$(version /dev/fd/3)" = "$3" ] || { echo '${sourceChanged}' >&2; exit 1; }
        dd bs=${blockSize} skip="$2" count=1 <&3
      `, [path, String(offset / blockSize), `${expected.size} ${expected.stamp}`])).stdout;
    },
    async write(path, offset, data) {
      const chunk = posix.join(posix.dirname(path), `chunk-${offset / blockSize}`);
      await connection.fs.writeFile(chunk, data);
      // Each block is written at its own offset, so retrying a block cannot duplicate bytes.
      await shell(`dd if="$1" of="$2" bs=${blockSize} seek="$3" conv=notrunc && rm -f -- "$1"`, [chunk, path, String(offset / blockSize)]);
    },
    async fitsName(path) {
      const result = await run('stat', [path], [1]);
      return !Buffer.from(result.stderr).toString().trimEnd().endsWith(': File name too long');
    },
    async publish(path, target, length, signal) {
      signal.throwIfAborted();
      const marker = copyOwner(posix.dirname(path), target);
      const result = await shell(`
        ${remoteIdentity}
        validate_stage() {
          [ -f "$1" ] && [ "$(size "$1")" = "$2" ] || { echo '传输临时文件已变化' >&2; exit 1; }
        }
        if [ -e "$2" ] || [ -L "$2" ]; then
          if [ -f "$2" ] && [ ! -L "$2" ]; then
            [ "$1" -ef "$2" ] && exit 0
            if [ -f "$3" ]; then
              owner=$(cat "$3") || exit 1
              current=$(identity "$2") || exit 1
              if [ -n "$owner" ] && [ "$owner" = "$current" ]; then
                [ "$(cat "$3.done" 2>/dev/null)" = "$owner" ] && exit 0
                validate_stage "$1" "$5"
                size "$2" && exit 4
                exit 1
              fi
            fi
            if [ ! -s "$3" ] && [ -f "$3.reserve" ] && [ "$(size "$2")" = 0 ]; then exit 5; fi
          fi
          exit 3
        fi
        validate_stage "$1" "$5"
        if [ "$system" = Darwin ]; then
          /usr/bin/osascript -l JavaScript -e "$4" "$1" "$2" 2>/dev/null && exit 0
        else
          ln -T -- "$1" "$2" 2>/dev/null && exit 0
        fi
        if [ -e "$2" ] || [ -L "$2" ]; then exit 3; fi
        (umask 077; : > "$3.reserve") || exit 1
        (umask 077; set -C; {
          exec 3>&1
          [ -f /dev/fd/3 ] || exit 3
          identity /dev/fd/3 >| "$3" || exit 5
        } > "$2")
        case "$?" in 0) echo 0; exit 4;; 5) exit 1;; esac
        if [ -e "$2" ] || [ -L "$2" ]; then exit 3; fi
        exit 1
      `, [path, target, marker, linkOnMac, String(length)], [3, 4, 5]);
      if (result.code !== 4) return result.code === 0 ? 'saved' : result.code === 5 ? 'unclaimed' : 'occupied';
      const saved = Number(Buffer.from(result.stdout).toString().trim());
      if (!Number.isSafeInteger(saved) || saved < 0 || saved > length) throw new Error('传输目标已变化');
      // One agent exec has a time limit. Copy each block into the reserved file through a checked descriptor.
      const retained = resumeOffset(saved, length);
      for (let offset = 0; offset < length; offset += blockSize) {
        signal.throwIfAborted();
        if (offset < retained) {
          const same = await onCopyTarget(`
            command -v cmp >/dev/null 2>&1 || exit 3
            work=$(mktemp -d /tmp/wangcai-compare.XXXXXX) || exit 3
            trap 'rm -rf -- "$work"' EXIT
            mkfifo "$work/block" || exit 3
            dd if="$1" bs=${blockSize} skip="$4" count=1 2>/dev/null > "$work/block" &
            producer=$!
            if dd bs=${blockSize} skip="$4" count=1 2>/dev/null <&3 | cmp -s "$work/block" -; then
              wait "$producer" || exit 1
              exit 0
            fi
            kill "$producer" 2>/dev/null || :
            wait "$producer" 2>/dev/null
            exit 3
          `, [path, target, marker, String(offset / blockSize)], [3]);
          if (same.code === 0) continue;
        }
        signal.throwIfAborted();
        await onCopyTarget(`
          dd if="$1" bs=${blockSize} skip="$4" seek="$4" count=1 conv=notrunc >&3
        `, [path, target, marker, String(offset / blockSize)]);
      }
      await shell(`
        ${remoteIdentity}
        ${checkCopyOwner}
        [ "$(size "$2")" = "$4" ] || exit 1
        printf '%s\n' "$owner" > "$3.done"
      `, [path, target, marker, String(length)]);
      return 'saved';
    },
    async unfinished(directory, target) {
      const marker = copyOwner(directory, target);
      const left = await shell(`
        ${remoteIdentity}
        if [ -f "$1" ] && [ ! -L "$1" ]; then
          if [ -s "$2" ]; then
            owner=$(cat "$2") || exit 1
            current=$(identity "$1") || exit 1
            if [ "$owner" = "$current" ] && [ "$(cat "$2.done" 2>/dev/null)" != "$owner" ]; then echo unfinished; fi
          elif [ -f "$2.reserve" ] && [ "$(size "$1")" = 0 ]; then echo unfinished
          fi
        fi
      `, [target, marker]);
      return Buffer.from(left.stdout).toString().trim() === 'unfinished';
    },
    async clean(directory) {
      await run('rm', ['-rf', '--', directory]);
    },
  };
}
