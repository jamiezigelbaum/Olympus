import { join } from 'node:path';
import { runCli, type CliSetupProvisioner } from '../src/surfaces/cli/index.ts';

const home = process.cwd();
const path = process.argv[2]!;
const port = process.argv[3]!;
const provisioner: CliSetupProvisioner = {
  renderServiceFile() {
    return { path: join(home, 'olympus.plist'), content: 'Synthetic service' };
  },
  async issueCliToken() {
    return { token: 'oly_test_cli_token' };
  },
};

const result = await runCli(['setup', '--data-dir', join(home, 'data'), '--port', port], {
  installFacts: { platform: 'darwin', home, env: { PATH: path } },
  setupProvisioner: provisioner,
});
console.log(JSON.stringify(result));
