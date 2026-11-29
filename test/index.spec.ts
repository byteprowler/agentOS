import { env, runInDurableObject } from "cloudflare:test";

import {
	describe,
	it,
	expect,
	beforeAll,
} from "vitest";

import {
	generateKeyPair,
	SignJWT,
	exportJWK,
	customFetch,
	createRemoteJWKSet,
	jwtVerify,
} from "jose";

import worker from "../src/index";

// ==========================================
// SYNTHETIC TEST CONFIGURATION
// ==========================================

const TEST_ORIGIN = "https://agentos.test";

const TEST_TEAM = "agentos-security-test";

const TEST_ISSUER =
	`https://${TEST_TEAM}.cloudflareaccess.com`;

const TEST_AUDIENCE =
	"agentos-synthetic-test-audience";

const TEST_EMAIL =
	"owner@example.test";

const TEST_SUBJECT =
	"synthetic-owner-001";

const TEST_KEY_ID =
	"agentos-test-key";

// All authentication values are synthetic.
// No real Access credentials are required.

const testEnv = {
	CONVERSATION_REGISTRY: env.CONVERSATION_REGISTRY,

	ACCESS_TEAM_DOMAIN: TEST_TEAM,
	ACCESS_AUD: TEST_AUDIENCE,
	ALLOWED_EMAIL: TEST_EMAIL,
} as unknown as Env;

// ==========================================
// TEST REQUEST HELPERS
// ==========================================

function request(
	pathname: string,
	options: RequestInit = {}
): Request {
	return new Request(
		`${TEST_ORIGIN}${pathname}`,
		options
	);
}

function jsonRequest(
	pathname: string,
	method: string,
	body: unknown
): Request {
	return request(pathname, {
		method,

		headers: {
			"Content-Type": "application/json",
			Origin: TEST_ORIGIN,
		},

		body: JSON.stringify(body),
	});
}

function registry() {
	// A unique local Durable Object instance
	// isolates independent registry tests.

	return env.CONVERSATION_REGISTRY.getByName(
		`security-test-${crypto.randomUUID()}`
	);
}

function owner(): string {
	return `owner-${crypto.randomUUID()}`;
}

// ==========================================
// AUTHENTICATION BOUNDARY TESTS
// ==========================================

describe("AgentOS authentication boundary", () => {
	it("rejects unauthenticated registry access", async () => {
		const response = await worker.fetch(
			request("/api/conversations"),
			testEnv
		);

		expect(response.status).toBe(401);
	});

	it("rejects unauthenticated conversation creation", async () => {
		const response = await worker.fetch(
			jsonRequest(
				"/api/conversations",
				"POST",
				{
					title: "Unauthorized creation",
				}
			),
			testEnv
		);

		expect(response.status).toBe(401);
	});

	it("rejects unauthenticated original conversation access", async () => {
		const response = await worker.fetch(
			request("/agents/assistant/qwen-test"),
			testEnv
		);

		expect(response.status).toBe(401);
	});

	it("rejects unauthenticated conversation modification", async () => {
		const id = crypto.randomUUID();

		const response = await worker.fetch(
			jsonRequest(
				`/api/conversations/${id}`,
				"PATCH",
				{
					title: "Unauthorized modification",
				}
			),
			testEnv
		);

		expect(response.status).toBe(401);
	});

	it("rejects unauthenticated chat submissions", async () => {
		const response = await worker.fetch(
			request("/agents/assistant/qwen-test", {
				method: "POST",

				headers: {
					"Content-Type": "text/plain",
					Origin: TEST_ORIGIN,
				},

				body: "Unauthorized message",
			}),
			testEnv
		);

		expect(response.status).toBe(401);
	});

	it("fails closed when authentication configuration is missing", async () => {
		const response = await worker.fetch(
			request("/api/conversations"),
			{} as Env
		);

		expect(response.status).toBe(401);
	});

	it("rejects an invalid authentication team name", async () => {
		const invalidEnv = {
			...testEnv,

			ACCESS_TEAM_DOMAIN:
				"invalid.example.test/path",
		} as Env;

		const response = await worker.fetch(
			request("/api/conversations", {
				headers: {
					"Cf-Access-Jwt-Assertion":
						"synthetic.invalid.token",
				},
			}),
			invalidEnv
		);

		expect(response.status).toBe(401);
	});

	it("prevents caching of authentication errors", async () => {
		const response = await worker.fetch(
			request("/api/conversations"),
			testEnv
		);

		expect(
			response.headers.get("Cache-Control")
		).toBe("no-store");
	});

	it("includes MIME sniffing protection", async () => {
		const response = await worker.fetch(
			request("/api/conversations"),
			testEnv
		);

		expect(
			response.headers.get("X-Content-Type-Options")
		).toBe("nosniff");
	});
});

// ==========================================
// JWT CRYPTOGRAPHIC VERIFICATION
// ==========================================

describe("AgentOS JWT verification policy", () => {
	let signingKey:
		Awaited<ReturnType<typeof generateKeyPair>>;

	let unrelatedKey:
		Awaited<ReturnType<typeof generateKeyPair>>;

	let verifier:
		ReturnType<typeof createRemoteJWKSet>;

	beforeAll(async () => {
		signingKey = await generateKeyPair("RS256");

		unrelatedKey = await generateKeyPair("RS256");

		const publicJwk = await exportJWK(
			signingKey.publicKey
		);

		// Supply a synthetic JWKS response locally.
		// No external authentication server is contacted.

		verifier = createRemoteJWKSet(
			new URL(
				`${TEST_ISSUER}/cdn-cgi/access/certs`
			),
			{
				[customFetch]: async () => {
					return Response.json({
						keys: [
							{
								...publicJwk,
								kid: TEST_KEY_ID,
								alg: "RS256",
								use: "sig",
							},
						],
					});
				},
			}
		);
	});

	async function createToken(
		overrides: {
			issuer?: string;
			audience?: string;
			subject?: string;
			email?: string;
			expiration?: number;
			omitExpiration?: boolean;
			wrongSigningKey?: boolean;
		} = {}
	): Promise<string> {
		const now = Math.floor(Date.now() / 1000);

		const token = new SignJWT({
			email: overrides.email ?? TEST_EMAIL,
		})
			.setProtectedHeader({
				alg: "RS256",
				kid: TEST_KEY_ID,
			})
			.setIssuer(
				overrides.issuer ?? TEST_ISSUER
			)
			.setAudience(
				overrides.audience ?? TEST_AUDIENCE
			)
			.setSubject(
				overrides.subject ?? TEST_SUBJECT
			)
			.setIssuedAt(now);

		if (!overrides.omitExpiration) {
			token.setExpirationTime(
				overrides.expiration ?? now + 300
			);
		}

		return token.sign(
			overrides.wrongSigningKey
				? unrelatedKey.privateKey
				: signingKey.privateKey
		);
	}

	async function verify(token: string) {
		return jwtVerify(token, verifier, {
			issuer: TEST_ISSUER,
			audience: TEST_AUDIENCE,
			algorithms: ["RS256"],

			requiredClaims: [
				"exp",
				"iat",
				"sub",
			],
		});
	}

	it("accepts a correctly signed synthetic JWT", async () => {
		const token = await createToken();

		const result = await verify(token);

		expect(result.payload.sub).toBe(
			TEST_SUBJECT
		);

		expect(result.payload.email).toBe(
			TEST_EMAIL
		);
	});

	it("rejects a token signed by an unrelated private key", async () => {
		const token = await createToken({
			wrongSigningKey: true,
		});

		await expect(
			verify(token)
		).rejects.toThrow();
	});

	it("rejects an expired token", async () => {
		const token = await createToken({
			expiration:
				Math.floor(Date.now() / 1000) - 60,
		});

		await expect(
			verify(token)
		).rejects.toThrow();
	});

	it("rejects an incorrect token issuer", async () => {
		const token = await createToken({
			issuer:
				"https://incorrect.example.test",
		});

		await expect(
			verify(token)
		).rejects.toThrow();
	});

	it("rejects an incorrect token audience", async () => {
		const token = await createToken({
			audience: "incorrect-audience",
		});

		await expect(
			verify(token)
		).rejects.toThrow();
	});

	it("rejects a token without an expiration claim", async () => {
		const token = await createToken({
			omitExpiration: true,
		});

		await expect(
			verify(token)
		).rejects.toThrow();
	});

	it("rejects malformed JWT data", async () => {
		await expect(
			verify("invalid.synthetic.token")
		).rejects.toThrow();
	});
});

// ==========================================
// CONVERSATION REGISTRY TESTS
// ==========================================

async function expectRpcRejection(
  operation: () => Promise<unknown>,
  expectedMessage: string
): Promise<void> {
  let caught: unknown;

  try {
    await operation();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeDefined();

  expect(
    caught instanceof Error
      ? caught.message
      : String(caught)
  ).toContain(expectedMessage);
}

describe("AgentOS conversation registry", () => {
	it("creates a conversation with a default title", async () => {
		const store = registry();

		const record =
			await store.createConversation(owner());

		expect(record.title).toBe(
			"New conversation"
		);

		expect(record.titleSource).toBe(
			"default"
		);

		expect(record.archivedAt).toBeNull();
	});

	it("creates a conversation with a manual title", async () => {
		const store = registry();

		const record =
			await store.createConversation(
				owner(),
				"Synthetic conversation"
			);

		expect(record.title).toBe(
			"Synthetic conversation"
		);

		expect(record.titleSource).toBe(
			"manual"
		);
	});

	it("rejects an empty title", async () => {
		const store = registry();

		await expectRpcRejection(
      async () => {
        await store.createConversation(owner(), "");
      },
      "Invalid conversation title"
    );
	});

	it("rejects titles exceeding 120 characters", async () => {
		const store = registry();

		await expectRpcRejection(
      async () => {
        await store.createConversation(
          owner(),
          "A".repeat(121)
        );
      },
      "Invalid conversation title"
    );
	});

	it("rejects an invalid owner identifier", async () => {
		const store = registry();

		await expectRpcRejection(
      async () => {
        await store.createConversation(
          "../../invalid-owner"
        );
      },
      "Invalid owner identifier"
    );
	});

	it("retrieves a conversation belonging to its owner", async () => {
		const store = registry();

		const ownerId = owner();

		const created =
			await store.createConversation(ownerId);

		const retrieved =
			await store.getConversation(
				ownerId,
				created.id
			);

		expect(retrieved?.id).toBe(
			created.id
		);

		expect(retrieved?.ownerId).toBe(
			ownerId
		);
	});

	it("returns null for an unknown conversation", async () => {
		const store = registry();

		const record =
			await store.getConversation(
				owner(),
				crypto.randomUUID()
			);

		expect(record).toBeNull();
	});
});

// ==========================================
// CROSS-OWNER ISOLATION
// ==========================================

describe("AgentOS cross-owner isolation", () => {
	it("prevents cross-owner conversation retrieval", async () => {
		const store = registry();

		const ownerA = owner();
		const ownerB = owner();

		const conversation =
			await store.createConversation(ownerA);

		const unauthorized =
			await store.getConversation(
				ownerB,
				conversation.id
			);

		expect(unauthorized).toBeNull();
	});

	it("prevents cross-owner conversation listing", async () => {
		const store = registry();

		const ownerA = owner();
		const ownerB = owner();

		const conversation =
			await store.createConversation(ownerA);

		const records =
			await store.listConversations(ownerB);

		expect(
			records.some(
				item => item.id === conversation.id
			)
		).toBe(false);
	});

	it("prevents cross-owner renaming", async () => {
		const store = registry();

		const ownerA = owner();
		const ownerB = owner();

		const conversation =
			await store.createConversation(
				ownerA,
				"Original title"
			);

		const renamed =
			await store.renameConversation(
				ownerB,
				conversation.id,
				"Unauthorized title"
			);

		expect(renamed).toBe(false);

		const original =
			await store.getConversation(
				ownerA,
				conversation.id
			);

		expect(original?.title).toBe(
			"Original title"
		);
	});

	it("prevents cross-owner archiving", async () => {
		const store = registry();

		const ownerA = owner();
		const ownerB = owner();

		const conversation =
			await store.createConversation(ownerA);

		const archived =
			await store.setArchived(
				ownerB,
				conversation.id,
				true
			);

		expect(archived).toBeNull();

		const original =
			await store.getConversation(
				ownerA,
				conversation.id
			);

		expect(original?.archivedAt).toBeNull();
	});

	it("prevents cross-owner automatic title modification", async () => {
		const store = registry();

		const ownerA = owner();
		const ownerB = owner();

		const conversation =
			await store.createConversation(ownerA);

		const updated =
			await store.setGeneratedTitle(
				ownerB,
				conversation.id,
				"Unauthorized generated title"
			);

		expect(updated).toBe(false);
	});
});

// ==========================================
// CONVERSATION TITLE SECURITY
// ==========================================

describe("AgentOS conversation titles", () => {
	it("allows automatic naming of a default conversation", async () => {
		const store = registry();

		const ownerId = owner();

		const conversation =
			await store.createConversation(ownerId);

		const updated =
			await store.setGeneratedTitle(
				ownerId,
				conversation.id,
				"Generated research title"
			);

		expect(updated).toBe(true);

		const record =
			await store.getConversation(
				ownerId,
				conversation.id
			);

		expect(record?.titleSource).toBe(
			"generated"
		);
	});

	it("prevents automatic naming from overwriting a manual title", async () => {
		const store = registry();

		const ownerId = owner();

		const conversation =
			await store.createConversation(
				ownerId,
				"Manual title"
			);

		const updated =
			await store.setGeneratedTitle(
				ownerId,
				conversation.id,
				"Unwanted generated title"
			);

		expect(updated).toBe(false);

		const record =
			await store.getConversation(
				ownerId,
				conversation.id
			);

		expect(record?.title).toBe(
			"Manual title"
		);
	});

	it("allows manual renaming of a generated title", async () => {
		const store = registry();

		const ownerId = owner();

		const conversation =
			await store.createConversation(ownerId);

		await store.setGeneratedTitle(
			ownerId,
			conversation.id,
			"Generated title"
		);

		const renamed =
			await store.renameConversation(
				ownerId,
				conversation.id,
				"Manual replacement"
			);

		expect(renamed).toBe(true);

		const record =
			await store.getConversation(
				ownerId,
				conversation.id
			);

		expect(record?.title).toBe(
			"Manual replacement"
		);

		expect(record?.titleSource).toBe(
			"manual"
		);
	});
});

// ==========================================
// ARCHIVE AND RESTORE
// ==========================================

describe("AgentOS archive protection", () => {
	it("archives an owned conversation", async () => {
		const store = registry();

		const ownerId = owner();

		const conversation =
			await store.createConversation(ownerId);

		const archived =
			await store.setArchived(
				ownerId,
				conversation.id,
				true
			);

		expect(
			typeof archived?.archivedAt
		).toBe("number");
	});

	it("restores an archived conversation", async () => {
		const store = registry();

		const ownerId = owner();

		const conversation =
			await store.createConversation(ownerId);

		await store.setArchived(
			ownerId,
			conversation.id,
			true
		);

		const restored =
			await store.setArchived(
				ownerId,
				conversation.id,
				false
			);

		expect(restored?.archivedAt).toBeNull();
	});

	it("prevents renaming an archived conversation", async () => {
		const store = registry();

		const ownerId = owner();

		const conversation =
			await store.createConversation(ownerId);

		await store.setArchived(
			ownerId,
			conversation.id,
			true
		);

		const renamed =
			await store.renameConversation(
				ownerId,
				conversation.id,
				"Forbidden rename"
			);

		expect(renamed).toBe(false);
	});

	it("prevents automatic naming of an archived conversation", async () => {
		const store = registry();

		const ownerId = owner();

		const conversation =
			await store.createConversation(ownerId);

		await store.setArchived(
			ownerId,
			conversation.id,
			true
		);

		const generated =
			await store.setGeneratedTitle(
				ownerId,
				conversation.id,
				"Forbidden generated title"
			);

		expect(generated).toBe(false);
	});

	it("preserves conversation titles during archive and restore", async () => {
		const store = registry();

		const ownerId = owner();

		const conversation =
			await store.createConversation(
				ownerId,
				"Preserved title"
			);

		await store.setArchived(
			ownerId,
			conversation.id,
			true
		);

		const restored =
			await store.setArchived(
				ownerId,
				conversation.id,
				false
			);

		expect(restored?.title).toBe(
			"Preserved title"
		);

		expect(restored?.titleSource).toBe(
			"manual"
		);
	});

	it("makes repeated archive operations idempotent", async () => {
		const store = registry();

		const ownerId = owner();

		const conversation =
			await store.createConversation(ownerId);

		const first =
			await store.setArchived(
				ownerId,
				conversation.id,
				true
			);

		const second =
			await store.setArchived(
				ownerId,
				conversation.id,
				true
			);

		expect(second?.archivedAt).toBe(
			first?.archivedAt
		);
	});
});

// ==========================================
// PERSISTENT RATE LIMITING
// ==========================================

describe("AgentOS persistent rate limiting", () => {
	it("enforces the conversation creation threshold", async () => {
		const store = registry();

		const ownerId = owner();

		for (let i = 0; i < 5; i++) {
			const result =
				await store.consumeRateLimit(
					ownerId,
					"create"
				);

			expect(result.allowed).toBe(true);
		}

		const blocked =
			await store.consumeRateLimit(
				ownerId,
				"create"
			);

		expect(blocked.allowed).toBe(false);
		expect(blocked.limit).toBe(5);
		expect(blocked.remaining).toBe(0);
		expect(blocked.retryAfter).toBeGreaterThan(0);
	});

	it("enforces the chat submission threshold without AI inference", async () => {
		const store = registry();

		const ownerId = owner();

		for (let i = 0; i < 10; i++) {
			const result =
				await store.consumeRateLimit(
					ownerId,
					"chat"
				);

			expect(result.allowed).toBe(true);
		}

		const blocked =
			await store.consumeRateLimit(
				ownerId,
				"chat"
			);

		expect(blocked.allowed).toBe(false);
		expect(blocked.limit).toBe(10);
	});

	it("isolates rate limits between owners", async () => {
		const store = registry();

		const ownerA = owner();
		const ownerB = owner();

		for (let i = 0; i < 5; i++) {
			await store.consumeRateLimit(
				ownerA,
				"create"
			);
		}

		const blocked =
			await store.consumeRateLimit(
				ownerA,
				"create"
			);

		const allowed =
			await store.consumeRateLimit(
				ownerB,
				"create"
			);

		expect(blocked.allowed).toBe(false);
		expect(allowed.allowed).toBe(true);
	});

	it("isolates rate limits between operation types", async () => {
		const store = registry();

		const ownerId = owner();

		for (let i = 0; i < 5; i++) {
			await store.consumeRateLimit(
				ownerId,
				"create"
			);
		}

		const creation =
			await store.consumeRateLimit(
				ownerId,
				"create"
			);

		const history =
			await store.consumeRateLimit(
				ownerId,
				"history"
			);

		expect(creation.allowed).toBe(false);
		expect(history.allowed).toBe(true);
	});

	it("atomically limits concurrent rename requests", async () => {
		const store = registry();

		const ownerId = owner();

		const results = await Promise.all(
			Array.from(
				{ length: 25 },
				() =>
					store.consumeRateLimit(
						ownerId,
						"rename"
					)
			)
		);

		const allowed = results.filter(
			result => result.allowed
		);

		const blocked = results.filter(
			result => !result.allowed
		);

		expect(allowed.length).toBe(20);
		expect(blocked.length).toBe(5);
	});

	it("returns valid rate-limit reset information", async () => {
		const store = registry();

		const result =
			await store.consumeRateLimit(
				owner(),
				"registry"
			);

		expect(result.limit).toBe(60);

		expect(result.remaining).toBe(59);

		expect(result.resetAt).toBeGreaterThan(
			Date.now()
		);
	});

	it("independently limits automatic title generation", async () => {
		const store = registry();

		const ownerId = owner();

		for (let i = 0; i < 10; i++) {
			await store.consumeRateLimit(
				ownerId,
				"title"
			);
		}

		const blocked =
			await store.consumeRateLimit(
				ownerId,
				"title"
			);

		expect(blocked.allowed).toBe(false);
		expect(blocked.limit).toBe(10);
	});
});




// ==========================================
// DAILY RESOURCE BUDGET TESTS
// ==========================================

describe("AgentOS daily resource budgets", () => {
    const DAY_MS = 86_400_000;

    async function seedDailyCounter(
        store: ReturnType<typeof registry>,
        ownerId: string,
        action: "chat" | "title" | "create",
        count: number,
        previousDay = false
    ) {
        await runInDurableObject(
            store,
            async (_instance, state) => {
                const currentDay =
                    Math.floor(Date.now() / DAY_MS) *
                    DAY_MS;

                const windowStart = previousDay
                    ? currentDay - DAY_MS
                    : currentDay;

                state.storage.sql.exec(
                    `INSERT INTO rate_limits (
                        owner_id,
                        action,
                        window_start,
                        request_count
                    )
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(owner_id, action)
                    DO UPDATE SET
                        window_start = excluded.window_start,
                        request_count = excluded.request_count`,
                    ownerId,
                    `daily:${action}`,
                    windowStart,
                    count
                );
            }
        );
    }

    it("blocks chat after the daily budget is exhausted", async () => {
        const store = registry();
        const ownerId = owner();

        await seedDailyCounter(
            store,
            ownerId,
            "chat",
            100
        );

        const result =
            await store.consumeRateLimit(
                ownerId,
                "chat"
            );

        expect(result.allowed).toBe(false);
        expect(result.scope).toBe("daily");
        expect(result.limit).toBe(100);
        expect(result.remaining).toBe(0);
        expect(result.retryAfter).toBeGreaterThan(0);
    });

    it("blocks exhausted title generation budgets", async () => {
        const store = registry();
        const ownerId = owner();

        await seedDailyCounter(
            store,
            ownerId,
            "title",
            30
        );

        const result =
            await store.consumeRateLimit(
                ownerId,
                "title"
            );

        expect(result.allowed).toBe(false);
        expect(result.scope).toBe("daily");
        expect(result.limit).toBe(30);
    });

    it("blocks exhausted creation budgets", async () => {
        const store = registry();
        const ownerId = owner();

        await seedDailyCounter(
            store,
            ownerId,
            "create",
            50
        );

        const result =
            await store.consumeRateLimit(
                ownerId,
                "create"
            );

        expect(result.allowed).toBe(false);
        expect(result.scope).toBe("daily");
        expect(result.limit).toBe(50);
    });

    it("allows the final remaining daily request", async () => {
        const store = registry();
        const ownerId = owner();

        await seedDailyCounter(
            store,
            ownerId,
            "chat",
            99
        );

        const allowed =
            await store.consumeRateLimit(
                ownerId,
                "chat"
            );

        const blocked =
            await store.consumeRateLimit(
                ownerId,
                "chat"
            );

        expect(allowed.allowed).toBe(true);
        expect(blocked.allowed).toBe(false);
        expect(blocked.scope).toBe("daily");
    });

    it("prevents concurrent daily budget bypass", async () => {
        const store = registry();
        const ownerId = owner();

        await seedDailyCounter(
            store,
            ownerId,
            "chat",
            99
        );

        const results = await Promise.all(
            Array.from(
                { length: 5 },
                () =>
                    store.consumeRateLimit(
                        ownerId,
                        "chat"
                    )
            )
        );

        expect(
            results.filter(r => r.allowed).length
        ).toBe(1);

        expect(
            results.filter(r => !r.allowed).length
        ).toBe(4);
    });

    it("resets expired daily budgets", async () => {
        const store = registry();
        const ownerId = owner();

        await seedDailyCounter(
            store,
            ownerId,
            "chat",
            100,
            true
        );

        const result =
            await store.consumeRateLimit(
                ownerId,
                "chat"
            );

        expect(result.allowed).toBe(true);
    });

    it("isolates daily budgets between owners", async () => {
        const store = registry();
        const ownerA = owner();
        const ownerB = owner();

        await seedDailyCounter(
            store,
            ownerA,
            "chat",
            100
        );

        const first =
            await store.consumeRateLimit(
                ownerA,
                "chat"
            );

        const second =
            await store.consumeRateLimit(
                ownerB,
                "chat"
            );

        expect(first.allowed).toBe(false);
        expect(second.allowed).toBe(true);
    });

    it("isolates daily budgets between operations", async () => {
        const store = registry();
        const ownerId = owner();

        await seedDailyCounter(
            store,
            ownerId,
            "chat",
            100
        );

        const title =
            await store.consumeRateLimit(
                ownerId,
                "title"
            );

        const history =
            await store.consumeRateLimit(
                ownerId,
                "history"
            );

        expect(title.allowed).toBe(true);
        expect(history.allowed).toBe(true);
    });

    it("does not consume daily allowance when minute-limited", async () => {
        const store = registry();
        const ownerId = owner();

        await runInDurableObject(
            store,
            async (_instance, state) => {
                const minuteStart =
                    Math.floor(Date.now() / 60_000) *
                    60_000;

                state.storage.sql.exec(
                    `INSERT INTO rate_limits (
                        owner_id,
                        action,
                        window_start,
                        request_count
                    )
                    VALUES (?, ?, ?, ?)`,
                    ownerId,
                    "chat",
                    minuteStart,
                    10
                );
            }
        );

        await seedDailyCounter(
            store,
            ownerId,
            "chat",
            99
        );

        const result =
            await store.consumeRateLimit(
                ownerId,
                "chat"
            );

        expect(result.allowed).toBe(false);
        expect(result.scope).toBe("minute");

        const count = await runInDurableObject(
            store,
            async (_instance, state) => {
                const row = state.storage.sql.exec(
                    `SELECT request_count
                     FROM rate_limits
                     WHERE owner_id = ?
                       AND action = ?`,
                    ownerId,
                    "daily:chat"
                ).one();

                return Number(row.request_count);
            }
        );

        expect(count).toBe(99);
    });

    it("returns a UTC midnight reset timestamp", async () => {
        const store = registry();
        const ownerId = owner();

        await seedDailyCounter(
            store,
            ownerId,
            "chat",
            100
        );

        const result =
            await store.consumeRateLimit(
                ownerId,
                "chat"
            );

        const expectedReset =
            (Math.floor(Date.now() / DAY_MS) + 1) *
            DAY_MS;

        expect(result.resetAt).toBe(expectedReset);
        expect(result.scope).toBe("daily");
    });
});
