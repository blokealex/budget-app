// Request checks that stop other websites from reaching the app.
//
// The app only listens on this computer (127.0.0.1), but a web page open in
// your browser could still try to send it requests:
// - DNS rebinding: a malicious site points its own name at 127.0.0.1 and then
//   reads the app's data. Blocked by only accepting requests addressed to
//   localhost (or your private Tailscale address).
// - Cross-site requests: a page silently POSTs to localhost:3000 to change or
//   delete things. Blocked by requiring a custom header that browsers only let
//   the app's own pages send, and by checking the Origin.

const EXTRA_HOSTS = (process.env.BUDGET_ALLOWED_HOSTS ?? '')
  .split(',').map(h => h.trim().toLowerCase()).filter(Boolean);

export function hostAllowed(hostHeader = '') {
  const host = hostHeader.toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1'
    || host.endsWith('.ts.net')          // tailscale serve (private, HTTPS)
    || EXTRA_HOSTS.includes(host);
}

export function checkRequest(req) {
  if (!hostAllowed(req.headers.host)) return 'Unknown host';
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // Browsers won't send a custom header cross-site without permission
    // (a CORS preflight), and the app never grants it.
    if (req.headers['x-budget-app'] !== '1') return 'Missing app header';
    const origin = req.headers.origin;
    if (origin) {
      let o;
      try { o = new URL(origin); } catch { return 'Bad origin'; }
      if (o.host.toLowerCase() !== String(req.headers.host).toLowerCase()) return 'Cross-site request';
    }
  }
  return null;
}

// Sent with every response.
export const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
