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
import { updateDiagnostics, getDiagnosticsOfProgram } from '../diagnostics';
import { typescriptSync } from '../typescript';
import { config } from '../worker-config';

let snapshot: Snapshot | undefined;
let programId: SyntheticProjectId | undefined;
let didRootFileNamesChange = false;
let didConfigChange = false;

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

function collectDiagnostics(program: Program, diagnostics: Diagnostic[]) {
  // `configOverwrite` can turn `declaration` off, as with `tsc`
  if (config.mode === 'write' && getParsedConfig().options.declaration) {
    diagnostics.push(...emitDeclarations(program));
  }

  updateDiagnostics(config.configFile, diagnostics);
}

/**
 * Content mappers only run in a configured project: a synthetic program
 * has no `contentMappers` to run, and parsing the config ourselves
 * reports TS18068 even with `runExternalCode` on the API. So with
 * `runExternalCode`, TypeScript reads the tsconfig itself, like in
 * `build` mode - `configOverwrite` and `context` don't apply to the
 * program, and the project's own config diagnostics are reported.
 */
function useConfiguredProgram(change: FilesChange) {
  const fileNotifications = getFileNotifications(change);

  if (!snapshot) {
    updateSnapshot({ openProjects: [config.configFile] });
  } else {
    updateSnapshot({
      // a config change can affect how any file is read, so start afresh
      fileNotifications: didConfigChange ? { invalidateAll: true } : fileNotifications,
      ensurePrograms: true,
    });
  }
  didRootFileNamesChange = false;
  didConfigChange = false;

  const project = snapshot?.getConfiguredProject(config.configFile);
  const program = project && snapshot?.getProgram(project.id);
  if (!program) {
    throw new Error('TypeScript program is missing from the snapshot.');
  }

  collectDiagnostics(program, [
    ...program.getConfigFileParsingDiagnostics(),
    ...getDiagnosticsOfProgram(program),
  ]);
}

export function useProgram(change: FilesChange) {
  if (config.runExternalCode) {
    useConfiguredProgram(change);
    return;
  }

  const fileNotifications = getFileNotifications(change);

  if (programId === undefined) {
    const nextSnapshot = updateSnapshot({ createPrograms: [getProgramParams()] });
    programId = nextSnapshot.operation.createdPrograms![0].id;
  } else {
    updateSnapshot({
      // a config change can affect how any file is read, so start afresh
      fileNotifications: didConfigChange ? { invalidateAll: true } : fileNotifications,
      // reconfigure in place: `removePrograms` + `createPrograms` in a single
      // update crashes the compiler process, in 7.1.2 as in the 7.1 beta
      reconfigurePrograms:
        didRootFileNamesChange || didConfigChange
          ? [{ id: programId, ...getProgramParams() }]
          : undefined,
      // without it, a synthetic program keeps the old contents of changed files
      ensurePrograms: true,
    });
  }
  didRootFileNamesChange = false;
  didConfigChange = false;

  const program = snapshot?.getProgram(programId);
  if (!program) {
    throw new Error('TypeScript program is missing from the snapshot.');
  }

  collectDiagnostics(program, getDiagnosticsOfProgram(program));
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
}
