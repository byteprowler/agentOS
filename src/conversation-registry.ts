import { DurableObject } from "cloudflare:workers";

// ==========================================
// CONVERSATION TYPES
// ==========================================

export type TitleSource =
	| "default"
	| "generated"
	| "manual";

export interface ConversationRecord {
	id: string;
	ownerId: string;
	title: string;
	titleSource: TitleSource;
	archivedAt: number | null;
	createdAt: number;
	updatedAt: number;
}

interface StoredConversation {
	id: string;
	owner_id: string;
	title: string;
	title_source: TitleSource;
	archived_at: number | null;
	created_at: number;
	updated_at: number;
}

// ==========================================
// RATE LIMIT CONFIGURATION
// ==========================================

const RATE_LIMITS = {
	chat: 10,
	create: 5,
	rename: 20,
	archive: 20,
	history: 60,
	registry: 60,
	title: 10,
} as const;

export type RateLimitAction =
	keyof typeof RATE_LIMITS;

export interface RateLimitResult {
    scope: "minute" | "daily";
	allowed: boolean;
	limit: number;
	remaining: number;
	retryAfter: number;
	resetAt: number;
}

interface StoredRateLimit {
	request_count: number;
	window_start: number;
}

const DAILY_LIMITS: Partial<Record<RateLimitAction, number>> = {
    chat: 100,
    title: 30,
    create: 50,
};

const DAILY_WINDOW_MS = 86_400_000;

const RATE_LIMIT_WINDOW_MS = 60_000;

const DEFAULT_TITLE = "New conversation";

const MAX_TITLE_LENGTH = 120;

// ==========================================
// CONVERSATION REGISTRY
// ==========================================

export class ConversationRegistry extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);

		// ======================================
		// BASE CONVERSATION TABLE
		// ======================================

		this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

		this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS registry_migrations (
        version INTEGER PRIMARY KEY
      )
    `);

		// ======================================
		// DATABASE MIGRATIONS
		// ======================================

		this.ctx.storage.transactionSync(() => {
			// Migration 1: Title sources.

			const migration1 = this.ctx.storage.sql.exec(`
        SELECT version
        FROM registry_migrations
        WHERE version = 1
      `).toArray();

			if (migration1.length === 0) {
				this.ctx.storage.sql.exec(`
          ALTER TABLE conversations
          ADD COLUMN title_source TEXT
          NOT NULL DEFAULT 'manual'
          CHECK (
            title_source IN (
              'default',
              'generated',
              'manual'
            )
          )
        `);

				this.ctx.storage.sql.exec(`
          INSERT INTO registry_migrations (version)
          VALUES (1)
        `);
			}

			// Migration 2: Conversation archiving.

			const migration2 = this.ctx.storage.sql.exec(`
        SELECT version
        FROM registry_migrations
        WHERE version = 2
      `).toArray();

			if (migration2.length === 0) {
				this.ctx.storage.sql.exec(`
          ALTER TABLE conversations
          ADD COLUMN archived_at INTEGER DEFAULT NULL
        `);

				this.ctx.storage.sql.exec(`
          INSERT INTO registry_migrations (version)
          VALUES (2)
        `);
			}

			// Migration 3: Persistent rate limiting.

			const migration3 = this.ctx.storage.sql.exec(`
        SELECT version
        FROM registry_migrations
        WHERE version = 3
      `).toArray();

			if (migration3.length === 0) {
				this.ctx.storage.sql.exec(`
          CREATE TABLE IF NOT EXISTS rate_limits (
            owner_id TEXT NOT NULL,
            action TEXT NOT NULL,
            window_start INTEGER NOT NULL,
            request_count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (owner_id, action)
          )
        `);

				this.ctx.storage.sql.exec(`
          INSERT INTO registry_migrations (version)
          VALUES (3)
        `);
			}
		});

		// ======================================
		// DATABASE INDEXES
		// ======================================

		this.ctx.storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_conversations_owner
      ON conversations(owner_id, updated_at DESC)
    `);

		this.ctx.storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_conversations_archive
      ON conversations(owner_id, archived_at, updated_at DESC)
    `);
	}

	// ========================================
	// RECORD CONVERSION
	// ========================================

	private toRecord(
		row: StoredConversation
	): ConversationRecord {
		return {
			id: row.id,
			ownerId: row.owner_id,
			title: row.title,
			titleSource: row.title_source,
			archivedAt: row.archived_at,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		};
	}

	// ========================================
	// VALIDATION
	// ========================================

	private validateOwner(ownerId: string): void {
		if (
			typeof ownerId !== "string" ||
			!/^[a-zA-Z0-9_-]{1,128}$/.test(ownerId)
		) {
			throw new Error("Invalid owner identifier");
		}
	}

	private validateTitle(title: string): string {
		if (typeof title !== "string") {
			throw new Error("Invalid conversation title");
		}

		const normalized = title.trim();

		if (
			normalized.length === 0 ||
			normalized.length > MAX_TITLE_LENGTH
		) {
			throw new Error("Invalid conversation title");
		}

		return normalized;
	}

	// ========================================
	// PERSISTENT RATE LIMITING
	// ========================================

	    async consumeRateLimit(
        ownerId: string,
        action: RateLimitAction
    ): Promise<RateLimitResult> {
        this.validateOwner(ownerId);

        if (
            !Object.prototype.hasOwnProperty.call(
                RATE_LIMITS,
                action
            )
        ) {
            throw new Error("Invalid rate limit action");
        }

        return this.ctx.storage.transactionSync(() => {
            const now = Date.now();

            const minuteStart =
                Math.floor(now / RATE_LIMIT_WINDOW_MS) *
                RATE_LIMIT_WINDOW_MS;

            const dailyStart =
                Math.floor(now / DAILY_WINDOW_MS) *
                DAILY_WINDOW_MS;

            const minuteLimit = RATE_LIMITS[action];
            const dailyLimit = DAILY_LIMITS[action];

            const minuteReset =
                minuteStart + RATE_LIMIT_WINDOW_MS;

            const dailyReset =
                dailyStart + DAILY_WINDOW_MS;

            const dailyAction = `daily:${action}`;

            const getCount = (
                key: string,
                windowStart: number
            ): number => {
                const rows = this.ctx.storage.sql
                    .exec(
                        `SELECT request_count, window_start
                         FROM rate_limits
                         WHERE owner_id = ?
                           AND action = ?
                         LIMIT 1`,
                        ownerId,
                        key
                    )
                    .toArray() as unknown as StoredRateLimit[];

                const existing = rows[0];

                if (
                    !existing ||
                    existing.window_start !== windowStart
                ) {
                    return 0;
                }

                return existing.request_count;
            };

            const writeCount = (
                key: string,
                windowStart: number,
                count: number
            ): void => {
                this.ctx.storage.sql.exec(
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
                    key,
                    windowStart,
                    count
                );
            };

            const denied = (
                scope: "minute" | "daily",
                limit: number,
                resetAt: number
            ): RateLimitResult => ({
                allowed: false,
                scope,
                limit,
                remaining: 0,
                retryAfter: Math.max(
                    1,
                    Math.ceil((resetAt - now) / 1000)
                ),
                resetAt,
            });

            // Check the daily budget before consuming
            // any allowance from either counter.

            let dailyCount = 0;

            if (dailyLimit !== undefined) {
                dailyCount = getCount(
                    dailyAction,
                    dailyStart
                );

                if (dailyCount >= dailyLimit) {
                    return denied(
                        "daily",
                        dailyLimit,
                        dailyReset
                    );
                }
            }

            const minuteCount = getCount(
                action,
                minuteStart
            );

            if (minuteCount >= minuteLimit) {
                return denied(
                    "minute",
                    minuteLimit,
                    minuteReset
                );
            }

            // Both checks passed. Update both counters
            // within the same storage transaction.

            writeCount(
                action,
                minuteStart,
                minuteCount + 1
            );

            if (dailyLimit !== undefined) {
                writeCount(
                    dailyAction,
                    dailyStart,
                    dailyCount + 1
                );
            }

            return {
                allowed: true,
                scope: "minute",
                limit: minuteLimit,
                remaining:
                    minuteLimit - minuteCount - 1,
                retryAfter: 0,
                resetAt: minuteReset,
            };
        });
    }
// ========================================
	// CREATE CONVERSATION
	// ========================================

	async createConversation(
		ownerId: string,
		title = DEFAULT_TITLE
	): Promise<ConversationRecord> {
		this.validateOwner(ownerId);

		const normalizedTitle =
			this.validateTitle(title);

		const now = Date.now();

		const conversation: ConversationRecord = {
			id: crypto.randomUUID(),
			ownerId,
			title: normalizedTitle,
			titleSource:
				normalizedTitle === DEFAULT_TITLE
					? "default"
					: "manual",
			archivedAt: null,
			createdAt: now,
			updatedAt: now,
		};

		this.ctx.storage.sql.exec(
			`INSERT INTO conversations (
        id,
        owner_id,
        title,
        title_source,
        archived_at,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
			conversation.id,
			conversation.ownerId,
			conversation.title,
			conversation.titleSource,
			conversation.archivedAt,
			conversation.createdAt,
			conversation.updatedAt
		);

		return conversation;
	}

	// ========================================
	// LIST CONVERSATIONS
	// ========================================

	async listConversations(
		ownerId: string
	): Promise<ConversationRecord[]> {
		this.validateOwner(ownerId);

		const active = this.ctx.storage.sql
			.exec(
				`SELECT *
         FROM conversations
         WHERE owner_id = ?
           AND archived_at IS NULL
         ORDER BY updated_at DESC
         LIMIT 100`,
				ownerId
			)
			.toArray() as unknown as StoredConversation[];

		const archived = this.ctx.storage.sql
			.exec(
				`SELECT *
         FROM conversations
         WHERE owner_id = ?
           AND archived_at IS NOT NULL
         ORDER BY archived_at DESC
         LIMIT 100`,
				ownerId
			)
			.toArray() as unknown as StoredConversation[];

		return [...active, ...archived].map(
			(row) => this.toRecord(row)
		);
	}

	// ========================================
	// GET CONVERSATION
	// ========================================

	async getConversation(
		ownerId: string,
		conversationId: string
	): Promise<ConversationRecord | null> {
		this.validateOwner(ownerId);

		const results = this.ctx.storage.sql
			.exec(
				`SELECT *
         FROM conversations
         WHERE id = ?
           AND owner_id = ?
         LIMIT 1`,
				conversationId,
				ownerId
			)
			.toArray() as unknown as StoredConversation[];

		return results.length
			? this.toRecord(results[0])
			: null;
	}

	// ========================================
	// MANUAL RENAMING
	// ========================================

	async renameConversation(
		ownerId: string,
		conversationId: string,
		title: string
	): Promise<boolean> {
		this.validateOwner(ownerId);

		const normalizedTitle =
			this.validateTitle(title);

		const result = this.ctx.storage.sql.exec(
			`UPDATE conversations
       SET title = ?,
           title_source = 'manual',
           updated_at = ?
       WHERE id = ?
         AND owner_id = ?
         AND archived_at IS NULL`,
			normalizedTitle,
			Date.now(),
			conversationId,
			ownerId
		);

		return result.rowsWritten > 0;
	}

	// ========================================
	// AUTOMATIC TITLE GENERATION
	// ========================================

	async setGeneratedTitle(
		ownerId: string,
		conversationId: string,
		title: string
	): Promise<boolean> {
		this.validateOwner(ownerId);

		const normalizedTitle =
			this.validateTitle(title);

		const result = this.ctx.storage.sql.exec(
			`UPDATE conversations
       SET title = ?,
           title_source = 'generated',
           updated_at = ?
       WHERE id = ?
         AND owner_id = ?
         AND title_source = 'default'
         AND archived_at IS NULL`,
			normalizedTitle,
			Date.now(),
			conversationId,
			ownerId
		);

		return result.rowsWritten > 0;
	}

	// ========================================
	// ARCHIVE AND RESTORE
	// ========================================

	async setArchived(
		ownerId: string,
		conversationId: string,
		archived: boolean
	): Promise<ConversationRecord | null> {
		this.validateOwner(ownerId);

		if (typeof archived !== "boolean") {
			throw new Error("Invalid archive state");
		}

		return this.ctx.storage.transactionSync(() => {
			const now = Date.now();

			if (archived) {
				this.ctx.storage.sql.exec(
					`UPDATE conversations
           SET archived_at = ?,
               updated_at = ?
           WHERE id = ?
             AND owner_id = ?
             AND archived_at IS NULL`,
					now,
					now,
					conversationId,
					ownerId
				);
			} else {
				this.ctx.storage.sql.exec(
					`UPDATE conversations
           SET archived_at = NULL,
               updated_at = ?
           WHERE id = ?
             AND owner_id = ?
             AND archived_at IS NOT NULL`,
					now,
					conversationId,
					ownerId
				);
			}

			const results = this.ctx.storage.sql
				.exec(
					`SELECT *
           FROM conversations
           WHERE id = ?
             AND owner_id = ?
           LIMIT 1`,
					conversationId,
					ownerId
				)
				.toArray() as unknown as StoredConversation[];

			return results.length
				? this.toRecord(results[0])
				: null;
		});
	}
}

