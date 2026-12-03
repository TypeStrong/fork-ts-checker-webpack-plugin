import * as path from 'path';

import type { Program } from 'typescript/sync';

import { getApi } from '../api';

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
}

type SourceFile = ReturnType<Program['getSourceFile']>;

let graph: FileGraph | undefined;
// one entry per name a file goes by, and a project has few of those
const fileKeys = new Map<string, string>();

// bounds the size of a request and of its response
const BATCH_SIZE = 1000;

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
export function toFileKey(fileName: string): string {
  let key = fileKeys.get(fileName);
  if (key === undefined) {
    key = getApi().getCanonicalFileName(path.resolve(fileName).split(path.sep).join('/'));
    fileKeys.set(fileName, key);
  }
  return key;
}

function getAffectsEveryFile(sourceFile: SourceFile): boolean {
  return (
    !sourceFile ||
    // a script: what it declares is global
    sourceFile.externalModuleIndicator === undefined ||
    // `declare global` and `declare module './other'`
    sourceFile.moduleAugmentations.length > 0 ||
    // `declare module 'name'`
    sourceFile.ambientModuleNames.length > 0
  );
}

function readFileFacts(program: Program, fileNames: readonly string[]): FileFacts[] {
  const sourceFiles = batch(fileNames.map((fileName) => program.getSourceFile.gen(fileName)));
  // resolved as the program resolves them, so `paths` and package `exports` count
  const requestsPerFile = sourceFiles.map((sourceFile, index) =>
    (sourceFile?.imports ?? []).map((specifier) =>
      program.getResolvedModuleFromModuleSpecifier.gen(
        specifier as Parameters<Program['getResolvedModuleFromModuleSpecifier']>[0],
        fileNames[index]
      )
    )
  );
  const resolvedModules = batch(requestsPerFile.flat());

  let start = 0;
  return sourceFiles.map((sourceFile, index) => {
    const end = start + requestsPerFile[index].length;
    const dependencies = new Set<string>();
    for (const resolvedModule of resolvedModules.slice(start, end)) {
      if (resolvedModule) {
        dependencies.add(toFileKey(resolvedModule.resolvedFileName));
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

export function forgetFileGraph() {
  graph = undefined;
}

/**
 * Reads what every file of the program imports. It costs a round trip per file,
 * so it's only done once a rebuild shows that the worker is watching.
 */
export function createFileGraph(program: Program) {
  const sourceFileNames = program.getSourceFileNames();
  const metadata = batch(
    sourceFileNames.map((fileName) => program.getSourceFileMetadata.gen(fileName))
  );
  // a library's syntax tree is large, and nothing needs it: a change to one checks everything
  const ownFileNames = sourceFileNames.filter((_fileName, index) => {
    const fileMetadata = metadata[index];
    return (
      fileMetadata !== undefined &&
      !fileMetadata.isDefaultLibrary &&
      !fileMetadata.isFromExternalLibrary
    );
  });
  const ownFileFacts = readFileFacts(program, ownFileNames);

  const facts = new Map<string, FileFacts>();
  const fileNames = new Map<string, string>();
  ownFileNames.forEach((fileName, index) => {
    const key = toFileKey(fileName);
    facts.set(key, ownFileFacts[index]);
    fileNames.set(key, fileName);
  });
  graph = {
    facts,
    fileNames,
    sourceFileNames,
    programKeys: new Set(sourceFileNames.map(toFileKey)),
  };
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
    return undefined;
  }
  const { facts, fileNames } = graph;

  // a file joined or left the program, and an import may resolve to another file now
  if (!sameFileNames(graph.sourceFileNames, program.getSourceFileNames())) {
    forgetFileGraph();
    return undefined;
  }
  // with the same files as before, a file that isn't one of them (a stylesheet,
  // say) changes nothing for the program
  const changedKeys = Array.from(new Set(changedFiles.map(toFileKey))).filter((key) =>
    graph!.programKeys.has(key)
  );
  if (changedKeys.some((key) => !facts.has(key))) {
    // a library: its syntax tree wasn't read, so there's no telling what it declares
    return undefined;
  }

  const changedFacts = readFileFacts(
    program,
    changedKeys.map((key) => fileNames.get(key) as string)
  );
  let affectsEveryFile = false;
  changedKeys.forEach((key, index) => {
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
