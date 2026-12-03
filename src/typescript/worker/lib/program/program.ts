import * as fs from 'fs';
import * as path from 'path';

import type {
  CreateSnapshotParams,
  Diagnostic,
  FileNotifications,
  Program,
  Snapshot,
  SyntheticProjectId,
} from 'typescript/sync';

import type { FilesChange } from '../../../../files-change';
import { getApi } from '../api';
import { getParsedConfig } from '../config';
import {
  appendDiagnostics,
  getFileDiagnostics,
  getProgramWideDiagnostics,
  updateDiagnostics,
} from '../diagnostics';
import { setCheckedFileCount } from '../performance';
import { typescriptSync } from '../typescript';
import { config } from '../worker-config';

import {
  forgetFileGraph,
  getAffectedFiles,
  hasFileGraph,
  isReadingFileGraph,
  startReadingFileGraph,
  stopReadingFileGraph,
  toFileKey,
} from './affected-files';

let snapshot: Snapshot | undefined;
let programId: SyntheticProjectId | undefined;
let didRootFileNamesChange = false;
let didConfigChange = false;
// the file diagnostics of the last check, by file, for a rebuild that only checks some
// files - `undefined` when there is none, or one of them belongs to no file
let diagnosticsByFile: Map<string, Diagnostic[]> | undefined;
// only a worker that has rebuilt is watching, and only then is the file graph of use
let didRebuild = false;
// reading the file graph failed, and would fail again
let didFileGraphFail = false;

function getProgramParams() {
  const parsedConfig = getParsedConfig();

  return {
    rootFiles: parsedConfig.fileNames,
    compilerOptions: parsedConfig.options,
    options: {
      projectReferences: parsedConfig.projectReferences,
    },
  };
}

function getFileNotifications({
  changedFiles = [],
  deletedFiles = [],
}: FilesChange): FileNotifications | undefined {
  if (changedFiles.length === 0 && deletedFiles.length === 0) {
    return undefined;
  }

  // webpack's watcher doesn't distinguish created from changed files
  return {
    changed: changedFiles.map((file) => path.resolve(file)),
    deleted: deletedFiles.map((file) => path.resolve(file)),
  };
}

function updateSnapshot(params: CreateSnapshotParams): Snapshot {
  const previousSnapshot = snapshot;
  // each snapshot must be derived from the previous one to keep the API's cache
  const nextSnapshot = previousSnapshot
    ? previousSnapshot.update(params)
    : getApi().createSnapshot(params);
  previousSnapshot?.dispose();
  snapshot = nextSnapshot;

  return nextSnapshot;
}

/**
 * Writes the program's .d.ts files, skipping unchanged ones: the program re-emits
 * every file each time, and rewriting them all would trigger more watch events.
 */
function emitDeclarations(program: Program): readonly Diagnostic[] {
  // `configOverwrite` can turn `emitDeclarationOnly` off, so don't rely on it
  const { diagnostics, outputFiles } = program.emitToString(typescriptSync.EmitOnly.OnlyDts);

  for (const [fileName, { text }] of outputFiles) {
    let previousText: string | undefined;
    try {
      previousText = fs.readFileSync(fileName, 'utf8');
    } catch (error) {
      // not written yet
    }
    if (previousText !== text) {
      fs.mkdirSync(path.dirname(fileName), { recursive: true });
      fs.writeFileSync(fileName, text);
    }
  }

  return diagnostics;
}

function groupDiagnosticsByFile(
  diagnostics: readonly Diagnostic[]
): Map<string, Diagnostic[]> | undefined {
  const groups = new Map<string, Diagnostic[]>();
  for (const diagnostic of diagnostics) {
    if (!diagnostic.fileName) {
      return undefined;
    }
    const key = toFileKey(diagnostic.fileName);
    const group = groups.get(key);
    if (group) {
      group.push(diagnostic);
    } else {
      groups.set(key, [diagnostic]);
    }
  }
  return groups;
}

/**
 * Checks only the files the change can affect and keeps the diagnostics of the
 * rest. Returns `false`, having stored nothing, when every file has to be checked.
 */
function checkAffectedFiles(
  program: Program,
  { changedFiles = [], deletedFiles = [] }: FilesChange
) {
  if (deletedFiles.length > 0) {
    // imports of a deleted file fail in files that didn't change
    forgetFileGraph();
    return false;
  }
  // asked first, whatever follows: it's also what tells the file graph of the change
  const affectedFiles = getAffectedFiles(program, changedFiles);
  if (
    !affectedFiles ||
    !diagnosticsByFile ||
    // it checks the whole program by itself
    config.diagnosticOptions.global ||
    changedFiles.length === 0
  ) {
    return false;
  }

  setCheckedFileCount(affectedFiles.length);
  if (affectedFiles.length === 0) {
    return true;
  }

  const affectedKeys = new Set(affectedFiles.map(toFileKey));
  const affectedDiagnostics = groupDiagnosticsByFile(getFileDiagnostics(program, affectedFiles));
  if (
    !affectedDiagnostics ||
    [...affectedDiagnostics.keys()].some((key) => !affectedKeys.has(key))
  ) {
    // a diagnostic of a file that wasn't asked for can't replace what is stored
    setCheckedFileCount(undefined);
    return false;
  }
  for (const key of affectedKeys) {
    diagnosticsByFile.delete(key);
  }
  for (const [key, diagnostics] of affectedDiagnostics) {
    diagnosticsByFile.set(key, diagnostics);
  }

  return true;
}

export function useProgram(change: FilesChange) {
  // it reads from the program that this run replaces
  stopReadingFileGraph();
  const fileNotifications = getFileNotifications(change);
  const isRebuild = programId !== undefined;
  const didReconfigure = didRootFileNamesChange || didConfigChange;

  if (programId === undefined) {
    const nextSnapshot = updateSnapshot({ createPrograms: [getProgramParams()] });
    programId = nextSnapshot.operation.createdPrograms![0].id;
  } else {
    updateSnapshot({
      // a config change can affect how any file is read, so start afresh
      fileNotifications: didConfigChange ? { invalidateAll: true } : fileNotifications,
      // reconfigure in place: `removePrograms` + `createPrograms` in a single
      // update crashes the 7.1 beta compiler process
      reconfigurePrograms: didReconfigure ? [{ id: programId, ...getProgramParams() }] : undefined,
      // without it, a synthetic program keeps the old contents of changed files
      ensurePrograms: true,
    });
  }
  didRootFileNamesChange = false;
  didConfigChange = false;
  didRebuild ||= isRebuild;

  const program = snapshot?.getProgram(programId);
  if (!program) {
    throw new Error('TypeScript program is missing from the snapshot.');
  }

  const diagnostics = getProgramWideDiagnostics(program);
  if (didReconfigure) {
    // other root files or options: imports may resolve to other files
    forgetFileGraph();
  }
  if (isRebuild && !didReconfigure && checkAffectedFiles(program, change)) {
    for (const fileDiagnostics of diagnosticsByFile!.values()) {
      appendDiagnostics(diagnostics, fileDiagnostics);
    }
  } else {
    const fileDiagnostics = getFileDiagnostics(program);
    diagnosticsByFile = groupDiagnosticsByFile(fileDiagnostics);
    appendDiagnostics(diagnostics, fileDiagnostics);
  }
  // `configOverwrite` can turn `declaration` off, as with `tsc`
  if (config.mode === 'write' && getParsedConfig().options.declaration) {
    appendDiagnostics(diagnostics, emitDeclarations(program));
  }

  updateDiagnostics(config.configFile, diagnostics);
}

/**
 * Starts reading what each file imports, for the next rebuild to check only the
 * files its change can affect. Called once the issues have been sent, so they
 * don't wait for it.
 */
export function prepareProgramForNextRun() {
  if (
    !didRebuild ||
    didFileGraphFail ||
    // every rebuild checks every file then
    config.diagnosticOptions.global ||
    hasFileGraph() ||
    isReadingFileGraph() ||
    !snapshot ||
    programId === undefined
  ) {
    return;
  }
  const onError = (error: unknown) => {
    // not tried again until the program is reset, which a dead compiler process leads to
    didFileGraphFail = true;
    forgetFileGraph();
    console.error(
      'ForkTsCheckerWebpackPlugin: could not read what each file imports, ' +
        `so every rebuild checks every file. ${error instanceof Error ? error.stack : error}`
    );
  };
  try {
    const program = snapshot.getProgram(programId);
    if (!program) {
      return;
    }
    const start = Date.now();
    startReadingFileGraph(program, (result) => {
      if ('error' in result) {
        onError(result.error);
      } else if (config.profile) {
        console.log(`Read the imports of ${result.fileCount} files in ${Date.now() - start} ms.`);
      }
    });
  } catch (error) {
    onError(error);
  }
}

export function invalidateProgramConfig() {
  didConfigChange = true;
}

export function invalidateProgramRootFileNames() {
  didRootFileNamesChange = true;
}

/** Forgets the program without talking to the compiler, which may be gone. */
export function resetProgram() {
  snapshot = undefined;
  programId = undefined;
  didRootFileNamesChange = false;
  didConfigChange = false;
  diagnosticsByFile = undefined;
  didRebuild = false;
  didFileGraphFail = false;
  forgetFileGraph();
}
