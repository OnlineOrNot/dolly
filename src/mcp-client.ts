import {
  Client,
  type PriorDiscovery,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { JsonObject } from "./mcp-codemode";

export type { PriorDiscovery };

export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const REQUEST_TIMEOUT_MS = 60_000;

const PROBE_TIMEOUT_MS = 10_000;

const TOO_LARGE = `MCP server response exceeded ${MAX_RESPONSE_BYTES / 1024 / 1024} MiB`;

export const MCP_USER_AGENT = "Dolly-MCP-Client/1";

export function withUserAgent(headers?: HeadersInit) {
  const merged = new Headers(headers);

  if (!merged.has("user-agent")) merged.set("user-agent", MCP_USER_AGENT);

  return merged;
}

export class McpHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export const ToolsPage = Schema.Struct({
  tools: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.optional(Schema.String),
        inputSchema: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
  nextCursor: Schema.optional(Schema.String),
});

export type ListedTool = NonNullable<typeof ToolsPage.Type.tools>[number];

const ContentBlock = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("image"), data: Schema.String, mimeType: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("resource"),
    resource: Schema.Struct({
      uri: Schema.optional(Schema.String),
      mimeType: Schema.optional(Schema.String),
      text: Schema.optional(Schema.String),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("resource_link"),
    uri: Schema.String,
    name: Schema.optional(Schema.String),
  }),

  Schema.Struct({ type: Schema.String }),
]);

export const CallToolResult = Schema.Struct({
  content: Schema.optional(Schema.Array(ContentBlock)),
  structuredContent: Schema.optional(Schema.Unknown),
  isError: Schema.optional(Schema.Boolean),
});

const ToolsPageStandard = Schema.toStandardSchemaV1(ToolsPage);

function bounded(response: Response, overflow: () => void) {
  if (!response.body) return response;
  let size = 0;

  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;

        if (size <= MAX_RESPONSE_BYTES) return controller.enqueue(chunk);
        controller.error(new Error(TOO_LARGE));
        overflow();
      },
    }),
  );

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function guardedFetch(overflow: () => void, pinnedUrl?: string) {
  return async (input: string | URL, init?: RequestInit) => {
    if (pinnedUrl && new URL(input).href !== pinnedUrl)
      throw new Error("The AWS MCP request did not target its configured endpoint");

    if ((init?.method ?? "GET").toUpperCase() === "GET")
      return new Response(null, { status: 405, statusText: "Method Not Allowed" });
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

    const response = await fetch(input, {
      ...init,
      headers: withUserAgent(init?.headers),
      redirect: "manual",
      signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });

    if (pinnedUrl && response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      throw new Error("The AWS MCP server redirected the request; Dolly did not follow it");
    }

    return bounded(response, overflow);
  };
}

function explain(cause: unknown) {
  if (cause instanceof SdkHttpError && (cause.status === 401 || cause.status === 403))
    return new McpHttpError(
      `MCP server refused the credentials (HTTP ${cause.status}); reconnect it in Settings > Connections`,
      cause.status,
    );

  if (cause instanceof SdkHttpError)
    return new McpHttpError(`MCP server answered HTTP ${cause.status}`, cause.status);

  return cause instanceof Error ? cause : new Error(String(cause));
}

export interface McpSession {
  readonly era: "modern" | "legacy";

  readonly prior: PriorDiscovery;

  listTools(cursor?: string): Promise<typeof ToolsPage.Type>;

  callTool(
    name: string,
    args: JsonObject,
    definition?: { inputSchema?: JsonObject },
  ): Promise<typeof CallToolResult.Type>;
  close(terminate?: boolean): void;
}

function newClient() {
  return new Client(
    { name: "Dolly", version: "1" },
    {
      capabilities: {},
      versionNegotiation: { mode: "auto", probe: { timeoutMs: PROBE_TIMEOUT_MS } },

      inputRequired: { autoFulfill: false },
    },
  );
}

async function connect(
  url: string,
  headers: Record<string, string>,
  prior?: PriorDiscovery,
  pinEndpoint?: boolean,
) {
  const state = { overflowed: false };
  const client = newClient();

  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers, redirect: "manual" },
    fetch: guardedFetch(
      () => {
        state.overflowed = true;
        void client.close().catch(() => {});
      },
      pinEndpoint ? url : undefined,
    ),

    redirectPolicy: "follow",

    reconnectionOptions: {
      maxReconnectionDelay: 0,
      initialReconnectionDelay: 0,
      reconnectionDelayGrowFactor: 1,
      maxRetries: 0,
    },
  });

  try {
    await client.connect(transport, { timeout: REQUEST_TIMEOUT_MS, prior });
  } catch (error) {
    void client.close().catch(() => {});
    throw state.overflowed ? new Error(TOO_LARGE) : error;
  }

  return { client, transport, state };
}

const RejectedEra = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({ code: Schema.Literal(ProtocolErrorCode.UnsupportedProtocolVersion) }),
  }),
);

function rejectsEra(cause: unknown): cause is Error {
  if (cause instanceof ProtocolError)
    return cause.code === ProtocolErrorCode.UnsupportedProtocolVersion;

  return (
    cause instanceof SdkHttpError &&
    cause.status === 400 &&
    Option.isSome(Schema.decodeUnknownOption(RejectedEra)(cause.data.text))
  );
}

function retryAsLegacy(cause: unknown): cause is SdkError {
  if (cause instanceof SdkHttpError) return cause.status === 403;

  return cause instanceof SdkError && cause.code === SdkErrorCode.RequestTimeout;
}

function maskBearer(value: Schema.Json, token: string): Schema.Json {
  if (Predicate.isString(value)) return value.replaceAll(token, "[redacted]");

  if (Array.isArray(value)) return value.map((item) => maskBearer(item, token));

  if (value !== null && !Predicate.isNumber(value) && !Predicate.isBoolean(value))
    return Object.fromEntries(
      Object.entries<Schema.Json>(value).map(([key, item]) => [
        key.replaceAll(token, "[redacted]"),
        maskBearer(item, token),
      ]),
    );

  return value;
}

export async function openMcpSession(
  url: string,
  headers: Record<string, string>,
  prior?: PriorDiscovery,
  forget?: () => void,
  pinEndpoint?: boolean,
): Promise<McpSession> {
  const token = pinEndpoint ? headers.Authorization?.slice("Bearer ".length) : undefined;

  const safeError = (cause: unknown) => {
    const error = explain(cause);

    return token && !(error instanceof McpHttpError)
      ? new Error(error.message.replaceAll(token, "[redacted]"))
      : error;
  };

  let opened: Awaited<ReturnType<typeof connect>>;

  try {
    opened = await connect(url, headers, prior, pinEndpoint).catch(async (error) => {
      if (prior) return connect(url, headers, undefined, pinEndpoint);

      if (retryAsLegacy(error)) return connect(url, headers, { kind: "legacy" }, pinEndpoint);
      throw error;
    });
  } catch (error) {
    throw safeError(error);
  }

  const { client, transport, state } = opened;

  const failure = (cause: unknown) => {
    if (rejectsEra(cause)) forget?.();

    return state.overflowed ? new Error(TOO_LARGE) : safeError(cause);
  };

  const discover = client.getDiscoverResult();
  const era = client.getProtocolEra() === "modern" ? "modern" : "legacy";

  return {
    era,
    prior: era === "modern" && discover ? { kind: "modern", discover } : { kind: "legacy" },

    async listTools(cursor) {
      try {
        const page = await client.request(
          { method: "tools/list", params: cursor === undefined ? {} : { cursor } },
          ToolsPageStandard,
          { timeout: REQUEST_TIMEOUT_MS },
        );

        return token
          ? {
              ...page,
              tools: Schema.decodeUnknownSync(ToolsPage)({
                tools:
                  page.tools === undefined
                    ? undefined
                    : maskBearer(Schema.decodeUnknownSync(Schema.Json)(page.tools), token),
              }).tools,
            }
          : page;
      } catch (error) {
        throw failure(error);
      }
    },

    async callTool(name, args, definition) {
      let result: unknown;

      try {
        result = await client.callTool(
          { name, arguments: args },
          {
            timeout: REQUEST_TIMEOUT_MS,
            toolDefinition: {
              name,
              inputSchema: { type: "object", ...definition?.inputSchema },
            },
          },
        );
      } catch (error) {
        throw failure(error);
      }

      const decoded = Schema.decodeUnknownOption(CallToolResult)(
        token ? maskBearer(Schema.decodeUnknownSync(Schema.Json)(result), token) : result,
      );

      if (Option.isNone(decoded))
        throw new Error("MCP server returned an invalid tools/call result");

      return decoded.value;
    },

    close(terminate = true) {
      void (terminate && transport.sessionId ? transport.terminateSession() : Promise.resolve())
        .catch(() => {})
        .finally(() => void client.close().catch(() => {}));
    },
  };
}
