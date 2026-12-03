import * as fs from 'fs';
import * as path from 'path';

import type { Program } from 'typescript/sync';

import { getApi } from '../api';
import { typescriptSync } from '../typescript';

/**
 * Works out which files a change can affect, so that a rebuild only checks those.
 * The compiler checks the whole program again on every snapshot, however small
 * the change, so the time of a rebuild grew with the project and not with the edit.
 *
 * A file's diagnostics depend on the file, on what it imports (and what those
 * import), and on the global scope. So a change to a module reaches the files
 * that import it, directly or not - unless it, or one of those files, also
 * declares something every file can see. `tsc --watch` relies on the same rule.
 */

interface FileFacts {
  /** The files it imports or references, as keys. */
  dependencies: string[];
  /**
   * Whether a change to it can reach files that don't import it: a script, or a
   * module that augments the global scope or another module.
   */
  affectsEveryFile: boolean;
}

interface FileGraph {
  /** The program's own files (not libraries or packages), by key. */
  facts: Map<string, FileFacts>;
  /** The names the program gives those files, by key. */
  fileNames: Map<string, string>;
  /** Every file of the program: a change to the list can change how imports resolve. */
  sourceFileNames: readonly string[];
  /** The keys of every file of the program. */
  programKeys: Set<string>;
  /** The keys of the program's files by where their links lead, once that was asked. */
  realKeys?: Map<string, string>;
}

type SourceFile = ReturnType<Program['getSourceFile']>;

let graph: FileGraph | undefined;
// one entry per name a file goes by, and a project has few of those
const fileKeys = new Map<string, string>();

// bounds the size of a request and of its response
const BATCH_SIZE = 1000;
// how many files' imports are read before looking at the clock again
const SLICE_SIZE = 20;
// how long the graph is read for before a waiting request gets its turn
const SLICE_BUDGET_MS = 5;
// only a change to one of these can matter to a program that doesn't hold the file
const PROGRAM_FILE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
]);

const NODE_MODULES_PATTERN = /[\\/]node_modules[\\/]/;

/** A graph that is being read, a slice at a time. */
interface FileGraphBuild {
  cancelled: boolean;
}

/** What has been read of a graph. It outlives the request that interrupts the reading. */
interface FileGraphProgress extends FileGraph {
  /** How many of `sourceFileNames` have been told apart from libraries. */
  sortedCount: number;
  /** How long the reading took so far, over all its attempts. */
  readMs: number;
  /** The program's own files among those. */
  ownFileNames: string[];
}

let build: FileGraphBuild | undefined;
let progress: FileGraphProgress | undefined;

type Request<Result> = Generator<unknown, Result, unknown>;

function batch<Result>(requests: readonly Request<Result>[]): Result[] {
  const api = getApi() as unknown as { batch(...requests: Request<Result>[]): Result[] };
  const results: Result[] = [];
  for (let start = 0; start < requests.length; start += BATCH_SIZE) {
    for (const result of api.batch(...requests.slice(start, start + BATCH_SIZE))) {
      results.push(result);
    }
  }
  return results;
}

/** The API names files with forward slashes, in the file system's own case. */
function toPathKey(fileName: string): string {
  return getApi().getCanonicalFileName(path.resolve(fileName).split(path.sep).join('/'));
}

/**
 * The key of a file that the program names. Kept, as the same names are asked
 * about on every rebuild; for any other path, `toPathKey` keeps nothing.
 */
export function toFileKey(fileName: string): string {
  let key = fileKeys.get(fileName);
  if (key === undefined) {
    key = toPathKey(fileName);
    fileKeys.set(fileName, key);
  }
  return key;
}

function getAffectsEveryFile(sourceFile: SourceFile): boolean {
  return (
    !sourceFile ||
    // a script: what it declares is global. Not so a JSON file, which is no module
    // for the compiler either, but only has a value for the files that import it
    (!sourceFile.externalModuleIndicator && !/\.json$/i.test(sourceFile.fileName)) ||
    // `export as namespace Name` makes a global of a module. Only a declaration
    // file can say so, and a mention in a comment only costs a check of every file
    (sourceFile.isDeclarationFile && /\bexport\s+as\s+namespace\b/.test(sourceFile.text)) ||
    // `declare global` and `declare module './other'`
    sourceFile.moduleAugmentations.length > 0 ||
    // `declare module 'name'`
    sourceFile.ambientModuleNames.length > 0
  );
}

/**
 * The modules a file depends on without importing them: the JSX runtime, the
 * helpers with `importHelpers`, and the modules it augments. They are in the
 * program, but not among the file's imports.
 */
function getImplicitImports(
  fileName: string,
  sourceFile: SourceFile,
  options: ReturnType<Program['getCompilerOptions']>
): string[] {
  const names: string[] = [];
  if (options.importHelpers) {
    names.push('tslib');
  }
  if (sourceFile && /\.[cm]?[jt]sx$/i.test(fileName)) {
    // whatever `jsx` says: the JSX types come from the source as soon as one is named,
    // and a pragma can turn the runtime on. Asking for a module that the program
    // didn't resolve costs next to nothing
    const source =
      /@jsxImportSource\s+(\S+)/.exec(sourceFile.text)?.[1] ?? options.jsxImportSource ?? 'react';
    names.push(`${source}/jsx-runtime`, `${source}/jsx-dev-runtime`);
  }
  // `declare module './other'`: what it adds to the module is checked against the
  // module. (`declare global` is among them, and resolves to nothing.)
  for (const name of sourceFile?.moduleAugmentations ?? []) {
    const { text } = name as { text?: unknown };
    if (typeof text === 'string') {
      names.push(text);
    }
  }
  return names;
}

function readFileFacts(program: Program, fileNames: readonly string[]): FileFacts[] {
  const { ModuleKind } = typescriptSync;
  const options = program.getCompilerOptions();
  const sourceFiles = batch(fileNames.map((fileName) => program.getSourceFile.gen(fileName)));
  // resolved as the program resolves them, so `paths` and package `exports` count
  const requestsPerFile = sourceFiles.map((sourceFile, index) => [
    ...(sourceFile?.imports ?? []).map((specifier) =>
      program.getResolvedModuleFromModuleSpecifier.gen(
        specifier as Parameters<Program['getResolvedModuleFromModuleSpecifier']>[0],
        fileNames[index]
      )
    ),
    // the program resolved them in the file's own format, which isn't known here
    ...getImplicitImports(fileNames[index], sourceFile, options).flatMap((name) =>
      [ModuleKind.ESNext, ModuleKind.CommonJS].map((mode) =>
        program.getResolvedModule.gen(fileNames[index], name, mode)
      )
    ),
    // `/// <reference types="name" />`
    ...(sourceFile?.typeReferenceDirectives ?? []).map((directive) =>
      program.getResolvedTypeReferenceDirectiveFromTypeReferenceDirective.gen(
        directive,
        fileNames[index]
      )
    ),
  ]);
  const resolutions = batch<{ resolvedFileName?: string } | undefined>(requestsPerFile.flat());

  let start = 0;
  return sourceFiles.map((sourceFile, index) => {
    const end = start + requestsPerFile[index].length;
    const dependencies = new Set<string>();
    for (const resolution of resolutions.slice(start, end)) {
      if (resolution?.resolvedFileName) {
        dependencies.add(toFileKey(resolution.resolvedFileName));
      }
    }
    start = end;
    for (const reference of sourceFile?.referencedFiles ?? []) {
      dependencies.add(toFileKey(path.resolve(path.dirname(fileNames[index]), reference.fileName)));
    }

    return {
      dependencies: Array.from(dependencies),
      affectsEveryFile: getAffectsEveryFile(sourceFile),
    };
  });
}

function sameFileNames(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((fileName, index) => fileName === b[index]);
}

export function hasFileGraph(): boolean {
  return graph !== undefined;
}

export function isReadingFileGraph(): boolean {
  return build !== undefined;
}

/** Forgets the graph, and what was read of one that is being read. */
export function forgetFileGraph() {
  graph = undefined;
  progress = undefined;
  // or it would keep every name that was ever asked about
  fileKeys.clear();
  stopReadingFileGraph();
}

/**
 * For a new run: the program that the graph was being read from is about to go.
 * What was read stays, and `startReadingFileGraph` carries on from there.
 */
export function stopReadingFileGraph() {
  if (build) {
    build.cancelled = true;
    build = undefined;
  }
}

/** Reads what is left to read of the graph, pausing wherever it can be interrupted. */
function* readFileGraph(program: Program, read: FileGraphProgress): Generator<void, void> {
  const { sourceFileNames, ownFileNames, facts, fileNames } = read;
  // a library's syntax tree is large, and nothing needs it: a change to one checks
  // everything. A package of the workspace isn't one, though it's resolved like one:
  // its files are outside node_modules, and can import the program's own
  while (read.sortedCount < sourceFileNames.length) {
    const slice = sourceFileNames.slice(read.sortedCount, read.sortedCount + SLICE_SIZE);
    const metadata = batch(slice.map((fileName) => program.getSourceFileMetadata.gen(fileName)));
    slice.forEach((fileName, index) => {
      const fileMetadata = metadata[index];
      if (
        fileMetadata &&
        !fileMetadata.isDefaultLibrary &&
        (!fileMetadata.isFromExternalLibrary || !NODE_MODULES_PATTERN.test(fileName))
      ) {
        ownFileNames.push(fileName);
        fileNames.set(toFileKey(fileName), fileName);
      }
    });
    read.sortedCount += slice.length;
    yield;
  }

  // all but those read before an interruption, and not changed since
  const unreadFileNames = ownFileNames.filter((fileName) => !facts.has(toFileKey(fileName)));
  for (let start = 0; start < unreadFileNames.length; start += SLICE_SIZE) {
    const slice = unreadFileNames.slice(start, start + SLICE_SIZE);
    readFileFacts(program, slice).forEach((fileFacts, index) => {
      facts.set(toFileKey(slice[index]), fileFacts);
    });
    yield;
  }
}

/**
 * Starts reading what every file of the program imports. It costs a round trip
 * per file, so it's only done once a rebuild shows that the worker is watching,
 * and in slices: a request that arrives meanwhile waits for one slice at most,
 * and then stops the reading (`stopReadingFileGraph`), as its program is replaced.
 * The reading that follows that request carries on where this one stopped, so
 * that saves in quick succession don't keep it from ever finishing.
 *
 * `onEnd` gets the number of files read and how long that took over all the
 * attempts, or the error that ended the reading.
 */
export function startReadingFileGraph(
  program: Program,
  onEnd: (result: { fileCount: number; readMs: number } | { error: unknown }) => void
) {
  stopReadingFileGraph();
  const currentBuild: FileGraphBuild = { cancelled: false };
  build = currentBuild;

  const readSlices = (steps: Generator<void, void>, read: FileGraphProgress) => {
    if (currentBuild.cancelled) {
      return;
    }
    try {
      const start = Date.now();
      let step = steps.next();
      while (!step.done && Date.now() < start + SLICE_BUDGET_MS) {
        step = steps.next();
      }
      read.readMs += Date.now() - start;
      if (!step.done) {
        // requests are received between two immediates
        setImmediate(readSlices, steps, read);
        return;
      }
      build = undefined;
      progress = undefined;
      graph = read;
      onEnd({ fileCount: read.facts.size, readMs: read.readMs });
    } catch (error) {
      build = undefined;
      progress = undefined;
      onEnd({ error });
    }
  };

  try {
    const sourceFileNames = program.getSourceFileNames();
    // with other files, an import may resolve to another file than when it was read
    if (!progress || !sameFileNames(progress.sourceFileNames, sourceFileNames)) {
      progress = {
        facts: new Map(),
        fileNames: new Map(),
        sourceFileNames,
        programKeys: new Set(sourceFileNames.map(toFileKey)),
        sortedCount: 0,
        readMs: 0,
        ownFileNames: [],
      };
    }
    // not right away: a request that is already on its way goes first
    setImmediate(readSlices, readFileGraph(program, progress), progress);
  } catch (error) {
    build = undefined;
    progress = undefined;
    onEnd({ error });
  }
}

/**
 * Whether a change to the file can matter to the program: it's one of its files,
 * as far as they are known, or it could be a source file.
 */
export function canAffectProgram(fileName: string): boolean {
  return (
    PROGRAM_FILE_EXTENSIONS.has(path.extname(fileName).toLowerCase()) ||
    (graph ?? progress)?.programKeys.has(toPathKey(fileName)) === true
  );
}

/**
 * Whether the deletion of the path can matter to the program. A directory
 * matters when one of the program's files was in it.
 */
export function canDeletionAffectProgram(deletedPath: string): boolean {
  if (
    canAffectProgram(deletedPath) ||
    // a directory, most likely, and maybe a link to one: the program's files that
    // were in it can't be told by their names then
    path.extname(deletedPath) === ''
  ) {
    return true;
  }
  const programKeys = (graph ?? progress)?.programKeys;
  if (!programKeys) {
    return false;
  }
  const directoryKey = `${toPathKey(deletedPath)}/`;
  for (const key of programKeys) {
    if (key.startsWith(directoryKey)) {
      return true;
    }
  }
  return false;
}

/**
 * The key of a changed file among the program's files. `undefined` if it isn't one
 * of them, under the name the watcher gave it or the one its links resolve to.
 */
function toProgramKey(fileName: string, files: FileGraph): string | undefined {
  const key = toPathKey(fileName);
  if (files.programKeys.has(key)) {
    return key;
  }
  if (!canAffectProgram(fileName)) {
    // a stylesheet, say: no need to ask the file system
    return undefined;
  }
  try {
    const realKey = toPathKey(fs.realpathSync.native(fileName));
    if (files.programKeys.has(realKey)) {
      return realKey;
    }
    if (!files.realKeys) {
      // the program may hold the file under the name of a link to it. Asked once
      // per graph, the first time a source file that isn't in the program changes:
      // some 3 ms per thousand files
      files.realKeys = new Map();
      for (const programFileName of files.sourceFileNames) {
        try {
          files.realKeys.set(
            toPathKey(fs.realpathSync.native(programFileName)),
            toFileKey(programFileName)
          );
        } catch (error) {
          // not on disk
        }
      }
    }
    return files.realKeys.get(realKey);
  } catch (error) {
    return undefined;
  }
}

/** Whether a change to the file can change how imports resolve. */
function canAffectResolution(fileName: string): boolean {
  return path.basename(fileName).toLowerCase() === 'package.json';
}

/**
 * The files to check after `changedFiles` changed, as the program names them, or
 * `undefined` when every file has to be checked. Call it with the updated program.
 */
export function getAffectedFiles(
  program: Program,
  changedFiles: readonly string[]
): string[] | undefined {
  if (!graph) {
    if (progress) {
      // what was read of the changed files is read again
      for (const changedFile of changedFiles) {
        if (canAffectResolution(changedFile)) {
          progress = undefined;
          break;
        }
        const key = toProgramKey(changedFile, progress);
        if (key !== undefined) {
          progress.facts.delete(key);
        }
      }
    }
    return undefined;
  }
  const { facts, fileNames } = graph;

  // a file joined or left the program, and an import may resolve to another file now
  if (!sameFileNames(graph.sourceFileNames, program.getSourceFileNames())) {
    forgetFileGraph();
    return undefined;
  }
  let affectsEveryFile = false;
  const changedKeys = new Set<string>();
  for (const changedFile of changedFiles) {
    if (canAffectResolution(changedFile)) {
      // also when the program holds it, as an imported JSON file: what was read of
      // the files' imports may resolve to other files now
      forgetFileGraph();
      return undefined;
    }
    const key = toProgramKey(changedFile, graph);
    if (key === undefined) {
      // not a file of the program under any name, and the program has the files it
      // had: a stylesheet, or a script that only the bundler reads, changes nothing
    } else if (facts.has(key)) {
      changedKeys.add(key);
    } else {
      // a library: its syntax tree wasn't read, so there's no telling what it declares
      affectsEveryFile = true;
    }
  }

  // also when every file gets checked: the graph has to follow each change
  const changedFacts = readFileFacts(
    program,
    Array.from(changedKeys, (key) => fileNames.get(key) as string)
  );
  Array.from(changedKeys).forEach((key, index) => {
    // what the file declared before counts too: it may just have stopped declaring it
    affectsEveryFile ||= facts.get(key)!.affectsEveryFile || changedFacts[index].affectsEveryFile;
    facts.set(key, changedFacts[index]);
  });
  if (affectsEveryFile) {
    return undefined;
  }

  const dependants = new Map<string, string[]>();
  for (const [key, { dependencies }] of facts) {
    for (const dependency of dependencies) {
      const dependantsOfDependency = dependants.get(dependency);
      if (dependantsOfDependency) {
        dependantsOfDependency.push(key);
      } else {
        dependants.set(dependency, [key]);
      }
    }
  }

  const affected = new Set(changedKeys);
  for (const key of affected) {
    if (facts.get(key)!.affectsEveryFile) {
      // it passes the change on to files that don't import it
      return undefined;
    }
    for (const dependant of dependants.get(key) ?? []) {
      affected.add(dependant);
    }
  }

  // in the program's order, as a check of every file goes through them
  const order = new Map<string, number>();
  graph.sourceFileNames.forEach((fileName, index) => order.set(fileName, index));
  return Array.from(affected, (key) => fileNames.get(key) as string).sort(
    (a, b) => order.get(a)! - order.get(b)!
  );
}
