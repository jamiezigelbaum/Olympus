import { holdDataFolder } from '../../../packages/lifecycle/src/data-folder-hold.ts';
import { type MigrationOptions, migrationDoor, watchStore } from './write-door-fixtures.ts';

if (import.meta.main) {
  const mode = process.argv[2];
  const options = JSON.parse(process.argv[3]!) as MigrationOptions;
  if (mode === 'hold') {
    holdDataFolder(options.dataDir);
    process.send?.({ ready: true });
    // The parent ends this process. The kernel is responsible for freeing the hold.
    process.on('message', () => {});
    process.channel?.ref();
  } else {
    const run = migrationDoor();
    const result = await run({
      ...options,
      openStore: watchStore(
        () => {},
        async (method) => {
          if (mode !== 'kill' || method !== 'importSettledItem') return;
          process.send?.({ committed: true });
          // Park immediately after a genuine committed write, before the next page or checkpoint.
          await new Promise<void>(() => {});
        },
      ),
    });
    console.log(JSON.stringify(result));
    process.exitCode = result.exitCode;
  }
}
