import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startHttpServer, type HttpServerProcess } from "./test-support/http-server.js";

// Black-box tests over the real HTTP transport. The session-termination contract in
// MCP's Streamable HTTP spec is a status-code contract, so it can only be verified
// against an actual server socket — not by unit-testing SessionRegistry in isolation.
//
// Spec (2025-06-18, Session Management):
//   3. "The server MAY terminate the session at any time, after which it MUST respond
//       to requests containing that session ID with HTTP 404 Not Found."
//   4. "When a client receives HTTP 404 in response to a request containing an
//       Mcp-Session-Id, it MUST start a new session by sending a new InitializeRequest
//       without a session ID attached."
// 404 is therefore the *only* signal that tells a client to re-initialize. A server
// that answers a terminated session with 400 leaves the client with no defined
// recovery path, and the connector stays down until a human reconnects it.

// The server takes a free port from the OS, so overlapping runs never share one.
let BASE: string;
let MCP: string;
const UNKNOWN_SESSION = "00000000-0000-4000-8000-000000000000";

let server: HttpServerProcess;

const initializeBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "session-contract-test", version: "1.0.0" }
  }
};

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream"
};

before(async () => {
  server = await startHttpServer({
    env: {
      ...process.env,
      MCP_OAUTH_ENABLE: "false",
      MCP_HTTP_MAX_BODY_BYTES: '1024',
      // Never contacted: no test here invokes a tool.
      BOOKSTACK_BASE_URL: "http://127.0.0.1:9/unused",
      BOOKSTACK_TOKEN_ID: "test",
      BOOKSTACK_TOKEN_SECRET: "test"
    }
  });
  BASE = server.base;
  MCP = `${BASE}/mcp`;
});

after(async () => {
  await server?.stop();
});

describe("Streamable HTTP session contract", () => {
  test('oversized MCP bodies return 413 and malformed JSON returns 400', async () => {
    for (const [body, status] of [['x'.repeat(1025), 413], ['{', 400]] as const) {
      const response = await fetch(MCP, { method: 'POST', headers: MCP_HEADERS, body });
      assert.equal(response.status, status);
      const error = await response.json() as any;
      assert.ok(error.error.message);
    }
    const health = await fetch(`${BASE}/health`);
    assert.equal(health.status, 200, 'oversized requests must not stop the server');
    await health.text();
  });
  test("initialize issues a session id", async () => {
    const res = await fetch(MCP, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(initializeBody)
    });
    await res.text();
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("mcp-session-id"), "expected an Mcp-Session-Id header");
  });

  // Spec §3: a session the server no longer holds MUST answer 404, not 400.
  // This is the case produced in production by the idle sweep and by any restart,
  // since sessions live only in process memory.
  for (const method of ["POST", "GET", "DELETE"] as const) {
    test(`${method} with a terminated session id answers 404 Not Found`, async () => {
      const res = await fetch(MCP, {
        method,
        headers: {
          ...MCP_HEADERS,
          "Mcp-Session-Id": UNKNOWN_SESSION
        },
        ...(method === "POST"
          ? { body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) }
          : {})
      });
      const body = await res.text();

      assert.equal(
        res.status,
        404,
        `${method} returned ${res.status}; spec §3 requires 404 so the client re-initializes. Body: ${body}`
      );
    });
  }

  test("terminated session error uses JSON-RPC code -32001", async () => {
    const res = await fetch(MCP, {
      method: "POST",
      headers: { ...MCP_HEADERS, "Mcp-Session-Id": UNKNOWN_SESSION },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })
    });
    const body = (await res.json()) as { error?: { code?: number } };
    assert.equal(body.error?.code, -32001, "expected -32001 Session not found, matching the MCP SDK");
  });

  // Spec §2: 400 stays correct for a non-initialize request carrying NO session header.
  test("request without a session id still answers 400 Bad Request", async () => {
    const res = await fetch(MCP, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" })
    });
    await res.text();
    assert.equal(res.status, 400);
  });
});
