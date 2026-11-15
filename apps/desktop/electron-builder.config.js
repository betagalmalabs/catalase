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

// Same source of truth as main/updater.js, so the feed written at build time
// and the feed requested at run time can never disagree.
const { channelOf } = require('./main/releaseChannel.js');
const buildChannel = channelOf(require('./package.json').version);
const updateChannel = buildChannel === 'stable' ? 'latest' : buildChannel;

module.exports = {
  appId: 'dev.catalase.desktop',
  productName: 'Catalase',
  copyright: 'Copyright © Catalase contributors',
  // Explicit and space-free. The default name contains a space, which
  // GitHub rewrites to a dot on upload, so latest.yml would point at a file
  // that does not exist and every update check would 404.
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

  // Where installed copies look for updates. Release builds use GitHub. For a
  // local end-to-end test, set CATALASE_UPDATE_URL (for example
  // http://localhost:8099) and the built app will read its feed from there
  // instead. NEVER set it for a build you hand to other people: the URL is
  // baked into the installed app.
  // The feed file must be named for the channel the updater asks for.
  // main/updater.js sets u.channel from the build's own version, so an
  // -alpha.N build requests alpha.yml; without this the build emits
  // latest.yml and every alpha update check 404s.
  publish: process.env.CATALASE_UPDATE_URL
    ? [{ provider: 'generic', url: process.env.CATALASE_UPDATE_URL, channel: updateChannel }]
    : [{ provider: 'github', owner: 'betagalmalabs-cyber', repo: 'Catalase-Build', channel: updateChannel }],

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
    artifactName: 'Catalase-Setup-${version}.${ext}',
  },
  // Single-file portable exe (release/desktop-portable.ps1 selects it with
  // `--win portable`; the default Windows target stays the NSIS installer).
  portable: {
    artifactName: 'Catalase-Portable-${version}.${ext}',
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
    identity: null,
    extraResources: [{ from: '../../packages/ai-backend/dist-mac', to: 'ai-backend', filter: ['ai-backend'] }],
  },
  linux: {
    target: ['AppImage', 'deb'],
    category: 'Development',
    icon: 'build/icon.png', // same mark as Windows -- Linux takes a single >=512px PNG, no .ico/.icns needed
    extraResources: [{ from: '../../packages/ai-backend/dist-linux', to: 'ai-backend', filter: ['ai-backend'] }],
  },
};
