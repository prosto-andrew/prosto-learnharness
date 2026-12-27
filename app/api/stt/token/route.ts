/**
 * BYOK mint, POST only: the renderer never holds the real Deepgram key.
 *
 * The key lives server-side only (auth.json → process.env in the desktop
 * app; .env.local in dev — same seam as OPENROUTER_API_KEY). A dictation
 * run starts here: mint a short-lived access token (TTL 300s — a run can
 * outlast the 30s default), the renderer opens its WebSocket to Deepgram
 * with it, and audio flows renderer → Deepgram directly, never through
 * this server. The token is only checked at the WebSocket handshake, so
 * long dictation sessions survive the TTL fine (Deepgram docs).
 *
 * NOTE: the key needs ≥ Member permission in the Deepgram console to call
 * /auth/grant (their docs, token-based auth FAQ) — plain read/transcribe
 * keys return FORBIDDEN here.
 */
import { isIP } from "node:net";
import { keyValue } from "@/src/server";

const NO_STORE = { "Cache-Control": "no-store" } as const;

/** Map a Deepgram /auth/grant failure to an actionable client message. The
 * upstream response body is never read or relayed: only its status is used. */
function formatTokenGrantError(status: number): string {
	if (status === 403) {
		return "Deepgram rejected token minting (403 Forbidden): check that your API key has the Member role (or higher) in the Deepgram console, as required to mint temporary dictation tokens.";
	}
	if (status === 401) {
		return "Deepgram rejected authentication (401): check your Deepgram API key in Settings → Providers → Dictation and replace it if invalid or revoked.";
	}
	return `Deepgram token grant failed (${status})`;
}

const NETWORK_CODES = new Set([
	"ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED", "ECONNRESET",
	"ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT",
]);

/** Error messages and arbitrary cause fields can contain private data. Only
 * describe recognized network failures, with bounded numeric endpoints. */
function formatConnectFailures(cause: unknown): string[] {
	const attempts: unknown[] = cause instanceof AggregateError ? cause.errors : [cause];
	return attempts.slice(0, 8).flatMap((attempt) => {
		if (typeof attempt !== "object" || attempt === null) return [];
		const { code, address, port, hostname } = attempt as Record<string, unknown>;
		if (typeof code !== "string" || !NETWORK_CODES.has(code)) return [];
		if (typeof address === "string" && address.length <= 45 && !address.includes("%") &&
			typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535) {
			const family = isIP(address);
			if (family === 4) return [`${code} ${address}:${port}`];
			if (family === 6) return [`${code} [${address}]:${port}`];
		}
		if (hostname === "api.deepgram.com") return [`${code} api.deepgram.com`];
		return [code];
	});
}

export async function POST() {
	const key = keyValue("DEEPGRAM_API_KEY");
	if (!key) {
		return Response.json(
			{ message: "No DEEPGRAM_API_KEY — add it to auth.json (desktop) or .env.local (dev)." },
			{ status: 503, headers: NO_STORE },
		);
	}

	try {
		const res = await fetch("https://api.deepgram.com/v1/auth/grant", {
			method: "POST",
			headers: { Authorization: `Token ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify({ ttl_seconds: 300 }),
		});
		if (!res.ok) {
			return Response.json(
				{ message: formatTokenGrantError(res.status) },
				{ status: 502, headers: NO_STORE },
			);
		}
		const data = (await res.json()) as { access_token?: string };
		if (!data.access_token) {
			return Response.json({ message: "Deepgram grant returned no token" }, { status: 502, headers: NO_STORE });
		}
		return Response.json({ token: data.access_token }, { headers: NO_STORE });
	} catch (error) {
		const detail = error instanceof Error ? formatConnectFailures(error.cause).join(", ") : "";
		const message = detail ? `Deepgram unreachable (${detail})` : "Deepgram unreachable";
		console.error(`[stt] ${message}`);
		return Response.json({ message }, { status: 502, headers: NO_STORE });
	}
}
