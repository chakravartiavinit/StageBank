// Deterministic field -> generator matching. No LLM: names, formats and example values against src/catalog.ts.
import { CATALOG, HINTS, type CatalogEntry, type Country } from './catalog.ts';

export interface FieldInput {
  name: string;
  type?: string;
  format?: string;
  example?: unknown;
}

export interface Candidate {
  generator: string;
  tool: string;
  args: Record<string, string>;
  output: string;
  countries: Country[];
  confidence: number;
  reasons: string[];
}

export interface Mapped {
  field: string;
  generator: string;
  call: { tool: string; args: Record<string, string> };
  output: string;
  confidence: number;
  level: 'high' | 'medium' | 'low';
  reasons: string[];
  alternatives: { generator: string; confidence: number }[];
  note?: string;
}

export interface Unmatched {
  field: string;
  hint?: string;
  closest?: { generator: string; confidence: number }[];
}

export interface MapResult {
  country: Country | null;
  country_source: 'argument' | 'inferred' | 'unknown';
  mapped: Mapped[];
  unmatched: Unmatched[];
  /** Fewest generator calls that cover every mapped field. */
  calls: { tool: string; args: Record<string, string>; provides: string[] }[];
  notes: string[];
}

const MIN_CONFIDENCE = 0.5;
// Single words that appear in many unrelated names. They never match by suffix or prefix.
const GENERIC = new Set(['name', 'address', 'account', 'number', 'code', 'id', 'type', 'state', 'country', 'city', 'region', 'wallet', 'bank', 'branch', 'tel', 'cell', 'pin', 'mail', 'line1', 'line2', 'upi', 'psp', 'uid', 'sex', 'zip', 'town', 'street', 'routing']);

/** "payerPAN" -> "payer_pan", "Address-Line 1" -> "address_line_1". */
export function snake(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

/** Path segments of a field name: "customer.address[0].postalCode" -> ["customer", "address", "postal_code"]. */
export function segments(name: string): string[] {
  return name
    .split('.')
    .map((s) => snake(s.replace(/\[\d*\]/g, '')))
    .filter(Boolean);
}

const level = (c: number): Mapped['level'] => (c >= 0.8 ? 'high' : c >= 0.65 ? 'medium' : 'low');

interface NameHit {
  score: number;
  reason: string;
}

function nameMatch(entry: CatalogEntry, segs: string[]): NameHit | undefined {
  const leaf = segs[segs.length - 1] ?? '';
  const last2 = segs.slice(-2).join('_');
  const parents = new Set(segs.slice(0, -1).flatMap((s) => s.split('_')));
  const hasContext = (entry.context ?? []).some((w) => parents.has(w) || leaf.split('_').includes(w));
  if (entry.needsContext && !hasContext) return undefined;

  let best: NameHit | undefined;
  const take = (score: number, reason: string) => {
    if (!best || score > best.score) best = { score, reason };
  };
  for (const n of entry.names) {
    if (leaf === n) take(0.85, `name "${leaf}" is a known name for ${entry.id}`);
    else if (segs.length > 1 && last2 === n) take(0.8, `path "${segs.slice(-2).join('.')}" is a known name for ${entry.id}`);
    else if (!GENERIC.has(n) && n.length >= 3) {
      if (leaf.endsWith(`_${n}`)) take(0.65, `name "${leaf}" ends with "${n}"`);
      else if (leaf.startsWith(`${n}_`)) take(0.6, `name "${leaf}" starts with "${n}"`);
    }
  }
  if (!best) {
    for (const w of entry.weak ?? []) {
      if (leaf !== w) continue;
      if (entry.context && !hasContext) continue;
      take(entry.context ? 0.6 : 0.55, `name "${leaf}" is vague; guessing ${entry.id}${entry.context ? ' from the surrounding path' : ''}`);
    }
  }
  if (best && hasContext && entry.context) (best as NameHit).score = Math.min(0.98, (best as NameHit).score + 0.05);
  return best;
}

/** All catalog entries that plausibly fit one field, best first. Entries for other countries are skipped when `country` is set. */
export function candidates(field: FieldInput, country?: Country | null): Candidate[] {
  const segs = segments(field.name);
  const out: Candidate[] = [];
  const nonString = field.type !== undefined && !['string', 'integer', 'number'].includes(field.type);
  for (const entry of CATALOG) {
    if (country && entry.countries.length && !entry.countries.includes(country)) continue;
    const signals: { score: number; reason: string; args?: Record<string, string> }[] = [];
    const nm = nameMatch(entry, segs);
    if (nm) signals.push(nm);
    if (field.format && entry.formats?.includes(field.format.toLowerCase())) {
      signals.push({ score: 0.9, reason: `format "${field.format}" is ${entry.id}` });
    }
    if (typeof field.example === 'string' || typeof field.example === 'number') {
      const ex = String(field.example);
      for (const e of entry.examples ?? []) {
        if (new RegExp(e.pattern).test(ex)) signals.push({ score: e.confidence ?? 0.85, reason: `example value looks like ${entry.id}`, args: e.args });
      }
    }
    if (!signals.length) continue;
    signals.sort((a, b) => b.score - a.score);
    // Several independent signals agreeing is stronger than one.
    let confidence = Math.min(0.98, signals[0].score + 0.06 * (signals.length - 1));
    const reasons = signals.map((s) => s.reason);
    if (nonString) {
      confidence = Math.min(confidence, 0.45);
      reasons.push(`type is ${field.type}, generators return strings`);
    }
    // Example-only matches carry the wallet network.
    const args = { ...(entry.args ?? {}), ...(signals.find((s) => s.args)?.args ?? {}) };
    out.push({ generator: entry.id, tool: entry.tool, args, output: entry.output, countries: entry.countries, confidence: Math.round(confidence * 100) / 100, reasons });
  }
  // Stable sort keeps catalog order for ties, so persona.ids.pan beats kyc_ids(type=pan) and IN beats US.
  return out.sort((a, b) => b.confidence - a.confidence);
}

function hintFor(field: FieldInput): string | undefined {
  const leaf = segments(field.name).at(-1);
  if (!leaf) return undefined;
  const h = HINTS.find((x) => x.names.includes(leaf));
  if (h) return h.hint;
  if (/(^|_)id$/.test(leaf)) return 'An identifier. Carry it from the response of an earlier call, or use a fresh UUID when you are creating the resource.';
  return undefined;
}

export function mapFields(fields: FieldInput[], countryArg?: Country): MapResult {
  const notes: string[] = [];
  let country: Country | null = countryArg ?? null;
  let country_source: MapResult['country_source'] = countryArg ? 'argument' : 'unknown';

  if (!country) {
    // A field that only exists in one country (ifsc, aadhaar, routing number) settles the country for the rest.
    const votes = new Set<Country>();
    for (const f of fields) {
      // Only fields that fit one country alone count (ifsc, aba); account_number fits both.
      const strong = candidates(f).filter((c) => c.confidence >= 0.8);
      const only = new Set(strong.flatMap((c) => (c.countries.length ? c.countries : ['*'])));
      if (strong.length && only.size === 1 && !only.has('*')) votes.add([...only][0] as Country);
    }
    if (votes.size === 1) {
      country = [...votes][0];
      country_source = 'inferred';
      notes.push(`Country ${country} inferred from country-specific fields. Pass \`country\` to override.`);
    } else if (votes.size > 1) {
      notes.push(`Fields point to more than one country (${[...votes].join(', ')}). Pass \`country\` and map again.`);
    }
  }

  const mapped: Mapped[] = [];
  const unmatched: Unmatched[] = [];
  const seen = new Set<string>();
  for (const f of fields) {
    if (!f.name || seen.has(f.name)) continue;
    seen.add(f.name);
    const all = candidates(f, country);
    const [best, ...rest] = all.filter((c) => c.confidence >= MIN_CONFIDENCE);
    if (!best) {
      const closest = all.slice(0, 3).map((c) => ({ generator: c.generator, confidence: c.confidence }));
      unmatched.push({ field: f.name, ...(hintFor(f) ? { hint: hintFor(f) } : {}), ...(closest.length ? { closest } : {}) });
      continue;
    }
    const args = { ...best.args, ...(country && best.tool !== 'wallet_create' ? { country } : {}) };
    const m: Mapped = {
      field: f.name,
      generator: best.generator,
      call: { tool: best.tool, args },
      output: best.output,
      confidence: best.confidence,
      level: level(best.confidence),
      reasons: best.reasons,
      alternatives: rest.slice(0, 3).map((c) => ({ generator: c.generator, confidence: c.confidence })),
    };
    if (!country && best.countries.length) {
      m.note = `Applies to ${best.countries.join('/')} only. Pass \`country\` if this is not the right country.`;
    }
    if (best.tool === 'wallet_create' && !best.args.network) {
      m.note = 'Pass `network` to wallet_create: base-sepolia or ethereum-sepolia for an 0x address, solana-devnet for a base58 address.';
    }
    mapped.push(m);
  }

  // One persona call fills every persona field; group so the agent calls each generator once.
  const calls = new Map<string, MapResult['calls'][number]>();
  for (const m of mapped) {
    const key = JSON.stringify([m.call.tool, m.call.args]);
    const c = calls.get(key) ?? { tool: m.call.tool, args: m.call.args, provides: [] };
    c.provides.push(`${m.field} <- ${m.output}`);
    calls.set(key, c);
  }

  return { country, country_source, mapped, unmatched, calls: [...calls.values()], notes };
}
