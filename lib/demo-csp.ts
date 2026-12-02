/**
 * The one strict offline CSP for untrusted demo HTML, shared by the chat card
 * (iframe srcdoc) and the headless test runner (setContent).
 */
export const DEMO_CSP_META = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; connect-src \'none\'; frame-src \'none\'; form-action \'none\'; base-uri \'none\';">';

/** A doctype at the very start; JS `\s` also matches a leading BOM (U+FEFF). */
const LEADING_DOCTYPE = /^\s*<!doctype[^>]*>/i;

/** Put the CSP before any document content: right after a leading doctype,
 *  otherwise at position 0 behind an added `<!doctype html>`. The added
 *  doctype keeps the headless check (setContent) out of quirks mode when a
 *  comment or `<?xml?>` precedes the demo's own doctype, matching the chat
 *  card: an iframe srcdoc document is never in quirks mode. No comment,
 *  <head> or <html> parsing, so markup inside comments or scripts cannot move
 *  the CSP later. */
export function injectDemoCsp(html: string): string {
	const doctype = LEADING_DOCTYPE.exec(html);
	if (doctype) return `${doctype[0]}${DEMO_CSP_META}${html.slice(doctype[0].length)}`;
	return `<!doctype html>${DEMO_CSP_META}${html}`;
}
