import { AwsClient } from "aws4fetch";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { awsMcpRegion } from "./mcp-aws-endpoint";

export const AwsMcpCredentials = Schema.Struct({
  accessKeyId: Schema.Trim.check(Schema.isPattern(/^[A-Z0-9]{16,128}$/)),
  secretAccessKey: Schema.Trim.check(Schema.isPattern(/^[!-~]{8,128}$/)),
  sessionToken: Schema.optional(Schema.Trim.check(Schema.isPattern(/^[!-~]{8,16384}$/))),
});

export type AwsMcpCredentials = typeof AwsMcpCredentials.Type;

const Token = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.String.check(
      Schema.isPattern(/^[A-Za-z0-9._~+/-]+=*$/),
      Schema.isMaxLength(4096),
    ),
    expires_in: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 })),
    token_type: Schema.Literal("Bearer"),
  }),
);

function tokenError(status: number, errorType: string | null) {
  const code = errorType?.split(":", 1)[0];

  if (code === "ExpiredToken" || code === "ExpiredTokenException")
    return "The AWS session token expired. Replace the AWS credentials in Settings > Connections.";

  if ([400, 401, 403].includes(status))
    return `AWS refused the credentials (HTTP ${status}). Check the keys, session token and signin:CreateOAuth2Token permission.`;

  if (status === 429) return "AWS Sign-In rate limited the token request. Try again later.";

  return `AWS Sign-In did not issue an access token (HTTP ${status}).`;
}

export const RETRY_MS = 5_000;

function retryAfter(value: string | null) {
  if (value === null) return RETRY_MS;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();

  return Number.isFinite(ms) ? Math.min(60_000, Math.max(RETRY_MS, ms)) : RETRY_MS;
}

export async function mintAwsMcpToken(
  url: string,
  credentials: AwsMcpCredentials,
): Promise<
  | { accessToken: string; expiresAt: number; updatedAt: string }
  | { error: string; retryMs?: number }
> {
  const region = awsMcpRegion(url);

  if (!region) return { error: "AWS credentials require an HTTPS AWS MCP server URL." };
  const started = Date.now();

  try {
    const signer = new AwsClient({ ...credentials, region, service: "signin" });

    const signed = await signer.sign(
      `https://${region}.oauth.signin.aws/v1/token?x-amz-client-auth-method=iam`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "client_credentials",
          resource: "aws-mcp.amazonaws.com",
        }),
        aws: { allHeaders: true },
      },
    );

    const response = await fetch(signed, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});

      return {
        error: tokenError(response.status, response.headers.get("x-amzn-errortype")),
        ...((response.status === 429 || response.status >= 500) && {
          retryMs: retryAfter(response.headers.get("retry-after")),
        }),
      };
    }

    const token = Schema.decodeUnknownOption(Token)(await response.text());

    if (Option.isNone(token))
      return { error: "AWS Sign-In returned an invalid access token response." };
    const expiresAt = started + token.value.expires_in * 1000;

    const received = Date.now();

    if (expiresAt <= received)
      return { error: "The access token expired before AWS Sign-In finished." };

    return {
      accessToken: token.value.access_token,
      expiresAt,
      updatedAt: new Date(received).toISOString(),
    };
  } catch {
    return {
      error: "Could not request an access token from AWS Sign-In. Try again.",
      retryMs: RETRY_MS,
    };
  }
}
