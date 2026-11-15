// Attaches the ai-backend auth token (see main/backendToken.js and
// packages/ai-backend/backend_auth.py) to every renderer fetch() aimed at
// the backend. Done once here, as a fetch wrapper, rather than at each of
// the ~35 call sites across src/ and the catalase-extras scripts -- a new
// call site can't forget it. Loaded as a classic script ahead of the
// module entry point and the extras so it is installed before any of them
// runs. Requests routed through httpRelay/wsRelay get the token in the
// main process instead and never pass through here.
(function installBackendAuthFetch() {
  if (!window.catalase || !window.catalase.backend || !window.catalase.backend.getToken) return;

  const BACKEND_URL_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost):7432(\/|$)/i;
  const nativeFetch = window.fetch.bind(window);
  let tokenPromise = null;

  function getToken(refresh) {
    if (refresh || !tokenPromise) {
      tokenPromise = window.catalase.backend.getToken().catch(() => null);
    }
    return tokenPromise;
  }

  function requestUrl(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    return input && input.url ? input.url : '';
  }

  async function withToken(input, init, refresh) {
    const token = await getToken(refresh);
    if (!token) return init;
    const headers = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined));
    headers.set('X-Catalase-Token', token);
    return { ...init, headers };
  }

  window.fetch = async function backendAuthFetch(input, init) {
    if (!BACKEND_URL_PATTERN.test(requestUrl(input))) return nativeFetch(input, init);
    // A dev backend restarted by hand (or a respawn that adopted an
    // existing backend) holds a different token than the cached one --
    // refresh once and retry. A body can only be sent once, so the retry
    // needs a second copy: a Request without a body is cloned (cheap, and
    // before the first send), a Request WITH a body is not retried because
    // cloning tees the whole body into memory (nothing in the app builds
    // one), and a stream body in init is not retried either. In those cases
    // the 401 is returned as is.
    const retryInput = input instanceof Request ? (input.body ? null : input.clone()) : input;
    const res = await nativeFetch(input, await withToken(input, init, false));
    if (res.status !== 401) return res;
    if (retryInput === null) return res;
    if (init && typeof ReadableStream !== 'undefined' && init.body instanceof ReadableStream) return res;
    return nativeFetch(retryInput, await withToken(retryInput, init, true));
  };
})();
