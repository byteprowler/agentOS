import { createRemoteJWKSet, jwtVerify } from "jose";

import { DurableObject } from "cloudflare:workers";

import { createModels } from "@earendil-works/pi-ai/models";

import {
  createRegistry,
  Harness,
} from "@earendil-works/pi-durable";

import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { routeAgentRequest } from "agents/routing";

import { AGENTOS_IDENTITY } from "./agentos-identity";

import {
  generateConversationTitle,
} from "./conversation-title";

import type {
  RateLimitAction,
  RateLimitResult,
} from "./conversation-registry";

export { ConversationRegistry } from "./conversation-registry";

// ==========================================
// SECURITY CONSTANTS
// ==========================================

const MAX_METADATA_BODY_BYTES = 2048;

const MAX_CHAT_BODY_BYTES = 16384;

const MAX_CONVERSATION_TITLE_LENGTH = 120;

const CONVERSATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

// ==========================================
// PERSISTENT AI ASSISTANT
// ==========================================

export class Assistant extends DurableObject<Env> {
  readonly ai = createAI({
    binding: this.env.AI,
  });

  readonly registry = createRegistry();

  readonly harness = new PiHarness({
    harness: ({ storage, context, onWake }) => {
      this.registry.install({
        name: "agentos-identity",

        sections: [
          {
            key: "preamble",
            render: () => AGENTOS_IDENTITY,
            tag: false,
          },
        ],
      });

      const models = createModels();

      models.setProvider(this.ai.provider);

      return Harness.open(
        storage,
        {
          models,
          registry: this.registry,
          onWake,
        },
        context
      );
    },

    defaults: {
      model: this.ai("@cf/qwen/qwen3.8-27b"),
    },
  });

  readonly lifecycle = Lifecycle
    .install(this)
    .use(this.harness);

  async onRequest(
    request: Request
  ): Promise<Response> {
    // Retrieve conversation history.

    if (request.method === "GET") {
      return Response.json(
        await this.harness.messages(),
        {
          headers: NO_STORE_HEADERS,
        }
      );
    }

    // Reject unsupported methods.

    if (request.method !== "POST") {
      return methodNotAllowed("GET, POST");
    }

    let message: string;

    try {
      message = await readBoundedText(
        request,
        MAX_CHAT_BODY_BYTES
      );
    } catch (error) {
      if (error instanceof Response) {
        return error;
      }

      return metadataError(
        "Invalid message",
        400
      );
    }

    if (!message.trim()) {
      return metadataError(
        "Message cannot be empty",
        400
      );
    }

    // Submit the validated message.

    const result =
      await this.harness.prompt(message);

    return Response.json(
      {
        status: result.status,
        text: result.text ?? null,
        reason: result.reason ?? null,
      },
      {
        headers: NO_STORE_HEADERS,
      }
    );
  }
}

// ==========================================
// AUTHENTICATION
// ==========================================

type SecureEnv = Env & {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ALLOWED_EMAIL?: string;
};

interface AuthenticatedIdentity {
  ownerId: string;
}

const keySets = new Map<
  string,
  ReturnType<typeof createRemoteJWKSet>
>();

async function authenticate(
  request: Request,
  env: SecureEnv
): Promise<AuthenticatedIdentity | null> {
  const team = env.ACCESS_TEAM_DOMAIN;

  const audience = env.ACCESS_AUD;

  const allowedEmail = env.ALLOWED_EMAIL;

  // Fail closed if configuration is missing.

  if (!team || !audience || !allowedEmail) {
    return null;
  }

  if (!/^[a-z0-9-]+$/.test(team)) {
    return null;
  }

  const token = request.headers.get(
    "Cf-Access-Jwt-Assertion"
  );

  if (!token) {
    return null;
  }

  const issuer =
    `https://${team}.cloudflareaccess.com`;

  try {
    let jwks = keySets.get(issuer);

    if (!jwks) {
      jwks = createRemoteJWKSet(
        new URL(
          `${issuer}/cdn-cgi/access/certs`
        )
      );

      keySets.set(issuer, jwks);
    }

    const { payload } = await jwtVerify(
      token,
      jwks,
      {
        issuer,
        audience,
        algorithms: ["RS256"],
        requiredClaims: [
          "exp",
          "iat",
          "sub",
        ],
      }
    );

    const email =
      typeof payload.email === "string"
        ? payload.email.toLowerCase()
        : "";

    if (
      !email ||
      email !== allowedEmail.trim().toLowerCase()
    ) {
      return null;
    }

    const subject = payload.sub;

    if (
      typeof subject !== "string" ||
      subject.length === 0
    ) {
      return null;
    }

    // Derive the internal owner identifier.

    const encodedSubject =
      new TextEncoder().encode(
        `${issuer}:${subject}`
      );

    const digest =
      await crypto.subtle.digest(
        "SHA-256",
        encodedSubject
      );

    const ownerId = Array.from(
      new Uint8Array(digest)
    )
      .map((byte) =>
        byte.toString(16).padStart(2, "0")
      )
      .join("");

    return { ownerId };
  } catch {
    return null;
  }
}

// ==========================================
// SECURITY HELPERS
// ==========================================

function isSameOrigin(
  request: Request
): boolean {
  const origin =
    request.headers.get("Origin");

  return (
    origin !== null &&
    origin === new URL(request.url).origin
  );
}

function metadataError(
  error: string,
  status: number
): Response {
  return Response.json(
    {
      error,
    },
    {
      status,
      headers: NO_STORE_HEADERS,
    }
  );
}

function methodNotAllowed(
  methods: string
): Response {
  return Response.json(
    {
      error: "Method not allowed",
    },
    {
      status: 405,
      headers: {
        ...NO_STORE_HEADERS,
        Allow: methods,
      },
    }
  );
}

// ==========================================
// RATE LIMIT HELPERS
// ==========================================

function rateLimitResponse(
  result: RateLimitResult
): Response {
  return Response.json(
    {
      error:
        result.scope === "daily"
          ? `Daily usage budget exhausted. Resets at ${new Date(result.resetAt).toISOString()}.`
          : `Rate limit reached. Try again in ${result.retryAfter} seconds.`,
      code: result.scope === "daily"
          ? "DAILY_BUDGET_EXHAUSTED"
          : "RATE_LIMITED",
      scope: result.scope,
      retryAfter: result.retryAfter,
    },
    {
      status: 429,
      headers: {
        ...NO_STORE_HEADERS,

        "X-RateLimit-Scope": result.scope,

        "Retry-After":
          String(result.retryAfter),

        "X-RateLimit-Limit":
          String(result.limit),

        "X-RateLimit-Remaining":
          String(result.remaining),

        "X-RateLimit-Reset":
          String(
            Math.ceil(result.resetAt / 1000)
          ),
      },
    }
  );
}

async function enforceRateLimit(
  env: Env,
  ownerId: string,
  action: RateLimitAction
): Promise<Response | null> {
  try {
    const registry =
      env.CONVERSATION_REGISTRY.getByName(
        "primary"
      );

    const result =
      await registry.consumeRateLimit(
        ownerId,
        action
      );

    if (!result.allowed) {
      return rateLimitResponse(result);
    }

    return null;
  } catch {
    // Fail closed rather than allow
    // unrestricted resource consumption.

    return metadataError(
      "Resource protection temporarily unavailable",
      503
    );
  }
}

// ==========================================
// CONVERSATION SERIALIZER
// ==========================================

function publicConversation(
  conversation: {
    id: string;
    title: string;
    titleSource:
      | "default"
      | "generated"
      | "manual";
    archivedAt: number | null;
    createdAt: number;
    updatedAt: number;
  }
) {
  return {
    id: conversation.id,
    title: conversation.title,
    titleSource: conversation.titleSource,
    archivedAt: conversation.archivedAt,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
  };
}

// ==========================================
// BOUNDED REQUEST READER
// ==========================================

async function readBoundedText(
  request: Request,
  maxBytes: number
): Promise<string> {
  const length =
    request.headers.get("Content-Length");

  if (
    length !== null &&
    Number(length) > maxBytes
  ) {
    throw metadataError(
      "Request too large",
      413
    );
  }

  const reader =
    request.body?.getReader();

  if (!reader) {
    throw metadataError(
      "Request body required",
      400
    );
  }

  const decoder = new TextDecoder(
    "utf-8",
    {
      fatal: true,
      ignoreBOM: false,
    }
  );

  let totalBytes = 0;

  let body = "";

  try {
    while (true) {
      const { done, value } =
        await reader.read();

      if (done) {
        break;
      }

      totalBytes += value.byteLength;

      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => {});

        throw metadataError(
          "Request too large",
          413
        );
      }

      body += decoder.decode(
        value,
        {
          stream: true,
        }
      );
    }

    body += decoder.decode();

    return body;
  } catch (error) {
    if (error instanceof Response) {
      throw error;
    }

    throw metadataError(
      "Invalid request body",
      400
    );
  } finally {
    reader.releaseLock();
  }
}

// ==========================================
// JSON REQUEST READER
// ==========================================

async function readMetadataBody(
  request: Request
): Promise<unknown> {
  const contentType = request.headers
    .get("Content-Type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();

  if (contentType !== "application/json") {
    throw metadataError(
      "Expected JSON request",
      415
    );
  }

  const body = await readBoundedText(
    request,
    MAX_METADATA_BODY_BYTES
  );

  try {
    return JSON.parse(body);
  } catch {
    throw metadataError(
      "Invalid JSON request",
      400
    );
  }
}

// ==========================================
// MAIN WORKER
// ==========================================

export default {
  async fetch(
    request: Request,
    env: Env
  ): Promise<Response> {
    // Authenticate every incoming request.

    const identity = await authenticate(
      request,
      env as SecureEnv
    );

    if (!identity) {
      return metadataError(
        "Unauthorized",
        401
      );
    }

    const pathname =
      new URL(request.url).pathname;

    // WebSockets are not currently supported
    // by the AgentOS frontend.

    if (
      request.headers
        .get("Upgrade")
        ?.toLowerCase() === "websocket"
    ) {
      return metadataError(
        "WebSocket connections are not enabled",
        403
      );
    }

    // ======================================
    // CONVERSATION COLLECTION API
    // ======================================

    if (pathname === "/api/conversations") {
      const registry =
        env.CONVERSATION_REGISTRY.getByName(
          "primary"
        );

      // ------------------------------------
      // LIST CONVERSATIONS
      // ------------------------------------

      if (request.method === "GET") {
        const limited =
          await enforceRateLimit(
            env,
            identity.ownerId,
            "registry"
          );

        if (limited) {
          return limited;
        }

        try {
          const conversations =
            await registry.listConversations(
              identity.ownerId
            );

          return Response.json(
            {
              conversations:
                conversations.map(
                  publicConversation
                ),
            },
            {
              headers: NO_STORE_HEADERS,
            }
          );
        } catch {
          return metadataError(
            "Unable to load conversations",
            500
          );
        }
      }

      // ------------------------------------
      // CREATE CONVERSATION
      // ------------------------------------

      if (request.method === "POST") {
        if (!isSameOrigin(request)) {
          return metadataError(
            "Forbidden request origin",
            403
          );
        }

        try {
          const payload =
            await readMetadataBody(request);

          if (
            typeof payload !== "object" ||
            payload === null ||
            Array.isArray(payload)
          ) {
            return metadataError(
              "Invalid request body",
              400
            );
          }

          const data =
            payload as Record<string, unknown>;

          // Reject unauthorized fields.

          if (
            Object.keys(data).some(
              (key) => key !== "title"
            )
          ) {
            return metadataError(
              "Unsupported conversation properties",
              400
            );
          }

          const title =
            data.title === undefined
              ? "New conversation"
              : data.title;

          if (
            typeof title !== "string" ||
            title.trim().length === 0 ||
            title.trim().length >
              MAX_CONVERSATION_TITLE_LENGTH
          ) {
            return metadataError(
              "Invalid conversation title",
              400
            );
          }

          const limited =
            await enforceRateLimit(
              env,
              identity.ownerId,
              "create"
            );

          if (limited) {
            return limited;
          }

          const conversation =
            await registry.createConversation(
              identity.ownerId,
              title.trim()
            );

          return Response.json(
            {
              conversation:
                publicConversation(
                  conversation
                ),
            },
            {
              status: 201,
              headers: NO_STORE_HEADERS,
            }
          );
        } catch (error) {
          if (error instanceof Response) {
            return error;
          }

          return metadataError(
            "Unable to create conversation",
            500
          );
        }
      }

      return methodNotAllowed(
        "GET, POST"
      );
    }

    // ======================================
    // INDIVIDUAL CONVERSATION API
    // ======================================

    if (
      pathname.startsWith(
        "/api/conversations/"
      )
    ) {
      const conversationId =
        pathname.slice(
          "/api/conversations/".length
        );

      if (
        !CONVERSATION_ID_PATTERN.test(
          conversationId
        )
      ) {
        return metadataError(
          "Conversation not found",
          404
        );
      }

      if (request.method !== "PATCH") {
        return methodNotAllowed("PATCH");
      }

      if (!isSameOrigin(request)) {
        return metadataError(
          "Forbidden request origin",
          403
        );
      }

      try {
        const payload =
          await readMetadataBody(request);

        if (
          typeof payload !== "object" ||
          payload === null ||
          Array.isArray(payload)
        ) {
          return metadataError(
            "Invalid request body",
            400
          );
        }

        const data =
          payload as Record<string, unknown>;

        const keys =
          Object.keys(data);

        if (keys.length !== 1) {
          return metadataError(
            "Exactly one modification is permitted",
            400
          );
        }

        const registry =
          env.CONVERSATION_REGISTRY.getByName(
            "primary"
          );

        // ----------------------------------
        // ARCHIVE AND RESTORE
        // ----------------------------------

        if (keys[0] === "archived") {
          if (
            typeof data.archived !== "boolean"
          ) {
            return metadataError(
              "Invalid archive state",
              400
            );
          }

          const limited =
            await enforceRateLimit(
              env,
              identity.ownerId,
              "archive"
            );

          if (limited) {
            return limited;
          }

          const conversation =
            await registry.setArchived(
              identity.ownerId,
              conversationId,
              data.archived
            );

          if (!conversation) {
            return metadataError(
              "Conversation not found",
              404
            );
          }

          return Response.json(
            {
              conversation:
                publicConversation(
                  conversation
                ),
            },
            {
              headers: NO_STORE_HEADERS,
            }
          );
        }

        // ----------------------------------
        // MANUAL RENAMING
        // ----------------------------------

        if (keys[0] !== "title") {
          return metadataError(
            "Unsupported conversation modification",
            400
          );
        }

        if (
          typeof data.title !== "string" ||
          data.title.trim().length === 0 ||
          data.title.trim().length >
            MAX_CONVERSATION_TITLE_LENGTH
        ) {
          return metadataError(
            "Invalid conversation title",
            400
          );
        }

        const limited =
          await enforceRateLimit(
            env,
            identity.ownerId,
            "rename"
          );

        if (limited) {
          return limited;
        }

        const renamed =
          await registry.renameConversation(
            identity.ownerId,
            conversationId,
            data.title.trim()
          );

        if (!renamed) {
          return metadataError(
            "Conversation not found or archived",
            404
          );
        }

        const conversation =
          await registry.getConversation(
            identity.ownerId,
            conversationId
          );

        if (!conversation) {
          return metadataError(
            "Conversation not found",
            404
          );
        }

        return Response.json(
          {
            conversation:
              publicConversation(
                conversation
              ),
          },
          {
            headers: NO_STORE_HEADERS,
          }
        );
      } catch (error) {
        if (error instanceof Response) {
          return error;
        }

        return metadataError(
          "Unable to update conversation",
          500
        );
      }
    }

    // ======================================
    // SECURE AGENT ROUTING
    // ======================================

    if (pathname.startsWith("/agents/")) {
      const legacyPath =
        "/agents/assistant/qwen-test";

      if (
        request.method !== "GET" &&
        request.method !== "POST"
      ) {
        return methodNotAllowed(
          "GET, POST"
        );
      }

      let userMessage = "";

      let agentRequest = request;

      // ------------------------------------
      // VALIDATE CHAT SUBMISSIONS
      // ------------------------------------

      if (request.method === "POST") {
        if (!isSameOrigin(request)) {
          return metadataError(
            "Forbidden request origin",
            403
          );
        }

        const contentType =
          request.headers
            .get("Content-Type")
            ?.split(";")[0]
            .trim()
            .toLowerCase();

        if (contentType !== "text/plain") {
          return metadataError(
            "Expected plain text message",
            415
          );
        }

        try {
          userMessage =
            await readBoundedText(
              request,
              MAX_CHAT_BODY_BYTES
            );

          if (!userMessage.trim()) {
            return metadataError(
              "Message cannot be empty",
              400
            );
          }

          const headers =
            new Headers(request.headers);

          headers.delete("Content-Length");

          agentRequest = new Request(
            request.url,
            {
              method: "POST",
              headers,
              body: userMessage,
            }
          );
        } catch (error) {
          if (error instanceof Response) {
            return error;
          }

          return metadataError(
            "Invalid message",
            400
          );
        }
      }

      const action: RateLimitAction =
        request.method === "POST"
          ? "chat"
          : "history";

      // ------------------------------------
      // ORIGINAL CONVERSATION
      // ------------------------------------

      if (pathname === legacyPath) {
        const limited =
          await enforceRateLimit(
            env,
            identity.ownerId,
            action
          );

        if (limited) {
          return limited;
        }

        const response =
          await routeAgentRequest(
            agentRequest,
            env
          );

        return (
          response ??
          metadataError(
            "Agent not found",
            404
          )
        );
      }

      // ------------------------------------
      // VALIDATE REGISTERED CONVERSATIONS
      // ------------------------------------

      const match = pathname.match(
        /^\/agents\/assistant\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
      );

      if (!match) {
        return metadataError(
          "Agent not found",
          404
        );
      }

      const conversationId = match[1];

      const registry =
        env.CONVERSATION_REGISTRY.getByName(
          "primary"
        );

      let shouldGenerateTitle = false;

      // Verify conversation ownership.

      try {
        const conversation =
          await registry.getConversation(
            identity.ownerId,
            conversationId
          );

        if (
          !conversation ||
          conversation.archivedAt !== null
        ) {
          return metadataError(
            "Agent not found",
            404
          );
        }

        shouldGenerateTitle =
          request.method === "POST" &&
          conversation.titleSource ===
            "default";
      } catch {
        return metadataError(
          "Unable to verify conversation access",
          503
        );
      }

      // ------------------------------------
      // ENFORCE AI AND HISTORY RATE LIMITS
      // ------------------------------------

      const limited =
        await enforceRateLimit(
          env,
          identity.ownerId,
          action
        );

      if (limited) {
        return limited;
      }

      // AI inference happens only after
      // authentication, validation, ownership
      // verification and rate-limit enforcement.

      const agentResponse =
        await routeAgentRequest(
          agentRequest,
          env
        );

      if (!agentResponse) {
        return metadataError(
          "Agent not found",
          404
        );
      }

      if (
        !shouldGenerateTitle ||
        !agentResponse.ok ||
        !userMessage.trim()
      ) {
        return agentResponse;
      }

      // ------------------------------------
      // AUTOMATIC TITLE GENERATION
      // ------------------------------------

      try {
        const result =
          (
            await agentResponse.clone().json()
          ) as {
            status?: string;
            text?: string | null;
            reason?: string | null;
          };

        if (result.status !== "done") {
          return agentResponse;
        }

        const current =
          await registry.getConversation(
            identity.ownerId,
            conversationId
          );

        if (
          !current ||
          current.archivedAt !== null ||
          current.titleSource !== "default"
        ) {
          return agentResponse;
        }

        // Automatic title generation has
        // its own independent inference limit.

        const titleLimited =
          await enforceRateLimit(
            env,
            identity.ownerId,
            "title"
          );

        if (titleLimited) {
          // Never discard a successful AI
          // answer because naming was limited.

          return agentResponse;
        }

        const title =
          await generateConversationTitle(
            env.AI,
            userMessage,
            result.text ?? ""
          );

        await registry.setGeneratedTitle(
          identity.ownerId,
          conversationId,
          title
        );

        const updated =
          await registry.getConversation(
            identity.ownerId,
            conversationId
          );

        if (!updated) {
          return agentResponse;
        }

        return Response.json(
          {
            ...result,
            conversation:
              publicConversation(updated),
          },
          {
            headers: NO_STORE_HEADERS,
          }
        );
      } catch {
        // Preserve the successful chat response.

        return agentResponse;
      }
    }

    // ======================================
    // REJECT UNSUPPORTED API ROUTES
    // ======================================

    if (
      pathname === "/agents" ||
      pathname === "/api" ||
      pathname.startsWith("/api/")
    ) {
      return metadataError(
        "Not found",
        404
      );
    }

    // ======================================
    // STATIC FRONTEND
    // ======================================

    if (
      request.method === "GET" ||
      request.method === "HEAD"
    ) {
      return env.ASSETS.fetch(request);
    }

    return metadataError(
      "Not found",
      404
    );
  },
} satisfies ExportedHandler<Env>;

