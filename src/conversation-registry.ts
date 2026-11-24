import { DurableObject } from "cloudflare:workers";

export type TitleSource = "default" | "generated" | "manual";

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

const DEFAULT_TITLE = "New conversation";
const MAX_TITLE_LENGTH = 120;

export class ConversationRegistry extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);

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

		this.ctx.storage.transactionSync(() => {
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
		});

		this.ctx.storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_conversations_owner
      ON conversations(owner_id, updated_at DESC)
    `);

		this.ctx.storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_conversations_archive
      ON conversations(owner_id, archived_at, updated_at DESC)
    `);
	}

	private toRecord(row: StoredConversation): ConversationRecord {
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

	async createConversation(
		ownerId: string,
		title = DEFAULT_TITLE
	): Promise<ConversationRecord> {
		this.validateOwner(ownerId);

		const normalizedTitle = this.validateTitle(title);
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

	async renameConversation(
		ownerId: string,
		conversationId: string,
		title: string
	): Promise<boolean> {
		this.validateOwner(ownerId);

		const normalizedTitle = this.validateTitle(title);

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

	async setGeneratedTitle(
		ownerId: string,
		conversationId: string,
		title: string
	): Promise<boolean> {
		this.validateOwner(ownerId);

		const normalizedTitle = this.validateTitle(title);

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
