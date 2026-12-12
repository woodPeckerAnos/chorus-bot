import type { TransportConfig } from "@chorus-bot/contracts";
import { describe, expect, it } from "vitest";

import {
  collectEnvVars,
  redactSecrets,
  resolveEnvRecord,
  resolveEnvString,
  resolveTransportEnv,
} from "../env-placeholder.js";

const env = {
  TAVILY_API_KEY: "tvly-super-secret",
  EMPTY_KEY: "",
  OTHER: "plain",
} as const;

describe("resolveEnvString", () => {
  it("substitutes placeholders and reports only variable names", () => {
    const resolved = resolveEnvString("Bearer ${TAVILY_API_KEY}", env);

    expect(resolved.value).toBe("Bearer tvly-super-secret");
    expect(resolved.requiredVars).toEqual(["TAVILY_API_KEY"]);
    expect(resolved.missingVars).toEqual([]);
  });

  it("treats unset and blank variables as missing and substitutes an empty string", () => {
    const resolved = resolveEnvString("${NOPE}/${EMPTY_KEY}", env);

    expect(resolved.value).toBe("/");
    expect(resolved.requiredVars).toEqual(["NOPE", "EMPTY_KEY"]);
    expect(resolved.missingVars).toEqual(["NOPE", "EMPTY_KEY"]);
  });

  it("collects unique names in first-seen order", () => {
    expect(collectEnvVars("${B} ${A} ${B} $C {D}")).toEqual(["B", "A"]);
  });
});

describe("resolveEnvRecord", () => {
  it("resolves every value and unions required/missing names", () => {
    const resolved = resolveEnvRecord(
      { Authorization: "Bearer ${TAVILY_API_KEY}", "X-Trace": "${MISSING}" },
      env,
    );

    expect(resolved.value).toEqual({
      Authorization: "Bearer tvly-super-secret",
      "X-Trace": "",
    });
    expect(resolved.requiredVars).toEqual(["TAVILY_API_KEY", "MISSING"]);
    expect(resolved.missingVars).toEqual(["MISSING"]);
  });
});

describe("resolveTransportEnv", () => {
  it("resolves stdio command, args and child env", () => {
    const transport: TransportConfig = {
      type: "mcp_stdio",
      command: "${OTHER}-runner",
      args: ["--token", "${TAVILY_API_KEY}"],
      env: { REPLICATE_API_TOKEN: "${REPLICATE_API_TOKEN}" },
      allowedTools: ["generate_image"],
    };

    const resolved = resolveTransportEnv(transport, env);

    expect(resolved.transport).toEqual({
      ...transport,
      command: "plain-runner",
      args: ["--token", "tvly-super-secret"],
      env: { REPLICATE_API_TOKEN: "" },
    });
    expect(resolved.requiredEnvVars).toEqual(["OTHER", "TAVILY_API_KEY", "REPLICATE_API_TOKEN"]);
    expect(resolved.missingEnvVars).toEqual(["REPLICATE_API_TOKEN"]);
  });

  it("resolves http endpoint and headers", () => {
    const transport: TransportConfig = {
      type: "mcp_streamable_http",
      endpoint: "https://mcp.example.test/mcp?key=${TAVILY_API_KEY}",
      headers: { Authorization: "Bearer ${TAVILY_API_KEY}" },
      allowedTools: ["search"],
    };

    const resolved = resolveTransportEnv(transport, env);

    expect(resolved.transport).toMatchObject({
      endpoint: "https://mcp.example.test/mcp?key=tvly-super-secret",
      headers: { Authorization: "Bearer tvly-super-secret" },
    });
    expect(resolved.requiredEnvVars).toEqual(["TAVILY_API_KEY"]);
    expect(resolved.missingEnvVars).toEqual([]);
  });

  it("leaves local_ts transports untouched", () => {
    const transport: TransportConfig = {
      type: "local_ts",
      handlerKey: "handler",
      allowedTools: ["sleep"],
    };

    expect(resolveTransportEnv(transport, env)).toEqual({
      transport,
      requiredEnvVars: [],
      missingEnvVars: [],
    });
  });
});

describe("redactSecrets", () => {
  it("masks bearer tokens, key-like query parameters and key prefixes", () => {
    const text = [
      "Authorization: Bearer abcdefghijklmnop",
      "GET https://mcp.test/mcp?apiKey=tvly-super-secret&x=1",
      "token sk-1234567890abcdef",
    ].join(" | ");

    const redacted = redactSecrets(text);

    expect(redacted).not.toContain("abcdefghijklmnop");
    expect(redacted).not.toContain("tvly-super-secret");
    expect(redacted).not.toContain("1234567890abcdef");
    expect(redacted).toContain("Bearer ***");
  });
});
