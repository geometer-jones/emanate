import { finalizeEvent, type EventTemplate, type VerifiedEvent } from "nostr-tools/pure";
import { getPublicKey } from "nostr-tools/pure";
import { parsePrivateKey } from "./settings";

export type SignResult =
	| { ok: true; event: VerifiedEvent }
	| { ok: false; error: string };

export function signWithLocalKey(
	template: EventTemplate,
	privateKey: string
): SignResult {
	const sk = parsePrivateKey(privateKey);
	if (!sk) return { ok: false, error: "Invalid private key" };
	try {
		const event = finalizeEvent(template, sk);
		return { ok: true, event };
	} catch (e) {
		return { ok: false, error: `Signing failed: ${(e as Error).message}` };
	}
}

export async function signEvent(
	template: EventTemplate,
	privateKey?: string
): Promise<SignResult> {
	if (!privateKey) {
		return { ok: false, error: "No private key configured" };
	}
	return signWithLocalKey(template, privateKey);
}

/**
 * Sign an HTTP request for NIP-98 authentication.
 * Creates a kind 27235 event with the URL and method, signs it,
 * and returns the Authorization header value.
 *
 * For Blossom (BUD-06) uploads, pass opts.bodySha256 to include
 * the `x` tag (body hash) and `t` tag (method name) required by
 * the server's verifyAuth.
 */
export function signNip98Request(
	url: string,
	method: string,
	sk: Uint8Array,
	opts?: { bodySha256?: string }
): string {
	const tags: string[][] = [
		["u", url],
		["method", method],
	];

	if (opts?.bodySha256) {
		tags.push(["x", opts.bodySha256]);
		tags.push(["t", method.toLowerCase()]);
	}

	const template: EventTemplate = {
		kind: 27235,
		created_at: Math.floor(Date.now() / 1000),
		tags,
		content: "",
	};

	const event = finalizeEvent(template, sk);
	const encoded = btoa(JSON.stringify(event));
	return `Nostr ${encoded}`;
}
