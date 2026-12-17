import path from 'path';

import type * as webpack from 'webpack';

import type { TypeScriptConfigOverwrite } from './type-script-config-overwrite';
import type { TypeScriptDiagnosticsOptions } from './type-script-diagnostics-options';
import type { TypeScriptWorkerMode, TypeScriptWorkerOptions } from './type-script-worker-options';

interface TypeScriptWorkerConfig {
  configFile: string;
  configOverwrite: TypeScriptConfigOverwrite;
  build: boolean;
  context: string;
  mode: TypeScriptWorkerMode;
  diagnosticOptions: TypeScriptDiagnosticsOptions;
  profile: boolean;
  runExternalCode: boolean;
  typescriptPath: string;
}

function createTypeScriptWorkerConfig(
  compiler: webpack.Compiler,
  options: TypeScriptWorkerOptions | undefined
): TypeScriptWorkerConfig {
  let configFile = options?.configFile || 'tsconfig.json';

  // ensure that `configFile` is an absolute normalized path
  configFile = path.normalize(
    path.isAbsolute(configFile)
      ? configFile
      : path.resolve(compiler.options.context || process.cwd(), configFile)
  );

  const optionsAsObject: Exclude<TypeScriptWorkerOptions, boolean> =
    typeof options === 'object' ? options : {};

  const typescriptPath = optionsAsObject.typescriptPath || require.resolve('typescript');

  const build = Boolean(optionsAsObject.build);
  const mode = optionsAsObject.mode || 'in-memory';

  return {
    profile: false,
    runExternalCode: false,
    ...optionsAsObject,
    build,
    mode,
    configFile: configFile,
    configOverwrite: optionsAsObject.configOverwrite || {},
    // ensure that `context` is an absolute normalized path, like `configFile`
    context: optionsAsObject.context
      ? path.resolve(optionsAsObject.context)
      : path.dirname(configFile),
    diagnosticOptions: {
      syntactic: false, // by default they are reported by the loader
      semantic: true,
      declaration: false,
      global: false,
      ...(optionsAsObject.diagnosticOptions || {}),
    },
    typescriptPath: typescriptPath,
  };
}

export { createTypeScriptWorkerConfig, TypeScriptWorkerConfig };
