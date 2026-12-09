import { withEngine } from './engine-must-hold-fixture.ts';

await withEngine(async (engine) => {
  const token = (await engine.tokens.issue({ surface: 'dashboard', label: 'Fixture' })).token;
  await new Promise<void>((done) => {
    process.once('disconnect', done);
    process.send?.({ url: engine.url, token });
  });
});
