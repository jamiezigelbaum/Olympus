/**
 * Builds self-contained per-platform Olympus 2.0 release bundles:
 *
 *   bun scripts/release-bundle.ts \
 *     --artifact release-artifacts/olympus-2.0.0.tgz \
 *     --platform darwin-arm64 \
 *     --bun-archive /path/to/bun-darwin-aarch64.zip \
 *     --whatsapp-bridge /path/to/olympus-whatsapp-bridge-<fp>-darwin-arm64 \
 *     [--output-dir release-artifacts]
 *
 * Each bundle (`olympus-<version>-<platform>.tar.gz`) contains:
 *   - `olympus/` — the verified Olympus 2.0 package plus production-only `v2/node_modules`
 *   - `runtime/bun` — pinned Bun 1.4.5 for that platform (SHA-256 verified)
 *   - `bin/olympus-whatsapp-bridge` — prebuilt WhatsApp bridge for that platform (header + source-fingerprint verified)
 *   - `bin/telegram-telethon-reader.py` — Telegram reader helper script
 *   - `bundle-manifest.json` — machine-readable bundle provenance and digests
 *
 * Also writes/updates `SHA256SUMS` in `--output-dir` covering all release assets for `<version>`.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { whatsappBridgeFileName } from './whatsapp-bridge-name.ts';

export type BundlePlatform = 'darwin-arm64' | 'linux-x64';

export interface BunPlatformPin {
  readonly version: string;
  readonly platform: BundlePlatform;
  readonly url: string;
  readonly entry: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly executableSha256: string;
}

export interface BundleManifest {
  readonly schema: 'olympus.release-bundle.v1';
  readonly version: string;
  readonly platform: BundlePlatform;
  readonly bun: {
    readonly version: string;
    readonly sha256: string;
  };
  readonly whatsappBridge: {
    readonly name: string;
    readonly sha256: string;
    readonly bytes: number;
  };
  readonly sourceTarballSha256: string;
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;

/** Pinned Bun 1.4.5 archive and executable digests for Apple silicon macOS. */
export const DARWIN_ARM64_BUN_PIN: BunPlatformPin = Object.freeze({
  version: '1.4.5',
  platform: 'darwin-arm64',
  url: 'https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-darwin-aarch64.zip',
  entry: 'bun-darwin-aarch64/bun',
  bytes: 39827261,
  sha256: 'b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10',
  executableSha256: 'e2984124f1514e1e6bbda20adedbf07a02c443c6a5828853a15c7c7abf78e19f',
});

export function readBunPinForPlatform(platform: BundlePlatform, root = ROOT): BunPlatformPin {
  if (platform === 'darwin-arm64') return DARWIN_ARM64_BUN_PIN;
  const raw = JSON.parse(readFileSync(join(root, 'config', 'linux-runtime-pins.json'), 'utf8')) as {
    schema?: string;
    bun?: Partial<BunPlatformPin>;
  };
  if (raw.schema !== 'olympus.linux-runtime-pins.v1' || !raw.bun) {
    throw new Error('config/linux-runtime-pins.json is malformed.');
  }
  const b = raw.bun;
  if (
    typeof b.version !== 'string' ||
    b.platform !== 'linux-x64' ||
    typeof b.url !== 'string' ||
    typeof b.entry !== 'string' ||
    typeof b.bytes !== 'number' ||
    typeof b.sha256 !== 'string' ||
    typeof b.executableSha256 !== 'string'
  ) {
    throw new Error('config/linux-runtime-pins.json has incomplete bun pins.');
  }
  return {
    version: b.version,
    platform: 'linux-x64',
    url: b.url,
    entry: b.entry,
    bytes: b.bytes,
    sha256: b.sha256,
    executableSha256: b.executableSha256,
  };
}

export function fileDigest(path: string): { sha256: string; bytes: number } {
  const data = readFileSync(path);
  return { sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length };
}

function isBridgeBinaryForPlatform(data: Buffer, platform: BundlePlatform): boolean {
  if (platform === 'darwin-arm64') {
    // MH_MAGIC_64 + CPU_TYPE_ARM64 (little-endian)
    return (
      data.length >= 8 &&
      data.readUInt32LE(0) === 0xfeedfacf &&
      data.readUInt32LE(4) === 0x0100000c
    );
  }
  // ELF 64-bit little-endian executable or PIE (ET_EXEC/ET_DYN), EM_X86_64
  return (
    data.length >= 20 &&
    data.readUInt32BE(0) === 0x7f454c46 &&
    data[4] === 2 &&
    data[5] === 1 &&
    (data.readUInt16LE(16) === 2 || data.readUInt16LE(16) === 3) &&
    data.readUInt16LE(18) === 0x3e
  );
}

function extractVerifiedBun(zipPath: string, pin: BunPlatformPin, destPath: string): void {
  const archive = fileDigest(zipPath);
  if (archive.sha256 !== pin.sha256 || archive.bytes !== pin.bytes) {
    throw new Error(
      `${zipPath} does not match pinned Bun ${pin.version} (${pin.platform}): got SHA-256 ${archive.sha256} (${archive.bytes} bytes), expected ${pin.sha256} (${pin.bytes} bytes).`,
    );
  }
  const entry = spawnSync('unzip', ['-p', zipPath, pin.entry], { maxBuffer: 512 * 1024 * 1024 });
  if (entry.status !== 0 || entry.stdout.length === 0) {
    throw new Error(`Could not extract ${pin.entry} from ${zipPath}: ${entry.stderr.toString().trim()}`);
  }
  const exeSha = createHash('sha256').update(entry.stdout).digest('hex');
  if (exeSha !== pin.executableSha256) {
    throw new Error(
      `Extracted Bun executable SHA-256 mismatch for ${pin.platform}: got ${exeSha}, expected ${pin.executableSha256}.`,
    );
  }
  mkdirSync(dirname(destPath), { recursive: true });
  writeFileSync(destPath, entry.stdout, { mode: 0o755 });
  chmodSync(destPath, 0o755);
}

export function bundleFileName(version: string, platform: BundlePlatform): string {
  return `olympus-${version}-${platform}.tar.gz`;
}

export function readBundleManifestFromArchive(archivePath: string): BundleManifest {
  const res = spawnSync('tar', ['-xzOf', archivePath, 'bundle-manifest.json'], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`${archivePath} has no bundle-manifest.json: ${res.stderr.trim()}`);
  }
  const parsed = JSON.parse(res.stdout) as Partial<BundleManifest>;
  if (
    parsed.schema !== 'olympus.release-bundle.v1' ||
    typeof parsed.version !== 'string' ||
    !VERSION_PATTERN.test(parsed.version) ||
    (parsed.platform !== 'darwin-arm64' && parsed.platform !== 'linux-x64') ||
    !parsed.bun?.version ||
    !/^[0-9a-f]{64}$/.test(parsed.bun.sha256 ?? '') ||
    !parsed.whatsappBridge?.name ||
    !/^olympus-whatsapp-bridge-[0-9a-f]{16}$/.test(parsed.whatsappBridge.name) ||
    !/^[0-9a-f]{64}$/.test(parsed.whatsappBridge.sha256 ?? '') ||
    typeof parsed.whatsappBridge.bytes !== 'number' ||
    parsed.whatsappBridge.bytes <= 0 ||
    !/^[0-9a-f]{64}$/.test(parsed.sourceTarballSha256 ?? '')
  ) {
    throw new Error(`${archivePath} has an invalid bundle-manifest.json.`);
  }
  return parsed as BundleManifest;
}

export function writeSha256Sums(outputDir: string, version: string): { path: string; entries: string[] } {
  const names = readdirSync(outputDir)
    .filter((name) => {
      if (name === `olympus-${version}.tgz`) return true;
      if (name === `olympus-${version}-darwin-arm64.tar.gz`) return true;
      if (name === `olympus-${version}-linux-x64.tar.gz`) return true;
      if (/^olympus-whatsapp-bridge-[0-9a-f]{16}-(darwin-arm64|linux-x64)$/.test(name)) return true;
      return false;
    })
    .sort();
  const lines = names.map((name) => {
    const { sha256 } = fileDigest(join(outputDir, name));
    return `${sha256}  ${name}`;
  });
  const sumsPath = join(outputDir, 'SHA256SUMS');
  writeFileSync(sumsPath, `${lines.join('\n')}\n`, { mode: 0o644 });
  return { path: sumsPath, entries: lines };
}

export function buildPlatformBundle(opts: {
  readonly artifact: string;
  readonly platform: BundlePlatform;
  readonly bunArchive: string;
  readonly whatsappBridge: string;
  readonly outputDir: string;
  readonly root?: string;
}): {
  readonly bundlePath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly manifest: BundleManifest;
} {
  const root = opts.root ?? ROOT;
  if (!existsSync(opts.artifact)) throw new Error(`Artifact not found: ${opts.artifact}`);
  if (!existsSync(opts.bunArchive)) throw new Error(`Bun archive not found: ${opts.bunArchive}`);
  if (!existsSync(opts.whatsappBridge) || !lstatSync(opts.whatsappBridge).isFile()) {
    throw new Error(`WhatsApp bridge binary not found: ${opts.whatsappBridge}`);
  }

  const bunPin = readBunPinForPlatform(opts.platform, root);
  const artifactDigest = fileDigest(opts.artifact);
  const bridgeBytes = readFileSync(opts.whatsappBridge);
  if (!isBridgeBinaryForPlatform(bridgeBytes, opts.platform)) {
    throw new Error(`${opts.whatsappBridge} is not a valid ${opts.platform} executable.`);
  }
  const bridgeDigest = fileDigest(opts.whatsappBridge);

  const workDir = mkdtempSync(join(tmpdir(), `olympus-bundle-${opts.platform}-`));
  try {
    const stageDir = join(workDir, 'stage');
    const olympusDir = join(stageDir, 'olympus');
    mkdirSync(olympusDir, { recursive: true });

    // 1. Unpack verified Olympus 2.0 package tarball into olympus/
    const unpackDir = join(workDir, 'unpack');
    mkdirSync(unpackDir, { recursive: true });
    const untar = spawnSync('tar', ['-xzf', opts.artifact, '-C', unpackDir], { encoding: 'utf8' });
    if (untar.status !== 0) {
      throw new Error(`Failed to unpack ${opts.artifact}: ${untar.stderr.trim()}`);
    }
    const pkgDir = join(unpackDir, 'package');
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
      name?: string;
      version?: string;
    };
    if (pkgJson.name !== 'olympus' || !pkgJson.version || !VERSION_PATTERN.test(pkgJson.version)) {
      throw new Error(`${opts.artifact} does not package a valid olympus semver release.`);
    }
    const version = pkgJson.version;

    // Verify WhatsApp bridge source fingerprint matches the binary name
    const expectedBridgeName = whatsappBridgeFileName(join(pkgDir, 'tools', 'whatsapp-bridge'));
    const givenBridgeBase = basename(opts.whatsappBridge).replace(
      new RegExp(`-${opts.platform}$`),
      '',
    );
    if (givenBridgeBase !== expectedBridgeName) {
      throw new Error(
        `WhatsApp bridge ${basename(opts.whatsappBridge)} does not match packaged source fingerprint (expected ${expectedBridgeName}-${opts.platform}).`,
      );
    }

    // Move unpacked package into stage/olympus
    rmSync(olympusDir, { recursive: true, force: true });
    const mv = spawnSync('mv', [pkgDir, olympusDir], { encoding: 'utf8' });
    if (mv.status !== 0) throw new Error(`Failed to move package directory: ${mv.stderr.trim()}`);

    // 2. Install production-only v2 dependencies (pure JS, --ignore-scripts, hoisted, deterministic)
    const v2Dir = join(olympusDir, 'v2');
    const bunInstall = spawnSync(
      process.execPath,
      ['install', '--production', '--ignore-scripts', '--frozen-lockfile', '--linker=hoisted'],
      { cwd: v2Dir, encoding: 'utf8' },
    );
    if (bunInstall.status !== 0) {
      throw new Error(
        `bun install --production failed in staged v2/:\n${bunInstall.stderr || bunInstall.stdout}`,
      );
    }

    // 3. Place verified pinned Bun 1.4.5 at runtime/bun
    extractVerifiedBun(opts.bunArchive, bunPin, join(stageDir, 'runtime', 'bun'));

    // 4. Place verified WhatsApp bridge and Telegram reader at bin/
    const binDir = join(stageDir, 'bin');
    mkdirSync(binDir, { recursive: true });
    const stagedBridge = join(binDir, 'olympus-whatsapp-bridge');
    copyFileSync(opts.whatsappBridge, stagedBridge);
    chmodSync(stagedBridge, 0o755);

    const tgReader = join(olympusDir, 'scripts', 'telegram-telethon-reader.py');
    if (existsSync(tgReader)) {
      copyFileSync(tgReader, join(binDir, 'telegram-telethon-reader.py'));
      chmodSync(join(binDir, 'telegram-telethon-reader.py'), 0o755);
    }

    // 5. Write bundle-manifest.json
    const manifest: BundleManifest = {
      schema: 'olympus.release-bundle.v1',
      version,
      platform: opts.platform,
      bun: {
        version: bunPin.version,
        sha256: bunPin.executableSha256,
      },
      whatsappBridge: {
        name: expectedBridgeName,
        sha256: bridgeDigest.sha256,
        bytes: bridgeDigest.bytes,
      },
      sourceTarballSha256: artifactDigest.sha256,
    };
    writeFileSync(
      join(stageDir, 'bundle-manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o644 },
    );

    // 6. Pack self-contained tar.gz without macOS xattrs or AppleDouble metadata
    mkdirSync(opts.outputDir, { recursive: true });
    const bundlePath = join(opts.outputDir, bundleFileName(version, opts.platform));
    rmSync(bundlePath, { force: true });
    const tarFlags =
      process.platform === 'darwin'
        ? ['--no-xattrs', '--no-mac-metadata', '-czf']
        : ['-czf'];
    const pack = spawnSync(
      'tar',
      [...tarFlags, bundlePath, '-C', stageDir, 'bundle-manifest.json', 'runtime', 'bin', 'olympus'],
      {
        encoding: 'utf8',
        env: { ...process.env, COPYFILE_DISABLE: '1' },
      },
    );
    if (pack.status !== 0) {
      throw new Error(`tar -czf failed: ${pack.stderr.trim()}`);
    }
    chmodSync(bundlePath, 0o644);

    // Copy standalone bridge beside the bundle for direct GitHub release upload
    const standaloneBridge = join(opts.outputDir, `${expectedBridgeName}-${opts.platform}`);
    if (resolve(opts.whatsappBridge) !== resolve(standaloneBridge)) {
      copyFileSync(opts.whatsappBridge, standaloneBridge);
    }
    chmodSync(standaloneBridge, 0o755);

    // Update SHA256SUMS in outputDir
    writeSha256Sums(opts.outputDir, version);

    const bundleDigest = fileDigest(bundlePath);
    return {
      bundlePath,
      sha256: bundleDigest.sha256,
      bytes: bundleDigest.bytes,
      manifest,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function main(argv: string[]): void {
  const flag = (name: string): string | undefined => {
    const idx = argv.indexOf(name);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const artifact = flag('--artifact');
  const platform = flag('--platform') as BundlePlatform | undefined;
  const bunArchive = flag('--bun-archive');
  const whatsappBridge = flag('--whatsapp-bridge');
  const outputDir = resolve(flag('--output-dir') ?? join(ROOT, 'release-artifacts'));

  if (
    !artifact ||
    (platform !== 'darwin-arm64' && platform !== 'linux-x64') ||
    !bunArchive ||
    !whatsappBridge
  ) {
    console.error(
      'Usage: bun scripts/release-bundle.ts --artifact <olympus-<ver>.tgz> --platform <darwin-arm64|linux-x64> --bun-archive <bun.zip> --whatsapp-bridge <bridge> [--output-dir <dir>]',
    );
    process.exit(2);
  }

  const built = buildPlatformBundle({
    artifact: resolve(artifact),
    platform,
    bunArchive: resolve(bunArchive),
    whatsappBridge: resolve(whatsappBridge),
    outputDir,
  });
  console.log(
    `Wrote ${relative(ROOT, built.bundlePath)} (${(built.bytes / (1024 * 1024)).toFixed(1)} MB)`,
  );
  console.log(`SHA-256: ${built.sha256}`);
  console.log(`Bun: ${built.manifest.bun.version} (${built.manifest.bun.sha256})`);
  console.log(
    `WhatsApp bridge: ${built.manifest.whatsappBridge.name} (${built.manifest.whatsappBridge.sha256})`,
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
