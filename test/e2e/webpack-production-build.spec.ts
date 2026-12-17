import { stripVTControlCharacters as stripAnsi } from 'util';

import { extractWebpackErrors } from './driver/webpack-errors-extractor';
import { loadProject } from './project';

describe('Webpack Production Build', () => {
  it.each([{ webpack: '5.54.0' }, { webpack: '^5.54.0' }])(
    'compiles the project successfully with %p',
    async (dependencies) => {
      await loadProject('typescript-basic', { dependencies });

      // lets remove the async option at all as the plugin should now how to set it by default
      await sandbox.patch(
        'webpack.config.js',
        ['    new ForkTsCheckerWebpackPlugin({', '      async: false,', '    }),'].join('\n'),
        ['    new ForkTsCheckerWebpackPlugin(),'].join('\n')
      );

      const result = await sandbox.exec('npm exec -- webpack --mode=production');
      const errors = extractWebpackErrors(result);

      expect(errors).toEqual([]);

      // check if files has been created
      expect(await sandbox.exists('dist')).toEqual(true);
      expect(await sandbox.exists('dist/index.d.ts')).toEqual(false);
      expect(await sandbox.exists('dist/index.js')).toEqual(true);
      expect(await sandbox.exists('dist/authenticate.d.ts')).toEqual(false);
      expect(await sandbox.exists('dist/model/User.d.ts')).toEqual(false);
      expect(await sandbox.exists('dist/model/Role.d.ts')).toEqual(false);

      await sandbox.remove('dist');
    }
  );

  it('generates .d.ts files in write mode', async () => {
    await loadProject('typescript-basic', { dependencies: { webpack: '^5.54.0' } });

    await sandbox.patch(
      'webpack.config.js',
      'async: false,',
      'async: false, typescript: { mode: "write" },'
    );

    const result = await sandbox.exec('npm exec -- webpack --mode=production');
    const errors = extractWebpackErrors(result);

    expect(errors).toEqual([]);

    // check if files has been created
    expect(await sandbox.exists('dist')).toEqual(true);
    expect(await sandbox.exists('dist/index.d.ts')).toEqual(true);
    expect(await sandbox.exists('dist/index.js')).toEqual(true);
    expect(await sandbox.exists('dist/authenticate.d.ts')).toEqual(true);
    expect(await sandbox.exists('dist/model/User.d.ts')).toEqual(true);
    expect(await sandbox.exists('dist/model/Role.d.ts')).toEqual(true);

    await sandbox.remove('dist');
  });

  it.each([{ webpack: '5.54.0' }, { webpack: '^5.54.0' }])(
    'exits with error on the project error with %p',
    async (dependencies) => {
      await loadProject('typescript-basic', { dependencies });

      // remove the async option at all as the plugin should now how to set it by default
      await sandbox.patch(
        'webpack.config.js',
        ['    new ForkTsCheckerWebpackPlugin({', '      async: false,', '    }),'].join('\n'),
        ['    new ForkTsCheckerWebpackPlugin(),'].join('\n')
      );

      // introduce an error in the project
      await sandbox.remove('src/model/User.ts');
      const result = await sandbox.exec('npm exec -- webpack --mode=production', { fail: true });

      // remove npm related output
      const output = stripAnsi(String(result)).replace(/npm (ERR!|WARN).*/g, '');
      // extract errors
      const errors = extractWebpackErrors(output);

      expect(errors).toEqual([
        // first error is from the webpack module resolution
        expect.anything(),
        [
          'ERROR in ./src/authenticate.ts:1:22',
          "TS2307: Cannot find module './model/User' or its corresponding type declarations.",
          "  > 1 | import { User } from './model/User';",
          '      |                      ^^^^^^^^^^^^^^',
          '    2 |',
          '    3 | async function login(email: string, password: string): Promise<User> {',
          "    4 |   const response = await fetch('/login', {",
        ].join('\n'),
        [
          'ERROR in ./src/index.ts:2:29',
          "TS2307: Cannot find module './model/User' or its corresponding type declarations.",
          "    1 | import { login } from './authenticate';",
          "  > 2 | import { getUserName } from './model/User';",
          '      |                             ^^^^^^^^^^^^^^',
          '    3 |',
          "    4 | const emailInput = document.getElementById('email');",
          "    5 | const passwordInput = document.getElementById('password');",
        ].join('\n'),
      ]);
    }
  );

  it('runs content mappers only with runExternalCode', async () => {
    await loadProject('typescript-basic', { dependencies: { webpack: '^5.54.0' } });

    // a content mapper that is not installed: TypeScript reports
    // TS18068 when it may not run external code, and only tries to
    // resolve the mapper package (TS18075) when it may
    await sandbox.patch(
      'tsconfig.json',
      '"include": ["./src"],',
      '"contentMappers": [{ "package": "@vue/content-mapper", "extensions": [".vue"] }],\n  "include": ["./src"],'
    );

    const withoutOption = await sandbox.exec('npm exec -- webpack --mode=production', {
      fail: true,
    });
    expect(stripAnsi(String(withoutOption))).toContain('TS18068');

    await sandbox.patch(
      'webpack.config.js',
      'async: false,',
      'async: false, typescript: { runExternalCode: true },'
    );

    const withOption = await sandbox.exec('npm exec -- webpack --mode=production', {
      fail: true,
    });
    const output = stripAnsi(String(withOption));
    expect(output).toContain('TS18075');
    expect(output).not.toContain('TS18068');
  });
});
