// The fetch of Node gives only "fetch failed" for all network errors. The
// cause (refused, DNS, TLS, timeout) and the address are in err.cause. When
// fetch tried more than one address (IPv6 and IPv4), they are in
// err.cause.errors. This file makes a clear message from them:
// "<what>: could not reach <host> (ECONNREFUSED ::1:8080)".
async function fetchOrExplain(fetchImpl, url, opts, what) {
  try {
    return await fetchImpl(url, opts);
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    const cause = (err && err.cause) || {};
    const parts = (Array.isArray(cause.errors) && cause.errors.length ? cause.errors : [cause])
      .map((e) => [e.code, e.address ? `${e.address}${e.port ? `:${e.port}` : ''}` : ''].filter(Boolean).join(' '))
      .filter(Boolean);
    const detail = parts.length ? parts.join(', ') : cause.message || (err && err.message) || 'network error';
    let host = url;
    try { host = new URL(url).host; } catch (_) { /* keep the raw url */ }
    const e = new Error(`${what}: could not reach ${host} (${detail})`);
    e.cause = err;
    e.network = true;
    throw e;
  }
}

module.exports = { fetchOrExplain };
