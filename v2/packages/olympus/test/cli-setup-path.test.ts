// Class test through runCli(['setup', ...]) in a Bun child with an isolated working directory.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { startFakeEngine } from './surface-fake-engine.ts';

const execFileAsync = promisify(execFile);
const fixture = fileURLToPath(new URL('./cli-setup-path.fixture.ts', import.meta.url));
const marker = 'manager-ran';
const serviceManager = `#!/bin/sh\nprintf '%s\\n' "$0" > "$HOME/${marker}"\n`;

test('must-hold: setup runs a service manager only from an absolute PATH entry', async () => {
  const engine = await startFakeEngine();
  const relativeRuns: string[] = [];
  try {
    for (const entry of ['./bin', 'bin', '', '.']) {
      await withTempDir('olympus-cli-relative-path-', async (home) => {
        const bin = join(home, entry);
        await mkdir(bin, { recursive: true });
        await writeFile(join(bin, 'launchctl'), serviceManager, { mode: constants.S_IRWXU });
        await execFileAsync(process.execPath, [fixture, entry, String(engine.port)], {
          cwd: home,
          env: { HOME: home, PATH: entry },
        });
        if ((await readdir(home)).includes(marker)) {
          relativeRuns.push(entry);
        }
      });
    }

    await withTempDir('olympus-cli-absolute-path-', async (home) => {
      const bin = join(home, 'bin');
      const program = join(bin, 'launchctl');
      await mkdir(bin);
      await writeFile(program, serviceManager, { mode: constants.S_IRWXU });
      const { stdout } = await execFileAsync(
        process.execPath,
        [fixture, bin, String(engine.port)],
        {
          cwd: home,
          env: { HOME: home, PATH: bin },
        },
      );
      expect(await readFile(join(home, marker), 'utf8')).toBe(`${program}\n`);
      expect(JSON.parse(stdout).exitCode).toBe(0);
    });
  } finally {
    await engine.close();
  }
  expect(relativeRuns).toEqual([]);
});
