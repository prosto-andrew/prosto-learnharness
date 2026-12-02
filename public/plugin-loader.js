// Deliberately served as a native browser module, outside the Next bundle.
// Plugins are trusted local code, validated against same-origin /api/plugins/.
window.__lhImportPlugin = (url) => {
	if (typeof url !== "string" || !url.trim()) {
		return Promise.reject(new Error("Invalid plugin module URL"));
	}
	const parsed = new URL(url, window.location.origin);
	// Second layer; the server's segment check and file map are the authority.
	// URL parsing resolves literal ".." segments but keeps encoded ones such as
	// "..%2f" or "%2e%2e%2f", so check the decoded path and refuse bad encoding.
	let decoded = null;
	try {
		decoded = decodeURIComponent(parsed.pathname);
	} catch {
		decoded = null;
	}
	if (
		parsed.origin !== window.location.origin ||
		!parsed.pathname.startsWith("/api/plugins/") ||
		decoded === null ||
		decoded.includes("..")
	) {
		return Promise.reject(new Error(`Refused untrusted plugin module URL: ${url}`));
	}
	return import(parsed.href);
};
