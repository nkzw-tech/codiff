// @ts-check

/* eslint-disable @typescript-eslint/no-require-imports */
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { copyFile, mkdir } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { productName } = require('./package.json').build;

const electronCachePath = process.env.ELECTRON_CACHE || join(__dirname, '.cache/electron');
const entitlementsPath = join(__dirname, 'electron/entitlements.plist');
const iconPath = existsSync(join(__dirname, 'electron/icons/icon.icns'))
  ? './electron/icons/icon'
  : undefined;
const macIconAssetName = 'Icon';
const macAssetCatalogPath = existsSync(join(__dirname, 'electron/icons/Assets.car'))
  ? './electron/icons/Assets.car'
  : undefined;
const linuxPackageOptions = {
  bin: 'resources/app/bin/codiff',
  desktopTemplate: join(__dirname, 'electron/linux/codiff.desktop'),
  genericName: productName,
  icon: './electron/icons/icon.png',
  mimeType: ['x-scheme-handler/codiff'],
  productName,
};
const windowsIconPath = './electron/icons/icon.ico';
const skipSquirrel = process.env.CODIFF_SKIP_SQUIRREL === '1';
const osxNotarize =
  process.env.APPLE_ID && process.env.APPLE_PASSWORD && process.env.APPLE_TEAM_ID
    ? {
        appleId: process.env.APPLE_ID,
        appleIdPassword: process.env.APPLE_PASSWORD,
        teamId: process.env.APPLE_TEAM_ID,
        tool: 'notarytool',
      }
    : undefined;

/**
 * @typedef {import('@electron-forge/shared-types').ForgeArch} ForgeArch
 * @typedef {import('@electron-forge/shared-types').ForgeConfig} ForgeConfig
 * @typedef {import('@electron-forge/shared-types').ForgePlatform} ForgePlatform
 * @typedef {Omit<import('@electron-forge/shared-types').ForgePackagerOptions, 'osxNotarize' | 'osxSign'> & {
 *   osxNotarize?: Record<string, unknown>;
 *   osxSign?: Record<string, unknown>;
 * }} CodiffPackagerConfig
 * @typedef {{
 *   arch?: Array<ForgeArch>;
 *   config?: Record<string, unknown>;
 *   enabled?: boolean;
 *   name: string;
 *   platforms?: Array<ForgePlatform> | null;
 * }} CodiffMakerConfig
 * @typedef {Omit<ForgeConfig, 'makers' | 'packagerConfig'> & {
 *   makers: Array<CodiffMakerConfig>;
 *   packagerConfig: CodiffPackagerConfig;
 * }} CodiffForgeConfig
 */

/** @type {CodiffForgeConfig} */
module.exports = {
  hooks: {
    packageAfterCopy: async (_forgeConfig, buildPath, _electronVersion, platform, arch) => {
      if (
        (platform === 'darwin' || platform === 'linux' || platform === 'win32') &&
        (arch === 'arm64' || arch === 'x64')
      ) {
        const cpu = arch === 'arm64' ? 'aarch64' : 'x86_64';
        const target =
          cpu +
          { darwin: '-apple-darwin', linux: '-unknown-linux-gnu', win32: '-pc-windows-msvc' }[
            platform
          ];
        const executable = platform === 'win32' ? 'codiff.exe' : 'codiff';
        const targetDir = join(__dirname, 'target');
        await promisify(execFile)(
          'cargo',
          [
            'build',
            '--locked',
            '--release',
            '-p',
            'codiff',
            '--target',
            target,
            '--target-dir',
            targetDir,
          ],
          { cwd: __dirname },
        );
        await copyFile(
          join(targetDir, target, 'release', executable),
          join(buildPath, 'bin', executable),
        );
      }

      for (const path of [
        'core/lib/narrative-walkthrough-diff.js',
        'core/lib/generated-paths.json',
        'core/walkthrough/narrative-walkthrough.schema.json',
      ]) {
        const destination = join(buildPath, path);
        await mkdir(dirname(destination), { recursive: true });
        await copyFile(join(__dirname, path), destination);
      }
    },
    prePackage: async (forgeConfig, platform) => {
      if (platform !== 'darwin') {
        return;
      }

      // Electron Packager uses the executable name for CFBundleDisplayName.
      forgeConfig.packagerConfig.executableName = productName;
      if (!macAssetCatalogPath) {
        return;
      }

      forgeConfig.packagerConfig.extendInfo = {
        ...(typeof forgeConfig.packagerConfig.extendInfo === 'object'
          ? forgeConfig.packagerConfig.extendInfo
          : {}),
        CFBundleIconName: macIconAssetName,
      };
      const extraResource = forgeConfig.packagerConfig.extraResource;
      forgeConfig.packagerConfig.extraResource = [
        ...(Array.isArray(extraResource) ? extraResource : extraResource ? [extraResource] : []),
        macAssetCatalogPath,
      ];
    },
  },
  makers: [
    {
      config: {
        setupIcon: windowsIconPath,
      },
      enabled: !skipSquirrel,
      name: '@electron-forge/maker-squirrel',
    },
    {
      arch: ['arm64'],
      name: '@electron-forge/maker-zip',
      platforms: ['darwin'],
    },
    {
      name: '@electron-forge/maker-zip',
      platforms: ['win32'],
    },
    {
      config: { options: linuxPackageOptions },
      name: '@electron-forge/maker-deb',
    },
    {
      config: { options: linuxPackageOptions },
      name: '@electron-forge/maker-rpm',
    },
  ],
  packagerConfig: {
    appBundleId: 'dev.nkzw-tech.codiff',
    appCopyright: 'Copyright (c) 2026-current Nakazawa Tech',
    asar: false,
    download: {
      cacheRoot: electronCachePath,
    },
    executableName: 'codiff',
    ...(iconPath ? { icon: iconPath } : {}),
    ignore: [
      /^\/\.DS_Store$/,
      /^\/\.cache(?:$|\/)/,
      /^\/\.enum_manifest\.json$/,
      /\/\.(?:env|dev\.vars)(?:$|[.])/,
      // These workspaces contain local Worker state, test fixtures and agent runs.
      /^\/(?:web|service|test|evals)(?:$|\/)/,
      /^\/electron\/(?:__tests__|benchmarks)(?:$|\/)/,
      /^\/\.git(?:$|\/)/,
      /^\/\.gitignore$/,
      /^\/\.github(?:$|\/)/,
      /^\/\.vite-hooks(?:$|\/)/,
      /^\/\.vscode(?:$|\/)/,
      /^\/\.rustfmt\.toml$/,
      /^\/Cargo\.(?:toml|lock)$/,
      /^\/README\.md$/,
      /^\/bin\/codiff\.cmd$/,
      /^\/coverage(?:$|\/)/,
      /^\/docs(?:$|\/)/,
      /^\/examples(?:$|\/)/,
      /^\/forge\.config\.cjs$/,
      /^\/index\.html$/,
      /^\/out(?:$|\/)/,
      /^\/pnpm-workspace\.yaml$/,
      /^\/public(?:$|\/)/,
      /^\/core(?:$|\/)/,
      /^\/crates(?:$|\/)/,
      /^\/rust-toolchain\.toml$/,
      /^\/target(?:$|\/)/,
      /^\/tsconfig/,
      /^\/vite\.config\./,
    ],
    name: productName,
    ...(osxNotarize ? { osxNotarize } : {}),
    osxSign: {
      continueOnError: false,
      hardenedRuntime: true,
      identity: process.env.APPLE_SIGNING_IDENTITY,
      optionsForFile: () => ({
        entitlements: entitlementsPath,
      }),
    },
    protocols: [
      {
        name: 'Codiff',
        schemes: ['codiff'],
      },
    ],
  },
  rebuildConfig: {},
};
