import { getApi } from './api';
import { config } from './worker-config';

// how many files the last check asked the compiler about - `undefined` for all of them
let checkedFileCount: number | undefined;

export function setCheckedFileCount(count: number | undefined) {
  checkedFileCount = count;
}

export function resetPerformanceIfNeeded() {
  checkedFileCount = undefined;
  if (config.profile) {
    getApi().resetTimingInfo();
  }
}

export function printPerformanceMeasuresIfNeeded() {
  if (config.profile) {
    const { totals } = getApi().getTimingInfo();
    console.table({
      // a build decides by itself which projects it checks
      ...(config.build ? {} : { 'Checked files': checkedFileCount ?? 'all' }),
      Requests: totals.requestCount,
      'Round trip (ms)': Math.round(totals.roundTripMs),
      'Compiler (ms)': Math.round(totals.serverTimeMs),
      'Transport (ms)': Math.round(totals.roundTripMs - totals.serverTimeMs),
      'Sent (bytes)': totals.bytesSent,
      'Received (bytes)': totals.bytesReceived,
    });
  }
}
