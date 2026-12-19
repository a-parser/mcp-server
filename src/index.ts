import http from 'node:http';
import https from 'node:https';
import type { Readable, Writable } from 'node:stream';

export interface McpBridgeOptions {
  /** Base A-Parser URL (e.g. http://127.0.0.1:9091) or full /mcp URL. */
  url: string;
  /** Standard A-Parser WebUI password (Enterprise license required). */
  password: string;
  /** Header used to pass the A-Parser password. Default: 'bearer'. */
  authHeader?: 'bearer' | 'x-api-key';
  /** Per-request HTTP timeout in milliseconds. 0 or omitted = no timeout (default: 0). */
  timeoutMs?: number;
  /** Optional external AbortSignal (e.g. MCP cancellation / extra.signal). */
  signal?: AbortSignal;
  /** Optional custom fetch implementation (useful for tests). */
  fetchImpl?: typeof fetch;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/**
 * Normalize an A-Parser URL into its Streamable HTTP `/mcp` endpoint.
 */
export function resolveMcpEndpoint(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return 'http://127.0.0.1:9091/mcp';
  }
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  const parsed = new URL(withScheme);
  const path = parsed.pathname.replace(/\/+$/, '');
  if (path.endsWith('/mcp')) {
    parsed.pathname = path;
  } else if (path.endsWith('/API/v2')) {
    parsed.pathname = `${path.slice(0, -7)}/mcp`;
  } else if (path.endsWith('/API')) {
    parsed.pathname = `${path.slice(0, -4)}/mcp`;
  } else {
    parsed.pathname = `${path}/mcp`;
  }
  return parsed.toString();
}

/**
 * Parse a Streamable HTTP response body (plain JSON or SSE `data:` frames).
 */
export function parseMcpHttpBody(
  contentType: string,
  text: string
): JsonRpcResponse[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }

  if (contentType.toLowerCase().includes('text/event-stream')) {
    const out: JsonRpcResponse[] = [];
    let dataLines: string[] = [];
    const flush = () => {
      if (dataLines.length === 0) {
        return;
      }
      const raw = dataLines.join('\n').trim();
      dataLines = [];
      if (!raw || raw === '[DONE]') {
        return;
      }
      const parsed = JSON.parse(raw) as JsonRpcResponse | JsonRpcResponse[];
      if (Array.isArray(parsed)) {
        out.push(...parsed);
      } else {
        out.push(parsed);
      }
    };

    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      } else if (line === '') {
        flush();
      }
    }
    flush();
    return out;
  }

  const parsed = JSON.parse(trimmed) as JsonRpcResponse | JsonRpcResponse[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

function makeErrorResponse(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

interface RawHttpResponse {
  status: number;
  ok: boolean;
  contentType: string;
  bodyText: string;
}

/**
 * Send POST via Node's native http/https with no implicit headersTimeout/bodyTimeout
 * (Node's global fetch/undici caps headersTimeout at 300s by default), while still
 * supporting immediate TCP teardown via AbortSignal.
 */
function postViaNodeHttp(
  endpoint: string,
  headers: Record<string, string>,
  payload: string,
  signal: AbortSignal
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(endpoint);
    const transport = parsedUrl.protocol === 'https:' ? https : http;
    const bodyBuf = Buffer.from(payload, 'utf8');

    const req = transport.request(
      parsedUrl,
      {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': String(bodyBuf.length),
        },
        timeout: 0,
        signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const rawCt = res.headers['content-type'];
          const contentType = Array.isArray(rawCt) ? rawCt.join(', ') : (rawCt ?? '');
          resolve({
            status,
            ok: status >= 200 && status < 300,
            contentType,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );

    req.setTimeout(0);
    req.on('error', reject);
    req.write(bodyBuf);
    req.end();
  });
}

/**
 * Forward a single JSON-RPC 2.0 message to A-Parser `/mcp`.
 */
export async function forwardJsonRpcMessage(
  message: JsonRpcRequest,
  options: McpBridgeOptions
): Promise<JsonRpcResponse[]> {
  const endpoint = resolveMcpEndpoint(options.url);
  const rawTimeout = options.timeoutMs ?? 0;
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 0;
  const hasId = message.id !== undefined;
  const responseId = message.id ?? null;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (options.password) {
    if (options.authHeader === 'x-api-key') {
      headers['X-API-Key'] = options.password;
    } else {
      headers.Authorization = `Bearer ${options.password}`;
    }
  }

  const controller = new AbortController();
  let timedOut = false;
  let externallyCancelled = false;
  const externalSignal = options.signal;

  const onExternalAbort = () => {
    externallyCancelled = true;
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      return [];
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
        }, timeoutMs)
      : undefined;

  let res: RawHttpResponse;
  try {
    const payload = JSON.stringify(message);
    if (options.fetchImpl) {
      const fetchRes = await options.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal,
      });
      const contentType = fetchRes.headers.get('content-type') ?? '';
      const bodyText = await fetchRes.text();
      res = {
        status: fetchRes.status,
        ok: fetchRes.ok,
        contentType,
        bodyText,
      };
    } else {
      res = await postViaNodeHttp(endpoint, headers, payload, controller.signal);
    }
  } catch (err) {
    if (externallyCancelled || !hasId) {
      return [];
    }
    if (timedOut) {
      return [
        makeErrorResponse(
          responseId,
          -32000,
          `A-Parser MCP request timed out after ${timeoutMs}ms`,
          { code: 'REQUEST_TIMEOUT', timeoutMs }
        ),
      ];
    }
    const detail = err instanceof Error ? err.message : String(err);
    return [
      makeErrorResponse(
        responseId,
        -32000,
        `Failed to reach A-Parser MCP endpoint (${endpoint}): ${detail}`
      ),
    ];
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  if (res.status === 202 || res.status === 204) {
    return [];
  }

  const { contentType, bodyText } = res;

  if (!res.ok) {
    if (!hasId) {
      return [];
    }
    try {
      const parsed = parseMcpHttpBody(contentType, bodyText);
      if (parsed.length > 0 && parsed[0]?.error) {
        return parsed.map((entry) => ({
          ...entry,
          id: entry.id ?? responseId,
        }));
      }
      const rawObj = JSON.parse(bodyText) as {
        code?: string;
        msg?: string;
        message?: string;
      };
      const codeNum =
        res.status === 401 ? -32001 : res.status === 403 ? -32003 : -32000;
      return [
        makeErrorResponse(
          responseId,
          codeNum,
          rawObj.msg ?? rawObj.message ?? `HTTP ${res.status}`,
          rawObj.code ? { httpStatus: res.status, code: rawObj.code } : { httpStatus: res.status }
        ),
      ];
    } catch {
      return [
        makeErrorResponse(
          responseId,
          -32000,
          `A-Parser MCP returned HTTP ${res.status}: ${bodyText.slice(0, 300)}`,
          { httpStatus: res.status }
        ),
      ];
    }
  }

  if (!bodyText.trim()) {
    return [];
  }

  try {
    return parseMcpHttpBody(contentType, bodyText);
  } catch (err) {
    if (!hasId) {
      return [];
    }
    const detail = err instanceof Error ? err.message : String(err);
    return [
      makeErrorResponse(
        responseId,
        -32700,
        `Invalid response from A-Parser MCP: ${detail}`
      ),
    ];
  }
}

/**
 * Run a newline-delimited JSON-RPC 2.0 stdio bridge to A-Parser `/mcp`.
 */
export function startStdioBridge(
  options: McpBridgeOptions,
  streams: { input: Readable; output: Writable; stderr?: Writable } = {
    input: process.stdin,
    output: process.stdout,
    stderr: process.stderr,
  }
): Promise<void> {
  return new Promise((resolve) => {
    let buffer = '';
    const pending = new Set<Promise<void>>();
    const inFlight = new Map<string | number, AbortController>();

    const writeResponse = (resp: JsonRpcResponse) => {
      streams.output.write(`${JSON.stringify(resp)}\n`);
    };

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }

      let parsed: JsonRpcRequest | JsonRpcRequest[];
      try {
        parsed = JSON.parse(trimmed) as JsonRpcRequest | JsonRpcRequest[];
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        writeResponse(makeErrorResponse(null, -32700, `Parse error: ${detail}`));
        return;
      }

      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item.method === 'notifications/cancelled') {
          const cancelParams =
            item.params && typeof item.params === 'object'
              ? (item.params as { requestId?: string | number })
              : undefined;
          const requestId = cancelParams?.requestId;
          if (requestId !== undefined) {
            const active = inFlight.get(requestId);
            if (active) {
              inFlight.delete(requestId);
              active.abort(new Error('Cancelled by MCP client'));
            }
          }
          continue;
        }

        const requestId =
          item.id !== undefined && item.id !== null ? item.id : undefined;
        const reqController = new AbortController();
        if (requestId !== undefined) {
          inFlight.set(requestId, reqController);
        }

        const job = forwardJsonRpcMessage(item, {
          ...options,
          signal: reqController.signal,
        })
          .then((responses) => {
            if (reqController.signal.aborted) {
              return;
            }
            for (const resp of responses) {
              writeResponse(resp);
            }
          })
          .catch((err) => {
            if (reqController.signal.aborted) {
              return;
            }
            const detail = err instanceof Error ? err.message : String(err);
            streams.stderr?.write(`[a-parser-mcp] unexpected error: ${detail}\n`);
            if (item.id !== undefined) {
              writeResponse(makeErrorResponse(item.id, -32603, detail));
            }
          })
          .finally(() => {
            if (requestId !== undefined && inFlight.get(requestId) === reqController) {
              inFlight.delete(requestId);
            }
          });
        pending.add(job);
        void job.finally(() => pending.delete(job));
      }
    };

    const abortAllInFlight = () => {
      for (const controller of inFlight.values()) {
        controller.abort(new Error('Stdio stream closed'));
      }
      inFlight.clear();
    };

    let endedGracefully = false;
    streams.input.setEncoding('utf8');
    streams.input.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
        idx = buffer.indexOf('\n');
      }
    });

    streams.input.on('end', () => {
      endedGracefully = true;
      if (buffer.trim()) {
        handleLine(buffer);
      }
      void Promise.allSettled([...pending]).then(() => resolve());
    });

    streams.input.on('close', () => {
      if (!endedGracefully) {
        abortAllInFlight();
        void Promise.allSettled([...pending]).then(() => resolve());
      }
    });
  });
}
