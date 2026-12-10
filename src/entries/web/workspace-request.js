// zrok's public frontend uses this option for programmatic requests.
export const zrokInterstitialHeader = "skip_zrok_interstitial";

export function workspaceFetch(url, options = {}) {
  const headers = new Headers(options.headers);
  headers.set(zrokInterstitialHeader, "1");
  return fetch(url, { ...options, headers, mode: "same-origin" });
}
