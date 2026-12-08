import { z } from 'zod';
import { CATALOG, HINTS } from '../catalog.ts';
import { BUILDING_BLOCKS, FLOWS, RECIPE, goalMatches, proposeOrder, readGoal } from '../flow.ts';
import { mapFields, type FieldInput } from '../mapper.ts';
import { COUNTRIES } from '../packs.ts';
import { findOperation, loadSpec, type Field, type Operation } from '../spec.ts';
import { defineTool, ToolError } from './tool.ts';

const country = z.enum(COUNTRIES);

const asInputs = (fields: Field[]): FieldInput[] => fields.map((f) => ({ name: f.name, type: f.type, format: f.format, example: f.example as FieldInput['example'] }));
const requestFields = (op: Operation): Field[] => [...(op.request?.fields ?? []), ...op.query_params, ...op.header_params];

export default [
  defineTool({
    name: 'describe_flow',
    title: 'Understand a payment flow',
    description:
      'Step 1 (discover) of a test. Give it the OpenAPI spec of the system under test and it lists the operations (request and response fields, path params, webhooks and callbacks), ' +
      'proposes the order to call them in with reasons (for example POST /payins needs customer_id, which POST /customers returns as id), and suggests a StageBank generator for each request field. ' +
      '`spec` is a file path (.json, .yaml, .yml), an http(s) URL, or the spec text itself; OpenAPI 3.0, 3.1 and Swagger 2.0 work. ' +
      'Call it with no spec when you only have code or docs: it returns the generator catalog, the StageBank building blocks and the 7-step recipe so you can plan the flow yourself. ' +
      'Treat the order as a proposal and check it against the real API behaviour.',
    input: {
      spec: z.string().optional().describe('OpenAPI/Swagger document: file path, http(s) URL, or inline JSON/YAML. Omit if you have none.'),
      goal: z.string().optional().describe('What you want to test, e.g. "INR pay-in, happy path and failures". Used to flag relevant operations and pick building blocks.'),
    },
    async run({ spec, goal }) {
      const g = readGoal(goal);
      if (!spec) {
        return {
          mode: 'catalog',
          goal,
          note: 'No spec given. Read the routes or docs yourself, then use the catalog to map fields (or call map_fields with the field names you found).',
          suggested_flows: g.flows.length ? g.flows : FLOWS.map(({ flow, blocks }) => ({ flow, blocks })),
          country_hint: g.country,
          recipe: RECIPE,
          building_blocks: BUILDING_BLOCKS,
          catalog: CATALOG.map((e) => ({ generator: e.id, countries: e.countries.length ? e.countries : 'any', description: e.description, names: e.names, formats: e.formats })),
          hints: HINTS,
        };
      }

      const parsed = await loadSpec(spec);
      const order = proposeOrder(parsed);
      const byId = new Map(parsed.operations.map((o) => [o.id, o]));

      // Country: from the goal, else from country-specific fields (ifsc, pan, routing number) across the whole spec.
      const all = parsed.operations.flatMap((o) => asInputs(requestFields(o)));
      const overall = mapFields(all, (g.country as 'IN' | 'US' | undefined));
      const steps = order.map((s) => {
        const op = byId.get(s.operation)!;
        const m = mapFields(asInputs(requestFields(op)), overall.country ?? undefined);
        return {
          ...s,
          ...(goalMatches(goal, op) ? { matches_goal: true } : {}),
          fill: Object.fromEntries(m.mapped.map((x) => [x.field, `${x.generator} (${x.level})`])),
        };
      });

      return {
        mode: 'spec',
        goal,
        spec: { title: parsed.title, version: parsed.version, format: parsed.format, servers: parsed.servers },
        country: overall.country,
        country_note: overall.country ? `${overall.country} (${overall.country_source === 'argument' ? 'from the goal' : 'inferred from the fields'}); map_fields lets you override.` : 'Not clear from the spec or goal. Ask which country to test, then pass it to map_fields and the generators.',
        proposed_order: steps,
        operations: parsed.operations,
        webhooks: parsed.webhooks,
        warnings: parsed.warnings,
        next: [
          'Check the order against the real API; the reasons say why each step sits where it does.',
          'Call map_fields({ spec, operationId, country }) for exact generator calls and output paths per operation.',
          'Generate with persona, kyc_ids, bank and wallet_create, then call the APIs in order and carry ids from responses (see `needs`).',
        ],
        recipe: RECIPE,
      };
    },
  }),

  defineTool({
    name: 'map_fields',
    title: 'Map request fields to generators',
    description:
      'Step 2 (map). Given API request fields, proposes which StageBank generator and output path fills each one, with a confidence and the reason: ' +
      'full_name -> persona.name.full, pan -> persona.ids.pan, ifsc -> bank(rail=account).details.ifsc, routing_number -> bank(rail=ach).details.routing_number, destination wallet -> wallet_create.address. ' +
      'Pass `fields` (name, and type, format, example when you know them) or `spec` plus `operationId` to read them from an OpenAPI document. ' +
      'Matching is by name, OpenAPI format and example value; no AI is involved, so check low-confidence rows. Fields it cannot match come back under `unmatched` with a hint when one exists ' +
      '(amount, currency, network, ids from earlier responses). `calls` lists the fewest generator calls that cover everything. Pass `country` (IN or US) when you know it; otherwise it is inferred from fields such as ifsc or ssn.',
    input: {
      fields: z
        .array(
          z.object({
            name: z.string().describe('Field name or dotted path, e.g. "payer_vpa" or "address.postalCode".'),
            type: z.string().optional().describe('JSON type: string, integer, boolean, object, array.'),
            format: z.string().optional().describe('OpenAPI format, e.g. email, date, uuid.'),
            example: z.union([z.string(), z.number(), z.boolean()]).optional().describe('An example value from the docs, if any.'),
          }),
        )
        .max(300)
        .optional()
        .describe('Fields to map. Omit when you pass spec and operationId.'),
      spec: z.string().optional().describe('OpenAPI/Swagger document (file path, URL or inline text). Use with operationId.'),
      operationId: z.string().optional().describe('operationId, or "METHOD /path" such as "POST /customers", of the operation to map.'),
      country: country.optional().describe('Country to generate data for: IN or US.'),
    },
    async run({ fields, spec, operationId, country: c }) {
      const cc = c as 'IN' | 'US' | undefined;
      if (fields?.length) return { source: 'fields', ...mapFields(fields, cc) };
      if (!spec || !operationId) throw new ToolError('Pass `fields`, or `spec` together with `operationId`.');

      const parsed = await loadSpec(spec);
      const op = findOperation(parsed, operationId);
      const step = proposeOrder(parsed).find((s) => s.operation === op.id)!;
      const carried = new Map(step.needs.filter((n) => n.from).map((n) => [n.field, n]));
      const input = [...op.path_params, ...requestFields(op)];
      const result = mapFields(input, cc);
      return {
        source: `${op.id}${op.operationId ? ` (${op.operationId})` : ''}`,
        ...result,
        // Ids returned by an earlier call are carried over, not generated.
        carry: [...carried.values()],
        unmatched: result.unmatched.filter((u) => !carried.has(u.field.split('.').at(-1)!)),
        runs_after: step.reasons.filter((r) => r.startsWith('needs')),
      };
    },
  }),
];
