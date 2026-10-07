import { AuthInfo, Org } from '@salesforce/core';
import type { CliOrg, DescribeResult, MetadataReadResult, OrgIdentity, QueryOptions, QueryRecord } from './types.js';
import { assertReadOnlySoql, chunk, withRetry } from './soqlGuard.js';

type QueryResult = {
  records: QueryRecord[];
  done: boolean;
  nextRecordsUrl?: string;
};

type Conn = {
  instanceUrl?: string;
  version?: string;
  query: (soql: string) => Promise<QueryResult>;
  queryMore: (locator: string) => Promise<QueryResult>;
  describe: (sobject: string) => Promise<{
    name: string;
    label?: string;
    fields?: Array<{ name: string; type?: string; label?: string; custom?: boolean }>;
  }>;
  tooling: {
    query: (soql: string) => Promise<QueryResult>;
    queryMore: (locator: string) => Promise<QueryResult>;
  };
  metadata: {
    list: (queries: Array<{ type: string }>) => Promise<unknown>;
    read: (type: never, fullNames: never) => Promise<unknown>;
  };
  bulk2?: { query: (soql: string) => AsyncIterable<QueryRecord> | Promise<QueryRecord[]> };
};

const orgs = new Map<string, Org>();

async function getConn(alias: string): Promise<Conn> {
  let org = orgs.get(alias);
  if (!org) {
    org = await Org.create({ aliasOrUsername: alias });
    orgs.set(alias, org);
  }
  return org.getConnection() as unknown as Conn;
}

export async function listCliOrgs(): Promise<CliOrg[]> {
  const auths = (await AuthInfo.listAllAuthorizations()) as unknown as Array<Record<string, unknown>>;
  return auths.map((a) => {
    const fields = typeof a.getFields === 'function' ? (a.getFields() as Record<string, unknown>) : a;
    const aliases = (fields.aliases as string[] | undefined) ?? [];
    return {
      alias: aliases[0] ?? (fields.alias as string | undefined) ?? null,
      username: String(fields.username ?? ''),
      orgId: (fields.orgId as string | undefined) ?? null,
      instanceUrl: (fields.instanceUrl as string | undefined) ?? null,
      isSandbox: typeof fields.isSandbox === 'boolean' ? fields.isSandbox : null,
      connectedStatus: fields.isExpired ? 'Expired' : 'Unknown',
    };
  });
}

export async function verifyOrgApi(alias: string): Promise<OrgIdentity> {
  const conn = await getConn(alias);
  const org = orgs.get(alias)!;
  const result = await withRetry(() =>
    conn.query(
      'SELECT Id, Name, IsSandbox, OrganizationType, InstanceName, NamespacePrefix FROM Organization',
    ),
  );
  const rec = result.records[0] as QueryRecord;
  return {
    orgId: String(rec.Id),
    name: String(rec.Name),
    isSandbox: Boolean(rec.IsSandbox),
    organizationType: rec.OrganizationType ? String(rec.OrganizationType) : null,
    instanceName: rec.InstanceName ? String(rec.InstanceName) : null,
    instanceUrl: conn.instanceUrl ?? null,
    apiVersion: conn.version ?? '68.0',
    username: org.getUsername() ?? null,
    namespacePrefix: rec.NamespacePrefix ? String(rec.NamespacePrefix) : null,
  };
}

export async function queryApi(alias: string, soql: string, options: QueryOptions = {}): Promise<QueryRecord[]> {
  const sql = assertReadOnlySoql(soql);
  const conn = await getConn(alias);

  if (options.bulk) {
    return bulkQuery(conn, sql, options.onBatch);
  }

  const target = options.tooling ? conn.tooling : conn;
  const rows: QueryRecord[] = [];
  let result = await withRetry(() => target.query(sql));
  rows.push(...(result.records as QueryRecord[]));
  options.onBatch?.(result.records as QueryRecord[]);
  while (!result.done && result.nextRecordsUrl) {
    result = await withRetry(() => target.queryMore(result.nextRecordsUrl as string));
    rows.push(...(result.records as QueryRecord[]));
    options.onBatch?.(result.records as QueryRecord[]);
  }
  return rows.map(stripAttributes);
}

async function bulkQuery(
  conn: Conn,
  soql: string,
  onBatch?: (rows: QueryRecord[]) => void,
): Promise<QueryRecord[]> {
  const rows: QueryRecord[] = [];
  const q = conn.bulk2?.query;
  if (!q) {
    return queryApiFallbackRest(conn, soql, onBatch);
  }
  const streamed = q.call(conn.bulk2, soql) as Promise<QueryRecord[]> | AsyncIterable<QueryRecord>;
  let batch: QueryRecord[] = [];
  if (streamed && typeof streamed === 'object' && Symbol.asyncIterator in streamed) {
    for await (const rec of streamed as AsyncIterable<QueryRecord>) {
      const clean = stripAttributes(rec);
      rows.push(clean);
      batch.push(clean);
      if (batch.length >= 2000) {
        onBatch?.(batch);
        batch = [];
      }
    }
  } else {
    const list = await (streamed as Promise<QueryRecord[]>);
    for (const rec of list) {
      rows.push(stripAttributes(rec));
    }
    onBatch?.(rows);
    return rows;
  }
  if (batch.length) onBatch?.(batch);
  return rows;
}

async function queryApiFallbackRest(
  conn: Conn,
  soql: string,
  onBatch?: (rows: QueryRecord[]) => void,
): Promise<QueryRecord[]> {
  const rows: QueryRecord[] = [];
  let result = await withRetry(() => conn.query(soql));
  rows.push(...(result.records as QueryRecord[]));
  onBatch?.(result.records as QueryRecord[]);
  while (!result.done && result.nextRecordsUrl) {
    result = await withRetry(() => conn.queryMore(result.nextRecordsUrl as string));
    rows.push(...(result.records as QueryRecord[]));
    onBatch?.(result.records as QueryRecord[]);
  }
  return rows.map(stripAttributes);
}

export async function describeApi(alias: string, sobject: string): Promise<DescribeResult> {
  const conn = await getConn(alias);
  const desc = await withRetry(() => conn.describe(sobject));
  return {
    name: desc.name,
    label: desc.label,
    fields: (desc.fields ?? []).map((f) => ({
      name: f.name,
      type: f.type,
      label: f.label,
      custom: f.custom,
    })),
  };
}

export async function metadataListApi(alias: string, type: string) {
  const conn = await getConn(alias);
  const listed = await withRetry(() => conn.metadata.list([{ type }]));
  const arr = Array.isArray(listed) ? listed : listed ? [listed] : [];
  return arr.map((m) => ({ fullName: String((m as { fullName?: string }).fullName ?? '') })).filter((m) => m.fullName);
}

export async function metadataReadApi(alias: string, type: string, fullNames: string[]): Promise<MetadataReadResult[]> {
  const conn = await getConn(alias);
  const out: MetadataReadResult[] = [];
  for (const group of chunk(fullNames, 10)) {
    const raw = await withRetry(() => conn.metadata.read(type as never, group as never));
    const arr = Array.isArray(raw) ? raw : [raw];
    for (const item of arr) {
      const body = item as { fullName?: string };
      out.push({ type, fullName: String(body.fullName ?? ''), body: item });
    }
  }
  return out;
}

export async function recordAccessApi(alias: string, userId: string, recordIds: string[]) {
  if (!recordIds.length) return [];
  const ids = recordIds.slice(0, 200).map((id) => `'${id.replace(/'/g, "\\'")}'`).join(',');
  return queryApi(
    alias,
    `SELECT RecordId, HasReadAccess, HasEditAccess, HasDeleteAccess, HasTransferAccess, MaxAccessLevel FROM UserRecordAccess WHERE UserId = '${userId.replace(/'/g, "\\'")}' AND RecordId IN (${ids})`,
  );
}

function stripAttributes(rec: QueryRecord): QueryRecord {
  const { attributes: _a, ...rest } = rec;
  return rest;
}

export async function closeApi() {
  orgs.clear();
}
