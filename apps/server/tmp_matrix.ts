import fs from 'node:fs';
import ExcelJS from 'exceljs';
import { buildSecurityMatrix } from './src/matrix/matrixWorkbook.js';

const out = await buildSecurityMatrix('run_dfe22acf-ce65-4382-8b84-e4a76b92caf1');
fs.writeFileSync('C:/Users/ro.shah/Desktop/Salesforce Permission scrapping agent/tmp_security_matrix.xlsx', out.buffer);
console.log(out.filename, out.tabs);
const wb = new ExcelJS.Workbook();
await wb.xlsx.load(out.buffer as unknown as ArrayBuffer);
for (const ws of wb.worksheets) {
  console.log(`\n== ${ws.name} (${ws.rowCount} rows x ${ws.columnCount} cols) merges=${(ws.model as { merges?: string[] }).merges?.length ?? 0}`);
  for (let r = 1; r <= Math.min(ws.rowCount, 14); r++) {
    const cells: string[] = [];
    for (let c = 1; c <= Math.min(ws.columnCount, 26); c++) cells.push(ws.getCell(r, c).text.replace(/\n/g, '\\n').slice(0, 28));
    console.log(r, cells.join(' | '));
  }
}
