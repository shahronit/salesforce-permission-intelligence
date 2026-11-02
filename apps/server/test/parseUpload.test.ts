import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { parseUpload, readRawTabs } from '../src/validation/parseUpload.js';

async function inflateUsedRange(buf: Buffer, ref = 'A1:XFD1048576') {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(buf);
  const name = Object.keys(zip.files).find((n) => /xl\/worksheets\/sheet\d+\.xml$/i.test(n));
  if (!name) throw new Error('no worksheet xml');
  const xml = await zip.file(name)!.async('string');
  const next = /<dimension\b[^>]*\/?>/i.test(xml)
    ? xml.replace(/<dimension\b[^>]*\/?>/i, `<dimension ref="${ref}"/>`)
    : xml.replace(/<sheetData/i, `<dimension ref="${ref}"/><sheetData`);
  zip.file(name, next);
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
}

describe('xlsx upload reader', () => {
  it('reads values without walking Excel’s phantom used range', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Object Level Access');
    ws.getCell('B3').value = 'Persona';
    ws.getCell('C3').value = 'Sales Rep';
    ws.getCell('B5').value = 'Object';
    ws.getCell('C5').value = 'C';
    ws.getCell('D5').value = 'R';
    ws.getCell('B6').value = 'Account';
    ws.getCell('C6').value = 'Y';
    ws.getCell('D6').value = 'Y';
    const inflated = await inflateUsedRange(Buffer.from(await wb.xlsx.writeBuffer()));

    const started = Date.now();
    const tabs = await readRawTabs(inflated, 'CRM Grooming.xlsx');
    expect(Date.now() - started).toBeLessThan(3000);
    expect(tabs).toHaveLength(1);
    expect(tabs[0].grid.length).toBe(6);
    expect(tabs[0].grid[2][1]).toBe('Persona');
    expect(tabs[0].grid[5][1]).toBe('Account');
    expect(tabs[0].grid[5][2]).toBe('Y');
  });

  it('keeps blank rows, hidden tabs, booleans, and formula results', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Cover');
    const hidden = wb.addWorksheet('Field Access');
    hidden.state = 'hidden';
    hidden.getCell('A1').value = 'Object';
    hidden.getCell('B1').value = 'Name';
    const ws = wb.addWorksheet('Checks');
    ws.getCell('A1').value = 'Flag';
    ws.getCell('B1').value = true;
    ws.getCell('C1').value = { formula: '1+2', result: 3 };
    ws.getCell('A3').value = 'After blank';
    const buf = Buffer.from(await wb.xlsx.writeBuffer());

    const tabs = await readRawTabs(buf, 'mixed.xlsx');
    expect(tabs.map((t) => t.name)).toEqual(['Cover', 'Field Access', 'Checks']);
    expect(tabs[0].grid).toEqual([]);
    expect(tabs[1].grid[0]).toEqual(['Object', 'Name']);
    expect(tabs[2].grid[0][1]).toBe('TRUE');
    expect(tabs[2].grid[0][2]).toBe('3');
    expect(tabs[2].grid[1]).toEqual([]);
    expect(tabs[2].grid[2][0]).toBe('After blank');

    const sheets = await parseUpload(buf, 'mixed.xlsx');
    expect(sheets.map((s) => s.name)).toEqual(['Field Access', 'Checks']);
  });
});
