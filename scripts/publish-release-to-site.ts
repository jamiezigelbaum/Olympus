/**
 * Publishes Olympus 2.0 per-platform release bundles onto site/ for site/deploy/deploy.sh:
 *
 *   bun scripts/publish-release-to-site.ts --bundle release-artifacts/olympus-<ver>-darwin-arm64.tar.gz
 *   bun scripts/publish-release-to-site.ts --linux --bundle release-artifacts/olympus-<ver>-linux-x64.tar.gz
 *   bun scripts/publish-release-to-site.ts --check [--version <semver>]
 *   bun scripts/publish-release-to-site.ts --linux --check [--version <semver>]
 *   bun scripts/publish-release-to-site.ts --mac-local --bundle <bundle> --output <new dir>
 *   bun scripts/publish-release-to-site.ts --linux-local --bundle <bundle> --output <new dir>
 *
 * Each platform bundle (`olympus-<version>-<platform>.tar.gz`, built by
 * `scripts/release-bundle.ts`) already contains the verified Olympus 2.0 app,
 * pinned Bun 1.4.5 (`runtime/bun`), prebuilt `olympus-whatsapp-bridge` (`bin/`),
 * and `bundle-manifest.json`. This script copies the bundle into
 * `site/releases/<version>/`, updates `site/releases/<version>/SHA256SUMS`,
 * renders `site/install.sh` or `site/install-linux.sh` from its template with
 * the bundle's exact pins, and checks every invariant before returning.
 */
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bundleFileName,
  fileDigest,
  readBundleManifestFromArchive,
  readBunPinForPlatform,
  type BundleManifest,
  type BundlePlatform,
} from './release-bundle.ts';

export interface BundleReleasePins {
  readonly version: string;
  readonly bundleName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly bunVersion: string;
  readonly bunExeSha256: string;
  readonly whatsappBridgeName: string;
  readonly whatsappBridgeSha256: string;
  readonly bunGlibcMin?: string;
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const INSTALL_TEMPLATE = 'scripts/install-macos.sh';
export const SERVED_INSTALL_SCRIPT = 'site/install.sh';
export const SERVED_UNINSTALL_SCRIPT = 'site/uninstall.sh';
export const LINUX_INSTALL_TEMPLATE = 'scripts/install-linux.sh';
export const SERVED_LINUX_INSTALL_SCRIPT = 'site/install-linux.sh';
export const SERVED_LINUX_UNINSTALL_SCRIPT = 'site/uninstall-linux.sh';
export const LINUX_RUNTIME_PINS = 'config/linux-runtime-pins.json';
export const SITE_RELEASES = 'site/releases';

const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const BRIDGE_NAME_PATTERN = /^olympus-whatsapp-bridge-[0-9a-f]{16}$/;

export function releaseBundlePath(version: string, platform: BundlePlatform): string {
  return `${SITE_RELEASES}/${version}/${bundleFileName(version, platform)}`;
}

export function assertBundlePins(pins: BundleReleasePins, platform: BundlePlatform): void {
  if (!VERSION_PATTERN.test(pins.version)) {
    throw new Error(`Invalid release version: ${pins.version}`);
  }
  const expectedName = bundleFileName(pins.version, platform);
  if (pins.bundleName !== expectedName) {
    throw new Error(`Bundle name ${pins.bundleName} does not match expected ${expectedName}.`);
  }
  if (!SHA256_PATTERN.test(pins.sha256)) {
    throw new Error('Bundle SHA-256 must be 64 lowercase hex characters.');
  }
  if (!Number.isSafeInteger(pins.bytes) || pins.bytes <= 0) {
    throw new Error('Bundle byte size must be a positive integer.');
  }
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(pins.bunVersion)) {
    throw new Error(`Invalid Bun version: ${pins.bunVersion}`);
  }
  if (!SHA256_PATTERN.test(pins.bunExeSha256)) {
    throw new Error('Bun executable SHA-256 must be 64 lowercase hex characters.');
  }
  if (!BRIDGE_NAME_PATTERN.test(pins.whatsappBridgeName)) {
    throw new Error(`Invalid WhatsApp bridge name: ${pins.whatsappBridgeName}`);
  }
  if (!SHA256_PATTERN.test(pins.whatsappBridgeSha256)) {
    throw new Error('WhatsApp bridge SHA-256 must be 64 lowercase hex characters.');
  }
  if (platform === 'linux-x64' && pins.bunGlibcMin !== '2.17') {
    throw new Error(`Linux Bun glibcMin must be 2.17 (got ${pins.bunGlibcMin}).`);
  }
}

export function pinsFromBundleArchive(
  bundlePath: string,
  platform: BundlePlatform,
  root = ROOT,
): { pins: BundleReleasePins; manifest: BundleManifest } {
  if (!existsSync(bundlePath) || !lstatSync(bundlePath).isFile()) {
    throw new Error(`Bundle file not found: ${bundlePath}`);
  }
  const manifest = readBundleManifestFromArchive(bundlePath);
  if (manifest.platform !== platform) {
    throw new Error(
      `${bundlePath} targets ${manifest.platform}, expected ${platform}.`,
    );
  }
  const expectedName = bundleFileName(manifest.version, platform);
  if (basename(bundlePath) !== expectedName) {
    throw new Error(`${bundlePath} must be named ${expectedName}.`);
  }
  const expectedBun = readBunPinForPlatform(platform, root);
  if (
    manifest.bun.version !== expectedBun.version ||
    manifest.bun.sha256 !== expectedBun.executableSha256
  ) {
    throw new Error(
      `${bundlePath} bundles Bun ${manifest.bun.version} (${manifest.bun.sha256}), which does not match pinned Bun ${expectedBun.version} (${expectedBun.executableSha256}).`,
    );
  }
  const digest = fileDigest(bundlePath);
  const pins: BundleReleasePins = {
    version: manifest.version,
    bundleName: expectedName,
    sha256: digest.sha256,
    bytes: digest.bytes,
    bunVersion: manifest.bun.version,
    bunExeSha256: manifest.bun.sha256,
    whatsappBridgeName: manifest.whatsappBridge.name,
    whatsappBridgeSha256: manifest.whatsappBridge.sha256,
    ...(platform === 'linux-x64' ? { bunGlibcMin: '2.17' } : {}),
  };
  assertBundlePins(pins, platform);
  return { pins, manifest };
}

export function renderPlatformInstallScript(
  template: string,
  pins: BundleReleasePins,
  platform: BundlePlatform,
): string {
  assertBundlePins(pins, platform);
  const templateName = platform === 'darwin-arm64' ? INSTALL_TEMPLATE : LINUX_INSTALL_TEMPLATE;
  const entries: Array<[string, string | number]> = [
    ['OLYMPUS_VERSION', pins.version],
    ['OLYMPUS_BUNDLE_NAME', pins.bundleName],
    ['OLYMPUS_SHA256', pins.sha256],
    ['OLYMPUS_BYTES', pins.bytes],
    ['BUN_VERSION', pins.bunVersion],
    ['BUN_EXE_SHA256', pins.bunExeSha256],
    ['WHATSAPP_BRIDGE_NAME', pins.whatsappBridgeName],
    ['WHATSAPP_BRIDGE_SHA256', pins.whatsappBridgeSha256],
  ];
  if (platform === 'linux-x64') {
    entries.push(['BUN_GLIBC_MIN', pins.bunGlibcMin ?? '2.17']);
  }
  let rendered = template;
  for (const [key, value] of entries) {
    const placeholder = `${key}=@${key}@`;
    const matches = rendered.split('\n').filter((line) => line === placeholder);
    if (matches.length !== 1) {
      throw new Error(`${templateName} must contain the line ${placeholder} exactly once.`);
    }
    rendered = rendered.replace(`\n${placeholder}\n`, `\n${key}=${value}\n`);
  }
  const leftover = rendered.match(/@[A-Z][A-Z0-9_]*@/);
  if (leftover) {
    throw new Error(`${templateName} has an unfilled placeholder: ${leftover[0]}.`);
  }
  return rendered;
}

export function readInstallScriptPins(
  script: string,
  platform: BundlePlatform,
): BundleReleasePins | undefined {
  const get = (key: string): string | undefined =>
    new RegExp(`^${key}=(\\S+)$`, 'm').exec(script)?.[1];
  const version = get('OLYMPUS_VERSION');
  const bundleName = get('OLYMPUS_BUNDLE_NAME');
  const sha256 = get('OLYMPUS_SHA256');
  const bytesRaw = get('OLYMPUS_BYTES');
  const bunVersion = get('BUN_VERSION');
  const bunExeSha256 = get('BUN_EXE_SHA256');
  const whatsappBridgeName = get('WHATSAPP_BRIDGE_NAME');
  const whatsappBridgeSha256 = get('WHATSAPP_BRIDGE_SHA256');
  const bunGlibcMin = get('BUN_GLIBC_MIN');
  if (
    !version ||
    !bundleName ||
    !sha256 ||
    !bytesRaw ||
    !/^[0-9]+$/.test(bytesRaw) ||
    !bunVersion ||
    !bunExeSha256 ||
    !whatsappBridgeName ||
    !whatsappBridgeSha256
  ) {
    return undefined;
  }
  return {
    version,
    bundleName,
    sha256,
    bytes: Number(bytesRaw),
    bunVersion,
    bunExeSha256,
    whatsappBridgeName,
    whatsappBridgeSha256,
    ...(platform === 'linux-x64' && bunGlibcMin ? { bunGlibcMin } : {}),
  };
}

function updateSiteReleaseChecksums(releaseDir: string): void {
  const files = readdirSync(releaseDir)
    .filter((f) => f.endsWith('.tar.gz') || f.endsWith('.tgz'))
    .sort();
  const lines = files.map((f) => `${fileDigest(join(releaseDir, f)).sha256}  ${f}`);
  writeFileSync(join(releaseDir, 'SHA256SUMS'), `${lines.join('\n')}\n`, { mode: 0o644 });
}

export function publishBundleToSite(input: {
  readonly root: string;
  readonly bundle: string;
  readonly platform: BundlePlatform;
}): BundleReleasePins & { readonly servedBundle: string; readonly installScript: string } {
  const { pins } = pinsFromBundleArchive(input.bundle, input.platform, input.root);
  const templatePath =
    input.platform === 'darwin-arm64' ? INSTALL_TEMPLATE : LINUX_INSTALL_TEMPLATE;
  const servedScriptRel =
    input.platform === 'darwin-arm64' ? SERVED_INSTALL_SCRIPT : SERVED_LINUX_INSTALL_SCRIPT;
  const uninstallRel =
    input.platform === 'darwin-arm64' ? SERVED_UNINSTALL_SCRIPT : SERVED_LINUX_UNINSTALL_SCRIPT;

  if (!existsSync(join(input.root, uninstallRel))) {
    throw new Error(`${uninstallRel} is missing.`);
  }
  const script = renderPlatformInstallScript(
    readFileSync(join(input.root, templatePath), 'utf8'),
    pins,
    input.platform,
  );
  const servedBundle = join(input.root, releaseBundlePath(pins.version, input.platform));
  mkdirSync(dirname(servedBundle), { recursive: true });
  if (resolve(input.bundle) !== resolve(servedBundle)) {
    copyFileSync(input.bundle, servedBundle);
  }
  chmodSync(servedBundle, 0o644);
  writeFileSync(`${servedBundle}.sha256`, `${pins.sha256}  ${pins.bundleName}\n`, { mode: 0o644 });
  updateSiteReleaseChecksums(dirname(servedBundle));

  const installScript = join(input.root, servedScriptRel);
  writeFileSync(installScript, script, { mode: 0o644 });
  chmodSync(installScript, 0o644);

  const problems =
    input.platform === 'darwin-arm64'
      ? checkMacSiteRelease(input.root)
      : checkLinuxSiteRelease(input.root);
  if (problems.length > 0) {
    throw new Error(
      `The site release does not check out:\n${problems.map((l) => `  - ${l}`).join('\n')}`,
    );
  }
  return { ...pins, servedBundle, installScript };
}

export function checkPlatformSiteRelease(
  root: string,
  platform: BundlePlatform,
  options: { readonly expectedVersion?: string } = {},
): string[] {
  const problems: string[] = [];
  const templateRel = platform === 'darwin-arm64' ? INSTALL_TEMPLATE : LINUX_INSTALL_TEMPLATE;
  const installRel =
    platform === 'darwin-arm64' ? SERVED_INSTALL_SCRIPT : SERVED_LINUX_INSTALL_SCRIPT;
  const uninstallRel =
    platform === 'darwin-arm64' ? SERVED_UNINSTALL_SCRIPT : SERVED_LINUX_UNINSTALL_SCRIPT;

  if (!existsSync(join(root, uninstallRel))) {
    problems.push(`${uninstallRel} is missing.`);
  }
  const installPath = join(root, installRel);
  if (!existsSync(installPath)) {
    problems.push(`${installRel} is missing: run bun scripts/publish-release-to-site.ts first.`);
    return problems;
  }
  const served = readFileSync(installPath, 'utf8');
  const pins = readInstallScriptPins(served, platform);
  if (!pins) {
    problems.push(`${installRel} carries no complete 2.0 release pins.`);
    return problems;
  }
  try {
    const expected = renderPlatformInstallScript(
      readFileSync(join(root, templateRel), 'utf8'),
      pins,
      platform,
    );
    if (expected !== served) {
      problems.push(`${installRel} differs from ${templateRel} rendered with its pins.`);
    }
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  if (options.expectedVersion && pins.version !== options.expectedVersion) {
    problems.push(
      `${installRel} pins ${pins.version}, not expected release version ${options.expectedVersion}.`,
    );
  }
  const bundleRel = releaseBundlePath(pins.version, platform);
  const bundleAbs = join(root, bundleRel);
  if (!existsSync(bundleAbs)) {
    problems.push(`${bundleRel} is missing.`);
    return problems;
  }
  if (!lstatSync(bundleAbs).isFile() || lstatSync(bundleAbs).isSymbolicLink()) {
    problems.push(`${bundleRel} is not a regular file.`);
    return problems;
  }
  const digest = fileDigest(bundleAbs);
  if (digest.sha256 !== pins.sha256) {
    problems.push(`${bundleRel} has SHA-256 ${digest.sha256}, not pinned ${pins.sha256}.`);
  }
  if (digest.bytes !== pins.bytes) {
    problems.push(`${bundleRel} is ${digest.bytes} bytes, not pinned ${pins.bytes}.`);
  }
  try {
    const { pins: archivePins } = pinsFromBundleArchive(bundleAbs, platform, root);
    if (
      archivePins.version !== pins.version ||
      archivePins.bunVersion !== pins.bunVersion ||
      archivePins.bunExeSha256 !== pins.bunExeSha256 ||
      archivePins.whatsappBridgeName !== pins.whatsappBridgeName ||
      archivePins.whatsappBridgeSha256 !== pins.whatsappBridgeSha256
    ) {
      problems.push(`${bundleRel} bundle-manifest.json disagrees with ${installRel} pins.`);
    }
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  return problems;
}

export function checkMacSiteRelease(
  root: string,
  options: { readonly expectedVersion?: string } = {},
): string[] {
  return checkPlatformSiteRelease(root, 'darwin-arm64', options);
}

export function checkLinuxSiteRelease(
  root: string,
  options: { readonly expectedVersion?: string } = {},
): string[] {
  return checkPlatformSiteRelease(root, 'linux-x64', options);
}

export function checkSiteRelease(
  root: string,
  options: { readonly expectedVersion?: string } = {},
): string[] {
  const problems = checkMacSiteRelease(root, options);
  if (existsSync(join(root, SERVED_LINUX_INSTALL_SCRIPT))) {
    problems.push(...checkLinuxSiteRelease(root, options));
  }
  return problems;
}

export function prepareLocalBundle(input: {
  readonly root: string;
  readonly bundle: string;
  readonly output: string;
  readonly platform: BundlePlatform;
}): BundleReleasePins & { readonly directory: string } {
  const { pins } = pinsFromBundleArchive(input.bundle, input.platform, input.root);
  const templateRel = input.platform === 'darwin-arm64' ? INSTALL_TEMPLATE : LINUX_INSTALL_TEMPLATE;
  const installName = input.platform === 'darwin-arm64' ? 'install.sh' : 'install-linux.sh';
  const uninstallRel =
    input.platform === 'darwin-arm64' ? SERVED_UNINSTALL_SCRIPT : SERVED_LINUX_UNINSTALL_SCRIPT;
  const uninstallName = input.platform === 'darwin-arm64' ? 'uninstall.sh' : 'uninstall-linux.sh';
  const script = renderPlatformInstallScript(
    readFileSync(join(input.root, templateRel), 'utf8'),
    pins,
    input.platform,
  );
  mkdirSync(input.output, { mode: 0o700 });
  copyFileSync(input.bundle, join(input.output, pins.bundleName), constants.COPYFILE_EXCL);
  writeFileSync(join(input.output, installName), script, { mode: 0o700, flag: 'wx' });
  copyFileSync(
    join(input.root, uninstallRel),
    join(input.output, uninstallName),
    constants.COPYFILE_EXCL,
  );
  writeFileSync(join(input.output, 'SHA256SUMS'), `${pins.sha256}  ${pins.bundleName}\n`, {
    flag: 'wx',
  });
  writeFileSync(
    join(input.output, 'README.txt'),
    `Local ${input.platform} Olympus ${pins.version} acceptance bundle.\n` +
      `sh ./${installName} --bundle "$(pwd)/${pins.bundleName}"\n` +
      `sh ./${uninstallName}\n`,
    { flag: 'wx' },
  );
  return { ...pins, directory: input.output };
}

function main(args: string[]): void {
  const flag = (name: string): string | undefined => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  if (args.includes('--mac-local') || args.includes('--linux-local')) {
    const platform: BundlePlatform = args.includes('--mac-local') ? 'darwin-arm64' : 'linux-x64';
    const bundle = flag('--bundle');
    const output = flag('--output');
    if (!bundle || !output) {
      console.error(`Usage: bun scripts/publish-release-to-site.ts --${platform === 'darwin-arm64' ? 'mac' : 'linux'}-local --bundle <bundle.tar.gz> --output <new dir>`);
      process.exit(2);
    }
    const res = prepareLocalBundle({
      root: ROOT,
      bundle: resolve(bundle),
      output: resolve(output),
      platform,
    });
    console.log(`Local ${platform} acceptance bundle: ${res.directory}`);
    console.log(`SHA-256 ${res.sha256}; ${res.bytes} bytes.`);
    return;
  }

  const isLinux = args.includes('--linux');
  const platform: BundlePlatform = isLinux ? 'linux-x64' : 'darwin-arm64';

  if (args.includes('--check')) {
    const expectedVersion = flag('--version');
    const problems = isLinux
      ? checkLinuxSiteRelease(ROOT, expectedVersion ? { expectedVersion } : {})
      : checkSiteRelease(ROOT, expectedVersion ? { expectedVersion } : {});
    if (problems.length > 0) {
      console.error(
        `The site's ${isLinux ? 'Linux ' : ''}installer and release are not ready to publish:\n${problems.map((l) => `  - ${l}`).join('\n')}`,
      );
      process.exit(1);
    }
    const scriptPath = join(
      ROOT,
      isLinux ? SERVED_LINUX_INSTALL_SCRIPT : SERVED_INSTALL_SCRIPT,
    );
    const pins = readInstallScriptPins(readFileSync(scriptPath, 'utf8'), platform)!;
    console.log(
      `${isLinux ? SERVED_LINUX_INSTALL_SCRIPT : SERVED_INSTALL_SCRIPT} pins olympus ${pins.version} (${pins.bundleName}, SHA-256 ${pins.sha256}, ${pins.bytes} bytes); bundle matches.`,
    );
    return;
  }

  const bundle = flag('--bundle');
  if (!bundle) {
    console.error(
      'Usage:\n' +
        '  bun scripts/publish-release-to-site.ts [--linux] --bundle <olympus-<ver>-<platform>.tar.gz>\n' +
        '  bun scripts/publish-release-to-site.ts [--linux] --check [--version <semver>]\n' +
        '  bun scripts/publish-release-to-site.ts --mac-local|--linux-local --bundle <bundle> --output <new dir>',
    );
    process.exit(2);
  }
  const result = publishBundleToSite({ root: ROOT, bundle: resolve(bundle), platform });
  console.log(`Wrote ${result.servedBundle}`);
  console.log(`Wrote ${result.installScript}`);
  console.log(
    `Pinned ${platform} olympus ${result.version}: SHA-256 ${result.sha256}, ${result.bytes} bytes (Bun ${result.bunVersion}, bridge ${result.whatsappBridgeName}).`,
  );
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
