import type { DirectoryEntry, FileClick, Profile } from '@lengmoxxl/sdk';
export type { FileClick } from '@lengmoxxl/sdk';

// The identity of a machine: the id, plus the host that tells two machines with one id apart.
export const machineKey = (machine: FileClick['machine']) => `${machine.id}|${machine.host ?? ''}`;

const lostConnection = [
  { message: 'Machine is not connected.', prefix: 'Machine is not connected' },
  { message: 'Disconnected. Reconnecting…', prefix: 'Disconnected. Reconnecting' },
  { message: 'Connection lost; input was not replayed.', prefix: 'Connection lost' },
];

// IPC preserves the SDK message but drops the error code. A path can itself contain a code.
export function connectionFailure(message: string) {
  if (/^(?:(?:\w+|SSH tunnel) timed out|(?:\w+ )?ETIMEDOUT)\b/.test(message)) return 'timeout';
  if (lostConnection.some(({ prefix }) => message.startsWith(prefix)) ||
    /^(?:\w+ )?(?:ECONNRESET|ECONNREFUSED|EPIPE|EHOSTUNREACH|ENETUNREACH)\b/.test(message)) return 'disconnected';
}

// The failure text as the user reads it: a lost connection says what to do.
export function transferMessage(message: string) {
  for (const { message: lost } of lostConnection) {
    if (message === lost || message.startsWith(`${lost}。`)) return `连接已断开，请重连后重试${message.slice(lost.length)}`;
  }
  return message;
}

export const childOf = (base: string, name: string) => `${base === '/' ? '' : base}/${name}`;
export const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
export const containsPath = (base: string, path: string) => base === path || path.startsWith(childOf(base, ''));
export const relativeEntryPath = (directory: string, path: string) => path.slice(directory === '/' ? 1 : directory.length + 1);
export const displayPath = (base: string, path: string) =>
  path === base ? '.' : path.startsWith(childOf(base, '')) ? relativeEntryPath(base, path) : path;
export const foldName = (name: string) => name.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');

export const entryText = ({ name, isDirectory }: DirectoryEntry) =>
  name.replace(/[\\\r\n]/g, (character) => character === '\n' ? '\\n' : character === '\r' ? '\\r' : '\\\\') + (isDirectory ? '/' : '');
export const validEntryPath = (path: string) => path.split('/').every((name) => name !== '' && name !== '.' && name !== '..' && !name.includes('\0'));

export type DirectoryChange = DirectoryEntry & { from?: string; copy?: true; remove?: true };
export type DirectoryListing = { identity: string; entries: DirectoryEntry[] };
export type DirectoryEditBinding = { path: string; identity: string };
export type DirectoryEditRequest = {
  machine: FileClick['machine']; path: string; changes: Array<DirectoryChange & { directory: string }>; bindings: DirectoryEditBinding[];
};
export type DirectoryEditSnapshot = { steps: DirectoryChange[]; directoryStamp: string };
export type DirectoryEditPreview = DirectoryEditSnapshot | { problem: string };
export type DirectoryEditDirectory = { path: string; editedElsewhere?: true };
export type DirectoryEditPaths = { source: string; destination?: string };
export type DirectoryEffect = DirectoryChange & { paths?: DirectoryEditPaths };
export type DirectoryEditResult = {
  applied: number[]; created?: string[]; aliases?: Record<string, string>; detached?: string[];
  linkFallbacks?: Record<string, string>; directoryPaths?: Record<number, DirectoryEditPaths>;
  movedIdentities?: Record<string, { previous: string; current: string }>;
  changedOnDisk?: true; problem?: string;
};

export const changesDirectoryLocation = ({ isDirectory, copy, from, remove }: DirectoryChange) => isDirectory && !copy && (from !== undefined || remove === true);

export function directoryAfter(path: string, changes: DirectoryEffect[], aliases: Array<[string, string]>, detached: ReadonlySet<string>,
  linkFallbacks?: Record<string, string>) {
  let relocated = false;
  let removed = false;
  let followedLink = false;
  for (const change of changes) {
    if (!changesDirectoryLocation(change)) continue;
    const { from, name, paths } = change;
    const source = from ?? name;
    const prefix = containsPath(source, path) ? source
      : paths && containsPath(paths.source, path) ? paths.source
      : aliases.find(([alias, original]) => original === source && containsPath(alias, path))?.[0];
    if (prefix === undefined) continue;
    if (from === undefined) {
      path = parentOf(paths?.source ?? name);
      removed = true;
    } else {
      const originalTarget = linkFallbacks?.[source];
      const destination = originalTarget ?? paths?.destination ?? name;
      path = path === prefix ? destination : childOf(destination, relativeEntryPath(prefix, path));
      relocated = true;
      removed ||= detached.has(source);
      followedLink ||= originalTarget !== undefined;
    }
  }
  return { path, relocated, removed, followedLink };
}

export type TransferDirection = 'download' | 'upload';
export type TransferStatus = {
  direction: TransferDirection;
  phase: 'running' | 'saving' | 'done';
  workspaceId?: string;
  name: string;
  destination: string;
  destinationMachine?: string;
  bytes: number;
  total?: number;
  path?: string;
};

// VS Code's decoration letters: git's M/A/D/R/C/T, with 'U' for untracked and '!' for a conflict.
export type GitLetter = 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U' | '!';
// The marks a repository's columns carry: the root they belong to, and one letter per changed path under it.
export type GitStatus = { root: string; states: Record<string, GitLetter> };

// The config this plugin accepts: main.ts declares a schema for the same fields.
export type Font = { family: string };
export type Settings = Profile & { font: Font };
