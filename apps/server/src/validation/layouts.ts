import { ACCESS_TYPES, accessTypeDef, guessMapping, normalizeHeader, type AccessTypeDef, type SubjectType } from '@spi/shared';

export type DetectedLayout = {
  accessType: string;
  accessTypeLabel: string;
  subjectType: SubjectType | 'column' | null;
  mapping: Record<string, string>;
};

function guessSubjectType(header: string, sheetName: string): SubjectType | null {
  const h = normalizeHeader(header);
  if (h.includes('persona')) return 'persona';
  if (h.includes('profile')) return 'profile';
  if (h.includes('user') || h.includes('assignee')) return 'user';
  if (h.includes('permission set')) return 'permission_set';
  if (h.includes('parent')) return /profile/i.test(sheetName) ? 'profile' : null;
  return null;
}

/** Recognizes sheets in this app's export layout (and common business variants) by their headers. */
export function detectLayout(headers: string[], sheetName = ''): DetectedLayout | null {
  let best: { def: AccessTypeDef; mapping: Record<string, string>; score: number } | null = null;
  for (const def of ACCESS_TYPES) {
    const mapping = guessMapping(def, headers);
    const required = def.fields.filter((f) => f.required).every((f) => mapping[f.id]);
    const oneOf = !def.requireOneOf || def.requireOneOf.some((id) => mapping[id]);
    if (!required || !oneOf) continue;
    const score = Object.keys(mapping).length;
    if (!best || score > best.score) best = { def, mapping, score };
  }
  if (!best) return null;
  const subjectType = best.mapping.subject_type ? 'column' : guessSubjectType(best.mapping.subject, sheetName);
  return {
    accessType: best.def.id,
    accessTypeLabel: best.def.label,
    subjectType: subjectType && (subjectType === 'column' || best.def.subjects.includes(subjectType)) ? subjectType : null,
    mapping: best.mapping,
  };
}

export function templateFor(accessType: string, subjectType: string) {
  const def = accessTypeDef(accessType);
  if (!def) throw Object.assign(new Error(`Unknown access type: ${accessType}`), { statusCode: 400 });
  const subjectHeader = { profile: 'Profile Name', permission_set: 'Permission Set Name', user: 'Username', persona: 'Persona' }[
    subjectType as SubjectType
  ];
  if (!subjectHeader || !def.subjects.includes(subjectType as SubjectType)) {
    throw Object.assign(new Error(`${def.label} cannot be checked for subject type ${subjectType}`), { statusCode: 400 });
  }
  const fields = def.fields.filter((f) => f.kind !== 'subject_type');
  const header = (f: (typeof fields)[number]) => (f.kind === 'subject' ? subjectHeader : f.label.replace(/\s*\(.*\)$/, ''));
  return {
    filename: `${def.id}_${subjectType}_template.csv`,
    headers: fields.map(header),
    example: fields.map((f) => def.example[f.id] ?? ''),
  };
}
