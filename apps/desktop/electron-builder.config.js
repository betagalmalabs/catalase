// Catalase — electron-builder configuration.
//
// Lives in a .js file (not package.json) so signing can be switched on by
// environment variables alone: the same config builds an unsigned local
// installer, or a signed CI release, with no edit.
//
//   CATALASE_SIGNING=azure   Azure Artifact Signing (needs the AZURE_* env
//                            vars the signing action sets, plus the
//                            CATALASE_AZURE_* values below).
//   CATALASE_SIGNING=cert    A certificate electron-builder can reach:
//                            WIN_CSC_LINK / WIN_CSC_KEY_PASSWORD, and
//                            CATALASE_PUBLISHER_NAME = the certificate's
//                            subject CN (used for update verification).
//   (unset)                  Unsigned. SmartScreen shows "unknown publisher".
//
// publisherName matters beyond looks: once an installed build carries it,
// electron-updater refuses any update whose signature does not match it.
// Do not enable signing for one release and drop it for the next.

const signing = process.env.CATALASE_SIGNING || '';

function windowsSigning() {
  if (signing === 'azure') {
    const need = ['CATALASE_AZURE_ENDPOINT', 'CATALASE_AZURE_ACCOUNT', 'CATALASE_AZURE_PROFILE', 'CATALASE_PUBLISHER_NAME'];
    const missing = need.filter((k) => !process.env[k]);
    if (missing.length) throw new Error(`CATALASE_SIGNING=azure but ${missing.join(', ')} is not set.`);
    return {
      azureSignOptions: {
        publisherName: process.env.CATALASE_PUBLISHER_NAME,
        endpoint: process.env.CATALASE_AZURE_ENDPOINT,
        codeSigningAccountName: process.env.CATALASE_AZURE_ACCOUNT,
        certificateProfileName: process.env.CATALASE_AZURE_PROFILE,
      },
    };
  }
  if (signing === 'cert') {
    if (!process.env.CATALASE_PUBLISHER_NAME) throw new Error('CATALASE_SIGNING=cert but CATALASE_PUBLISHER_NAME is not set.');
    return { signtoolOptions: { publisherName: [process.env.CATALASE_PUBLISHER_NAME] } };
  }
  if (signing) throw new Error(`Unknown CATALASE_SIGNING value "${signing}" (use azure, cert, or leave it unset).`);
  return {};
}

// macOS signing, opt in with CATALASE_MAC_SIGNING=1. Needs a "Developer ID Application"
// certificate in the login keychain (or CSC_LINK / CSC_KEY_PASSWORD) and, for
// notarization, APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD and APPLE_TEAM_ID.
// Unset: unsigned, Gatekeeper blocks the first launch (right-click > Open).
function macSigning() {
  if (!process.env.CATALASE_MAC_SIGNING) return { identity: null };
  const need = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'];
  const missing = need.filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`CATALASE_MAC_SIGNING is set but ${missing.join(', ')} is not.`);
  return {
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.plist',
    notarize: true,
  };
}

// Same source of truth as main/updater.js, so the feed written at build time
// and the feed requested at run time can never disagree.
const { channelOf } = require('./main/releaseChannel.js');
const buildChannel = channelOf(require('./package.json').version);
const updateChannel = buildChannel === 'stable' ? 'latest' : buildChannel;

// The gate's update URL, validated (null for a source build). Throws on a URL that is not the gate.
const { gatedUpdateUrl } = require('./scripts/gatedUpdateUrl.js');
const gatedUrl = gatedUpdateUrl(process.env.CATALASE_UPDATE_URL, { require: process.env.CATALASE_REQUIRE_GATE === '1' });

// Electron version the Linux installers are built with. The Windows build
// keeps using whatever package.json / package-lock.json resolve (45.0.0),
// because one lockfile can hold only one version of `electron`.
//
// 45.0.0 -> 45.5.0 picks up the Linux and Wayland fixes from the 45.x patch
// releases (for example the window-creation crash on Wayland when GTK cannot
// initialise). electron-builder downloads this exact Electron for the package
// regardless of what is in node_modules. Change it here, or override it for one
// build with CATALASE_ELECTRON_VERSION. Linux only: `npm run dev`, the smoke
// test and the unit tests still run on the lockfile's version.
const LINUX_ELECTRON_VERSION = '45.5.0';
const buildingLinux = process.argv.includes('--linux') || process.argv.includes('-l');
const electronVersion = process.env.CATALASE_ELECTRON_VERSION || (buildingLinux ? LINUX_ELECTRON_VERSION : undefined);

// Opt-in: build the AppImage with electron-builder's newer static runtime
// (zstd-compressed, libfuse3) instead of the default fuse2-style one, which
// compresses with xz. On Fedora 45 / COSMIC the default AppImage took ~50 s to
// reach app-ready and ~35 s more to open its window, because Electron's own
// files are read through the FUSE mount; the same app run from an extracted
// copy on disk was fine. Both toolsets are beta-or-legacy in electron-builder,
// so this stays off unless asked for: CATALASE_APPIMAGE_TOOLSET=1.0.3
const appimageToolset = process.env.CATALASE_APPIMAGE_TOOLSET || '';
if (appimageToolset && !['0.0.0', '1.0.2', '1.0.3'].includes(appimageToolset)) {
  throw new Error(`Unknown CATALASE_APPIMAGE_TOOLSET "${appimageToolset}" (use 0.0.0, 1.0.2 or 1.0.3, or leave it unset).`);
}

module.exports = {
  appId: 'dev.catalase.desktop',
  // undefined = electron-builder reads the version from node_modules/electron.
  ...(electronVersion ? { electronVersion } : {}),
  ...(appimageToolset ? { toolsets: { appimage: appimageToolset } } : {}),
  productName: 'Catalase',
  copyright: 'Copyright © Catalase contributors',
  // Explicit and space-free. The default name contains a space, which
  // GitHub rewrites to a dot on upload, so latest.yml would point at a file
  // that does not exist and every update check would 404.
  // One rule for every OS: Catalase-<version>-<os>-<arch>[-setup|-portable].<ext>
  // (os win|mac|linux, arch x64|arm64). scripts/artifact-names.js is the rule's single
  // definition and `npm run check:names` fails if a template here drifts from it.
  artifactName: 'Catalase-${version}-${os}-${arch}.${ext}',

  // ---- size ----
  compression: 'maximum',
  electronLanguages: ['en-US'], // drops ~50 Chromium locale packs
  files: [
    'main/**/*',
    'renderer/dist/**/*',
    'node_modules/**/*',
    // The renderer is bundled by Vite, so its libraries live in
    // devDependencies and never ship twice. What follows trims what the
    // runtime dependencies carry.
    '!node_modules/electron-builder/**/*',
    '!**/node_modules/*/{CHANGELOG,HISTORY,README,readme,CONTRIBUTING}.md',
    '!**/node_modules/*/{test,tests,__tests__,docs,example,examples}/**',
    '!**/*.{map,d.ts,pdb,markdown}',
    '!**/node_modules/.bin',
  ],
  // node-pty's helper programs (winpty-agent.exe, conpty DLLs) are spawned as
  // real files, so they cannot live inside app.asar.
  asarUnpack: ['node_modules/pyright/**/*', 'node_modules/node-pty/**/*'],

  // Do NOT recompile native modules during packaging. node-pty 1.1.0 ships
  // prebuilt binaries (prebuilds/<platform>-<arch>) built on N-API, which is
  // stable across Electron versions, and its loader falls back to them when
  // there is no build/Release. Recompiling needs Visual Studio with
  // Spectre-mitigated libraries (error MSB8040 without them) for no benefit.
  // Set CATALASE_REBUILD_NATIVE=1 to force a from-source rebuild.
  npmRebuild: process.env.CATALASE_REBUILD_NATIVE === '1',

  // Fails the build if the AI backend was not copied in (see the script).
  afterPack: './scripts/verify-backend-bundled.js',

  // Where installed copies look for updates: the gate, and only the gate. Releases are gated, so the update URL
  // is the gate's (https://<gate>/v1/updates, the Cloudflare Worker in the website repo's services/gate; see
  // release/GATED-DISTRIBUTION.md). It answers only requests that carry the per-install token the user
  // activated, so the URL is safe to bake in and no secret goes into the app.
  //   * CATALASE_UPDATE_URL is checked by scripts/gatedUpdateUrl.js: https, path /v1/updates, and never a host
  //     that serves files without the gate (GitHub, public buckets, CDNs).
  //   * CATALASE_REQUIRE_GATE=1 (the release workflow sets it) makes a missing URL a build error, so an official
  //     build cannot go out without its gate.
  //   * A build with neither (building from source) has no update feed at all and never contacts a server.
  //   * For a local end-to-end test, point CATALASE_UPDATE_URL at http://localhost:<port>/v1/updates (a staging
  //     gate or a mock); the check allows that outside CI.
  // The feed file must be named for the channel the updater asks for.
  // main/updater.js sets u.channel from the build's own version, so an
  // -alpha.N build requests alpha.yml; without this the build emits
  // latest.yml and every alpha update check 404s.
  publish: gatedUrl ? [{ provider: 'generic', url: gatedUrl, channel: updateChannel }] : null,

  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    icon: 'build/icon.ico', // the active-site mark (docs/STYLE_GUIDE.md) -- same convention electron-builder already defaults to, named explicitly
    extraResources: [{ from: '../../packages/ai-backend/dist', to: 'ai-backend', filter: ['ai-backend.exe'] }],
    ...windowsSigning(),
  },
  nsis: {
    oneClick: false,
    perMachine: false, // per-user install: updates never raise a UAC prompt
    allowToChangeInstallationDirectory: true,
    differentialPackage: true, // .blockmap-based small updates
    include: 'installer/installer.nsh', // fills in the Uninstall entry's InstallLocation
    artifactName: 'Catalase-${version}-${os}-${arch}-setup.${ext}',
  },
  // Single-file portable exe (release/desktop-portable.ps1 selects it with
  // `--win portable`; the default Windows target stays the NSIS installer).
  portable: {
    artifactName: 'Catalase-${version}-${os}-${arch}-portable.${ext}',
  },
  // macOS: built on a Mac by release/desktop-mac.sh, one CPU type at a time
  // (the frozen backend only runs on the CPU it was built on). Unsigned and
  // not notarized: identity null stops electron-builder hunting for a
  // certificate. Set up an Apple Developer ID and notarization before
  // distributing publicly.
  //
  // No icon.icns yet: generating one needs iconutil/Mac tooling this repo's
  // Windows dev environment doesn't have. build/icon.png (1024x1024, the
  // same active-site mark as Windows/Linux) exists and can be converted on
  // a Mac with `mkdir icon.iconset && sips ... && iconutil -c icns` --
  // without it, electron-builder falls back to its own default icon here.
  mac: {
    category: 'public.app-category.developer-tools',
    target: ['dmg', 'zip'],
    // The frozen backend only runs on the CPU it was built on, so each arch has
    // its own folder (release/build-release-mac.sh builds both). ${arch} is
    // expanded per arch by electron-builder.
    extraResources: [{ from: '../../packages/ai-backend/dist-mac-${arch}', to: 'ai-backend', filter: ['ai-backend'] }],
    // The script makes build/icon.icns (sips + iconutil) on the Mac.
    ...(require('node:fs').existsSync(require('node:path').join(__dirname, 'build', 'icon.icns')) ? { icon: 'build/icon.icns' } : {}),
    ...macSigning(),
  },
  // The AppImage, .deb and .rpm names are literal: electron-builder expands ${arch} to x86_64 (AppImage, rpm) and
  // amd64 (deb), and the convention says x64. Linux builds are x64 only today.
  appImage: { artifactName: 'Catalase-${version}-linux-x64.${ext}' },
  deb: { artifactName: 'Catalase-${version}-linux-x64.${ext}' },
  rpm: { artifactName: 'Catalase-${version}-linux-x64.${ext}' },
  linux: {
    // The AppImage updates itself and runs on any distro. The .deb and .rpm install
    // unpacked on disk: on Fedora 45 / COSMIC the AppImage took ~85 s to open a window
    // because Electron's files are read through its compressed FUSE mount, while an
    // extracted copy was fine. Debian- and Fedora-family distros get a native package.
    target: ['AppImage', 'deb', 'rpm'],
    category: 'Development',
    // ${arch} is amd64 in a .deb and x86_64 in an .rpm (their own conventions); the name uses x64 everywhere.
    // Linux builds are x64 only today; add an arm64 entry here when that changes.
    // A directory of NxN.png files (build/icons, generated from build/icon.png).
    // A single 1024px PNG installs only to hicolor/1024x1024, a size icon
    // themes do not search, so the menu and launcher showed no icon.
    icon: 'build/icons',
    // Wayland/WSLg groups a window under its desktop entry by app_id, which Electron
    // takes from desktopName in package.json. syncDesktopName keeps the installed
    // .desktop file name and StartupWMClass in step with it; without that the
    // taskbar shows a generic icon.
    syncDesktopName: true,
    // Window icon at runtime (BrowserWindow.icon): build/ is not inside app.asar.
    // The tuple form below is merged with the backend entry.
    extraResources: [
      { from: '../../packages/ai-backend/dist-linux', to: 'ai-backend', filter: ['ai-backend'] },
      { from: 'build/icon.png', to: 'icon.png' },
    ],
  },
};
