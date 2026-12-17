import * as path from 'path';

import type { CompilerOptions, Diagnostic, ParsedCommandLine } from 'typescript/sync';

import type { FilesChange } from '../../../files-change';
import type { FilesMatch } from '../../../files-match';
import type { Issue } from '../../../issue';
import type { TypeScriptConfigOverwrite } from '../../type-script-config-overwrite';

import { getApi } from './api';
import { createIssuesFromDiagnostics } from './diagnostics';
import { config } from './worker-config';

let parsedConfig: ParsedCommandLine | undefined;
let parseConfigDiagnostics: Diagnostic[] = [];

function getUserProvidedConfigOverwrite(): TypeScriptConfigOverwrite {
  return config.configOverwrite || {};
}

/**
 * The implicit overrides that apply both to a program and to the build
 * orchestrator, which only accepts a small set of options.
 */
export function getSharedImplicitCompilerOptions() {
  return {
    sourceMap: false,
    inlineSourceMap: false,
  };
}

function getImplicitConfigOverwrite(): TypeScriptConfigOverwrite {
  const baseCompilerOptionsOverwrite = {
    skipLibCheck: true,
    ...getSharedImplicitCompilerOptions(),
  };

  if (config.mode === 'write') {
    return {
      compilerOptions: {
        ...baseCompilerOptionsOverwrite,
        declaration: true,
        // `build` writes everything, like `tsc --build` - a program only the declarations
        emitDeclarationOnly: !config.build,
        noEmit: false,
      },
    };
  }

  return {
    compilerOptions: {
      ...baseCompilerOptionsOverwrite,
      // nothing is emitted, and without it emit-only option diagnostics
      // (like TS5011 for a missing `rootDir`) are reported, unlike `tsc --noEmit`
      noEmit: true,
    },
  };
}

function applyConfigOverwrite(
  baseConfig: TypeScriptConfigOverwrite,
  ...overwriteConfigs: TypeScriptConfigOverwrite[]
): TypeScriptConfigOverwrite {
  let config = baseConfig;

  for (const overwriteConfig of overwriteConfigs) {
    config = {
      ...(config || {}),
      ...(overwriteConfig || {}),
      compilerOptions: {
        ...(config?.compilerOptions || {}),
        ...(overwriteConfig?.compilerOptions || {}),
      },
    };
  }

  return config;
}

/**
 * The plugin turns off the "sourceMap" and the "inlineSourceMap" options. Options that depend on
 * them would become invalid, so we remove them as well.
 */
function removeOrphanedSourceMapOptions(options: CompilerOptions): CompilerOptions {
  const { inlineSources, sourceRoot, mapRoot, ...otherOptions } = options;

  return {
    ...otherOptions,
    ...(options.sourceMap || options.inlineSourceMap ? { inlineSources, sourceRoot } : {}),
    ...(options.sourceMap || options.declarationMap ? { mapRoot } : {}),
  };
}

export function parseConfig(configFileName: string, configFileContext: string): ParsedCommandLine {
  const api = getApi();
  const { config: baseConfig, error: readConfigError } = api.readConfigFile(configFileName);

  const overwrittenConfig = applyConfigOverwrite(
    (baseConfig as TypeScriptConfigOverwrite) || {},
    getImplicitConfigOverwrite(),
    getUserProvidedConfigOverwrite()
  );

  // the API resolves relative paths against the config file's directory unless
  // we give it an explicit base directory - that's what the `context` option is for
  const parsedConfigFile = api.parseJsonConfigFileContent(
    overwrittenConfig,
    path.normalize(configFileContext) === path.normalize(path.dirname(configFileName))
      ? { configFileName }
      : { configDirectory: configFileContext }
  );

  return {
    ...parsedConfigFile,
    options: removeOrphanedSourceMapOptions(parsedConfigFile.options),
    errors: readConfigError ? [readConfigError] : parsedConfigFile.errors,
  };
}

export function getParseConfigIssues(): Issue[] {
  // parsing the config ourselves cannot run content mappers, so it
  // reports TS18068 even when `runExternalCode` allows them; the
  // configured project (or the build orchestrator) reports the real
  // diagnostic instead, for example TS18075 for a missing mapper
  const diagnostics = config.runExternalCode
    ? parseConfigDiagnostics.filter((diagnostic) => diagnostic.code !== 18068)
    : parseConfigDiagnostics;
  const issues = createIssuesFromDiagnostics(diagnostics);

  issues.forEach((issue) => {
    if (!issue.file) {
      issue.file = config.configFile;
    }
  });

  return issues;
}

export function getParsedConfig() {
  if (!parsedConfig) {
    parsedConfig = parseConfig(config.configFile, config.context);
    parseConfigDiagnostics = parsedConfig.errors || [];
  }

  return parsedConfig;
}

export function invalidateConfig() {
  parsedConfig = undefined;
  parseConfigDiagnostics = [];
}

export function didConfigFileChanged(
  configFiles: readonly string[],
  { changedFiles = [], deletedFiles = [] }: FilesChange
) {
  return [...changedFiles, ...deletedFiles]
    .map((file) => path.normalize(file))
    .some((file) => configFiles.includes(file));
}

export function didDependenciesProbablyChanged(
  dependencies: FilesMatch,
  { changedFiles = [], deletedFiles = [] }: FilesChange
) {
  const didSomeDependencyHasBeenAdded = changedFiles.some(
    (changeFile) => !dependencies.files.includes(changeFile)
  );
  const didSomeDependencyHasBeenDeleted = deletedFiles.some((deletedFile) =>
    dependencies.files.includes(deletedFile)
  );

  return didSomeDependencyHasBeenAdded || didSomeDependencyHasBeenDeleted;
}

export function didRootFilesChanged(previousRootFiles: readonly string[]) {
  const previous = new Set(previousRootFiles);
  const next = new Set(getParsedConfig().fileNames);

  return previous.size !== next.size || [...next].some((fileName) => !previous.has(fileName));
}
