import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  forwardJsonRpcMessage,
  parseMcpHttpBody,
  resolveMcpEndpoint,
  startStdioBridge,
} from '../dist/index.js';
import { parseCliArgs } from '../dist/cli.js';

async function withMockMcpServer(handler, fn) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      handler(req, res, body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('resolveMcpEndpoint normalizes base URL, /API, /API/v2, and /mcp', () => {
  assert.equal(resolveMcpEndpoint('http://127.0.0.1:9091'), 'http://127.0.0.1:9091/mcp');
  assert.equal(resolveMcpEndpoint('http://127.0.0.1:9091/'), 'http://127.0.0.1:9091/mcp');
  assert.equal(resolveMcpEndpoint('http://127.0.0.1:9091/API'), 'http://127.0.0.1:9091/mcp');
  assert.equal(resolveMcpEndpoint('http://127.0.0.1:9091/API/v2'), 'http://127.0.0.1:9091/mcp');
  assert.equal(resolveMcpEndpoint('http://127.0.0.1:9091/mcp'), 'http://127.0.0.1:9091/mcp');
  assert.equal(resolveMcpEndpoint('127.0.0.1:9091'), 'http://127.0.0.1:9091/mcp');
});

test('parseCliArgs reads flags and env vars', () => {
  const fromEnv = parseCliArgs([], {
    APARSER_URL: 'http://10.0.0.2:9091',
    APARSER_PASSWORD: 'secret',
    APARSER_AUTH_HEADER: 'x-api-key',
    APARSER_TIMEOUT_MS: '45000',
  });
  assert.equal(fromEnv.url, 'http://10.0.0.2:9091/mcp');
  assert.equal(fromEnv.password, 'secret');
  assert.equal(fromEnv.authHeader, 'x-api-key');
  assert.equal(fromEnv.timeoutMs, 45000);

  const fromFlags = parseCliArgs(
    ['--url', 'http://127.0.0.1:9091/API', '--password=pw2', '--timeout', '5000'],
    {}
  );
  assert.equal(fromFlags.url, 'http://127.0.0.1:9091/mcp');
  assert.equal(fromFlags.password, 'pw2');
  assert.equal(fromFlags.authHeader, 'bearer');
  assert.equal(fromFlags.timeoutMs, 5000);
});

test('parseMcpHttpBody parses both plain JSON and SSE frames', () => {
  const json = parseMcpHttpBody('application/json', '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}');
  assert.equal(json.length, 1);
  assert.deepEqual(json[0].result, { ok: true });

  const sse = parseMcpHttpBody(
    'text/event-stream',
    'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\ndata: [DONE]\n'
  );
  assert.equal(sse.length, 1);
  assert.equal(sse[0].id, 2);
});

test('stdio bridge forwards initialize, notifications, tools/list, tools/call and never calls /auth', async () => {
  const seen = [];
  await withMockMcpServer(
    (req, res, body) => {
      seen.push({ url: req.url, auth: req.headers.authorization, apiKey: req.headers['x-api-key'], body });
      const msg = JSON.parse(body);
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26' } }));
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'aparser_server_info' }] } })}\n\n`);
        return;
      }
      if (msg.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"ok":1}' }] } }));
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      const input = new PassThrough();
      const output = new PassThrough();
      const lines = [];
      output.setEncoding('utf8');
      output.on('data', (chunk) => {
        for (const l of chunk.split('\n')) {
          if (l.trim()) lines.push(JSON.parse(l));
        }
      });

      const done = startStdioBridge(
        { url: baseUrl, password: 'my-webui-password' },
        { input, output }
      );

      input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
      input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      input.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
      input.write('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"aparser_server_info","arguments":{}}}\n');
      input.end();
      await done;

      assert.equal(lines.length, 3);
      assert.equal(lines.find((r) => r.id === 1).result.protocolVersion, '2025-03-26');
      assert.equal(lines.find((r) => r.id === 2).result.tools[0].name, 'aparser_server_info');
      assert.equal(lines.find((r) => r.id === 3).result.content[0].text, '{"ok":1}');
      assert.ok(seen.every((s) => s.url === '/mcp'));
      assert.ok(seen.every((s) => s.auth === 'Bearer my-webui-password'));
    }
  );
});

test('forwardJsonRpcMessage maps 401 AUTH_REQUIRED and 403 LICENSE_REQUIRED / JS_EDITOR_DISABLED cleanly', async () => {
  await withMockMcpServer(
    (req, res) => {
      if (req.headers['x-api-key'] === 'pro-pass') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: 0, code: 'LICENSE_REQUIRED', msg: 'Enterprise license required' }));
        return;
      }
      if (req.headers.authorization === 'Bearer js-disabled') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          error: { code: -32003, message: 'JS editor disabled', data: { code: 'JS_EDITOR_DISABLED' } },
        }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: 0, code: 'AUTH_REQUIRED', msg: 'Auth failed' }));
    },
    async (baseUrl) => {
      const unauth = await forwardJsonRpcMessage(
        { jsonrpc: '2.0', id: 7, method: 'tools/list' },
        { url: baseUrl, password: 'bad' }
      );
      assert.equal(unauth[0].error.code, -32001);
      assert.equal(unauth[0].error.data.code, 'AUTH_REQUIRED');

      const pro = await forwardJsonRpcMessage(
        { jsonrpc: '2.0', id: 8, method: 'tools/list' },
        { url: baseUrl, password: 'pro-pass', authHeader: 'x-api-key' }
      );
      assert.equal(pro[0].error.code, -32003);
      assert.equal(pro[0].error.data.code, 'LICENSE_REQUIRED');

      const jsDisabled = await forwardJsonRpcMessage(
        { jsonrpc: '2.0', id: 9, method: 'tools/call' },
        { url: baseUrl, password: 'js-disabled' }
      );
      assert.equal(jsDisabled[0].error.code, -32003);
      assert.equal(jsDisabled[0].error.data.code, 'JS_EDITOR_DISABLED');
    }
  );
});

test('parseCliArgs defaults timeoutMs to 0 (no timeout) and accepts explicit 0 or positive ms', () => {
  assert.equal(parseCliArgs([], {}).timeoutMs, 0);
  assert.equal(parseCliArgs(['--timeout', '0'], { APARSER_TIMEOUT_MS: '5000' }).timeoutMs, 0);
  assert.equal(parseCliArgs(['--timeout=7500'], {}).timeoutMs, 7500);
  assert.equal(parseCliArgs([], { APARSER_TIMEOUT_MS: '0' }).timeoutMs, 0);
});

test('forwardJsonRpcMessage aborts upstream TCP socket on timeoutMs and returns REQUEST_TIMEOUT', async () => {
  let serverSocketClosed = false;
  await withMockMcpServer(
    (req, res) => {
      res.on('close', () => {
        if (!res.writableEnded) serverSocketClosed = true;
      });
      // Intentionally hold open until client aborts
    },
    async (baseUrl) => {
      const t0 = Date.now();
      const responses = await forwardJsonRpcMessage(
        {
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: { name: 'aparser_requests_batch', arguments: {} },
        },
        { url: baseUrl, password: 'pw', timeoutMs: 120 }
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 2000, `expected quick abort, took ${elapsed}ms`);
      assert.equal(responses.length, 1);
      assert.equal(responses[0].id, 42);
      assert.equal(responses[0].error.data.code, 'REQUEST_TIMEOUT');
      assert.match(responses[0].error.message, /timed out after 120ms/i);
      for (let i = 0; i < 40 && !serverSocketClosed; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(serverSocketClosed, true, 'upstream HTTP socket must close on timeout');
    }
  );
});

test('startStdioBridge aborts in-flight HTTP request immediately on MCP notifications/cancelled', async () => {
  let serverStarted = false;
  let serverSocketClosed = false;
  await withMockMcpServer(
    (_req, res) => {
      serverStarted = true;
      res.on('close', () => {
        if (!res.writableEnded) serverSocketClosed = true;
      });
      // Hold request open until cancelled
    },
    async (baseUrl) => {
      const input = new PassThrough();
      const output = new PassThrough();
      const lines = [];
      output.setEncoding('utf8');
      output.on('data', (chunk) => {
        for (const l of chunk.split('\n')) {
          if (l.trim()) lines.push(JSON.parse(l));
        }
      });

      const done = startStdioBridge({ url: baseUrl, password: 'pw' }, { input, output });
      input.write('{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"aparser_requests_run","arguments":{}}}\n');
      for (let i = 0; i < 40 && !serverStarted; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(serverStarted, true);

      input.write('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":99,"reason":"user abort"}}\n');
      for (let i = 0; i < 40 && !serverSocketClosed; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(serverSocketClosed, true, 'upstream HTTP socket must close on notifications/cancelled');

      input.end();
      await done;
      assert.equal(lines.length, 0, 'cancelled MCP request must not emit a response');
    }
  );
});
