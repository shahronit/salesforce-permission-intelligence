import fs from 'node:fs';
import { parse } from 'csv-parse/sync';
import { AccessModel } from './src/matrix/accessModel.js';
import { blockItems, compareBlocks, detectBlocks, matchItem, suggestBlocks } from './src/matrix/blockLayout.js';

const grid = parse(fs.readFileSync('C:/Users/ro.shah/Downloads/CRM Grooming - Functional Documentation_41326.xlsx - Object Level Access.csv'), { relax_column_count: true }) as string[][];
const t = detectBlocks(grid)!;
console.log('heading row', t.headingRow + 1, 'itemCol', t.itemCol, 'apiCol', t.apiCol, 'blocks', t.blocks.length, JSON.stringify(t.blocks[0]), JSON.stringify(t.blocks.at(-1)));
console.log('labels', JSON.stringify(t.labelRows));
console.log('suggest', suggestBlocks(grid));
const model = new AccessModel('run_dfe22acf-ce65-4382-8b84-e4a76b92caf1');
for (const i of blockItems(grid, t)) {
  const m = matchItem(model, i.name, i.api);
  console.log(`${i.name.padEnd(55)} -> ${m ? `${m.object}${m.recordType ? '.' + m.recordType.developerName : ''}` : '(none)'}${m?.note ? '  # ' + m.note : ''}`);
}
const out = compareBlocks(model, { name: 'Object Level Access', grid }, { layout: 'blocks', sheetName: 'Object Level Access', include: true, subjectType: 'profile', subjectRow: 4, rowMap: {}, addMissingRows: true });
console.log(out.counts, out.log.slice(0, 6));
