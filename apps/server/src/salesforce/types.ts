import type { SourceChannel } from '@spi/shared';

export type QueryRecord = Record<string, unknown>;

export type DescribeResult = {
  name: string;
  label?: string;
  fields: Array<{ name: string; type?: string; label?: string; custom?: boolean }>;
};

export type QueryOptions = {
  tooling?: boolean;
  bulk?: boolean;
  onBatch?: (rows: QueryRecord[]) => void;
};

export type MetadataReadResult = {
  type: string;
  fullName: string;
  body: unknown;
};

export type OrgIdentity = {
  orgId: string;
  name: string;
  isSandbox: boolean;
  organizationType: string | null;
  instanceName: string | null;
  instanceUrl: string | null;
  apiVersion: string;
  username: string | null;
  namespacePrefix: string | null;
};

export type CliOrg = {
  alias: string | null;
  username: string;
  orgId: string | null;
  instanceUrl: string | null;
  isSandbox: boolean | null;
  connectedStatus: string | null;
};

export type ToolInfo = {
  name: string;
  description?: string;
  inputSchema?: unknown;
};

export type CapabilityReport = {
  mcpAvailable: boolean;
  mcpTools: ToolInfo[];
  mcpError: string | null;
  apiAvailable: boolean;
  apiError: string | null;
  categories: Array<{
    id: string;
    mcpCapable: boolean;
    retrievalSource: string;
    warning: string | null;
  }>;
};

export type SalesforceGateway = {
  kind: 'hybrid' | 'fixture';
  listCliOrgs(): Promise<CliOrg[]>;
  listMcpTools(): Promise<ToolInfo[]>;
  verifyOrg(alias: string): Promise<OrgIdentity>;
  query(alias: string, soql: string, options?: QueryOptions): Promise<QueryRecord[]>;
  describe(alias: string, sobject: string): Promise<DescribeResult>;
  metadataList(alias: string, type: string): Promise<Array<{ fullName: string }>>;
  metadataRead(alias: string, type: string, fullNames: string[]): Promise<MetadataReadResult[]>;
  recordAccess(
    alias: string,
    userId: string,
    recordIds: string[],
  ): Promise<QueryRecord[]>;
  lastChannel(): SourceChannel;
  close(): Promise<void>;
};
