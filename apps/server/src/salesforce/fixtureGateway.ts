import type { SalesforceGateway } from './types.js';
import { assertReadOnlySoql } from './soqlGuard.js';

const FIXTURE_ORG = {
  orgId: '00D000000000001AAA',
  name: 'SPI Fixture Org',
  isSandbox: true,
  organizationType: 'Developer Edition',
  instanceName: 'NA99',
  instanceUrl: 'https://fixture.my.salesforce.com',
  apiVersion: '68.0',
  username: 'auditor@example.test',
  namespacePrefix: null,
};

const USERS = [
  {
    Id: '005000000000001AAA',
    Username: 'sales.rep@example.test',
    Name: 'Alex Rivera',
    ProfileId: '00e000000000001AAA',
    UserRoleId: '00E000000000001AAA',
    Department: 'Sales',
    Title: 'Account Executive',
    IsActive: true,
    UserType: 'Standard',
    Profile: { Name: 'Custom Sales User', UserLicense: { Name: 'Salesforce' } },
    UserRole: { Name: 'Sales Representative' },
  },
  {
    Id: '005000000000002AAA',
    Username: 'sales.mgr@example.test',
    Name: 'Jordan Chen',
    ProfileId: '00e000000000002AAA',
    UserRoleId: '00E000000000002AAA',
    Department: 'Sales',
    Title: 'Sales Manager',
    IsActive: true,
    UserType: 'Standard',
    Profile: { Name: 'Custom Sales Manager', UserLicense: { Name: 'Salesforce' } },
    UserRole: { Name: 'Sales Manager' },
  },
  {
    Id: '005000000000003AAA',
    Username: 'admin@example.test',
    Name: 'Sam Admin',
    ProfileId: '00e000000000003AAA',
    UserRoleId: null,
    Department: 'IT',
    Title: 'System Administrator',
    IsActive: true,
    UserType: 'Standard',
    Profile: { Name: 'System Administrator', UserLicense: { Name: 'Salesforce' } },
    UserRole: null,
  },
];

const PERMISSION_SETS = [
  {
    Id: '0PS000000000001AAA',
    Name: 'Sales_Base',
    Label: 'Sales Base',
    Description: 'Core sales object access',
    NamespacePrefix: null,
    License: { Name: 'Salesforce' },
    Type: 'Regular',
    IsOwnedByProfile: false,
    ProfileId: null,
    IsCustom: true,
    HasActivationRequired: false,
    PermissionsApiEnabled: true,
    PermissionsViewSetup: false,
    PermissionsModifyAllData: false,
  },
  {
    Id: '0PS000000000002AAA',
    Name: 'Sales_Manager_Plus',
    Label: 'Sales Manager Plus',
    Description: 'Manager reporting and transfer',
    NamespacePrefix: null,
    License: null,
    Type: 'Regular',
    IsOwnedByProfile: false,
    ProfileId: null,
    IsCustom: true,
    HasActivationRequired: false,
    PermissionsApiEnabled: true,
    PermissionsViewSetup: false,
    PermissionsModifyAllData: false,
  },
  {
    Id: '0PS000000000003AAA',
    Name: 'X00e000000000003AAA',
    Label: 'System Administrator',
    Description: 'Profile-owned',
    NamespacePrefix: null,
    License: null,
    Type: 'Regular',
    IsOwnedByProfile: true,
    ProfileId: '00e000000000003AAA',
    IsCustom: false,
    HasActivationRequired: false,
    PermissionsApiEnabled: true,
    PermissionsViewSetup: true,
    PermissionsModifyAllData: true,
  },
];

export function createFixtureGateway(): SalesforceGateway {
  let lastChannel: SalesforceGateway['lastChannel'] extends () => infer R ? R : never = 'FIXTURE';
  return {
    kind: 'fixture',
    lastChannel() {
      return lastChannel;
    },
    async listCliOrgs() {
      lastChannel = 'FIXTURE';
      return [
        {
          alias: 'fixtureSandbox',
          username: FIXTURE_ORG.username!,
          orgId: FIXTURE_ORG.orgId,
          instanceUrl: FIXTURE_ORG.instanceUrl,
          isSandbox: true,
          connectedStatus: 'Connected',
        },
      ];
    },
    async listMcpTools() {
      lastChannel = 'FIXTURE';
      return [
        { name: 'list_all_orgs', description: 'Fixture list orgs' },
        { name: 'run_soql_query', description: 'Fixture SOQL' },
      ];
    },
    async verifyOrg() {
      lastChannel = 'FIXTURE';
      return FIXTURE_ORG;
    },
    async query(_alias, soql, options) {
      lastChannel = 'FIXTURE';
      assertReadOnlySoql(soql);
      const rows = fixtureQuery(soql);
      if (options?.onBatch) {
        options.onBatch(rows);
        return [];
      }
      return rows;
    },
    async describe(_alias, sobject) {
      lastChannel = 'FIXTURE';
      if (sobject === 'PermissionSet') {
        return {
          name: 'PermissionSet',
          label: 'Permission Set',
          fields: [
            { name: 'Id' },
            { name: 'Name' },
            { name: 'Label' },
            { name: 'PermissionsApiEnabled', type: 'boolean' },
            { name: 'PermissionsViewSetup', type: 'boolean' },
            { name: 'PermissionsModifyAllData', type: 'boolean' },
          ],
        };
      }
      return { name: sobject, fields: [{ name: 'Id' }, { name: 'Name' }] };
    },
    async metadataList(_alias, type) {
      lastChannel = 'FIXTURE';
      if (type === 'SharingRules') return [{ fullName: 'Account' }];
      if (type === 'RestrictionRule') return [];
      if (type === 'ScopingRule') return [];
      return [];
    },
    async metadataRead(_alias, type, fullNames) {
      lastChannel = 'FIXTURE';
      if (type === 'PermissionSet') {
        return fullNames.map((n) => ({
          type,
          fullName: n,
          body: {
            fullName: n,
            recordTypeVisibilities: n === 'Sales_Base'
              ? [{ recordType: 'Account.Business', visible: true, default: false }]
              : [],
            tabSettings: [{ tab: 'standard-Account', visibility: 'Visible' }],
          },
        }));
      }
      if (type === 'Profile') {
        return fullNames.map((n) => ({
          type,
          fullName: n,
          body: {
            fullName: n,
            recordTypeVisibilities: [
              { recordType: 'Account.Business', visible: true, default: true },
            ],
          },
        }));
      }
      if (type === 'SharingRules') {
        return [
          {
            type,
            fullName: 'Account',
            body: {
              fullName: 'Account',
              sharingOwnerRules: [
                {
                  fullName: 'Share_Accounts_To_Sales',
                  accessLevel: 'Read',
                  sharedTo: { role: 'Sales_Representative' },
                },
              ],
            },
          },
        ];
      }
      return [];
    },
    async recordAccess(_alias, userId, recordIds) {
      lastChannel = 'FIXTURE';
      return recordIds.map((id) => ({
        RecordId: id,
        UserId: userId,
        HasReadAccess: true,
        HasEditAccess: userId !== '005000000000001AAA',
        HasDeleteAccess: false,
        MaxAccessLevel: 'Read',
      }));
    },
    async close() {
      /* noop */
    },
  };
}

function fixtureQuery(soql: string): Record<string, unknown>[] {
  const s = soql.replace(/\s+/g, ' ');
  const rows = fixtureRows(s);
  return /COUNT\(\)/i.test(s) ? rows : applyWhere(rows, s);
}

/** Splits `text` on `sep` outside quotes and parentheses. */
function splitTopLevel(text: string, sep: RegExp): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && quoted) {
      i++;
      continue;
    }
    if (ch === "'") quoted = !quoted;
    if (quoted) continue;
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (depth === 0) {
      const m = sep.exec(text.slice(i));
      if (m && m.index === 0) {
        parts.push(text.slice(start, i));
        i += m[0].length - 1;
        start = i + 1;
      }
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

function unquote(v: string): unknown {
  const t = v.trim();
  if (/^'.*'$/.test(t)) return t.slice(1, -1).replace(/\\(.)/g, '$1');
  if (/^true$/i.test(t)) return true;
  if (/^false$/i.test(t)) return false;
  if (/^null$/i.test(t)) return null;
  return t;
}

function fieldValue(row: Record<string, unknown>, path: string): unknown {
  let cur: unknown = row;
  for (const p of path.split('.')) {
    if (cur === null) return null;
    if (cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

function likeToRegex(pattern: string) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) {
      out += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (ch === '%') out += '.*';
    else if (ch === '_') out += '.';
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
}

/** Minimal evaluator for the WHERE clauses this app emits. Fields absent from a fixture row are not filtered. */
function matches(row: Record<string, unknown>, clause: string): boolean {
  const c = clause.trim();
  if (c.startsWith('(') && c.endsWith(')')) {
    return splitTopLevel(c.slice(1, -1), /^\s+OR\s+/i).some((p) => matches(row, p));
  }
  const inMatch = /^([\w.]+)\s+IN\s*\((.*)\)$/i.exec(c);
  if (inMatch) {
    const v = fieldValue(row, inMatch[1]);
    if (v === undefined) return true;
    const values = splitTopLevel(inMatch[2], /^,/).map(unquote);
    return values.some((x) => x === v);
  }
  const like = /^([\w.]+)\s+LIKE\s+'(.*)'$/i.exec(c);
  if (like) {
    const v = fieldValue(row, like[1]);
    if (v === undefined) return true;
    return v != null && likeToRegex(like[2]).test(String(v));
  }
  const cmp = /^([\w.]+)\s*(!=|=)\s*(.+)$/i.exec(c);
  if (cmp) {
    const v = fieldValue(row, cmp[1]);
    if (v === undefined) return true;
    const expected = unquote(cmp[3]);
    return cmp[2] === '=' ? v === expected : v !== expected;
  }
  return true;
}

function applyWhere(rows: Record<string, unknown>[], soql: string) {
  const m = /\sWHERE\s(.+?)(\sORDER BY\s.*|\sLIMIT\s.*)?$/i.exec(soql);
  if (!m) return rows;
  const clauses = splitTopLevel(m[1], /^\s+AND\s+/i);
  return rows.filter((r) => clauses.every((cl) => matches(r, cl)));
}

function fixtureRows(s: string): Record<string, unknown>[] {
  if (/FROM Organization/i.test(s)) {
    return [
      {
        Id: FIXTURE_ORG.orgId,
        Name: FIXTURE_ORG.name,
        IsSandbox: true,
        OrganizationType: FIXTURE_ORG.organizationType,
        InstanceName: FIXTURE_ORG.instanceName,
        NamespacePrefix: null,
      },
    ];
  }
  if (/FROM PermissionSet\b/i.test(s) && /COUNT\(\)/i.test(s)) return count(PERMISSION_SETS.length);
  if (/FROM PermissionSet\b/i.test(s)) return PERMISSION_SETS;
  if (/FROM Profile\b/i.test(s)) {
    return [
      { Id: '00e000000000001AAA', Name: 'Custom Sales User', Description: 'Sales', UserLicense: { Name: 'Salesforce' } },
      { Id: '00e000000000002AAA', Name: 'Custom Sales Manager', Description: 'Mgr', UserLicense: { Name: 'Salesforce' } },
      { Id: '00e000000000003AAA', Name: 'System Administrator', Description: 'Admin', UserLicense: { Name: 'Salesforce' } },
    ];
  }
  if (/FROM User\b/i.test(s)) return USERS;
  if (/FROM PermissionSetAssignment/i.test(s)) {
    return [
      {
        Id: '0Pa000000000001AAA',
        AssigneeId: '005000000000001AAA',
        PermissionSetId: '0PS000000000001AAA',
        PermissionSetGroupId: null,
        Assignee: { Username: 'sales.rep@example.test' },
        PermissionSet: { Name: 'Sales_Base', Label: 'Sales Base', IsOwnedByProfile: false, Profile: null },
        PermissionSetGroup: null,
      },
      {
        Id: '0Pa000000000002AAA',
        AssigneeId: '005000000000002AAA',
        PermissionSetId: '0PS000000000002AAA',
        PermissionSetGroupId: '0PG000000000001AAA',
        Assignee: { Username: 'sales.mgr@example.test' },
        PermissionSet: { Name: 'Sales_Manager_Plus', Label: 'Sales Manager Plus', IsOwnedByProfile: false, Profile: null },
        PermissionSetGroup: { DeveloperName: 'Sales_Managers', MasterLabel: 'Sales Managers' },
      },
      {
        Id: '0Pa000000000003AAA',
        AssigneeId: '005000000000001AAA',
        PermissionSetId: '0PS000000000003AAA',
        PermissionSetGroupId: null,
        Assignee: { Username: 'sales.rep@example.test' },
        PermissionSet: {
          Name: 'X00e000000000001AAA',
          Label: 'X00e000000000001AAA',
          IsOwnedByProfile: true,
          Profile: { Name: 'Custom Sales User' },
        },
        PermissionSetGroup: null,
      },
    ];
  }
  if (/FROM PermissionSetGroupComponent/i.test(s)) {
    return [
      {
        Id: '0PL000000000001AAA',
        PermissionSetGroupId: '0PG000000000001AAA',
        PermissionSetId: '0PS000000000001AAA',
        PermissionSet: { Name: 'Sales_Base', Label: 'Sales Base' },
      },
      {
        Id: '0PL000000000002AAA',
        PermissionSetGroupId: '0PG000000000001AAA',
        PermissionSetId: '0PS000000000002AAA',
        PermissionSet: { Name: 'Sales_Manager_Plus', Label: 'Sales Manager Plus' },
      },
    ];
  }
  if (/FROM PermissionSetGroup\b/i.test(s)) {
    return [
      {
        Id: '0PG000000000001AAA',
        DeveloperName: 'Sales_Managers',
        MasterLabel: 'Sales Managers',
        Description: 'Manager bundle',
        Status: 'Updated',
      },
    ];
  }
  if (/FROM MutingPermissionSet/i.test(s)) return [];
  if (/FROM ObjectPermissions/i.test(s)) {
    return [
      {
        ParentId: '0PS000000000001AAA',
        SobjectType: 'Account',
        PermissionsCreate: true,
        PermissionsRead: true,
        PermissionsEdit: true,
        PermissionsDelete: false,
        PermissionsViewAllRecords: false,
        PermissionsModifyAllRecords: false,
        Parent: { Name: 'Sales_Base' },
      },
      {
        ParentId: '0PS000000000001AAA',
        SobjectType: 'Opportunity',
        PermissionsCreate: true,
        PermissionsRead: true,
        PermissionsEdit: true,
        PermissionsDelete: false,
        PermissionsViewAllRecords: false,
        PermissionsModifyAllRecords: false,
        Parent: { Name: 'Sales_Base' },
      },
      {
        ParentId: '0PS000000000002AAA',
        SobjectType: 'Account',
        PermissionsCreate: true,
        PermissionsRead: true,
        PermissionsEdit: true,
        PermissionsDelete: true,
        PermissionsViewAllRecords: true,
        PermissionsModifyAllRecords: false,
        Parent: { Name: 'Sales_Manager_Plus' },
      },
      {
        ParentId: '0PS000000000003AAA',
        SobjectType: 'Account',
        PermissionsCreate: true,
        PermissionsRead: true,
        PermissionsEdit: true,
        PermissionsDelete: true,
        PermissionsViewAllRecords: true,
        PermissionsModifyAllRecords: true,
        Parent: { Name: 'X00e000000000003AAA' },
      },
    ];
  }
  if (/FROM FieldPermissions/i.test(s)) {
    return [
      {
        ParentId: '0PS000000000001AAA',
        SobjectType: 'Account',
        Field: 'Account.AnnualRevenue',
        PermissionsRead: true,
        PermissionsEdit: false,
        Parent: { Name: 'Sales_Base' },
      },
      {
        ParentId: '0PS000000000002AAA',
        SobjectType: 'Account',
        Field: 'Account.AnnualRevenue',
        PermissionsRead: true,
        PermissionsEdit: true,
        Parent: { Name: 'Sales_Manager_Plus' },
      },
      {
        ParentId: '0PS000000000003AAA',
        SobjectType: 'Account',
        Field: 'Account.AnnualRevenue',
        PermissionsRead: true,
        PermissionsEdit: true,
        Parent: { Name: 'X00e000000000003AAA' },
      },
    ];
  }
  if (/FROM RecordType/i.test(s)) {
    return [
      {
        Id: '012000000000001AAA',
        Name: 'Business',
        DeveloperName: 'Business',
        SobjectType: 'Account',
        IsActive: true,
      },
    ];
  }
  if (/FROM SetupEntityAccess/i.test(s)) {
    return [
      {
        Id: '0Jf000000000001AAA',
        ParentId: '0PS000000000001AAA',
        SetupEntityId: '01p000000000001AAA',
        SetupEntityType: 'ApexClass',
        Parent: { Name: 'Sales_Base' },
      },
      {
        Id: '0Jf000000000002AAA',
        ParentId: '0PS000000000002AAA',
        SetupEntityId: '02u000000000001AAA',
        SetupEntityType: 'TabSet',
        Parent: { Name: 'Sales_Manager_Plus' },
      },
      {
        Id: '0Jf000000000003AAA',
        ParentId: '0PS000000000003AAA',
        SetupEntityId: '02u000000000001AAA',
        SetupEntityType: 'TabSet',
        Parent: { Name: 'X00e000000000003AAA' },
      },
    ];
  }
  if (/FROM AppDefinition/i.test(s)) {
    return [
      { DurableId: '06m000000000001AAA', DeveloperName: 'Sales_Console', Label: 'Sales Console', NamespacePrefix: null, UiType: 'Lightning' },
      { DurableId: '06m000000000002AAA', DeveloperName: 'Service', Label: 'Service', NamespacePrefix: 'standard', UiType: 'Aloha' },
    ];
  }
  if (/FROM AppMenuItem/i.test(s)) {
    return [
      { ApplicationId: '02u000000000001AAA', Name: 'Sales_Console', NamespacePrefix: null, Type: 'TabSet' },
      { ApplicationId: '02u000000000002AAA', Name: 'Service', NamespacePrefix: 'standard', Type: 'TabSet' },
    ];
  }
  if (/FROM AppTabMember/i.test(s)) {
    if (!/WHERE/i.test(s)) throw new Error('AppTabMember: a filter on a reified column is required');
    return [
      { AppDefinitionId: '06m000000000001AAA', TabDefinitionId: 'home', SortOrder: 0 },
      { AppDefinitionId: '06m000000000001AAA', TabDefinitionId: 'Account', SortOrder: 1 },
      { AppDefinitionId: '06m000000000002AAA', TabDefinitionId: 'Opportunity', SortOrder: 0 },
    ];
  }
  if (/FROM TabDefinition/i.test(s)) {
    return [
      { Name: 'standard-home', DurableId: 'home', SobjectName: 'Home', Label: 'Home' },
      { Name: 'standard-Account', DurableId: 'Account', SobjectName: 'Account', Label: 'Accounts' },
      { Name: 'standard-Opportunity', DurableId: 'Opportunity', SobjectName: 'Opportunity', Label: 'Opportunities' },
    ];
  }
  if (/FROM ApexClass/i.test(s)) return [{ Id: '01p000000000001AAA', Name: 'AccountService' }];
  if (/FROM ApexPage/i.test(s)) return [];
  if (/FROM CustomPermission/i.test(s)) return [{ Id: '0CP000000000001AAA', DeveloperName: 'Can_Transfer_Accounts' }];
  if (/FROM UserRole/i.test(s)) {
    return [
      { Id: '00E000000000001AAA', Name: 'Sales Representative', DeveloperName: 'Sales_Representative', ParentRoleId: '00E000000000002AAA' },
      { Id: '00E000000000002AAA', Name: 'Sales Manager', DeveloperName: 'Sales_Manager', ParentRoleId: null },
    ];
  }
  if (/FROM GroupMember/i.test(s)) {
    return [
      { Id: '011000000000001AAA', GroupId: '00G000000000001AAA', UserOrGroupId: '005000000000001AAA' },
      { Id: '011000000000002AAA', GroupId: '00G000000000002AAA', UserOrGroupId: '00G000000000003AAA' },
      { Id: '011000000000003AAA', GroupId: '00G000000000005AAA', UserOrGroupId: '00G000000000004AAA' },
      { Id: '011000000000004AAA', GroupId: '00G000000000006AAA', UserOrGroupId: '00G000000000002AAA' },
    ];
  }
  if (/FROM Group\b/i.test(s)) {
    return [
      { Id: '00G000000000001AAA', Name: 'Sales Public Group', DeveloperName: 'Sales_Public_Group', Type: 'Regular', RelatedId: null },
      { Id: '00G000000000002AAA', Name: 'Sales Leadership', DeveloperName: 'Sales_Leadership', Type: 'Regular', RelatedId: null },
      { Id: '00G000000000003AAA', Name: null, DeveloperName: 'Sales_Manager_And_Subs', Type: 'RoleAndSubordinates', RelatedId: '00E000000000002AAA' },
      { Id: '00G000000000004AAA', Name: null, DeveloperName: 'AllInternalUsers', Type: 'Organization', RelatedId: null },
      { Id: '00G000000000005AAA', Name: 'All Staff', DeveloperName: 'All_Staff', Type: 'Regular', RelatedId: null },
      { Id: '00G000000000006AAA', Name: 'Revenue Org', DeveloperName: 'Revenue_Org', Type: 'Regular', RelatedId: null },
    ];
  }
  if (/FROM PermissionSetLicense/i.test(s)) return [{ Id: '0PL0000000000PSL', MasterLabel: 'Sales Cloud User', TotalLicenses: 50, UsedLicenses: 12 }];
  if (/FROM UserLicense/i.test(s)) return [{ Id: '100000000000001AAA', Name: 'Salesforce', TotalLicenses: 100, UsedLicenses: 3 }];
  if (/FROM EntityDefinition/i.test(s)) {
    return [
      { QualifiedApiName: 'Account', Label: 'Account', InternalSharingModel: 'ReadWrite', ExternalSharingModel: 'Private' },
      { QualifiedApiName: 'Opportunity', Label: 'Opportunity', InternalSharingModel: 'Private', ExternalSharingModel: 'Private' },
    ];
  }
  if (/FROM PermissionSetTabSetting/i.test(s)) {
    return [
      { ParentId: '0PS000000000001AAA', Name: 'standard-Account', Visibility: 'Visible', Parent: { Name: 'Sales_Base' } },
      { ParentId: '0PS000000000003AAA', Name: 'standard-Account', Visibility: 'DefaultOn', Parent: { Name: 'X00e000000000003AAA' } },
    ];
  }
  if (/COUNT\(\)/i.test(s)) return count(0);
  return [];
}

function count(n: number) {
  return [{ expr0: n }];
}
