import { loadProject, startDevServer } from './project';

/**
 * From the second rebuild on, the worker only checks the files a change can affect
 * and keeps the diagnostics of the rest. These tests go through the cases where
 * that matters: an error that has to stay, one that has to go, and a change that
 * reaches files which don't import the changed one.
 */
describe('TypeScript affected files', () => {
  it.each([{ async: false }, { async: true }])(
    'checks what a change affects and keeps the rest for %p',
    async ({ async }) => {
      await loadProject('typescript-basic', { async });
      // nothing imports it, and what it declares is seen by every file
      await sandbox.write(
        'src/globals.ts',
        [
          'export {};',
          'declare global {',
          '  interface Window {',
          '    appName: string;',
          '  }',
          '}',
        ].join('\n')
      );
      // a script, and a module that makes a global of itself: both are seen by every file
      await sandbox.write('src/version.d.ts', 'declare const appVersion: string;\n');
      await sandbox.write(
        'src/app-lib.d.ts',
        ['export interface Options {', '  name: string;', '}', 'export as namespace AppLib;'].join(
          '\n'
        )
      );
      await sandbox.write(
        'src/title.ts',
        [
          'export const title: string = window.appName;',
          'export const version: string = appVersion;',
          "export const options: AppLib.Options = { name: 'app' };",
        ].join('\n')
      );
      await sandbox.patch(
        'src/index.ts',
        "import { getUserName } from './model/User';",
        ["import { getUserName } from './model/User';", "import { title } from './title';"].join(
          '\n'
        )
      );
      await sandbox.patch(
        'src/index.ts',
        "const emailInput = document.getElementById('email');",
        ['document.title = title;', "const emailInput = document.getElementById('email');"].join(
          '\n'
        )
      );

      // prints how many files each check asks the compiler about
      await sandbox.patch('webpack.config.js', 'async: ', 'typescript: { profile: true }, async: ');

      const driver = startDevServer(async);
      const checkedFiles = async () =>
        // up to the end of the row: the output arrives in pieces
        (await driver.waitForOutput(/Checked files\W+(\w+)\W*\n/))[1];
      let errors: string[];

      await driver.waitForNoErrors();

      // after a rebuild, the worker reads what each file imports. The counts are only
      // looked at from then on: how many rebuilds webpack starts with isn't certain
      await sandbox.patch('src/title.ts', 'export const title', 'export const title /* 1 */');
      await driver.waitForNoErrors();
      await driver.waitForOutput(/Read the imports of \d+ files/);

      // an error in a file that others import
      driver.forgetOutput();
      await sandbox.patch(
        'src/model/User.ts',
        ['  firstName?: string;', '  lastName?: string;'].join('\n'),
        ''
      );
      errors = await driver.waitForErrors();
      expect(errors).toHaveLength(2);
      expect(errors[0]).toContain("TS2339: Property 'firstName' does not exist on type 'User'.");
      expect(errors[1]).toContain("TS2339: Property 'lastName' does not exist on type 'User'.");
      // User.ts, and authenticate.ts and index.ts, which import it
      expect(await checkedFiles()).toBe('3');

      // a change to a file that doesn't import it: its errors have to stay
      driver.forgetOutput();
      await sandbox.patch(
        'src/title.ts',
        'export const title /* 1 */',
        'export const title /* 2 */'
      );
      errors = await driver.waitForErrors();
      expect(errors).toHaveLength(2);
      expect(errors[0]).toContain('ERROR in ./src/model/User.ts:11:16');
      expect(errors[1]).toContain('ERROR in ./src/model/User.ts:11:32');
      // title.ts and index.ts, which imports it
      expect(await checkedFiles()).toBe('2');

      // fixed, they have to go
      await sandbox.patch(
        'src/model/User.ts',
        "  return [user.firstName, user.lastName].filter((name) => name !== undefined).join(' ');",
        '  return user.email;'
      );
      await driver.waitForNoErrors();

      // a change that reaches a file through another: index.ts imports User.ts, which imports Role.ts
      await sandbox.patch(
        'src/model/Role.ts',
        "type Role = 'admin' | 'client' | 'provider';",
        "type Role = 'client' | 'provider';"
      );
      errors = await driver.waitForErrors();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('ERROR in ./src/index.ts:36:7');
      expect(errors[0]).toContain('TS2367: This comparison appears to be unintentional');

      await sandbox.patch(
        'src/model/Role.ts',
        "type Role = 'client' | 'provider';",
        "type Role = 'admin' | 'client' | 'provider';"
      );
      await driver.waitForNoErrors();

      // a change to a global declaration: title.ts doesn't import globals.ts
      driver.forgetOutput();
      await sandbox.patch('src/globals.ts', 'appName: string;', 'appName: number;');
      errors = await driver.waitForErrors();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('ERROR in ./src/title.ts:1:14');
      expect(errors[0]).toContain("TS2322: Type 'number' is not assignable to type 'string'.");
      expect(await checkedFiles()).toBe('all');

      await sandbox.patch('src/globals.ts', 'appName: number;', 'appName: string;');
      await driver.waitForNoErrors();

      // a change to a script, and to a module that is a global: title.ts imports neither
      for (const [file, from, to, location, message] of [
        [
          'src/version.d.ts',
          'appVersion: string;',
          'appVersion: number;',
          '2:14',
          "TS2322: Type 'number' is not assignable to type 'string'.",
        ],
        [
          'src/app-lib.d.ts',
          'name: string;',
          'name: number;',
          '3:42',
          "TS2322: Type 'string' is not assignable to type 'number'.",
        ],
      ]) {
        driver.forgetOutput();
        await sandbox.patch(file, from, to);
        errors = await driver.waitForErrors();
        expect(errors).toHaveLength(1);
        expect(errors[0]).toContain(`ERROR in ./src/title.ts:${location}`);
        expect(errors[0]).toContain(message);
        expect(await checkedFiles()).toBe('all');

        await sandbox.patch(file, to, from);
        await driver.waitForNoErrors();
      }

      // a module that stops declaring a global: what it declared before still counts
      await sandbox.write('src/globals.ts', 'export {};\n');
      errors = await driver.waitForErrors();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('ERROR in ./src/title.ts:1:45');
      expect(errors[0]).toContain("TS2339: Property 'appName' does not exist on type 'Window");
    }
  );
});
