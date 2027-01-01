import { AwsClient } from "aws4fetch";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const AwsMcpCredentials = Schema.Struct({
  accessKeyId: Schema.Trim.check(Schema.isPattern(/^[A-Z0-9]{16,128}$/)),
  secretAccessKey: Schema.Trim.check(Schema.isPattern(/^[!-~]{8,128}$/)),
  sessionToken: Schema.optional(Schema.Trim.check(Schema.isPattern(/^[!-~]{8,16384}$/))),
});

export type AwsMcpCredentials = typeof AwsMcpCredentials.Type;

export function awsMcpRegion(url: string) {
  return /^https:\/\/aws-mcp\.([a-z]{2}(?:-[a-z]+)+-[1-9]\d*)\.api\.aws\/mcp$/.exec(url)?.[1];
}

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

export async function mintAwsMcpToken(
  url: string,
  credentials: AwsMcpCredentials,
): Promise<{ accessToken: string; expiresAt: number; updatedAt: string } | { error: string }> {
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

      return { error: tokenError(response.status, response.headers.get("x-amzn-errortype")) };
    }

    const token = Schema.decodeUnknownOption(Token)(await response.text());

    if (Option.isNone(token))
      return { error: "AWS Sign-In returned an invalid access token response." };
    const expiresAt = started + token.value.expires_in * 1000;

    if (expiresAt <= Date.now())
      return { error: "The access token expired before AWS Sign-In finished." };

    return {
      accessToken: token.value.access_token,
      expiresAt,
      updatedAt: new Date(started).toISOString(),
    };
  } catch {
    return { error: "Could not request an access token from AWS Sign-In. Try again." };
  }
}
