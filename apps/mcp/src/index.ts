#!/usr/bin/env node
/**
 * Zhiying MCP server entry point (#337).
 *
 * stdout carries the MCP protocol, so every log line goes to stderr.
 * A missing `ZHIYING_MCP_TOKEN` stops the process with exit code 1 and a message
 * that says exactly what to set — the server never starts unauthenticated.
 */

import { McpConfigError, readMcpConfig } from './config.js';
import { connectStdio, createServer, SERVER_NAME, SERVER_VERSION } from './server.js';

function main(): void {
  let config;
  try {
    config = readMcpConfig(process.env);
  } catch (error) {
    if (error instanceof McpConfigError) {
      process.stderr.write(`[${SERVER_NAME}] 启动失败：${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const server = createServer({ config });

  connectStdio(server).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[${SERVER_NAME}] stdio 连接失败：${message}\n`);
    process.exit(1);
  });

  // Deliberately does not print the token; only where it will send requests.
  process.stderr.write(`[${SERVER_NAME}] v${SERVER_VERSION} 已启动（stdio），API 地址 ${config.apiBase}\n`);
}

main();
