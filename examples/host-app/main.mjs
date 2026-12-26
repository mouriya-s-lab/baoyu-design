#!/usr/bin/env node
/**
 * My App, in your browser:
 *
 *   node examples/host-app/main.mjs [--data <folder>] [--port <port>]
 *
 * Everything it keeps is in its data folder (default: `.my-app` here), Open Artifacts' own home included.
 */
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { startApp } from './app.mjs';

const { values: args } = parseArgs({ options: { data: { type: 'string', default: '.my-app' }, port: { type: 'string', default: '0' } } });
const data = resolve(args.data);
const workspace = join(data, 'chat');
mkdirSync(workspace, { recursive: true });
const app = await startApp({ home: join(data, 'open-artifacts'), workspace, port: Number(args.port), say: (line) => console.log(line) });
console.log(`My App: ${app.url}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void app.close().then(() => process.exit(0)));
