import process from 'process';

import type { RpcMessage } from './types';

export function exposeRpc(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn: (...args: any[]) => any,
  /** Called after each result has been sent, for work the caller needn't wait for. */
  afterResponse?: () => void
) {
  const sendMessage = (message: RpcMessage) =>
    new Promise<void>((resolve, reject) => {
      if (!process.send) {
        reject(new Error(`Process ${process.pid} doesn't have IPC channels`));
      } else if (!process.connected) {
        reject(new Error(`Process ${process.pid} doesn't have open IPC channels`));
      } else {
        process.send(message, undefined, undefined, (error) => {
          if (error) {
            reject(error);
          } else {
            resolve(undefined);
          }
        });
      }
    });
  const handleMessage = async (message: RpcMessage) => {
    if (message.type === 'call') {
      if (!process.send) {
        // process disconnected - skip
        return;
      }

      let value: unknown;
      let error: unknown;
      try {
        value = await fn(...message.args);
      } catch (fnError) {
        error = fnError;
      }

      try {
        if (error) {
          await sendMessage({
            type: 'reject',
            id: message.id,
            error,
          });
        } else {
          await sendMessage({
            type: 'resolve',
            id: message.id,
            value,
          });
        }
      } catch (sendError) {
        // we can't send things back to the parent process - let's use stdout to communicate error
        if (error) {
          console.error(error);
        }
        console.error(sendError);
        // nobody is there to prepare the next call for
        return;
      }

      try {
        afterResponse?.();
      } catch (afterResponseError) {
        // an error here would end the worker as an unhandled rejection
        console.error(afterResponseError);
      }
    }
  };
  process.on('message', handleMessage);
}
