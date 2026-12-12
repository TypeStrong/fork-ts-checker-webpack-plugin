describe('typescript/worker/lib/system', () => {
  const originalWorkerData = process.env.WORKER_DATA;

  beforeAll(() => {
    process.env.WORKER_DATA = JSON.stringify({
      mode: 'readonly',
      typescriptPath: require.resolve('typescript'),
    });
  });

  afterAll(() => {
    if (originalWorkerData === undefined) {
      delete process.env.WORKER_DATA;
    } else {
      process.env.WORKER_DATA = originalWorkerData;
    }
  });

  it('returns undefined for an undefined path passed by the solution builder', async () => {
    const { system } = await import('src/typescript/worker/lib/system');

    expect(system.getModifiedTime(undefined as unknown as string)).toBeUndefined();
  });
});
