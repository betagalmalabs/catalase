// Catalase — version and release-channel rules (see release/VERSIONING.md).
//
// Version = MAJOR.MINOR.PATCH[-CHANNEL.N][+BUILD]   (SemVer 2.0)
//   channel  alpha | beta | rc, with a mandatory counter: 0.0.6-alpha.2
//   stable   no pre-release part: 1.0.0
//   +BUILD   build metadata (date.sha). Shown in the app only; never part of
//            package.json, the installer filename or the update feed.
// A published version string is immutable: any rebuild bumps the counter.
const CHANNELS = ['alpha', 'beta', 'stable'];
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.(0|[1-9]\d*))?$/;

function parseVersion(v) {
  const m = VERSION.exec(String(v || ''));
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], tag: m[4] || null, n: m[5] === undefined ? null : +m[5] };
}

// The feed a build belongs to. rc ships on the beta feed.
function channelOf(v) {
  const p = parseVersion(v);
  if (!p || !p.tag) return 'stable';
  return p.tag === 'alpha' ? 'alpha' : 'beta';
}

// The user's explicit choice wins when valid; otherwise follow the installed build.
function resolveChannel(version, preference) {
  return CHANNELS.includes(preference) ? preference : channelOf(version);
}

module.exports = { CHANNELS, VERSION, parseVersion, channelOf, resolveChannel };
