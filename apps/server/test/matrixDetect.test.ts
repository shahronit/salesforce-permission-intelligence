import { describe, expect, it } from 'vitest';
import { detectBlocks } from '../src/matrix/blockLayout.js';
import { detectWide } from '../src/matrix/wideLayout.js';
import { sheetFromGrid } from '../src/validation/parseUpload.js';
import { detectLayout } from '../src/validation/layouts.js';

describe('matrix tab detection', () => {
  it('does not treat a long object-permission list as C/R/U/D blocks', () => {
    const grid = [
      ['Profile Name', 'Object', 'Create', 'Read', 'Edit', 'Delete', 'View All Records', 'Modify All Records'],
      ['Standard User', 'Account', 'TRUE', 'TRUE', 'TRUE', 'FALSE', 'FALSE', 'FALSE'],
    ];
    expect(detectBlocks(grid)).toBeNull();
    const sheet = sheetFromGrid('Profile Object Permissions', grid)!;
    expect(detectLayout(sheet.headers, sheet.name)).toMatchObject({
      accessType: 'object_permissions',
      subjectType: 'profile',
    });
  });

  it('still detects a single subject block matrix with names above the headings', () => {
    const grid = [
      ['Persona', 'Sales Rep', '', '', ''],
      ['Object', 'C', 'R', 'U', 'D'],
      ['Account', 'Y', 'Y', 'Y', 'N'],
    ];
    expect(detectBlocks(grid)).toMatchObject({ headingRow: 1, blocks: [{ start: 1 }] });
  });

  it('detects a single block when the persona label is left of the C column', () => {
    const grid = [
      ['Persona', 'Sales Rep'],
      [],
      [],
      [],
      ['', 'Object', 'C', 'R', 'U', 'D'],
      ['', 'Account', 'Y', 'Y', 'Y', 'N'],
    ];
    expect(detectBlocks(grid)?.blocks).toHaveLength(1);
    expect(detectBlocks(grid)?.labelRows.some((l) => l.subjectType === 'persona')).toBe(true);
  });

  it('skips a title row so a wide matrix under it is detected', () => {
    const grid = [
      ['Security matrix for the sales team'],
      [],
      ['Object', 'Sales_Base', 'Sales_Manager_Plus'],
      ['Account', 'CRE', 'CRED'],
      ['Contact', 'R', ''],
    ];
    const sheet = sheetFromGrid('Object Matrix', grid)!;
    expect(sheet.headers).toEqual(['Object', 'Sales_Base', 'Sales_Manager_Plus']);
    expect(detectWide(sheet)).toMatchObject({
      accessType: 'object_permissions',
      itemColumn: 'Object',
      subjectColumns: ['Sales_Base', 'Sales_Manager_Plus'],
    });
  });

  it('detects a field matrix when Object and Field columns are both present', () => {
    const sheet = sheetFromGrid('FLS', [
      ['Object', 'Field', 'Sales_Base', 'Sales_Manager'],
      ['Account', 'Name', 'R', 'RE'],
      ['Account', 'Industry', 'R', 'R'],
    ])!;
    expect(detectWide(sheet)).toMatchObject({
      accessType: 'field_permissions',
      itemColumn: 'Field',
      objectColumn: 'Object',
      subjectColumns: ['Sales_Base', 'Sales_Manager'],
    });
  });

  it('detects a wide object matrix whose item column is named Objects', () => {
    const sheet = sheetFromGrid('Objects', [
      ['Objects', 'Sales_Base'],
      ['Account', 'CRED'],
    ])!;
    expect(detectWide(sheet)).toMatchObject({ accessType: 'object_permissions', itemColumn: 'Objects' });
  });

  it('detects a transposed persona CRUD matrix (rows are personas, columns are objects)', () => {
    const sheet = sheetFromGrid('Persona (CRUD)', [
      ['Already approved'],
      ['Old Persona', 'Persona', 'Licenses Needed', 'Business Account', 'Contact', 'Opportunity', 'Case'],
      ['- Marketing', 'Marketing Leads Persona', 'Salesforce', 'CRE', 'CRE (All)', 'R', 'R'],
      ['', 'Support Operations', '', 'CRE', 'R', 'R', 'CRED (All) (Merge)'],
    ])!;
    expect(sheet.headers[1]).toBe('Persona');
    expect(detectWide(sheet)).toMatchObject({
      accessType: 'object_permissions',
      itemColumn: 'Persona',
      subjectsAsRows: true,
    });
    expect(detectWide(sheet)?.subjectColumns).toEqual(expect.arrayContaining(['Business Account', 'Contact', 'Opportunity', 'Case']));
  });

  it('parses CRE (All) as create/read/edit plus view all', async () => {
    const { parseCrud } = await import('../src/matrix/values.js');
    expect(parseCrud('CRE (All)')).toMatchObject({ create: true, read: true, edit: true, delete: false, view_all: true });
    expect(parseCrud('CRED (All) (Merge)')).toMatchObject({ create: true, read: true, edit: true, delete: true, view_all: true });
    expect(parseCrud('C/R/E')).toMatchObject({ create: true, read: true, edit: true, delete: false });
  });
});
