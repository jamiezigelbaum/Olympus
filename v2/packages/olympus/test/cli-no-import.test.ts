import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test, withTempDir } from '../../../testkit.ts';

const entry = fileURLToPath(new URL('../src/surfaces/cli/main.ts', import.meta.url));

function runCommand(command: string, dir: string) {
  return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      process.execPath,
      [entry, command],
      { cwd: dir, env: { HOME: dir, OLYMPUS_DATA_DIR: dir } },
      (error, stdout, stderr) => {
        const exitCode = error ? error.code : 0;
        if (typeof exitCode !== 'number') {
          reject(error);
          return;
        }
        resolve({ exitCode, stdout, stderr });
      },
    );
  });
}

test('must-hold: CLI rejects import and omits it from help', async () => {
  await withTempDir('olympus-cli-no-import-', async (dir) => {
    const rejected = await runCommand('import', dir);
    const help = await runCommand('--help', dir);

    expect({
      importExit: rejected.exitCode,
      importDiagnostic: rejected.stderr.split('\n')[0],
      helpExit: help.exitCode,
      helpListsImport: /\bimport\b/i.test(help.stdout + help.stderr),
    }).toEqual({
      importExit: 2,
      importDiagnostic: 'Unknown command: import',
      helpExit: 0,
      helpListsImport: false,
    });
  });
});
