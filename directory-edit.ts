import { posix } from 'node:path';
import type { MachineConnection } from '@lengmoxxl/sdk';
import { changesDirectoryLocation, childOf, directoryAfter, entryText, foldName, validEntryPath, type DirectoryChange, type DirectoryEditBinding, type DirectoryEditDirectory, type DirectoryEditPaths, type DirectoryEditRequest, type DirectoryEditResult, type DirectoryEditSnapshot } from './shared';

// Foundation names the exact destination on macOS, including case-only renames.
const renameOnMac = `
ObjC.import('Foundation');
function run([from, to]) {
  if (!$.NSFileManager.defaultManager.moveItemAtPathToPathError(from, to, null))
    throw 'Unable to rename entry';
}
`;
const trashOnMac = `
ObjC.import('Foundation');
function run([path]) {
  if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError($.NSURL.fileURLWithPath(path), null, null))
    throw '无法将条目移到废纸篓';
}
`;
const matchingFilenameOnMac = `
ObjC.import('Foundation');
function run([path, name, ...spellings]) {
  const url = $.NSURL.fileURLWithPath(path);
  const value = Ref();
  if (!url.getResourceValueForKeyError(value, $.NSURLVolumeSupportsCaseSensitiveNamesKey, null)) return -1;
  if (ObjC.unwrap(value[0])) {
    const type = Ref();
    // APFS compares normalization variants even on case-sensitive volumes.
    const normalized = url.getResourceValueForKeyError(type, $('NSURLVolumeTypeNameKey'), null) && ObjC.unwrap(type[0]) === 'apfs';
    if (name === undefined) return normalized ? 'normalized' : 'exact';
    return normalized ? spellings.findIndex((spelling) => spelling.normalize('NFC') === name.normalize('NFC')) : -1;
  }
  if (name === undefined) return 'folded';
  const locale = $.NSLocale.localeWithLocaleIdentifier('en_US_POSIX');
  const fold = (name) => ObjC.unwrap($(name).stringByFoldingWithOptionsLocale($.NSCaseInsensitiveSearch, locale)).normalize('NFC');
  const key = fold(name);
  return spellings.findIndex((spelling) => fold(spelling) === key);
}
`;

type NameIndex = Map<string, Set<string>>;
type DirectoryContents = { entries: Map<string, Entry>; originalNames: NameIndex; addedNames: NameIndex };
type Entry = {
  isDirectory: boolean;
  diskPath?: string;
  volumePath: string;
  children?: DirectoryContents;
  copied?: true;
};
type LocatedDirectory = { path: string; entry: Entry; parent?: LocatedDirectory; outside?: true };
type DirectoryProbe = { traversed?: Set<string>; missing?: Map<string, boolean>; creating?: Set<string>; blocked?: Set<string> };
type DirectoryBinding = { path: string; original: string };
type Step = {
  change: DirectoryChange; path: string; from?: string; index?: number; crossesVolume?: true;
  parents: DirectoryBinding[]; source: DirectoryBinding[]; linked?: DirectoryBinding;
};

const editedDirectoryPaths = ({ change, path, from }: Step): DirectoryEditPaths | undefined =>
  changesDirectoryLocation(change) ? from === undefined ? { source: path } : { source: from, destination: path } : undefined;

const absoluteChanges = (steps: Step[], cwd: string) => steps.map((step) => {
  const { from, name, ...change } = step.change;
  return { ...change, from: from === undefined ? undefined : childOf(cwd, from), name: childOf(cwd, name), paths: editedDirectoryPaths(step) };
});

function copyEntry(entry: Entry, volume?: string): Entry {
  const volumePath = volume ?? entry.volumePath;
  if (!entry.children) return { ...entry, volumePath, copied: true };
  const { entries, originalNames, addedNames } = entry.children;
  const children = {
    entries: new Map([...entries].map(([name, child]) => [name, copyEntry(child, volume)])),
    originalNames,
    addedNames: new Map([...addedNames].map(([name, spellings]) => [name, new Set(spellings)])),
  };
  return { ...entry, volumePath, children, copied: true };
}

function moveEntryToVolume(entry: Entry, volumePath: string) {
  entry.volumePath = volumePath;
  for (const child of entry.children?.entries.values() ?? []) moveEntryToVolume(child, volumePath);
}

const systems = new WeakMap<MachineConnection, Promise<string>>();
function directoryDisk(connection: MachineConnection) {
  const cwd = '/';
  const platform = () => {
    let system = systems.get(connection);
    if (system) return system;
    system = connection.subprocess.exec('uname', ['-s'], { cwd }).then((result) => {
      if (result.code !== 0) throw new Error(Buffer.from(result.stderr).toString().trim() || '无法确定所在机器的系统');
      return Buffer.from(result.stdout).toString().trim();
    }).catch((error: unknown) => {
      systems.delete(connection);
      throw error;
    });
    systems.set(connection, system);
    return system;
  };
  const identities = async (paths: string[], followLinks = false) => {
    const mac = await platform() === 'Darwin';
    const args = [mac ? '-f' : '-c', '%d:%i', '--', ...paths];
    if (followLinks) args.unshift('-L');
    const result = await connection.subprocess.exec(mac ? '/usr/bin/stat' : 'stat', args, { cwd });
    if (result.code === 0) return Buffer.from(result.stdout).toString().trim().split('\n');
  };
  const sameEntry = async (left: string, right: string) => {
    // stat must compare the directory entries themselves, including dangling symlinks.
    const ids = await identities([left, right]);
    return ids !== undefined && ids[0] === ids[1];
  };
  const matchingPrefix = async (path: string, directory: string) => {
    const prefix = directory === '/' ? '/' : path.split('/').slice(0, directory.split('/').length).join('/');
    if (prefix === directory || (foldName(prefix) === foldName(directory) && await sameEntry(directory, prefix))) return prefix;
  };
  const entersAnotherVolume = async (from: string, to: string, diskPath = '') => {
    if (from === to) return false;
    const mac = await platform() === 'Darwin';
    const result = await connection.subprocess.exec('/bin/sh', ['-c', `
      [ -n "$3" ] && [ -L "$3" ] && exit 1
      "$4" -L "$5" %d -- "$1" "$2"
    `, 'sh', from, to, diskPath, mac ? '/usr/bin/stat' : 'stat', mac ? '-f' : '-c'], { cwd });
    if (result.code !== 0) return false;
    const [source, destination] = Buffer.from(result.stdout).toString().trim().split('\n');
    return destination !== undefined && source !== destination;
  };
  const links = new Map<string, Promise<string | undefined>>();
  const readLink = (path: string) => {
    const known = links.get(path);
    if (known) return known;
    const pending = connection.subprocess.exec('readlink', [path], { cwd }).then(({ code, stdout }) =>
      code === 0 ? Buffer.from(stdout).toString().replace(/\n$/, '') : undefined);
    links.set(path, pending);
    return pending;
  };
  const directories = new Map<string, Promise<string | undefined>>();
  const directoryPath = (path: string) => {
    const known = directories.get(path);
    if (known) return known;
    const pending = connection.subprocess.exec('/bin/sh', ['-c', 'CDPATH= cd -P "$1" && printf %s "$PWD"', 'sh', path], { cwd })
      .then(({ code, stdout }) => code === 0 ? Buffer.from(stdout).toString() : undefined);
    directories.set(path, pending);
    return pending;
  };
  const compareFilenames = async (directory: string, args: string[]) => {
    if (await platform() !== 'Darwin') return undefined;
    const result = await connection.subprocess.exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', matchingFilenameOnMac, directory, ...args], { cwd });
    if (result.code === 0) return Buffer.from(result.stdout).toString().trim();
  };
  const matchingSpelling = async (directory: string, name: string, spellings: string[]) => {
    if (spellings.length) return spellings[Number(await compareFilenames(directory, [name, ...spellings]))];
  };
  const needsVolumeCheck = async (from: string, to: string) => {
    const destination = await compareFilenames(to, []);
    return (destination === 'folded' || destination === 'normalized') && destination !== await compareFilenames(from, []);
  };
  return { platform, identities, sameEntry, matchingPrefix, entersAnotherVolume, readLink, directoryPath, matchingSpelling, needsVolumeCheck };
}

export async function knownDirectoryPath(connection: MachineConnection, path: string, known: DirectoryEditBinding[]) {
  const disk = directoryDisk(connection);
  const prefixes = [path];
  for (let parent = path; parent !== '/';) {
    parent = posix.dirname(parent);
    prefixes.push(parent);
  }
  const ids = await disk.identities(prefixes, true);
  for (const [index, prefix] of prefixes.entries()) {
    for (const directory of known) {
      if (directory.identity !== ids?.[index]) continue;
      const original = await disk.identities([directory.path], true);
      if (original?.[0] !== directory.identity) continue;
      if (prefix === path) return directory.path;
      return childOf(directory.path, path.slice(prefix === '/' ? 1 : prefix.length + 1));
    }
  }
  return path;
}

export async function directoryIdentity(connection: MachineConnection, path: string) {
  const ids = await directoryDisk(connection).identities([path], true);
  if (!ids?.[0]) throw new Error(`无法读取目录：${path}`);
  return ids[0];
}

type DirectoryPlanningScope = {
  disk?: ReturnType<typeof directoryDisk>;
  bindings?: DirectoryEditBinding[];
  protectedPaths?: string[];
  aliases?: Array<[string, string]>;
};

export async function prepareDirectoryChanges(connection: MachineConnection, cwd: string, changes: DirectoryEditRequest['changes'],
  { disk = directoryDisk(connection), bindings = [], protectedPaths = [], aliases = [] }: DirectoryPlanningScope = {}) {
  if (bindings.length) {
    const paths = [...new Set(bindings.map(({ path }) => path))];
    const ids = await disk.identities(paths, true);
    const current = new Map(paths.map((path, index) => [path, ids?.[index]]));
    if (bindings.some(({ path, identity }) => current.get(path) !== identity)) throw new Error('目录已变化，请重新编辑');
  }
  const rememberName = (names: NameIndex, name: string) => {
    const key = foldName(name);
    const spellings = names.get(key);
    if (spellings) spellings.add(name);
    else names.set(key, new Set([name]));
  };
  const sources = new Map<string, number>();
  const destinations = new Map<string, number>();
  for (const [index, { from, name, isDirectory, copy, remove }] of changes.entries()) {
    if (!validEntryPath(name) || (from !== undefined && (!validEntryPath(from) || from === name))) throw new Error('目录变更包含无效路径');
    if (remove) {
      if (from !== undefined || copy) throw new Error('目录变更包含无效的删除');
      if (sources.has(name)) throw new Error(`源路径重复：${entryText({ name, isDirectory })}`);
      sources.set(name, index);
      continue;
    }
    if (copy && from === undefined) throw new Error('复制需要源路径');
    if (destinations.has(name)) throw new Error(`目标名称重复：${entryText({ name, isDirectory })}`);
    destinations.set(name, index);
    if (from === undefined) continue;
    if (name.startsWith(`${from}/`)) {
      throw new Error(`目标位于源路径下：${entryText({ name: from, isDirectory })}`);
    }
    if (!copy) {
      if (sources.has(from)) throw new Error(`源路径重复：${entryText({ name: from, isDirectory })}`);
      sources.set(from, index);
    }
  }

  const plannedPath = (paths: Map<string, number>) => {
    const spellings: NameIndex = new Map();
    for (const name of paths.keys()) rememberName(spellings, name);
    return async (name: string) => {
      const exact = paths.get(name);
      if (exact !== undefined) return exact;
      const variants = spellings.get(foldName(name));
      if (!variants) return undefined;
      const components = name.split('/');
      for (const variant of variants) {
        const other = variant.split('/');
        let matches = true;
        for (const [index, component] of components.entries()) {
          if (component === other[index]) continue;
          let parent = index === 0 ? cwd : childOf(cwd, components.slice(0, index).join('/'));
          while (parent !== cwd && !(await connection.fs.stat(parent))?.isDirectory) parent = posix.dirname(parent);
          if (await disk.matchingSpelling(parent, component, [other[index]]) === undefined) {
            matches = false;
            break;
          }
        }
        if (matches) return paths.get(variant);
      }
    };
  };
  const plannedSource = plannedPath(sources);
  const plannedDestination = plannedPath(destinations);

  // Follow the proposed tree without writing. A moved directory keeps its children and original disk path.
  const physicalRoot = (await disk.directoryPath(cwd)) ?? cwd;
  const root: LocatedDirectory = { path: physicalRoot, entry: { isDirectory: true, diskPath: physicalRoot, volumePath: physicalRoot } };
  const accesses = [cwd];
  const directoryEntries: string[] = [];
  const outside = new Map<string, Entry[]>([[foldName(physicalRoot), [root.entry]]]);
  const outsideEntry = async (path: string) => {
    const candidates = outside.get(foldName(path)) ?? [];
    for (const candidate of candidates) {
      if (candidate.diskPath === path || await disk.sameEntry(candidate.diskPath!, path)) return candidate;
    }
  };
  const outsideDirectory = async (path: string, listed?: Entry): Promise<LocatedDirectory> => {
    let entry = await outsideEntry(path);
    if (!entry) {
      entry = listed ?? { isDirectory: true, diskPath: path, volumePath: path };
      const key = foldName(path);
      outside.set(key, [...outside.get(key) ?? [], entry]);
    }
    return entry === root.entry ? root : { path: entry.diskPath!, entry, outside: true };
  };
  const steps: Step[] = [];
  const originalDirectory = (path: string, entry?: Entry): DirectoryBinding[] =>
    entry?.diskPath !== undefined && !entry.copied && entry.diskPath === entry.volumePath ? [{ path, original: entry.diskPath }] : [];
  const children = async (entry: Entry) => {
    if (entry.children) return entry.children;
    const contents: DirectoryContents = { entries: new Map(), originalNames: new Map(), addedNames: new Map() };
    const path = entry.diskPath;
    if (path !== undefined) {
      const originalOutside = outside.get(foldName(path))?.includes(entry) && entry.volumePath === path;
      for (const { name, isDirectory } of await connection.fs.readDirectory(path)) {
        const diskPath = childOf(path, name);
        const volumePath = entry.volumePath === path ? diskPath : entry.volumePath;
        const original = originalOutside && isDirectory ? await outsideEntry(diskPath) : undefined;
        contents.entries.set(name, original ?? { isDirectory, diskPath, volumePath, copied: entry.copied });
        rememberName(contents.originalNames, name);
      }
    }
    return entry.children = contents;
  };
  const childEntry = async (directory: Entry, name: string) => {
    const { entries, originalNames, addedNames } = await children(directory);
    const exact = entries.get(name);
    if (exact) return exact;
    const folded = foldName(name);
    const { diskPath } = directory;
    if (diskPath !== undefined) {
      const spellings = [...originalNames.get(folded) ?? []];
      let original: string | undefined;
      if (directory.volumePath !== diskPath) original = await disk.matchingSpelling(directory.volumePath, name, spellings);
      else if (!originalNames.get(folded)?.has(name)) {
        const matches: string[] = [];
        for (const spelling of spellings) {
          if (await disk.sameEntry(childOf(diskPath, spelling), childOf(diskPath, name))) matches.push(spelling);
        }
        // Distinct names can share an inode. Include the original spelling even after it moves.
        original = matches.length === 1 ? matches[0] : await disk.matchingSpelling(diskPath, name, matches);
      }
      if (original !== undefined) {
        const entry = entries.get(original);
        const path = childOf(diskPath, original);
        if (entry?.diskPath === path || (entry?.isDirectory && entry.diskPath !== undefined &&
          await disk.matchingPrefix(path, entry.diskPath) === path)) return entry;
      }
    }
    const staged = [...addedNames.get(folded) ?? []].filter((spelling) => entries.has(spelling));
    const matched = await disk.matchingSpelling(directory.volumePath, name, staged);
    if (matched !== undefined) return entries.get(matched);
  };
  const addChild = async (directory: Entry, name: string, entry: Entry) => {
    const { entries, addedNames } = await children(directory);
    entries.set(name, entry);
    rememberName(addedNames, name);
  };
  const walkAbsolute = async (path: string, links: Set<string>, probe?: DirectoryProbe): Promise<LocatedDirectory | undefined> =>
    walk(await outsideDirectory('/'), path.split('/'), false, links, probe);
  const walk = async (directory: LocatedDirectory, names: string[], create: boolean, links: Set<string>, probe?: DirectoryProbe): Promise<LocatedDirectory | undefined> => {
    probe?.traversed?.add(directory.path);
    for (const [index, name] of names.entries()) {
      if (!name || name === '.') continue;
      if (name === '..') {
        directory = directory.parent ?? await outsideDirectory(posix.dirname(directory.path));
        probe?.traversed?.add(directory.path);
        continue;
      }
      const path = childOf(directory.path, name);
      let direct = directory.outside && directory.entry.diskPath === directory.path && !directory.entry.children;
      let next: Entry | undefined;
      let target: string | undefined;
      if (!direct) {
        try { next = await childEntry(directory.entry, name); }
        catch (error) {
          if (directory.entry.diskPath === undefined || directory.entry.children) throw error;
          direct = true;
        }
      }
      if (direct) {
        const backing = directory.entry.diskPath!;
        const diskPath = childOf(backing, name);
        target = await disk.readLink(diskPath);
        const stat = target === undefined ? await connection.fs.stat(diskPath) : undefined;
        if (stat) {
          const volumePath = backing === directory.entry.volumePath ? diskPath : directory.entry.volumePath;
          next = { diskPath, volumePath, isDirectory: stat.isDirectory, copied: directory.entry.copied };
          if (next.isDirectory && !next.copied && diskPath === volumePath) next = (await outsideDirectory(diskPath, next)).entry;
        }
      } else if (next?.diskPath !== undefined) target = await disk.readLink(next.diskPath);
      if (!next && target === undefined && create) {
        next = { isDirectory: true, volumePath: directory.entry.volumePath };
        if (probe?.creating) probe.creating.add(path);
        else {
          await addChild(directory.entry, name, next);
          const relative = names.slice(0, index + 1).join('/');
          const parents = originalDirectory(directory.path, directory.entry);
          steps.push({ change: { name: relative, isDirectory: true }, path, parents, source: [] });
        }
      }
      let located: LocatedDirectory | undefined;
      if (target !== undefined) {
        if (links.has(path)) {
          if (probe?.creating) return undefined;
          throw new Error(`无法解析符号链接：${path}`);
        }
        probe?.traversed?.add(path);
        const resolvedLinks = new Set(links).add(path);
        located = posix.isAbsolute(target)
          ? await walkAbsolute(target, resolvedLinks, probe)
          : await walk(directory, target.split('/'), false, resolvedLinks, probe);
      } else if (next?.isDirectory) {
        if (next === root.entry) located = { path, entry: next, parent: directory };
        else if (directory.outside && next.diskPath !== undefined && directory.path === directory.entry.diskPath &&
          await disk.matchingPrefix(path, next.diskPath) === path) {
          located = { ...await outsideDirectory(next.diskPath, next), parent: directory };
        } else located = { path, entry: next, parent: directory, outside: directory.outside };
      }
      if (!located) {
        const blockingFile = next?.isDirectory === false || (direct && target !== undefined);
        if (blockingFile) probe?.blocked?.add(path);
        if ((target === undefined || blockingFile) && probe?.missing) {
          const needsProvider = target === undefined && links.size > 0;
          let unresolved = path;
          probe.missing.set(unresolved, needsProvider);
          for (const name of names.slice(index + 1)) {
            unresolved = posix.resolve(unresolved, name);
            if (name && name !== '.' && name !== '..') probe.missing.set(unresolved, needsProvider);
          }
        }
        if (create && !probe?.creating) throw new Error(`上级路径被文件占用：${entryText({ name: names.slice(0, index + 1).join('/'), isDirectory: false })}`);
        return undefined;
      }
      directory = located;
      probe?.traversed?.add(directory.path);
    }
    return directory;
  };
  const containingDirectory = async (path: string, create: boolean) => {
    const directory = await walk(root, path.split('/').slice(0, -1), create, new Set());
    for (let ancestor = directory; ancestor; ancestor = ancestor.parent) {
      if (ancestor.entry.diskPath !== undefined) accesses.push(ancestor.entry.diskPath);
    }
    return directory;
  };
  const checkVolumeNames = async (entry: Entry, volume: string, path: string) => {
    if (!entry.isDirectory || (entry.diskPath !== undefined && await disk.readLink(entry.diskPath) !== undefined)) return;
    const { entries } = await children(entry);
    const seen: NameIndex = new Map();
    for (const [name, child] of entries) {
      const spellings = [...seen.get(foldName(name)) ?? []];
      const duplicate = await disk.matchingSpelling(volume, name, spellings);
      if (duplicate !== undefined) throw new Error(`目录中已有同名条目：${entryText({ name: childOf(path, name), isDirectory: child.isDirectory })}`);
      rememberName(seen, name);
    }
    for (const [name, child] of entries) await checkVolumeNames(child, volume, childOf(path, name));
  };
  // Free occupied paths first. Changes inside an existing directory follow that directory when it moves.
  const dependencies = changes.map(() => new Set<number>());
  const possibleParents = changes.map(() => [] as number[][]);
  const physicalSlot = async (name: string) => {
    const parent = await disk.directoryPath(posix.dirname(childOf(cwd, name)));
    if (parent !== undefined) return childOf(parent, posix.basename(name));
  };
  type PhysicalPaths = Map<string, Array<{ path: string; index: number }>>;
  const rememberPhysicalPath = (paths: PhysicalPaths, path: string, index: number) => {
    const folded = foldName(path);
    paths.set(folded, [...paths.get(folded) ?? [], { path, index }]);
  };
  const physicalSources: PhysicalPaths = new Map();
  for (const [name, index] of sources) {
    const path = await physicalSlot(name);
    if (path !== undefined) rememberPhysicalPath(physicalSources, path, index);
  }
  const incomingPaths: PhysicalPaths = new Map();
  const implicitDirectories: PhysicalPaths = new Map();
  for (const [name, index] of destinations) {
    const creating = new Set<string>();
    const parent = await walk(root, name.split('/').slice(0, -1), true, new Set(), { creating });
    if (parent) rememberPhysicalPath(incomingPaths, childOf(parent.path, posix.basename(name)), index);
    for (const path of creating) rememberPhysicalPath(implicitDirectories, path, index);
  }
  const physicalChanges = async (paths: PhysicalPaths, actual: string) => {
    const parent = posix.dirname(actual);
    const basename = posix.basename(actual);
    const matches: number[] = [];
    for (const { path, index } of paths.get(foldName(actual)) ?? []) {
      if (path === actual) matches.push(index);
      else {
        const folder = posix.dirname(path);
        if ((folder === parent || await disk.sameEntry(folder, parent)) &&
          (posix.basename(path) === basename || await disk.matchingSpelling(parent, basename, [posix.basename(path)]) !== undefined)) matches.push(index);
      }
    }
    return matches;
  };
  const sourceOnDisk = async (name: string) => {
    if (!physicalSources.size) return undefined;
    const path = await physicalSlot(name);
    if (path !== undefined) return (await physicalChanges(physicalSources, path))[0];
  };
  const orderForDirectoryPaths = async (path: string, index: number, arrivingDirectory?: number) => {
    if (!physicalSources.size && !incomingPaths.size && !implicitDirectories.size) return;
    const traversed = new Set<string>();
    const missing = new Map<string, boolean>();
    const blocked = new Set<string>();
    await walk(root, path.split('/').slice(0, -1), false, new Set(), { traversed, missing, blocked });
    for (const directory of traversed) {
      for (const move of physicalSources.get(foldName(directory)) ?? []) {
        if (move.index === index || (move.index === arrivingDirectory && directory === root.path)) continue;
        if (changes[move.index].isDirectory &&
          (move.path === directory || await disk.sameEntry(move.path, directory))) dependencies[move.index].add(index);
      }
    }
    for (const [directory, needsProvider] of missing) {
      const arriving = (await physicalChanges(incomingPaths, directory))[0];
      if (arriving !== undefined) {
        if (arriving !== index) dependencies[index].add(arriving);
        continue;
      }
      if (needsProvider) {
        const providers = (await physicalChanges(implicitDirectories, directory)).filter((provider) => provider !== index);
        if (providers.length) possibleParents[index].push(providers);
      }
    }
    for (const file of blocked) {
      const leaving = (await physicalChanges(physicalSources, file)).find((index) => !changes[index].isDirectory);
      if (leaving !== undefined && leaving !== index) dependencies[index].add(leaving);
    }
  };
  for (const [index, { from, name, directory, copy, remove }] of changes.entries()) {
    if (!remove) {
      let incomingParent: { path: string; index: number } | undefined;
      for (let parent = posix.dirname(name); parent !== '.'; parent = posix.dirname(parent)) {
        const leaving = await plannedSource(parent);
        const arriving = await plannedDestination(parent);
        if (leaving !== undefined && changes[leaving].isDirectory &&
          (arriving === undefined || directory === parent || directory.startsWith(`${parent}/`))) {
          dependencies[leaving].add(index);
        } else if (arriving !== undefined) {
          dependencies[index].add(arriving);
          incomingParent = { path: parent, index: arriving };
        } else if (leaving !== undefined) dependencies[index].add(leaving);
      }
      const taken = await plannedSource(name) ?? (incomingParent === undefined ? await sourceOnDisk(name) : undefined);
      if (taken !== undefined && taken !== index) dependencies[index].add(taken);
      await orderForDirectoryPaths(incomingParent?.path ?? name, index, incomingParent?.index);
    }
    const source = remove ? name : from;
    if (source === undefined) continue;
    if (copy) {
      const moving = await plannedSource(source) ?? await sourceOnDisk(source);
      if (moving !== undefined) dependencies[moving].add(index);
    }
    for (let parent = posix.dirname(source); parent !== '.'; parent = posix.dirname(parent)) {
      const enclosingMove = await plannedSource(parent);
      if (enclosingMove !== undefined) dependencies[enclosingMove].add(index);
    }
    await orderForDirectoryPaths(source, index);
  }
  type Requirement = { index: number; met: boolean };
  const followers = changes.map(() => [] as Requirement[]);
  const pending = changes.map(() => 0);
  const order: number[] = [];
  for (const [index, needed] of dependencies.entries()) {
    const requirements = [...Array.from(needed, (before) => [before]), ...possibleParents[index]];
    pending[index] = requirements.length;
    if (!requirements.length) order.push(index);
    for (const providers of requirements) {
      const requirement = { index, met: false };
      for (const provider of providers) followers[provider].push(requirement);
    }
  }
  for (const index of order) {
    for (const requirement of followers[index]) {
      if (requirement.met) continue;
      requirement.met = true;
      if (--pending[requirement.index] === 0) order.push(requirement.index);
    }
  }
  if (order.length !== changes.length) throw new Error('目录变更会形成循环，请先用一个临时路径腾出位置');

  const linkedDirectories = new Map<number, LocatedDirectory>();
  for (const [index, { from, isDirectory, copy }] of changes.entries()) {
    if (!isDirectory || copy || from === undefined || await disk.readLink(childOf(cwd, from)) === undefined) continue;
    const directory = await walk(root, from.split('/'), false, new Set());
    if (directory) linkedDirectories.set(index, directory);
  }
  const protectedBindings = new Map<string, Entry | undefined>();
  for (const path of protectedPaths) {
    const directory = await walkAbsolute(path, new Set());
    protectedBindings.set(path, directory?.entry);
  }

  for (const index of order) {
    const change = changes[index];
    const { from, name, isDirectory, copy, remove } = change;
    const sourcePath = remove ? name : from;
    const original = sourcePath === undefined ? undefined : await containingDirectory(sourcePath, false);
    const source = original && (await children(original.entry)).entries;
    const sourceName = sourcePath === undefined ? '' : posix.basename(sourcePath);
    const entry = source?.get(sourceName);
    if (sourcePath !== undefined && entry?.isDirectory !== isDirectory) throw new Error(`源条目已变化：${entryText({ name: sourcePath, isDirectory })}`);
    if (entry?.isDirectory && entry.diskPath !== undefined) directoryEntries.push(entry.diskPath);
    const originalPath = original && childOf(original.path, sourceName);
    const sourceParent = original ? originalDirectory(original.path, original.entry) : [];
    const sourceEntry = isDirectory && originalPath !== undefined ? originalDirectory(originalPath, entry) : [];
    if (remove) {
      source?.delete(sourceName);
      steps.push({ change, index, path: originalPath!, parents: sourceParent, source: sourceEntry });
      continue;
    }
    const destination = (await containingDirectory(name, true))!;
    const parent = destination.entry;
    if (entry?.isDirectory) {
      for (let ancestor: LocatedDirectory | undefined = destination; ancestor; ancestor = ancestor.parent) {
        if (ancestor.entry === entry) throw new Error(`目标位于源路径下：${entryText({ name: from!, isDirectory })}`);
      }
    }
    const destinationName = posix.basename(name);
    const occupied = await childEntry(parent, destinationName);
    if (occupied && (occupied !== entry || copy || sourceName === destinationName)) throw new Error(`目录中已有同名条目：${entryText(change)}`);
    if (!copy) source?.delete(sourceName);
    const volume = entry && isDirectory && (copy || original?.entry !== parent) &&
      await disk.entersAnotherVolume(entry.volumePath, parent.volumePath, entry.diskPath) ? parent.volumePath : undefined;
    if (entry && volume !== undefined && await disk.needsVolumeCheck(entry.volumePath, volume)) await checkVolumeNames(entry, volume, name);
    const placed = entry ? copy ? copyEntry(entry, volume) : entry : { isDirectory, volumePath: parent.volumePath };
    if (!copy && volume !== undefined) moveEntryToVolume(placed, volume);
    await addChild(parent, destinationName, placed);
    const parents = [...sourceParent, ...originalDirectory(destination.path, parent)];
    const referent = linkedDirectories.get(index);
    const linked = referent?.entry.diskPath === undefined ? undefined : { path: referent.path, original: referent.entry.diskPath };
    if (linked) accesses.push(linked.original);
    steps.push({ change, index, path: childOf(destination.path, destinationName), from: originalPath,
      crossesVolume: !copy && volume !== undefined ? true : undefined, parents, source: sourceEntry, linked });
  }
  const paths = [...new Set(accesses)];
  const entries = [...new Set(directoryEntries)];
  const [ids, entryIds] = await Promise.all([disk.identities(paths, true), entries.length ? disk.identities(entries) : []]);
  if (ids?.length !== paths.length || entryIds?.length !== entries.length) throw new Error('目录已变化，请重新预览');
  const detached = new Set<string>();
  const retainsBinding = (directory: LocatedDirectory | undefined, original: Entry | undefined) =>
    directory?.entry === original && (original === undefined || original.diskPath === original.volumePath);
  let protectedConflict = false;
  if (linkedDirectories.size || protectedBindings.size) {
    const absolute = absoluteChanges(steps, cwd);
    // A later step can restore the link's original target at its new location.
    for (const [offset, { index }] of steps.entries()) {
      const linked = index === undefined ? undefined : linkedDirectories.get(index)?.entry;
      const { name, from, paths } = absolute[offset];
      if (linked === undefined || from === undefined) continue;
      const next = directoryAfter(paths?.destination ?? name, absolute.slice(offset + 1), aliases, detached);
      const target = next.removed ? undefined : await walkAbsolute(next.path, new Set()).catch(() => undefined);
      if (target?.entry !== linked) detached.add(from);
    }
    for (const [path, original] of protectedBindings) {
      const next = directoryAfter(path, absolute, aliases, detached);
      const directory = next.removed ? undefined : await walkAbsolute(next.path, new Set()).catch(() => undefined);
      if (retainsBinding(directory, original)) continue;
      protectedConflict = true;
      break;
    }
  }
  const parentIds = new Map(paths.map((path, index) => [path, ids[index]]));
  const sourceIds = new Map(entries.map((path, index) => [path, entryIds[index]]));
  const directoryStamp = JSON.stringify([accesses.map((path) => parentIds.get(path)), directoryEntries.map((path) => sourceIds.get(path))]);
  return { steps, directoryStamp, protectedConflict, detached, parentIds, sourceIds };
}

export async function editDirectory(connection: MachineConnection, cwd: string, changes: DirectoryEditRequest['changes'],
  reviewed: DirectoryEditSnapshot, directories: DirectoryEditDirectory[], bindings: DirectoryEditBinding[] = [],
  signal?: AbortSignal): Promise<DirectoryEditResult> {
  const disk = directoryDisk(connection);
  const aliases = new Map<string, string>();
  const knownPrefixes = new Map<string, Set<string>>();
  if (changes.some(changesDirectoryLocation)) {
    for (const { path } of directories) {
      if (!posix.isAbsolute(path)) continue;
      for (let prefix = path; prefix !== '/'; prefix = posix.dirname(prefix)) {
        const key = foldName(posix.basename(prefix));
        const prefixes = knownPrefixes.get(key) ?? new Set();
        prefixes.add(prefix);
        knownPrefixes.set(key, prefixes);
      }
    }
  }
  for (const change of changes) {
    if (!changesDirectoryLocation(change)) continue;
    const original = childOf(cwd, change.from ?? change.name);
    const name = posix.basename(original);
    const prefixes = knownPrefixes.get(foldName(name));
    if (!prefixes) continue;
    const originalParent = await disk.directoryPath(posix.dirname(original));
    if (originalParent === undefined) continue;
    for (const prefix of prefixes) {
      if (prefix === original || aliases.has(prefix)) continue;
      const parent = await disk.directoryPath(posix.dirname(prefix));
      if (parent === undefined || (parent !== originalParent && !await disk.sameEntry(parent, originalParent))) continue;
      if (!await disk.sameEntry(original, prefix)) continue;
      const spelling = posix.basename(prefix);
      if (spelling !== name && await disk.readLink(original) !== undefined &&
        await disk.matchingSpelling(originalParent, spelling, [name]) === undefined) continue;
      aliases.set(prefix, original);
    }
  }
  const aliasEntries = [...aliases];
  const protectedPaths = directories.flatMap(({ path, editedElsewhere }) => editedElsewhere ? [path] : []);
  const { steps, directoryStamp, protectedConflict, detached, parentIds, sourceIds } =
    await prepareDirectoryChanges(connection, cwd, changes, { disk, bindings, protectedPaths, aliases: aliasEntries });
  if (directoryStamp !== reviewed.directoryStamp || steps.length !== reviewed.steps.length || steps.some(({ change }, index) => {
    const seen = reviewed.steps[index];
    return change.name !== seen.name || change.from !== seen.from || change.isDirectory !== seen.isDirectory ||
      change.copy !== seen.copy || change.remove !== seen.remove;
  })) return { applied: [], problem: '目录已变化，请重新预览' };
  if (protectedConflict) return { applied: [], problem: '请先处理其他标签页中该目录的变更' };
  const matchedAliases = aliasEntries;
  const identityAt = async (path: string, followLinks = true) => (await disk.identities([path], followLinks).catch(() => undefined))?.[0];
  const beforeMove = new Map<string, string>();
  if (steps.some(({ crossesVolume }) => crossesVolume)) {
    const proposed = absoluteChanges(steps, cwd);
    for (const { path } of directories) {
      if (!directoryAfter(path, proposed, matchedAliases, detached).relocated) continue;
      const previous = await identityAt(path);
      if (previous !== undefined) beforeMove.set(path, previous);
    }
  }
  const movedIdentities = async (completed: Step[], linkFallbacks?: Record<string, string>) => {
    const identities: DirectoryEditResult['movedIdentities'] = {};
    if (!beforeMove.size || !completed.some(({ crossesVolume }) => crossesVolume)) return identities;
    const absolute = absoluteChanges(completed, cwd);
    for (const [path, previous] of beforeMove) {
      const next = directoryAfter(path, absolute, matchedAliases, detached, linkFallbacks);
      if (!next.relocated || next.removed) continue;
      const current = await identityAt(next.path);
      if (current !== undefined && current !== previous) identities[path] = { previous, current };
    }
    return identities;
  };
  const exec = async (program: string, args: string[], rejectStderr = false) => {
    const result = await connection.subprocess.exec(program, args, { cwd: '/' });
    const failure = Buffer.from(result.stderr).toString().trim();
    if (result.code !== 0 || (rejectStderr && failure)) throw new Error(failure || '目标已存在或当前目录不可写');
    return Buffer.from(result.stdout).toString();
  };
  const platform = changes.some(({ from, remove }) => from !== undefined || remove) ? await disk.platform() : '';
  if (platform !== 'Darwin' && changes.some(({ remove }) => remove)) {
    try { await exec('gio', ['help', 'trash']); }
    catch { throw new Error('当前机器没有可用的废纸篓'); }
  }
  const move = (from: string, to: string) => platform === 'Darwin'
    ? exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', renameOnMac, from, to])
    // GNU mv can skip a colliding target and still exit successfully.
    : exec('/bin/sh', ['-c', 'mv -nT -- "$1" "$2" && [ ! -e "$1" ] && [ ! -L "$1" ]', 'sh', from, to]);
  const applied: number[] = [];
  const created: string[] = [];
  const directoryPaths: Record<number, DirectoryEditPaths> = {};
  const result = { applied, created, aliases: Object.fromEntries(aliasEntries), detached: [...detached], directoryPaths };
  const checkDirectories = async (bindings: DirectoryBinding[], expected: Map<string, string>, followLinks: boolean) => {
    if (!bindings.length) return;
    const paths = new Map(bindings.map(({ path, original }) => [path, expected.get(original)]));
    const actual = await disk.identities([...paths.keys()], followLinks);
    if (actual?.length !== paths.size || [...paths.values()].some((id, index) => id !== actual[index])) {
      throw new Error('目录已变化，请重新预览');
    }
  };
  for (const [offset, step] of steps.entries()) {
    const { change, index, path: to, from, parents, source } = step;
    let writeFailure: string | undefined;
    let unremovedStage: string | undefined;
    let movingFrom: string | undefined;
    try {
      await checkDirectories(parents, parentIds, true);
      await checkDirectories(source, sourceIds, false);
      signal?.throwIfAborted();
      if (change.remove) {
        if (platform === 'Darwin') await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', trashOnMac, to]);
        else await exec('gio', ['trash', '--', to]);
      } else if (from !== undefined) {
        if (change.copy) {
          // Stage beside the destination so publishing the copy can't merge with an existing directory.
          const prefix = childOf(posix.dirname(to), '.wangcai-copy.');
          const staging = (await exec('mktemp', ['-d', `${prefix}XXXXXXXX`])).replace(/\n$/, '');
          if (!staging.startsWith(prefix) || !/^[A-Za-z0-9]{8}$/.test(staging.slice(prefix.length))) throw new Error('无法确认复制的临时路径');
          const item = childOf(staging, 'item');
          try {
            signal?.throwIfAborted();
            // A recursive copy can encounter a name collision inside its empty staging directory.
            await exec('/bin/sh', ['-c', 'exec cp -ipPR -- "$1" "$2" < /dev/null', 'sh', from, item], true);
            if (change.isDirectory) {
              // Some copies merge directories with aliased names without prompting.
              const count = (path: string) => exec('/bin/sh', ['-c', 'find "$1" -print0 | LC_ALL=C tr -cd "\\000" | wc -c', 'sh', path], true);
              const [sourceCount, copiedCount] = await Promise.all([count(from), count(item)]);
              if (sourceCount !== copiedCount) throw new Error('复制未保留全部条目');
            }
            signal?.throwIfAborted();
            await move(item, to);
          } finally {
            // Copied directory modes can prevent removal after publication fails.
            await exec('/bin/sh', ['-c', `rm -rf -- "$1" 2>/dev/null ||
              { find -P "$1" -type d -exec chmod u+rwx {} \\; 2>/dev/null; rm -rf -- "$1"; }`, 'sh', staging])
              .catch(() => { unremovedStage = staging; });
          }
        } else {
          movingFrom = from;
          await move(from, to);
        }
      } else if (change.isDirectory) {
        await exec('mkdir', ['--', to]);
      } else {
        await exec('/bin/sh', ['-c', 'set -C; [ ! -e "$1" ] && [ ! -L "$1" ] && : > "$1"', 'sh', to]);
      }
    } catch (error) {
      writeFailure = error instanceof Error ? error.message : String(error);
    }
    if (writeFailure === undefined) {
      if (index === undefined) created.push(change.name);
      else {
        applied.push(index);
        const paths = editedDirectoryPaths(step);
        if (paths) directoryPaths[index] = paths;
      }
      if (unremovedStage === undefined) continue;
    }
    const completed = steps.slice(0, writeFailure === undefined ? offset + 1 : offset);
    const absolute = absoluteChanges(completed, cwd);
    const linkFallbacks: Record<string, string> = {};
    for (const [position, { linked }] of completed.entries()) {
      const { from, name, paths } = absolute[position];
      if (!linked || from === undefined) continue;
      const expected = parentIds.get(linked.original);
      if (expected === undefined) continue;
      const later = absolute.slice(position + 1);
      const next = directoryAfter(paths?.destination ?? name, later, matchedAliases, detached, linkFallbacks);
      if (!next.removed && await identityAt(next.path) === expected) {
        detached.delete(from);
        continue;
      }
      const previous = directoryAfter(linked.path, absolute.slice(0, position), matchedAliases, detached, linkFallbacks);
      const fallback = directoryAfter(previous.path, later, matchedAliases, detached, linkFallbacks);
      if (!previous.removed && !fallback.removed && await identityAt(fallback.path) === expected) {
        linkFallbacks[from] = previous.path;
        detached.delete(from);
      }
    }
    let destinationRemains: true | undefined;
    if (movingFrom !== undefined) {
      // A native cross-volume move can leave the destination after source removal fails.
      const [sourceId, destinationId] = await Promise.all([identityAt(movingFrom, false), identityAt(to, false)]);
      if (destinationId !== undefined && destinationId !== sourceId) destinationRemains = true;
    }
    const failures = [
      writeFailure,
      unremovedStage === undefined ? undefined : `临时目录未清理：${unremovedStage}`,
      destinationRemains ? `目标路径已存在：${entryText({ ...change, name: to })}` : undefined,
    ].filter(Boolean);
    const changedOnDisk = unremovedStage !== undefined || destinationRemains ? true : undefined;
    return { ...result, detached: [...detached], linkFallbacks, changedOnDisk,
      movedIdentities: await movedIdentities(completed, linkFallbacks), problem: `${entryText(change)}：${failures.join('。')}` };
  }
  return { ...result, movedIdentities: await movedIdentities(steps) };
}
