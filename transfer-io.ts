import type { BigIntStats } from 'node:fs';
import { constants, link, lstat, mkdir, open, rm, stat, type FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import type { MachineConnection } from '@lengmoxxl/sdk';

// An agent exec reply can hold up to 8 MiB. Keep every read and write bounded below that.
export const blockSize = 4 * 1024 * 1024;
export const sourceChanged = '源文件已变化，请重新传输';

export interface TransferStorage {
  fileSize(path: string): Promise<number | undefined>;
  prepare(directory: string): Promise<void>;
  // Offsets are byte positions and always a multiple of blockSize; read returns the block at that offset, up to
  // `length` bytes, and write stores one block there. The remote side skips whole blocks for these calls.
  read(path: string, offset: number, length: number): Promise<Uint8Array>;
  write(path: string, offset: number, data: Uint8Array): Promise<void>;
  fitsName(path: string): Promise<boolean>;
  publish(path: string, target: string, size: number, signal: AbortSignal): Promise<boolean>;
  clean(directory: string): Promise<void>;
}

const fileIdentity = (info: BigIntStats) => `${info.dev}:${info.ino}`;

async function openRegular(path: string, flags: number) {
  // Check the opened file because the name can be replaced after checking its size.
  const file = await open(path, flags | constants.O_NONBLOCK, 0o600);
  try {
    if (!(await file.stat()).isFile()) throw new Error('只能传输普通文件');
    return file;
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
  async fileSize(path) {
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info) return;
    if (!info.isFile()) throw new Error('只能传输普通文件');
    return info.size;
  },
  prepare: (directory) => mkdir(directory, { mode: 0o700 }),
  async read(path, offset, length) {
    const file = await openRegular(path, constants.O_RDONLY);
    try { return await readAt(file, offset, length); }
    finally { await file.close(); }
  },
  async write(path, offset, data) {
    const flags = offset === 0 ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL : constants.O_WRONLY | constants.O_NOFOLLOW;
    const file = await openRegular(path, flags);
    try { await writeAt(file, offset, data); }
    finally { await file.close(); }
  },
  async fitsName(path) {
    return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENAMETOOLONG');
  },
  async publish(path, target, size, signal) {
    signal.throwIfAborted();
    const part = await lstat(path);
    if (!part.isFile() || part.size !== size) throw new Error('传输临时文件已变化');
    try {
      await link(path, target);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      if (code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EPERM' && code !== 'ENOSYS') throw error;
    }
    const file = await open(target, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!file) return false;
    let staged: FileHandle | undefined;
    let failure: unknown;
    try {
      const owner = fileIdentity(await file.stat({ bigint: true }));
      staged = await openRegular(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      for (let offset = 0; offset < size; offset += blockSize) {
        signal.throwIfAborted();
        const length = Math.min(blockSize, size - offset);
        const block = await readAt(staged, offset, length);
        if (block.length !== length) throw new Error('传输临时文件已变化');
        signal.throwIfAborted();
        await writeAt(file, offset, block);
      }
      const saved = await lstat(target, { bigint: true });
      if (!saved.isFile() || fileIdentity(saved) !== owner || Number(saved.size) !== size) throw new Error('传输目标已变化');
    } catch (error) {
      failure = error;
    }
    const closed = await Promise.allSettled([file.close(), staged?.close()]);
    failure ??= closed.find(result => result.status === 'rejected')?.reason;
    if (failure) throw new Error(`${(failure as Error).message}。目标可能留有未完成的文件 ${target}`, { cause: failure });
    return true;
  },
  clean: (directory) => rm(directory, { recursive: true, force: true }),
};

const linkOnMac = `
ObjC.import('Foundation');
function run([source, target]) {
  if (!$.NSFileManager.defaultManager.linkItemAtPathToPathError(source, target, null)) throw new Error('无法保存文件');
}
`;
const detectRemoteSystem = 'system=$(uname -s)';
const remoteFileSize = `
  size() {
    if [ "$system" = Darwin ]; then stat -L -f '%z' "$1"; else stat -L -c '%s' -- "$1"; fi
  }
`;
// macOS gives /dev/fd entries the devfs device number, even when the inode belongs to a different volume.
const remoteFileIdentity = `
  identity() {
    if [ "$system" = Darwin ]; then
      stat -L -f '%i:%.9FB' "$1"
    else
      stat -L -c '%d:%i' -- "$1"
    fi
  }
`;
const remoteFileInfo = `${detectRemoteSystem}\n${remoteFileSize}\n${remoteFileIdentity}`;
const checkCopyOwner = `
  check_copy_owner() {
    [ -f "$1" ] && [ ! -L "$1" ] && [ "$(identity "$1")" = "$2" ]
  }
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
  const run = async (program: string, args: string[], accepted: number[] = [], uncertain?: string) => {
    const result = await connection.subprocess.exec(program, args, { cwd: '/', env: { LC_ALL: 'C' } }).catch((error: Error) => {
      if (uncertain) throw new Error(`${error.message}。${uncertain}`, { cause: error });
      throw error;
    });
    if (result.code !== 0 && !accepted.includes(result.code)) {
      throw new Error(Buffer.from(result.stderr).toString().trim() || '远端文件操作失败');
    }
    return result;
  };
  const shell = (script: string, args: string[], accepted?: number[], uncertain?: string) =>
    run('/bin/sh', ['-c', script, 'sh', ...args], accepted, uncertain);
  const copyBlock = (path: string, target: string, owner: string, offset: number) => shell(`
    [ -f "$2" ] && [ ! -L "$2" ] || exit 1
    ${detectRemoteSystem}
    export system
    if [ "$system" = Darwin ]; then
      exec /usr/bin/perl -e "$6" "$2" "$5" "$1" "$2" "$3" "$4"
    fi
    exec 4<"$2"
    [ -f /dev/fd/4 ] || exit 1
    exec 3<>/dev/fd/4
    exec /bin/sh -c "$5" sh "$1" "$2" "$3" "$4"
  `, [path, target, owner, String(offset / blockSize), `
    ${remoteFileIdentity}
    ${checkCopyOwner}
    check_copy_owner "$2" "$3" || exit 1
    [ -f /dev/fd/3 ] && [ "$(identity /dev/fd/3)" = "$3" ] || exit 1
    dd if="$1" bs=${blockSize} skip="$4" seek="$4" count=1 conv=notrunc >&3
  `, openCopyOnMac]);
  return {
    async fileSize(path) {
      const result = await shell(`
        ${detectRemoteSystem}
        ${remoteFileSize}
        [ -e "$1" ] || exit 3
        [ -f "$1" ] || { echo '只能传输普通文件' >&2; exit 1; }
        size "$1"
      `, [path], [3]);
      if (result.code === 3) return;
      const value = Buffer.from(result.stdout).toString().trim();
      const size = Number(value);
      if (!value || !Number.isSafeInteger(size) || size < 0) throw new Error('无法读取远端文件大小');
      return size;
    },
    async prepare(directory) {
      await run('mkdir', ['-m', '700', '--', directory], [], `远端可能留有临时目录 ${directory}`);
    },
    async read(path, offset) {
      return (await shell(`
        [ -f "$1" ] || { echo '${sourceChanged}' >&2; exit 1; }
        exec 3<"$1"
        [ -f /dev/fd/3 ] || { echo '${sourceChanged}' >&2; exit 1; }
        dd bs=${blockSize} skip="$2" count=1 <&3
      `, [path, String(offset / blockSize)])).stdout;
    },
    async write(path, offset, data) {
      const chunk = posix.join(posix.dirname(path), 'chunk');
      await connection.fs.writeFile(chunk, data);
      await shell(`umask 077; dd if="$1" of="$2" bs=${blockSize} seek="$3" conv=notrunc && rm -f -- "$1"`, [chunk, path, String(offset / blockSize)]);
    },
    async fitsName(path) {
      const result = await run('stat', [path], [1]);
      return !Buffer.from(result.stderr).toString().trimEnd().endsWith(': File name too long');
    },
    async publish(path, target, length, signal) {
      signal.throwIfAborted();
      const result = await shell(`
        ${remoteFileInfo}
        [ -f "$1" ] && [ ! -L "$1" ] && [ "$(size "$1")" = "$4" ] ||
          { echo '传输临时文件已变化' >&2; exit 1; }
        if [ "$system" = Darwin ]; then
          /usr/bin/osascript -l JavaScript -e "$3" "$1" "$2" 2>/dev/null && exit 0
        else
          ln -T -- "$1" "$2" 2>/dev/null && exit 0
        fi
        if [ -e "$2" ] || [ -L "$2" ]; then exit 3; fi
        (umask 077; set -C; exec 4>&1; {
          exec 3>&1
          [ -f /dev/fd/3 ] && identity /dev/fd/3 >&4 || exit 5
        } > "$2")
        case "$?" in
          0) exit 4;;
          5) printf '目标可能留有未完成的文件 %s\n' "$2" >&2; exit 5;;
        esac
        if [ -e "$2" ] || [ -L "$2" ]; then exit 3; fi
        exit 1
      `, [path, target, linkOnMac, String(length)], [3, 4, 5], `无法确认远端保存结果 ${target}`);
      if (result.code === 5) throw new Error(Buffer.from(result.stderr).toString().trim());
      if (result.code !== 4) return result.code === 0;
      const owner = Buffer.from(result.stdout).toString().trim();
      try {
        if (!owner) throw new Error('无法确认传输目标');
        // A single remote command can time out on a large copy.
        for (let offset = 0; offset < length; offset += blockSize) {
          signal.throwIfAborted();
          await copyBlock(path, target, owner, offset);
        }
        await shell(`
          ${remoteFileInfo}
          ${checkCopyOwner}
          check_copy_owner "$1" "$2" || exit 1
          [ "$(size "$1")" = "$3" ] || { echo '传输目标已变化' >&2; exit 1; }
        `, [target, owner, String(length)]);
      } catch (error) {
        throw new Error(`${(error as Error).message}。远端目标可能留有未完成的文件 ${target}`, { cause: error });
      }
      return true;
    },
    async clean(directory) {
      await run('rm', ['-rf', '--', directory]);
    },
  };
}
