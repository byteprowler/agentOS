import { env } from "cloudflare:test";

import {
	describe,
	it,
	expect,
	beforeAll,
	afterAll,
} from "vitest";

import {
	generateKeyPair,
	exportJWK,
	SignJWT,
} from "jose";

import worker from "../src/index";

// ==========================================
// SYNTHETIC AUTHENTICATION CONFIGURATION
// ==========================================

const ORIGIN = "https://agentos.test";
const TEAM = "agentos-integration-test";
const ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const AUDIENCE = "agentos-integration-audience";
const EMAIL = "owner@example.test";
const KEY_ID = "integration-test-key";

const testEnv = {
	CONVERSATION_REGISTRY: env.CONVERSATION_REGISTRY,
	ACCESS_TEAM_DOMAIN: TEAM,
	ACCESS_AUD: AUDIENCE,
	ALLOWED_EMAIL: EMAIL,
} as unknown as Env;

type TokenOptions = {
	issuer?: string;
	audience?: string;
	email?: string;
	subject?: string;
	expired?: boolean;
	omitExpiration?: boolean;
	omitIssuedAt?: boolean;
	omitSubject?: boolean;
	wrongKey?: boolean;
};

// ==========================================
// TEST SUITE
// ==========================================

describe("AgentOS authenticated Worker security", () => {
	let signingKey:
		Awaited<ReturnType<typeof generateKeyPair>>;

	let unrelatedKey:
		Awaited<ReturnType<typeof generateKeyPair>>;

	let originalFetch: typeof globalThis.fetch;

	let conversationId: string;

	const subjectA = `owner-a-${crypto.randomUUID()}`;
	const subjectB = `owner-b-${crypto.randomUUID()}`;

	beforeAll(async () => {
		signingKey = await generateKeyPair("RS256");
		unrelatedKey = await generateKeyPair("RS256");

		const publicJwk = await exportJWK(
			signingKey.publicKey
		);

		originalFetch = globalThis.fetch;

		// Only permit the synthetic JWKS endpoint.
		// All other outbound requests are blocked.

		globalThis.fetch = async (input) => {
			const url =
				input instanceof Request
					? input.url
					: String(input);

			if (
				url === `${ISSUER}/cdn-cgi/access/certs`
			) {
				return Response.json({
					keys: [
						{
							...publicJwk,
							kid: KEY_ID,
							alg: "RS256",
							use: "sig",
						},
					],
				});
			}

			throw new Error(
				"Unexpected outbound request blocked by test"
			);
		};
	});

	afterAll(() => {
		if (originalFetch) {
			globalThis.fetch = originalFetch;
		}
	});

	// ========================================
	// TOKEN GENERATOR
	// ========================================

	async function token(
		options: TokenOptions = {}
	): Promise<string> {
		const now = Math.floor(Date.now() / 1000);

		const jwt = new SignJWT({
			email: options.email ?? EMAIL,
		})
			.setProtectedHeader({
				alg: "RS256",
				kid: KEY_ID,
			})
			.setIssuer(options.issuer ?? ISSUER)
			.setAudience(options.audience ?? AUDIENCE);

		if (!options.omitSubject) {
			jwt.setSubject(
				options.subject ?? subjectA
			);
		}

		if (!options.omitIssuedAt) {
			jwt.setIssuedAt(now);
		}

		if (!options.omitExpiration) {
			jwt.setExpirationTime(
				options.expired
					? now - 60
					: now + 300
			);
		}

		return jwt.sign(
			options.wrongKey
				? unrelatedKey.privateKey
				: signingKey.privateKey
		);
	}

	// ========================================
	// AUTHENTICATED REQUEST HELPER
	// ========================================

	async function call(
		pathname: string,
		options: RequestInit = {},
		jwtOptions: TokenOptions = {}
	): Promise<Response> {
		const headers = new Headers(options.headers);

		headers.set(
			"Cf-Access-Jwt-Assertion",
			await token(jwtOptions)
		);

		const request = new Request(
			`${ORIGIN}${pathname}`,
			{
				...options,
				headers,
			}
		);

		return worker.fetch(request, testEnv);
	}

	function jsonHeaders(
		origin?: string
	): Headers {
		const headers = new Headers({
			"Content-Type": "application/json",
		});

		if (origin !== undefined) {
			headers.set("Origin", origin);
		}

		return headers;
	}

	// ========================================
	// JWT AUTHENTICATION TESTS
	// ========================================

	it("accepts a valid signed JWT", async () => {
		const response = await call(
			"/api/conversations"
		);

		expect(response.status).toBe(200);
	});

	it("rejects an invalid signature", async () => {
		const response = await call(
			"/api/conversations",
			{},
			{ wrongKey: true }
		);

		expect(response.status).toBe(401);
	});

	it("rejects an expired JWT", async () => {
		const response = await call(
			"/api/conversations",
			{},
			{ expired: true }
		);

		expect(response.status).toBe(401);
	});

	it("rejects an incorrect issuer", async () => {
		const response = await call(
			"/api/conversations",
			{},
			{
				issuer: "https://invalid.example.test",
			}
		);

		expect(response.status).toBe(401);
	});

	it("rejects an incorrect audience", async () => {
		const response = await call(
			"/api/conversations",
			{},
			{
				audience: "invalid-audience",
			}
		);

		expect(response.status).toBe(401);
	});

	it("rejects an unauthorized email", async () => {
		const response = await call(
			"/api/conversations",
			{},
			{
				email: "unauthorized@example.test",
			}
		);

		expect(response.status).toBe(401);
	});

	it("rejects a missing expiration claim", async () => {
		const response = await call(
			"/api/conversations",
			{},
			{ omitExpiration: true }
		);

		expect(response.status).toBe(401);
	});

	it("rejects a missing issued-at claim", async () => {
		const response = await call(
			"/api/conversations",
			{},
			{ omitIssuedAt: true }
		);

		expect(response.status).toBe(401);
	});

	it("rejects a missing subject claim", async () => {
		const response = await call(
			"/api/conversations",
			{},
			{ omitSubject: true }
		);

		expect(response.status).toBe(401);
	});

	// ========================================
	// CSRF TESTS
	// ========================================

	it("rejects creation without an Origin header", async () => {
		const response = await call(
			"/api/conversations",
			{
				method: "POST",
				headers: jsonHeaders(),
				body: JSON.stringify({
					title: "Missing origin test",
				}),
			}
		);

		expect(response.status).toBe(403);
	});

	it("rejects creation from a different origin", async () => {
		const response = await call(
			"/api/conversations",
			{
				method: "POST",
				headers: jsonHeaders(
					"https://untrusted.example.test"
				),
				body: JSON.stringify({
					title: "Cross-origin test",
				}),
			}
		);

		expect(response.status).toBe(403);
	});

	it("rejects a null origin", async () => {
		const response = await call(
			"/api/conversations",
			{
				method: "POST",
				headers: jsonHeaders("null"),
				body: JSON.stringify({
					title: "Null origin test",
				}),
			}
		);

		expect(response.status).toBe(403);
	});

	it("allows authenticated same-origin creation", async () => {
		const response = await call(
			"/api/conversations",
			{
				method: "POST",
				headers: jsonHeaders(ORIGIN),
				body: JSON.stringify({
					title: "Integration test conversation",
				}),
			}
		);

		expect(response.status).toBe(201);

		const data = await response.json() as {
			conversation: {
				id: string;
			};
		};

		conversationId = data.conversation.id;

		expect(conversationId).toBeTruthy();
		expect(data.conversation).not.toHaveProperty(
			"ownerId"
		);
	});

	it("rejects cross-origin conversation updates", async () => {
		const response = await call(
			`/api/conversations/${conversationId}`,
			{
				method: "PATCH",
				headers: jsonHeaders(
					"https://untrusted.example.test"
				),
				body: JSON.stringify({
					title: "Unauthorized rename",
				}),
			}
		);

		expect(response.status).toBe(403);
	});

	it("rejects cross-origin chat submissions", async () => {
		const response = await call(
			`/agents/assistant/${conversationId}`,
			{
				method: "POST",
				headers: {
					"Content-Type": "text/plain",
					Origin: "https://untrusted.example.test",
				},
				body: "Synthetic security test",
			}
		);

		expect(response.status).toBe(403);
	});

	// ========================================
	// OWNERSHIP ISOLATION
	// ========================================

	it("hides another identity's conversations", async () => {
		const response = await call(
			"/api/conversations",
			{},
			{ subject: subjectB }
		);

		expect(response.status).toBe(200);

		const data = await response.json() as {
			conversations: Array<{ id: string }>;
		};

		expect(
			data.conversations.some(
				item => item.id === conversationId
			)
		).toBe(false);
	});

	it("rejects cross-owner conversation renaming", async () => {
		const response = await call(
			`/api/conversations/${conversationId}`,
			{
				method: "PATCH",
				headers: jsonHeaders(ORIGIN),
				body: JSON.stringify({
					title: "Unauthorized rename",
				}),
			},
			{ subject: subjectB }
		);

		expect(response.status).toBe(404);
	});

	it("rejects cross-owner conversation archiving", async () => {
		const response = await call(
			`/api/conversations/${conversationId}`,
			{
				method: "PATCH",
				headers: jsonHeaders(ORIGIN),
				body: JSON.stringify({
					archived: true,
				}),
			},
			{ subject: subjectB }
		);

		expect(response.status).toBe(404);
	});

	it("rejects cross-owner history retrieval", async () => {
		const response = await call(
			`/agents/assistant/${conversationId}`,
			{},
			{ subject: subjectB }
		);

		expect(response.status).toBe(404);
	});

	it("rejects cross-owner AI submissions", async () => {
		const response = await call(
			`/agents/assistant/${conversationId}`,
			{
				method: "POST",
				headers: {
					"Content-Type": "text/plain",
					Origin: ORIGIN,
				},
				body: "Unauthorized synthetic message",
			},
			{ subject: subjectB }
		);

		expect(response.status).toBe(404);
	});

	// ========================================
	// AUTHENTICATED WEBSOCKET PROTECTION
	// ========================================

	it("rejects WebSocket upgrades at Worker level", async () => {
		const response = await call(
			"/agents/assistant/qwen-test",
			{
				headers: {
					Upgrade: "websocket",
				},
			}
		);

		expect(response.status).toBe(403);
	});

	// ========================================
	// AUTHORIZED ARCHIVE OPERATIONS
	// ========================================

	it("allows the owner to archive a conversation", async () => {
		const response = await call(
			`/api/conversations/${conversationId}`,
			{
				method: "PATCH",
				headers: jsonHeaders(ORIGIN),
				body: JSON.stringify({
					archived: true,
				}),
			}
		);

		expect(response.status).toBe(200);
	});

	it("blocks access to archived conversation history", async () => {
		const response = await call(
			`/agents/assistant/${conversationId}`
		);

		expect(response.status).toBe(404);
	});

	it("allows the owner to restore a conversation", async () => {
		const response = await call(
			`/api/conversations/${conversationId}`,
			{
				method: "PATCH",
				headers: jsonHeaders(ORIGIN),
				body: JSON.stringify({
					archived: false,
				}),
			}
		);

		expect(response.status).toBe(200);
	});
});
