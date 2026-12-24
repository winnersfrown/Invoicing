import { runSandbox } from '../server/books/sandbox.ts';
runSandbox().catch(() => {
  console.error(
    'Sandbox export stopped. Check credentials, configuration, approval and export history before retrying.',
  );
  process.exitCode = 1;
});
