import { EXTRACTION_CATEGORIES } from '@spi/shared';
import type { SourceChannel } from '@spi/shared';
import { config } from '../config.js';
import { getDb } from '../db/client.js';
import { closeMcp, getMcpError, listMcpTools, mcpSoql, startMcp } from './mcpAdapter.js';
import { createFixtureGateway } from './fixtureGateway.js';
import { assertReadOnlySoql } from './soqlGuard.js';
import type {
  CapabilityReport,
  DescribeResult,
  MetadataReadResult,
  OrgIdentity,
  QueryOptions,
  QueryRecord,
  SalesforceGateway,
  ToolInfo,
} from './types.js';

const WRITE_METHODS = [
  'create',
  'update',
  'delete',
  'upsert',
  'deploy',
  'assign',
  'revoke',
  'insert',
];

function assertNoWriteApi(target: object) {
  for (const method of WRITE_METHODS) {
    if (method in target && typeof (target as Record<string, unknown>)[method] === 'function') {
      throw new Error(`Read-only gateway must not expose ${method}`);
    }
  }
}

async function api() {
  return import('./apiAdapter.js');
}

class HybridGateway implements SalesforceGateway {
  kind = 'hybrid' as const;
  private channel: SourceChannel = 'REST';
  private mcpReady = false;
  private mcpAttempted = false;

  lastChannel() {
    return this.channel;
  }

  private async ensureMcp() {
    if (this.mcpReady) return true;
    if (this.mcpAttempted) return false;
    this.mcpAttempted = true;
    const mcp = await startMcp(getAliases());
    this.mcpReady = Boolean(mcp);
    return this.mcpReady;
  }

  async listCliOrgs() {
    this.channel = 'REST';
    return (await api()).listCliOrgs();
  }

  async listMcpTools() {
    await this.ensureMcp();
    return listMcpTools(getAliases());
  }

  async verifyOrg(alias: string): Promise<OrgIdentity> {
    const adapter = await api();
    try {
      if (await this.ensureMcp()) {
        const rows = await mcpSoql(
          alias,
          'SELECT Id, Name, IsSandbox, OrganizationType, InstanceName, NamespacePrefix FROM Organization',
        );
        if (rows[0]) {
          this.channel = 'MCP';
          const rec = rows[0];
          const rest = await adapter.verifyOrgApi(alias);
          return {
            orgId: String(rec.Id ?? rest.orgId),
            name: String(rec.Name ?? rest.name),
            isSandbox: Boolean(rec.IsSandbox ?? rest.isSandbox),
            organizationType: rec.OrganizationType ? String(rec.OrganizationType) : rest.organizationType,
            instanceName: rec.InstanceName ? String(rec.InstanceName) : rest.instanceName,
            instanceUrl: rest.instanceUrl,
            apiVersion: rest.apiVersion,
            username: rest.username,
            namespacePrefix: rec.NamespacePrefix ? String(rec.NamespacePrefix) : rest.namespacePrefix,
          };
        }
      }
    } catch {
      /* fall through to API */
    }
    this.channel = 'REST';
    return adapter.verifyOrgApi(alias);
  }

  async query(alias: string, soql: string, options: QueryOptions = {}): Promise<QueryRecord[]> {
    assertReadOnlySoql(soql);
    const adapter = await api();
    if (options.bulk) {
      this.channel = 'BULK';
      return adapter.queryApi(alias, soql, options);
    }
    if (options.tooling) {
      this.channel = 'TOOLING';
      return adapter.queryApi(alias, soql, options);
    }
    if (!options.onBatch) {
      try {
        if (await this.ensureMcp()) {
          const rows = await mcpSoql(alias, soql);
          this.channel = 'MCP';
          return rows;
        }
      } catch {
        /* fall through */
      }
    }
    this.channel = 'REST';
    return adapter.queryApi(alias, soql, options);
  }

  async describe(alias: string, sobject: string): Promise<DescribeResult> {
    this.channel = 'REST';
    return (await api()).describeApi(alias, sobject);
  }

  async metadataList(alias: string, type: string) {
    this.channel = 'METADATA';
    return (await api()).metadataListApi(alias, type);
  }

  async metadataRead(alias: string, type: string, fullNames: string[]): Promise<MetadataReadResult[]> {
    this.channel = 'METADATA';
    return (await api()).metadataReadApi(alias, type, fullNames);
  }

  async recordAccess(alias: string, userId: string, recordIds: string[]) {
    this.channel = 'REST';
    return (await api()).recordAccessApi(alias, userId, recordIds);
  }

  async close() {
    await closeMcp();
    await (await api()).closeApi();
  }
}

let gateway: SalesforceGateway | null = null;

export async function getGateway(): Promise<SalesforceGateway> {
  if (gateway) return gateway;
  if (config.gateway === 'fixture' || config.isTest) {
    gateway = createFixtureGateway();
    assertNoWriteApi(gateway);
    return gateway;
  }
  const hybrid = new HybridGateway();
  assertNoWriteApi(hybrid);
  gateway = hybrid;
  return gateway;
}

export async function resetGateway() {
  if (gateway) {
    try {
      await gateway.close();
    } catch {
      /* ignore */
    }
  }
  gateway = null;
}

function getAliases(): string[] {
  try {
    const rows = getDb().prepare('SELECT alias FROM environments').all() as Array<{ alias: string }>;
    return rows.map((r) => r.alias);
  } catch {
    return [];
  }
}

export async function buildCapabilityReport(alias?: string): Promise<CapabilityReport> {
  const gw = await getGateway();
  let mcpTools: ToolInfo[] = [];
  let mcpError: string | null = getMcpError();
  let mcpAvailable = false;
  try {
    mcpTools = await gw.listMcpTools();
    mcpAvailable = mcpTools.length > 0 && gw.kind !== 'fixture';
    if (gw.kind === 'fixture') {
      mcpAvailable = false;
      mcpError = 'Fixture gateway active (SPI_GATEWAY=fixture). MCP is not used.';
    }
  } catch (err) {
    mcpError = err instanceof Error ? err.message : String(err);
  }
  let apiAvailable = true;
  let apiError: string | null = null;
  if (alias && gw.kind !== 'fixture') {
    try {
      await gw.verifyOrg(alias);
    } catch (err) {
      apiAvailable = false;
      apiError = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    mcpAvailable,
    mcpTools,
    mcpError,
    apiAvailable,
    apiError,
    categories: EXTRACTION_CATEGORIES.map((c) => ({
      id: c.id,
      mcpCapable: c.mcpCapable && mcpAvailable,
      retrievalSource: c.preferredSource,
      warning: c.mcpCapable ? null : (c as { mcpGap?: string }).mcpGap ?? 'Requires API fallback',
    })),
  };
}

export { assertNoWriteApi, WRITE_METHODS };
