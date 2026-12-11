/**
 * Cloudflare Web Analytics beacon, injected into index.html at build time only
 * when CF_BEACON_TOKEN is set. Only the GitHub Pages deploy workflow sets it
 * (from the repository variable of the same name), so `bun run dev`, local
 * builds, CI test builds and forks ship no analytics.
 *
 * The beacon lives in index.html, outside src/, so it never touches MIB
 * loading and the "no MIB data leaves the browser" invariant still holds.
 */

export const BEACON_SRC = 'https://static.cloudflareinsights.com/beacon.min.js';

// Site tokens are opaque strings from the Cloudflare dashboard. Accept only a
// conservative character set so a mistyped variable cannot inject HTML.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * @param {string | undefined} raw
 * @returns {string | undefined} the trimmed token, or undefined when unset/blank
 */
export function readBeaconToken(raw) {
  const token = (raw ?? '').trim();
  if (!token) return undefined;
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error('CF_BEACON_TOKEN has unexpected characters; paste only the token from the Cloudflare snippet.');
  }
  return token;
}

/**
 * The tag the Cloudflare dashboard's "Manage site" snippet gives (a module
 * script, so it is deferred), placed before </body>.
 *
 * @param {string} token
 * @returns {import('vite').HtmlTagDescriptor}
 */
export function beaconTag(token) {
  return {
    tag: 'script',
    attrs: {
      type: 'module',
      src: BEACON_SRC,
      'data-cf-beacon': JSON.stringify({ token }),
    },
    injectTo: 'body',
  };
}

/**
 * @param {{ token?: string }} [options] defaults to process.env.CF_BEACON_TOKEN
 * @returns {import('vite').Plugin}
 */
export function cloudflareBeaconPlugin(options = {}) {
  const token = readBeaconToken('token' in options ? options.token : process.env.CF_BEACON_TOKEN);
  return {
    name: 'cloudflare-beacon',
    apply: 'build',
    transformIndexHtml() {
      return token ? [beaconTag(token)] : [];
    },
  };
}
