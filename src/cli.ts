#!/usr/bin/env node
import { resolveMcpEndpoint, startStdioBridge } from './index.js';

export interface ParsedCliArgs {
  url: string;
  password: string;
  authHeader: 'bearer' | 'x-api-key';
  timeoutMs: number;
  help: boolean;
}

export function parseCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env
): ParsedCliArgs {
  let url = env.APARSER_MCP_URL ?? env.APARSER_URL ?? 'http://127.0.0.1:9091/mcp';
  let password = env.APARSER_PASSWORD ?? '';
  let authHeader: 'bearer' | 'x-api-key' =
    env.APARSER_AUTH_HEADER?.toLowerCase() === 'x-api-key' ? 'x-api-key' : 'bearer';
  const envTimeout =
    env.APARSER_TIMEOUT_MS !== undefined && env.APARSER_TIMEOUT_MS.trim() !== ''
      ? Number(env.APARSER_TIMEOUT_MS)
      : 0;
  let timeoutMs = Number.isFinite(envTimeout) && envTimeout >= 0 ? envTimeout : 0;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--url' && argv[i + 1]) {
      url = argv[++i]!;
    } else if (arg?.startsWith('--url=')) {
      url = arg.slice(6);
    } else if (arg === '--password' && argv[i + 1]) {
      password = argv[++i]!;
    } else if (arg?.startsWith('--password=')) {
      password = arg.slice(11);
    } else if (arg === '--auth-header' && argv[i + 1]) {
      const val = argv[++i]!.toLowerCase();
      authHeader = val === 'x-api-key' ? 'x-api-key' : 'bearer';
    } else if (arg === '--timeout' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 0) {
        timeoutMs = parsed;
      }
    } else if (arg?.startsWith('--timeout=')) {
      const parsed = Number(arg.slice(10));
      if (Number.isFinite(parsed) && parsed >= 0) {
        timeoutMs = parsed;
      }
    }
  }

  return {
    url: resolveMcpEndpoint(url),
    password,
    authHeader,
    timeoutMs,
    help,
  };
}

const HELP_TEXT = `a-parser-mcp — MCP stdio-to-HTTP bridge for A-Parser

Usage:
  npx -y @a-parser/mcp-server --url http://127.0.0.1:9091/mcp --password YOUR_PASSWORD

Options:
  --url <url>               A-Parser base URL or /mcp endpoint (env: APARSER_URL)
  --password <password>     A-Parser password (env: APARSER_PASSWORD)
  --auth-header <mode>      bearer (default) or x-api-key (env: APARSER_AUTH_HEADER)
  --timeout <ms>            Request timeout in ms, 0 = no timeout, default 0 (env: APARSER_TIMEOUT_MS)
  -h, --help                Show this help

Docs: https://a-parser.com/docs/en/api/mcp
`;

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    process.stderr.write(HELP_TEXT);
    process.exit(0);
  }
  if (!args.password) {
    process.stderr.write(
      '[a-parser-mcp] warning: no password provided (--password or APARSER_PASSWORD); A-Parser Enterprise /mcp will reject unauthenticated calls.\n'
    );
  }
  void startStdioBridge({
    url: args.url,
    password: args.password,
    authHeader: args.authHeader,
    timeoutMs: args.timeoutMs,
  });
}
