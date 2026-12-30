import type { FilesChange } from 'src/files-change';
import type { Issue } from 'src/issue';
import { getPluginHooks } from 'src/plugin-hooks';
import type * as webpack from 'webpack';

describe('plugin-hooks', () => {
  it('returns the same hooks for the same compiler', () => {
    const compiler = {} as webpack.Compiler;

    expect(getPluginHooks(compiler)).toBe(getPluginHooks(compiler));
  });

  it('forwards hooks from child compilers to the multi compiler', async () => {
    const firstCompiler = {} as webpack.Compiler;
    const secondCompiler = {} as webpack.Compiler;
    const multiCompiler = {
      compilers: [firstCompiler, secondCompiler],
    } as unknown as webpack.MultiCompiler;

    // the plugin creates the child hooks when it is applied to each compiler
    const firstHooks = getPluginHooks(firstCompiler);
    const secondHooks = getPluginHooks(secondCompiler);
    getPluginHooks(multiCompiler);

    const multiHooks = getPluginHooks(multiCompiler);
    const change: FilesChange = { changedFiles: ['src/index.ts'] };
    const compilation = {} as webpack.Compilation;
    const issue: Issue = {
      severity: 'error',
      code: 'TS2304',
      message: "Cannot find name 'foo'.",
    };
    const start = jest.fn((filesChange: FilesChange) => ({
      ...filesChange,
      deletedFiles: ['src/deleted.ts'],
    }));
    const waiting = jest.fn();
    const canceled = jest.fn();
    const error = jest.fn();
    const issues = jest.fn((items: Issue[]) => [...items, { ...issue, code: 'TS9999' }]);

    multiHooks.start.tap('test', start);
    multiHooks.waiting.tap('test', waiting);
    multiHooks.canceled.tap('test', canceled);
    multiHooks.error.tap('test', error);
    multiHooks.issues.tap('test', issues);

    await expect(firstHooks.start.promise(change, compilation)).resolves.toEqual({
      ...change,
      deletedFiles: ['src/deleted.ts'],
    });
    await expect(secondHooks.start.promise(change, compilation)).resolves.toEqual({
      ...change,
      deletedFiles: ['src/deleted.ts'],
    });
    firstHooks.waiting.call(compilation);
    secondHooks.canceled.call(compilation);
    firstHooks.error.call('boom', compilation);
    expect(firstHooks.issues.call([issue], compilation)).toEqual([
      issue,
      { ...issue, code: 'TS9999' },
    ]);

    expect(start).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledWith(change, compilation);
    expect(waiting).toHaveBeenCalledTimes(1);
    expect(waiting).toHaveBeenCalledWith(compilation);
    expect(canceled).toHaveBeenCalledTimes(1);
    expect(canceled).toHaveBeenCalledWith(compilation);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('boom', compilation);
    expect(issues).toHaveBeenCalledTimes(1);
    expect(issues).toHaveBeenCalledWith([issue], compilation);
  });
});
