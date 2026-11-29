// Catalase -- the update URL an OFFICIAL build is allowed to carry (used by electron-builder.config.js).
//
// Official builds fetch updates from the gate (the Cloudflare Worker in the website repo's services/gate), which answers only
// requests that carry the per-install token the user activated. That is the only URL that is intended. This check
// stops a build from shipping an update URL that would serve installers to anyone: a GitHub release, a public
// bucket, a CDN. Nothing here holds a secret; the URL is public by design.
//
// Rules for CATALASE_UPDATE_URL:
//   * https, with no username, password or query string (a local mock on http://localhost is allowed outside CI)
//   * the path is /v1/updates (what the gate serves)
//   * not a host that serves files publicly (GitHub, public object storage, CDNs)
// CATALASE_REQUIRE_GATE=1 (set by the release workflow) also makes a missing URL an error and refuses a local one,
// so an official build can never go out without its gate.

const PUBLIC_FILE_HOSTS = [
  /(^|\.)github\.com$/i, /(^|\.)githubusercontent\.com$/i, /(^|\.)r2\.dev$/i, /(^|\.)r2\.cloudflarestorage\.com$/i,
  /(^|\.)amazonaws\.com$/i, /(^|\.)blob\.core\.windows\.net$/i, /(^|\.)storage\.googleapis\.com$/i,
  /(^|\.)digitaloceanspaces\.com$/i, /(^|\.)backblazeb2\.com$/i, /(^|\.)sourceforge\.net$/i,
];
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/i;

function gatedUpdateUrl(raw, { require = false } = {}) {
  const value = String(raw || '').trim();
  if (!value) {
    if (require) throw new Error('CATALASE_REQUIRE_GATE is set but CATALASE_UPDATE_URL is not. An official build needs the gate\'s update URL (https://<gate>/v1/updates): set the repository variable CATALASE_GATE_URL.');
    return null; // a source build: no update feed at all
  }
  let u;
  try { u = new URL(value); } catch { throw new Error(`CATALASE_UPDATE_URL is not a URL: ${value}`); }
  const local = LOCAL.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error(`CATALASE_UPDATE_URL must be https: ${value}`);
  if (local && require) throw new Error('CATALASE_UPDATE_URL points at a local server, which an official build must not do.');
  if (u.username || u.password || u.search || u.hash) throw new Error('CATALASE_UPDATE_URL must not carry credentials, a query string or a fragment.');
  if (PUBLIC_FILE_HOSTS.some((re) => re.test(u.hostname))) {
    throw new Error(`CATALASE_UPDATE_URL points at ${u.hostname}, which serves files without the gate. Use the gate (https://<gate>/v1/updates).`);
  }
  if (u.pathname.replace(/\/+$/, '') !== '/v1/updates') {
    throw new Error(`CATALASE_UPDATE_URL must end in /v1/updates (the gate's update path), got ${u.pathname}.`);
  }
  return `${u.origin}/v1/updates`;
}

module.exports = { gatedUpdateUrl };
