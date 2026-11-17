import { filterSubjectsToPersona, type BlockSheetConfig, type BlockSubjectType } from '@spi/shared';
import { personaFromRunId } from '../jobs/scope.js';
import { parseFlag } from '../validation/check.js';
import { AccessModel, cellAccess, grantsAnything, matrixRows, OBJECT_FLAGS, type CellAccess, type ObjectFlag, type RecordTypeInfo, type ResolvedBlockSubject } from './accessModel.js';
import type { FillKind, RawTab } from './types.js';
import { detectFlagStyle, detectFlsStyle, formatFlag, formatFls, parseFls } from './values.js';

type BlockCol = ObjectFlag | 'fls';
const BLOCK_COLS: BlockCol[] = [...OBJECT_FLAGS, 'fls'];
const COL_LABEL: Record<BlockCol, string> = { create: 'C', read: 'R', edit: 'U', delete: 'D', view_all: 'View All', modify_all: 'Edit All', fls: 'FLS' };

const HEADINGS: Record<string, BlockCol> = {
  c: 'create',
  create: 'create',
  r: 'read',
  read: 'read',
  u: 'edit',
  e: 'edit',
  edit: 'edit',
  update: 'edit',
  d: 'delete',
  delete: 'delete',
  'view all': 'view_all',
  'view all records': 'view_all',
  va: 'view_all',
  'edit all': 'modify_all',
  'modify all': 'modify_all',
  'modify all records': 'modify_all',
  ma: 'modify_all',
  fls: 'fls',
  'field level security': 'fls',
  'field-level security': 'fls',
  'field access': 'fls',
};
const API_HEADINGS = new Set(['api name', 'api', 'object api name', 'api names']);

const clean = (s: string | null | undefined) => (s ?? '').replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
const norm = (s: string | null | undefined) => clean(s).toLowerCase();

export type Block = { start: number; cols: Partial<Record<BlockCol, number>> };
export type BlockTable = {
  /** 0-based grid row with the C / R / U / D headings. */
  headingRow: number;
  itemCol: number;
  apiCol: number;
  blocks: Block[];
  /** Rows above the headings that name the subjects, with their label (Persona, Profile, ...). Row is 1-based. */
  labelRows: Array<{ row: number; label: string; subjectType: BlockSubjectType | null; sample: string[] }>;
};

export function subjectTypeForLabel(label: string): BlockSubjectType | null {
  const s = norm(label).replace(/s$/, '');
  if (s === 'persona') return 'persona';
  if (s === 'profile') return 'profile';
  if (s === 'permission set group' || s === 'psg') return 'permission_set_group';
  if (s === 'permission set') return 'permission_set';
  if (s === 'role') return 'role';
  if (s === 'user') return 'user';
  return null;
}

/** The subject name in a heading cell: its first line, as in "Account Manager\n\nCreates opportunities...". */
export function subjectName(cell: string) {
  const first = (cell ?? '').split(/\r?\n/).map(clean).find(Boolean) ?? '';
  return first.replace(/\*+$/, '').trim();
}

/** Finds an object level access matrix in a tab: a row of repeated C, R, U, D (View All, Edit All, FLS) headings. */
export function detectBlocks(grid: string[][]): BlockTable | null {
  for (let r = 0; r < Math.min(grid.length, 80); r++) {
    const row = grid[r] ?? [];
    const blocks: Block[] = [];
    for (let c = 0; c < row.length; c++) {
      if (HEADINGS[norm(row[c])] !== 'create' || HEADINGS[norm(row[c + 1])] !== 'read') continue;
      const cols: Block['cols'] = {};
      let k = c;
      for (; k < row.length; k++) {
        const id = HEADINGS[norm(row[k])];
        if (!id || (k > c && id === 'create') || cols[id] !== undefined) break;
        cols[id] = k;
      }
      blocks.push({ start: c, cols });
      c = k - 1;
    }
    if (!blocks.length) continue;
    let itemCol = -1;
    for (let c = blocks[0].start - 1; c >= 0; c--) {
      if (norm(row[c])) {
        itemCol = c;
        break;
      }
    }
    if (itemCol < 0) itemCol = Math.max(0, blocks[0].start - 1);
    const lastEnd = Math.max(...Object.values(blocks[blocks.length - 1].cols));
    const apiCol = row.findIndex((v, i) => i > lastEnd && API_HEADINGS.has(norm(v)));
    const labelRows: BlockTable['labelRows'] = [];
    for (let rr = 0; rr < r; rr++) {
      const cells = grid[rr] ?? [];
      const sample = blocks.map((b) => subjectName(cells[b.start] ?? '')).filter(Boolean);
      let label = clean(cells[itemCol]);
      if (!subjectTypeForLabel(label)) {
        for (let c = 0; c < blocks[0].start; c++) {
          const cand = clean(cells[c]);
          if (subjectTypeForLabel(cand)) {
            label = cand;
            break;
          }
        }
      }
      if (!label && !sample.length) continue;
      labelRows.push({ row: rr + 1, label, subjectType: subjectTypeForLabel(label), sample: sample.slice(0, 5) });
    }
    const table: BlockTable = { headingRow: r, itemCol, apiCol, blocks, labelRows };
    // A single Create/Read/Edit/Delete header row is a long list export, not a subject-block matrix.
    if (table.blocks.length < 2 && !table.labelRows.some((l) => l.sample.length || l.subjectType)) continue;
    return table;
  }
  return null;
}

/** The subject row and type to suggest: the first labelled row (Persona in the reference matrix). */
export function suggestBlocks(grid: string[][]): Pick<BlockSheetConfig, 'subjectRow' | 'subjectType'> | null {
  const t = detectBlocks(grid);
  if (!t) return null;
  const pick = t.labelRows.find((l) => l.subjectType && l.sample.length) ?? t.labelRows.find((l) => l.sample.length);
  if (!pick) return null;
  return { subjectRow: pick.row, subjectType: pick.subjectType ?? 'profile' };
}

export function blockProblems(cfg: BlockSheetConfig, grid: string[][]) {
  const t = detectBlocks(grid);
  if (!t) return ['no row of C, R, U, D column headings was found'];
  if (cfg.subjectRow - 1 >= t.headingRow) return [`row ${cfg.subjectRow} is not above the C, R, U, D headings (row ${t.headingRow + 1})`];
  const names = t.blocks.map((b) => subjectName(grid[cfg.subjectRow - 1]?.[b.start] ?? '')).filter(Boolean);
  if (!names.length) return [`row ${cfg.subjectRow} has no subject names above the column blocks`];
  return [];
}

/** Rows of the table below the headings that name something, with their 0-based grid row. */
export function blockItems(grid: string[][], t: BlockTable) {
  const out: Array<{ r: number; name: string; api: string }> = [];
  for (let r = t.headingRow + 1; r < grid.length; r++) {
    const name = clean(grid[r]?.[t.itemCol]);
    if (!name) continue;
    out.push({ r, name, api: t.apiCol >= 0 ? clean(grid[r]?.[t.apiCol]) : '' });
  }
  return out;
}

export type ItemMatch = { object: string; recordType: RecordTypeInfo | null; note: string | null };

const squash = (s: string) => s.toLowerCase().replace(/__c$/, '').replace(/[^a-z0-9]/g, '');
function singulars(word: string) {
  const w = squash(word);
  const out = [w];
  if (w.endsWith('ies')) out.push(`${w.slice(0, -3)}y`);
  if (w.endsWith('ses') || w.endsWith('xes')) out.push(w.slice(0, -2));
  if (w.endsWith('s')) out.push(w.slice(0, -1));
  return out;
}

/**
 * Matches a row name such as "Leads", "Prospect Accounts", "Campaigns - Sales Record Type" or
 * "Tasks - Agilent" to an object and record type known in the run. An API Name cell wins when present.
 */
export function matchItem(model: AccessModel, name: string, api: string, override?: string): ItemMatch | null {
  const lookupObject = (phrase: string) => {
    const keys = singulars(phrase);
    const objects = model.allObjects();
    for (const k of keys) {
      const hit =
        objects.find((o) => squash(o) === k) ??
        objects.find((o) => squash(model.objectLabel(o) ?? '') === k) ??
        (STANDARD_OBJECTS[k] ? (model.objectName(STANDARD_OBJECTS[k]) ?? STANDARD_OBJECTS[k]) : null);
      if (hit) return hit;
    }
    return null;
  };
  const withRt = (object: string, rtText: string | null, source: string): ItemMatch => {
    if (!rtText) return { object, recordType: null, note: null };
    const candidates = rtText
      .replace(/\brecord\s*types?\b/gi, '')
      .split(/,|\/|\band\b|&/i)
      .map(clean)
      .filter(Boolean);
    for (const c of candidates) {
      const rt = model.recordType(object, c) ?? model.recordTypes(object).find((r) => squash(r.label) === squash(c) || squash(r.developerName) === squash(c)) ?? null;
      if (rt) {
        const note = candidates.length > 1 ? `Checked against record type ${rt.label} (the row names ${candidates.join(', ')}).` : null;
        return { object, recordType: rt, note };
      }
    }
    return { object, recordType: null, note: `Record type "${clean(rtText)}" was not found for ${object} in this run (${source}); checked at object level.` };
  };

  const explicit = override ?? api;
  if (explicit) {
    const [objText, rtText] = explicit.split('.', 2).map(clean);
    const object = model.objectName(objText) ?? lookupObject(objText) ?? objText;
    return withRt(object, rtText || null, override ? 'row mapping' : 'API Name column');
  }

  const text = clean(name);
  const paren = /\(([^)]*)\)/.exec(text)?.[1] ?? null;
  const base = clean(text.replace(/\([^)]*\)/g, ''));
  const [objPart, ...rest] = base.split(/\s+[-–—:]\s+/);
  const rtPart = rest.length ? rest.join(' - ') : null;
  const direct = lookupObject(objPart);
  if (direct) {
    const m = withRt(direct, rtPart, 'row name');
    if (!m.recordType && paren && !rtPart) {
      const viaParen = withRt(direct, paren, 'row name');
      if (viaParen.recordType) return viaParen;
    }
    return m;
  }
  // "Prospect Accounts", "Legal Entity Accounts": a record type name in front of the object.
  const words = objPart.split(' ').filter(Boolean);
  for (let k = 1; k < words.length; k++) {
    const object = lookupObject(words.slice(k).join(' '));
    if (!object) continue;
    const m = withRt(object, rtPart ?? words.slice(0, k).join(' '), 'row name');
    if (m.recordType) return m;
  }
  const first = objPart.split('/')[0];
  if (first !== objPart) {
    const object = lookupObject(first);
    if (object) return withRt(object, rtPart, 'row name');
  }
  return null;
}

/** Standard objects by the business names matrices tend to use (squashed, singular). */
const STANDARD_OBJECTS: Record<string, string> = Object.fromEntries(
  Object.entries({
    Account: ['account'],
    Contact: ['contact'],
    Lead: ['lead'],
    Opportunity: ['opportunity', 'oppty', 'deal'],
    OpportunityLineItem: ['opportunitylineitem', 'opportunityproduct'],
    OpportunityContactRole: ['opportunitycontactrole'],
    OpportunityTeamMember: ['opportunityteam', 'opportunityteammember'],
    Campaign: ['campaign'],
    CampaignMember: ['campaignmember'],
    Case: ['case', 'ticket'],
    Task: ['task', 'activity'],
    Event: ['event', 'meeting'],
    Product2: ['product', 'product2'],
    Pricebook2: ['pricebook', 'pricebook2', 'pricelist'],
    PricebookEntry: ['pricebookentry', 'pricelistentry'],
    Quote: ['quote'],
    QuoteLineItem: ['quotelineitem'],
    Contract: ['contract'],
    Order: ['order'],
    OrderItem: ['orderitem', 'orderproduct'],
    Asset: ['asset'],
    User: ['user'],
    Report: ['report'],
    Dashboard: ['dashboard'],
    Document: ['document'],
    Note: ['note'],
    ContentDocument: ['file', 'contentdocument'],
    Territory2: ['territory', 'territory2'],
    Partner: ['partner'],
    Entitlement: ['entitlement'],
    ServiceContract: ['servicecontract'],
    WorkOrder: ['workorder'],
    WorkOrderLineItem: ['workorderlineitem'],
    ServiceAppointment: ['serviceappointment'],
    ServiceResource: ['serviceresource'],
    Location: ['location'],
    ProductRequest: ['productrequest'],
    ProductConsumed: ['productconsumed'],
    ProductItem: ['productitem'],
    MaintenancePlan: ['maintenanceplan'],
    Solution: ['solution'],
    Idea: ['idea'],
    AccountContactRelation: ['accountcontactrelation', 'accountcontactrelationship'],
    AccountTeamMember: ['accountteam', 'accountteammember'],
  }).flatMap(([api, names]) => names.map((n) => [n, api])),
);

export type BlockResultRow = {
  sheet: string;
  row: number | null;
  subjectType: string;
  subject: string;
  item: string;
  expected: string;
  actual: string;
  result: string;
  explanation: string;
};

export type BlockOutcome = {
  /** Cell changes on the copied table (0-based source grid coordinates); value null only highlights. */
  edits: Array<{ r: number; c: number; value: string | null; kind: FillKind }>;
  appended: Array<{ cells: string[]; added: number[] }>;
  log: string[][];
  results: BlockResultRow[];
  counts: { changed: number; added: number; unchecked: number };
};

function cellText(v: CellAccess[BlockCol]) {
  if (v === null) return '';
  if (v === 'some') return 'some';
  if (typeof v === 'boolean') return v ? 'Y' : 'N';
  return v;
}

/**
 * Compares an object level access matrix with the run, cell by cell, without touching the sheet: returns the
 * edits for the updated copy (in the sheet's own Y/N and FLS spelling), the rows to add, and one check result per
 * subject and row. Read-only toward Salesforce.
 */
export function compareBlocks(model: AccessModel, raw: RawTab, cfg: BlockSheetConfig): BlockOutcome {
  const grid = raw.grid;
  const t = detectBlocks(grid);
  const out: BlockOutcome = { edits: [], appended: [], log: [], results: [], counts: { changed: 0, added: 0, unchecked: 0 } };
  if (!t) return out;
  const tab = raw.name;
  const items = blockItems(grid, t);
  const subjectRow = grid[cfg.subjectRow - 1] ?? [];
  const column = (c: number) => items.map((i) => grid[i.r]?.[c] ?? '');
  const flagStyle = new Map<number, ReturnType<typeof detectFlagStyle>>();
  const flsStyle = new Map<number, ReturnType<typeof detectFlsStyle>>();
  const flagStyleFor = (c: number) => {
    if (!flagStyle.has(c)) {
      const s = detectFlagStyle(column(c));
      flagStyle.set(c, s.t === 'TRUE' ? { t: 'Y', f: 'N' } : s);
    }
    return flagStyle.get(c)!;
  };
  const flsStyleFor = (c: number) => {
    if (!flsStyle.has(c)) {
      const s = detectFlsStyle(column(c));
      flsStyle.set(c, { read: s.read === 'Read' || !s.read ? 'R' : s.read, edit: s.edit === 'RE' || s.edit === 'Edit' ? 'R/W' : s.edit, none: s.none });
    }
    return flsStyle.get(c)!;
  };

  const matches = items.map((i) => {
    const skipped = cfg.rowMap[i.name] === '';
    const found = skipped ? null : matchItem(model, i.name, i.api, cfg.rowMap[i.name] || undefined);
    const outside = Boolean(found && !model.covers(found.object));
    return { ...i, match: outside ? null : found, skipped, outside: outside ? found!.object : null };
  });
  for (const m of matches.filter((x) => !x.match)) {
    out.edits.push({ r: m.r, c: t.itemCol, value: null, kind: 'unchecked' });
    out.counts.unchecked++;
    const why = m.skipped
      ? 'This row is set to be skipped in the link.'
      : m.outside
        ? `${m.outside} was outside this run's scope (or object permissions were not extracted), so the row was not checked.`
        : `"${m.name}" could not be matched to an object in this run. Set its object under the link's row mapping.`;
    const result = m.outside ? 'Not in this run' : 'Not checked';
    out.log.push([tab, String(m.r + 1), '', m.name, '', '', '', result, why]);
    out.results.push({ sheet: tab, row: m.r + 1, subjectType: cfg.subjectType, subject: '', item: m.name, expected: '', actual: '', result, explanation: why });
  }

  type Subject = { block: (typeof t.blocks)[number]; name: string; resolved: ResolvedBlockSubject };
  const subjects: Subject[] = [];
  const persona = personaFromRunId(model.runId);
  const blockNames = t.blocks.map((b) => subjectName(subjectRow[b.start] ?? '')).filter(Boolean);
  const scoped = filterSubjectsToPersona(blockNames, persona, cfg.subjectType);
  const keepNames = new Set(scoped.keep.map((n) => n.toLowerCase()));
  if (persona && scoped.personaMissing) {
    const why = `This run is for persona "${persona}", which was not found on this tab. Other persona blocks were left unchanged.`;
    out.results.push({
      sheet: tab,
      row: cfg.subjectRow,
      subjectType: cfg.subjectType,
      subject: persona,
      item: '(all rows)',
      expected: '',
      actual: '',
      result: 'Subject not found',
      explanation: why,
    });
    out.log.push([tab, String(cfg.subjectRow), persona, '', '', '', '', 'Subject not found', why]);
  }
  for (const block of t.blocks) {
    const name = subjectName(subjectRow[block.start] ?? '');
    if (!name) continue;
    if (persona && (scoped.keep.length !== blockNames.length || scoped.personaMissing) && !keepNames.has(name.toLowerCase())) continue;
    const resolved = model.resolve(cfg.subjectType, name);
    if (!resolved.found || !resolved.members.length) {
      const result = resolved.found ? 'Not in this run' : 'Subject not found';
      const why = resolved.notInRun ?? `No ${cfg.subjectType.replace(/_/g, ' ')} named "${name}" was found in this run.`;
      out.edits.push({ r: cfg.subjectRow - 1, c: block.start, value: null, kind: 'unchecked' });
      out.counts.unchecked++;
      out.log.push([tab, String(cfg.subjectRow), name, '', '', '', '', result, why]);
      out.results.push({ sheet: tab, row: cfg.subjectRow, subjectType: cfg.subjectType, subject: name, item: '(all rows)', expected: '', actual: '', result, explanation: why });
      continue;
    }
    subjects.push({ block, name, resolved });
  }

  if (!model.hasFls && subjects.some((s) => s.block.cols.fls !== undefined)) {
    out.log.push([tab, '', '', '', 'FLS', '', '', 'Not checked', 'Field-level security was not extracted in this run, so the FLS columns were left as they are.']);
  }

  for (const s of subjects) {
    const review = s.resolved.review.length ? ` ${s.resolved.review.join(' ')}` : '';
    for (const m of matches) {
      if (!m.match) continue;
      const org = cellAccess(model, s.resolved.members, m.match.object, m.match.recordType?.developerName ?? null);
      const expected: string[] = [];
      const actual: string[] = [];
      let differs = false;
      let unchecked = false;
      for (const col of BLOCK_COLS) {
        const c = s.block.cols[col];
        if (c === undefined) continue;
        const before = grid[m.r]?.[c] ?? '';
        expected.push(`${COL_LABEL[col]} ${clean(before) || '-'}`);
        const v = org[col];
        actual.push(`${COL_LABEL[col]} ${cellText(v) || '-'}`);
        if (col === 'fls' && v === null) continue;
        if (v === 'some') {
          out.edits.push({ r: m.r, c, value: null, kind: 'unchecked' });
          out.counts.unchecked++;
          unchecked = true;
          out.log.push([tab, String(m.r + 1), s.name, m.name, COL_LABEL[col], before, '', 'Needs review', 'Only some of the users with this subject have this access.']);
          continue;
        }
        let after: string;
        let same: boolean;
        if (col === 'fls') {
          const parsed = parseFls(before);
          if (parsed === null) {
            out.edits.push({ r: m.r, c, value: null, kind: 'unchecked' });
            out.counts.unchecked++;
            unchecked = true;
            out.log.push([tab, String(m.r + 1), s.name, m.name, 'FLS', before, '', 'Needs review', `"${before}" is not a field access value this check understands (R/W, R, or blank).`]);
            continue;
          }
          const want = v === 'R/W' ? 'edit' : v === 'R' ? 'read' : 'none';
          const have = parsed.edit ? 'edit' : parsed.read ? 'read' : 'none';
          same = want === have;
          after = formatFls({ read: want !== 'none', edit: want === 'edit' }, flsStyleFor(c));
        } else {
          const parsed = clean(before) ? parseFlag(before) : false;
          if (parsed === null) {
            out.edits.push({ r: m.r, c, value: null, kind: 'unchecked' });
            out.counts.unchecked++;
            unchecked = true;
            out.log.push([tab, String(m.r + 1), s.name, m.name, COL_LABEL[col], before, '', 'Needs review', `"${before}" is not a Y/N value.`]);
            continue;
          }
          same = parsed === v;
          after = formatFlag(v === true, flagStyleFor(c));
        }
        if (same) continue;
        differs = true;
        out.edits.push({ r: m.r, c, value: after, kind: 'changed' });
        out.counts.changed++;
        out.log.push([tab, String(m.r + 1), s.name, m.name, COL_LABEL[col], before, after, 'Mismatch', `${m.match.note ? `${m.match.note} ` : ''}Set to the org's value.${review}`]);
      }
      const target = `${m.match.object}${m.match.recordType ? `.${m.match.recordType.developerName}` : ''}`;
      out.results.push({
        sheet: tab,
        row: m.r + 1,
        subjectType: cfg.subjectType,
        subject: s.name,
        item: `${m.name} (${target})`,
        expected: expected.join(', '),
        actual: actual.join(', '),
        result: differs ? 'Mismatch' : unchecked ? 'Needs review' : 'Match',
        explanation: `${differs ? 'The org differs from the sheet.' : unchecked ? 'Some cells could not be checked.' : 'The org matches the sheet.'}${m.match.note ? ` ${m.match.note}` : ''}${review}`,
      });
    }
  }

  if (cfg.addMissingRows && subjects.length) {
    const coveredObjects = new Set(matches.filter((m) => m.match && !m.match.recordType).map((m) => m.match!.object));
    const coveredRts = new Set(matches.filter((m) => m.match?.recordType).map((m) => `${m.match!.object}.${m.match!.recordType!.developerName}`));
    const objectsWithRows = new Set(matches.filter((m) => m.match).map((m) => m.match!.object));
    const width = Math.max(...grid.map((r) => r?.length ?? 0), t.itemCol + 1, t.apiCol + 1);
    for (const row of matrixRows(
      model,
      subjects.map((s) => s.resolved.members),
    )) {
      if (coveredObjects.has(row.object)) continue;
      if (row.recordType ? coveredRts.has(row.api) : objectsWithRows.has(row.object)) continue;
      if (!subjects.some((s) => grantsAnything(s.resolved.members, row.object))) continue;
      const cells = Array.from({ length: width }, () => '');
      const added = [t.itemCol];
      cells[t.itemCol] = row.label;
      if (t.apiCol >= 0) {
        cells[t.apiCol] = row.api;
        added.push(t.apiCol);
      }
      for (const s of subjects) {
        const org = cellAccess(model, s.resolved.members, row.object, row.recordType?.developerName ?? null);
        const values: string[] = [];
        for (const col of BLOCK_COLS) {
          const c = s.block.cols[col];
          if (c === undefined) continue;
          const v = org[col];
          if (col === 'fls') cells[c] = v === null || v === 'some' ? '' : formatFls({ read: v !== '', edit: v === 'R/W' }, flsStyleFor(c));
          else cells[c] = v === 'some' ? '' : formatFlag(v === true, flagStyleFor(c));
          added.push(c);
          values.push(`${COL_LABEL[col]} ${cellText(v) || '-'}`);
        }
        if (!grantsAnything(s.resolved.members, row.object)) continue;
        out.results.push({
          sheet: tab,
          row: null,
          subjectType: cfg.subjectType,
          subject: s.name,
          item: `${row.label} (${row.api})`,
          expected: '',
          actual: values.join(', '),
          result: 'Extra in org',
          explanation: 'The org grants access to this object, but the sheet has no row for it.',
        });
      }
      out.appended.push({ cells, added });
      out.counts.added++;
      out.log.push([tab, 'Added', subjects.map((s) => s.name).join(', '), row.label, '', 'Not listed', 'Added from org', 'Extra in org', `${row.api}: the org grants access, but the sheet has no row for it.`]);
    }
  }
  return out;
}
