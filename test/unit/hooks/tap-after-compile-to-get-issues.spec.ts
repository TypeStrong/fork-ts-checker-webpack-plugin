import { tapAfterCompileToGetIssues } from 'src/hooks/tap-after-compile-to-get-issues';
import type { ForkTsCheckerWebpackPluginConfig } from 'src/plugin-config';
import { getPluginHooks } from 'src/plugin-hooks';
import { createPluginState } from 'src/plugin-state';
import { RpcExitError } from 'src/rpc';
import { AsyncSeriesHook } from 'tapable';
import type * as webpack from 'webpack';

function createCompiler(): webpack.Compiler {
  const logger = {
    log: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
  };

  return {
    hooks: {
      afterCompile: new AsyncSeriesHook<[webpack.Compilation]>(['compilation']),
    },
    getInfrastructureLogger: () => logger,
  } as unknown as webpack.Compiler;
}

function createCompilation(compiler: webpack.Compiler): webpack.Compilation {
  return {
    compiler,
    errors: [],
    warnings: [],
  } as unknown as webpack.Compilation;
}

describe('tap-after-compile-to-get-issues', () => {
  it('does not fail the compilation for a worker error when the service is still running', () => {
    const compiler = createCompiler();
    const compilation = createCompilation(compiler);

    tapAfterCompileToGetIssues(
      compiler,
      {} as ForkTsCheckerWebpackPluginConfig,
      createPluginState()
    );

    getPluginHooks(compiler).error.call(
      new TypeError('The "path" argument must be of type string. Received undefined'),
      compilation
    );

    expect(compilation.errors).toEqual([]);
  });

  it('fails the compilation when the issues checking service crashes', () => {
    const compiler = createCompiler();
    const compilation = createCompilation(compiler);

    tapAfterCompileToGetIssues(
      compiler,
      {} as ForkTsCheckerWebpackPluginConfig,
      createPluginState()
    );

    getPluginHooks(compiler).error.call(new RpcExitError('Process 1 exited'), compilation);

    expect(compilation.errors).toHaveLength(1);
    expect(String(compilation.errors[0])).toContain('RpcExitError: Process 1 exited');
  });
});
