import type { ScanOptions } from './protocol';

export interface ScanObservation {
  options: ScanOptions;
  page: {
    snapshot: string;
    url?: unknown;
    title?: unknown;
    elements: Record<string, unknown>[];
    text: Record<string, unknown>[];
    truncated: boolean;
    errors: string[];
  };
  documents: Map<number, string>;
  targets: Map<string, { ref: string; frameId: number; documentId: string }>;
}

const SAMPLE_LIMIT = 5;

function withoutRef(item: Record<string, unknown>) {
  const { ref: _ref, ...rest } = item;
  return rest;
}

function samples(items: Record<string, unknown>[]) {
  return { count: items.length, samples: items.slice(0, SAMPLE_LIMIT) };
}

// Raw element refs are stable within one document; CLI refs deliberately change on every scan.
export function summarizeScanChanges(
  before: ScanObservation,
  after: ScanObservation,
  compact = false,
) {
  // Only compare one-sided observations when the two scans can see the same items.
  const rootChanged = before.options.selector !== after.options.selector;
  const frameChanged = before.options.frameId !== after.options.frameId;
  const controlsChanged =
    Boolean(before.options.find) || rootChanged || before.options.limit !== after.options.limit;
  const textChanged = rootChanged || before.options.text !== after.options.text;
  const scopeChanged = frameChanged || controlsChanged || textChanged;
  const documentsChanged = [
    ...new Set([...before.documents.keys(), ...after.documents.keys()]),
  ].filter(
    (id) =>
      (!frameChanged || (before.documents.has(id) && after.documents.has(id))) &&
      before.documents.get(id) !== after.documents.get(id),
  );
  const comparable = (id: unknown) =>
    typeof id === 'number' &&
    before.documents.has(id) &&
    after.documents.has(id) &&
    !documentsChanged.includes(id);
  const keyed = (observation: ScanObservation) => {
    const result = new Map<string, Record<string, unknown>>();
    for (const element of observation.page.elements) {
      const target = observation.targets.get(String(element.ref));
      if (target && comparable(target.frameId))
        result.set(JSON.stringify([target.frameId, target.documentId, target.ref]), element);
    }
    return result;
  };
  const previous = keyed(before);
  const current = keyed(after);
  const appeared: Record<string, unknown>[] = [];
  const disappeared: Record<string, unknown>[] = [];
  const updated: Record<string, unknown>[] = [];
  const brief = (item: Record<string, unknown>) => {
    if (!compact || !Array.isArray(item.options)) return item;
    const { options: _options, ...rest } = item;
    return { ...rest, optionsOmitted: true };
  };
  for (const [key, element] of current) {
    const old = previous.get(key);
    if (!old) {
      if (!controlsChanged) appeared.push(brief(element));
    } else {
      const fields: Record<string, unknown> = {};
      for (const field of new Set([...Object.keys(old), ...Object.keys(element)])) {
        if (field === 'ref' || field === 'frameId') continue;
        if (JSON.stringify(old[field]) !== JSON.stringify(element[field]))
          fields[field] =
            compact && field === 'options'
              ? { changed: true, valuesOmitted: true }
              : { before: old[field] ?? null, after: element[field] ?? null };
      }
      if (Object.keys(fields).length)
        updated.push({
          ref: element.ref,
          frameId: element.frameId,
          ...(compact ? { text: element.text, role: element.role, context: element.context } : {}),
          fields,
        });
    }
  }
  for (const [key, element] of previous) {
    if (!controlsChanged && !current.has(key)) disappeared.push(brief(withoutRef(element)));
  }
  const textDifference = (left: ScanObservation, right: ScanObservation) => {
    if (textChanged) return [];
    // Keep multiplicity: two identical notices in one frame are two observations.
    const remaining = new Map<string, number>();
    for (const block of right.page.text) {
      const key = JSON.stringify(block);
      remaining.set(key, (remaining.get(key) ?? 0) + 1);
    }
    return left.page.text.filter((block) => {
      if (!comparable(block.frameId)) return false;
      const key = JSON.stringify(block);
      const count = remaining.get(key) ?? 0;
      if (count) remaining.set(key, count - 1);
      return count === 0;
    });
  };
  return {
    basis: 'last_scan',
    fromSnapshot: before.page.snapshot,
    toSnapshot: after.page.snapshot,
    observedOnly: true,
    ...(scopeChanged ? { scopeChanged: true } : {}),
    partial:
      scopeChanged ||
      before.page.truncated ||
      after.page.truncated ||
      before.page.errors.length > 0 ||
      after.page.errors.length > 0,
    documentsChanged,
    ...(before.page.url !== after.page.url
      ? { url: { before: before.page.url, after: after.page.url } }
      : {}),
    ...(before.page.title !== after.page.title
      ? { title: { before: before.page.title, after: after.page.title } }
      : {}),
    elements: {
      appeared: samples(appeared),
      disappeared: samples(disappeared),
      updated: samples(updated),
    },
    text: {
      appeared: samples(textDifference(after, before)),
      disappeared: samples(textDifference(before, after)),
    },
  };
}
