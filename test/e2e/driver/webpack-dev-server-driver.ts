import type { ChildProcess } from 'child_process';
import { stripVTControlCharacters as stripAnsi } from 'util';

import type { Listener, QueuedListener } from './listener';
import { createQueuedListener } from './listener';
import { extractWebpackErrors } from './webpack-errors-extractor';

interface WebpackDevServerDriver {
  process: ChildProcess;
  waitForErrors: (timeout?: number) => Promise<string[]>;
  waitForNoErrors: (timeout?: number) => Promise<void>;
  /** Resolves with the match once what was printed since `forgetOutput` matches the pattern. */
  waitForOutput: (pattern: RegExp, timeout?: number) => Promise<RegExpMatchArray>;
  /** Makes `waitForOutput` only look at what is printed from now on. */
  forgetOutput: () => void;
}

interface AsyncListener<T = void> extends Listener<T> {
  active: boolean;
}
interface QueuedAsyncListener<T = void> extends AsyncListener<T>, QueuedListener<T> {
  apply(listener: AsyncListener<T>): void;
}

function createQueuedAsyncListener<T = void>(active = false): QueuedAsyncListener<T> {
  const queuedListener = createQueuedListener<T>();
  const asyncListener: QueuedAsyncListener<T> = {
    ...queuedListener,
    apply(listener) {
      queuedListener.apply(listener);
      asyncListener.active = listener.active;
    },
    active,
  };

  return asyncListener;
}

// more than a test waits for, and a bound on what a long test keeps
const MAX_OUTPUT_LENGTH = 1024 * 1024;

function createWebpackDevServerDriver(
  process: ChildProcess,
  async: boolean,
  defaultTimeout = 30000
): WebpackDevServerDriver {
  let errorsListener = createQueuedAsyncListener<string[]>();
  let noErrorsListener = createQueuedAsyncListener<void>();
  let errors: string[] = [];
  // what `waitForOutput` looks at: the end of what was printed since `forgetOutput`
  let output = '';
  let outputWaiters: Array<() => boolean> = [];
  const checkOutput = () => {
    // a waiter that found its match is done
    outputWaiters = outputWaiters.filter((isWaiting) => isWaiting());
  };

  function nextIteration() {
    errorsListener = createQueuedAsyncListener<string[]>();
    noErrorsListener = createQueuedAsyncListener<void>();
    errors = [];
  }

  function activateListeners() {
    noErrorsListener.active = true;
    errorsListener.active = true;
  }

  if (process.stdout) {
    process.stdout.on('data', (data) => {
      const content = stripAnsi(data.toString());
      output = (output + content).slice(-MAX_OUTPUT_LENGTH);
      checkOutput();

      if (async && content.includes('No typescript errors found.')) {
        noErrorsListener.resolve();
      }

      if (content.includes('Compiled successfully.')) {
        if (!async) {
          noErrorsListener.resolve();
        } else {
          activateListeners();
        }
      }

      if (content.includes('Failed to compile.') || content.includes('Compiled with warnings.')) {
        if (!async) {
          errorsListener.resolve(errors);
        } else {
          activateListeners();
        }
      }
    });
  }

  if (process.stderr) {
    process.stderr.on('data', (data) => {
      const content = stripAnsi(data.toString());
      const extracted = extractWebpackErrors(content);
      errors.push(...extracted);

      if (async && extracted.length && errorsListener.active) {
        errorsListener.resolve(extracted);
      }
    });
  }

  return {
    process: process,
    waitForErrors: (timeout = defaultTimeout) =>
      new Promise<string[]>((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          reject(new Error('Exceeded time on waiting for errors to appear.'));
          nextIteration();
        }, timeout);

        errorsListener.apply({
          resolve: (results) => {
            clearTimeout(timeoutId);
            nextIteration();
            resolve(results);
          },
          reject: (error) => {
            clearTimeout(timeoutId);
            nextIteration();
            reject(error);
          },
          active: !async, // for async, we need to activate listener manually
        });
      }),
    waitForNoErrors: (timeout = defaultTimeout) =>
      new Promise<void>((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          reject(new Error('Exceeded time on waiting for no errors message to appear.'));
          nextIteration();
        }, timeout);

        noErrorsListener.apply({
          resolve: () => {
            clearTimeout(timeoutId);
            nextIteration();
            resolve();
          },
          reject: (error) => {
            clearTimeout(timeoutId);
            nextIteration();
            reject(error);
          },
          active: !async, // for async, we need to activate listener manually
        });
      }),
    waitForOutput: (pattern, timeout = defaultTimeout) =>
      new Promise<RegExpMatchArray>((resolve, reject) => {
        let isWaiting = true;
        const timeoutId = setTimeout(() => {
          isWaiting = false;
          reject(new Error(`Exceeded time on waiting for ${pattern} to be printed.`));
        }, timeout);

        outputWaiters.push(() => {
          const match = isWaiting && output.match(pattern);
          if (match) {
            isWaiting = false;
            clearTimeout(timeoutId);
            resolve(match);
          }
          return isWaiting;
        });
        checkOutput();
      }),
    forgetOutput: () => {
      output = '';
    },
  };
}

export { WebpackDevServerDriver, createWebpackDevServerDriver };
