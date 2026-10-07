import { getGateway } from '../src/salesforce/gateway.js';

const alias = process.argv.find((a) => a.startsWith('--alias='))?.slice(8) ?? process.argv[process.argv.indexOf('--alias') + 1] ?? 'tnsiSandbox';

const gw = await getGateway();
console.log('Gateway:', gw.kind);
const tools = await gw.listMcpTools();
console.log('MCP tools:', tools.map((t) => t.name).join(', ') || '(none)');
const orgs = await gw.listCliOrgs();
console.log(
  'CLI orgs:',
  orgs.map((o) => `${o.alias ?? o.username} ${o.orgId ?? ''}`).join(' | '),
);
const identity = await gw.verifyOrg(alias);
console.log('Verified organization:');
console.log(JSON.stringify(identity, null, 2));
const sample = await gw.query(alias, 'SELECT COUNT() FROM PermissionSet');
console.log('PermissionSet count query via', gw.lastChannel(), sample[0]);
await gw.close();
console.log('Live verification finished. This is the only check that proves a real Salesforce connection.');
