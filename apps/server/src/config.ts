import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

function listenHost() {
  if (process.env.SPI_HOST) return process.env.SPI_HOST;
  if (process.env.RENDER || process.env.PORT) return '0.0.0.0';
  return '127.0.0.1';
}

export const config = {
  host: listenHost(),
  port: Number(process.env.SPI_PORT ?? process.env.PORT ?? 4317),
  dataDir: path.resolve(process.env.SPI_DATA_DIR ?? path.join(repoRoot, 'data')),
  repoRoot,
  webDist: path.resolve(here, '../../web/dist'),
  isTest: process.env.NODE_ENV === 'test' || process.env.SPI_GATEWAY === 'fixture',
  gateway: (process.env.SPI_GATEWAY ?? 'hybrid') as 'hybrid' | 'fixture',
  sessionTtlHours: 12,
  mcpPackage: '@salesforce/mcp@0.30.15',
  headless: process.env.SPI_HEADLESS === 'true' || process.env.SPI_HEADLESS === '1' || process.env.RENDER === 'true',
  cookieSecure: process.env.SPI_COOKIE_SECURE === '1' || process.env.RENDER === 'true',
  trustProxy: process.env.SPI_TRUST_PROXY === '1' || process.env.RENDER === 'true',
};

export function runDir(runId: string) {
  return path.join(config.dataDir, 'runs', runId);
}
