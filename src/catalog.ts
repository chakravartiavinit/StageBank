// Generator catalog: which API request fields each StageBank generator can fill.
// This is plain data. To teach StageBank a new field, add an entry (or extend `names`) and run `npm test`.
//
// `names` are snake_case. A field name is normalised first ("payerPAN" -> "payer_pan", "address.postalCode" ->
// "address_postal_code" for the last two segments) and then compared to these.

export type Country = 'IN' | 'US';
export type GeneratorTool = 'persona' | 'kyc_ids' | 'bank' | 'wallet_create';

export interface CatalogEntry {
  /** Output path as written in docs, e.g. `kyc_ids(type=aadhaar).value`. Unique. */
  id: string;
  tool: GeneratorTool;
  /** Fixed arguments of the generator call besides `country` (type, rail). */
  args?: Record<string, string>;
  /** Path inside the tool output, e.g. `details.ifsc`. */
  output: string;
  /** Countries it applies to. Empty means any country. */
  countries: Country[];
  /** One line for the agent. */
  description: string;
  /** Field names that clearly mean this (snake_case). */
  names: string[];
  /** Vague names (`name`, `address`) that only hint at it. */
  weak?: string[];
  /** OpenAPI `format` values that clearly mean this. */
  formats?: string[];
  /** Regexes for example values. `args` overrides generator args (e.g. the wallet network). */
  examples?: { pattern: string; confidence?: number; args?: Record<string, string> }[];
  /** Words in the parent path (`wallet`, `crypto`) that make weak or context-only names count. */
  context?: string[];
  /** Match only when a context word is present (used for `wire` against `ach`). */
  needsContext?: boolean;
}

const personaEntry = (
  output: string,
  description: string,
  names: string[],
  extra: Partial<CatalogEntry> = {},
): CatalogEntry => ({
  id: `persona.${output}`,
  tool: 'persona',
  output,
  countries: [],
  description,
  names,
  ...extra,
});

const PAN = { pattern: '^[A-Z]{5}[0-9]{4}[A-Z]$', confidence: 0.9 };
const SSN = { pattern: '^[0-9]{3}-[0-9]{2}-[0-9]{4}$', confidence: 0.9 };

// Same four fields exist on US ACH and wire. Wire entries only match when the path says "wire".
const usBank = (rail: 'ach' | 'wire'): CatalogEntry[] => {
  const base = {
    tool: 'bank' as const,
    args: { rail },
    countries: ['US' as const],
    ...(rail === 'wire' ? { needsContext: true, context: ['wire', 'swift', 'international'] } : { context: ['ach'] }),
  };
  const id = (f: string) => `bank(rail=${rail}).details.${f}`;
  return [
    {
      ...base,
      id: id('routing_number'),
      output: 'details.routing_number',
      description: `US ABA routing number (9 digits, real bank, passes the checksum) for ${rail}.`,
      names: ['routing_number', 'routing', 'aba', 'aba_number', 'aba_routing_number', 'routing_no', 'bank_routing_number', 'ach_routing_number', 'wire_routing_number'],
      formats: ['routing', 'aba'],
    },
    {
      ...base,
      id: id('account_number'),
      output: 'details.account_number',
      description: `Synthetic US bank account number for ${rail}.`,
      names: ['account_number', 'bank_account_number', 'account_no', 'acct_number', 'acct_no', 'beneficiary_account_number'],
      weak: ['account'],
    },
    {
      ...base,
      id: id('account_type'),
      output: 'details.account_type',
      description: `Account type (checking or savings) for ${rail}.`,
      names: ['account_type', 'bank_account_type'],
    },
    {
      ...base,
      id: id('bank_name'),
      output: 'details.bank_name',
      description: `Name of the bank that owns the routing number, for ${rail}.`,
      names: ['bank_name', 'name_of_bank', 'financial_institution'],
      weak: ['bank'],
    },
    {
      ...base,
      id: id('account_holder'),
      output: 'details.account_holder',
      description: `Name of the account holder, for ${rail}.`,
      names: ['account_holder', 'account_holder_name', 'holder_name', 'account_name', 'beneficiary_name', 'name_on_account'],
    },
  ];
};

const GENERIC_TAX_ID = ['tax_id', 'national_id', 'id_number', 'government_id', 'document_number', 'kyc_id', 'identity_number'];

export const CATALOG: CatalogEntry[] = [
  // ---- persona: fields every country has ----
  personaEntry('name.full', 'Full name of the customer.', ['full_name', 'fullname', 'customer_name', 'legal_name', 'name_full', 'applicant_name', 'user_name'], {
    weak: ['name'],
  }),
  personaEntry('name.first', 'First (given) name.', ['first_name', 'given_name', 'forename', 'fname', 'name_first']),
  personaEntry('name.last', 'Last (family) name.', ['last_name', 'family_name', 'surname', 'lname', 'name_last']),
  personaEntry('email', 'Email address on example.com.', ['email', 'email_address', 'contact_email', 'e_mail', 'mail'], {
    formats: ['email'],
    examples: [{ pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$', confidence: 0.8 }],
  }),
  personaEntry('phone', 'Phone number in E.164 format.', ['phone', 'phone_number', 'mobile', 'mobile_number', 'mobile_no', 'msisdn', 'contact_number', 'telephone', 'tel', 'cell', 'cellphone'], {
    formats: ['phone', 'tel'],
    examples: [{ pattern: '^\\+[1-9][0-9]{7,14}$', confidence: 0.8 }],
  }),
  personaEntry('dob', 'Date of birth (YYYY-MM-DD), adult.', ['date_of_birth', 'dob', 'birth_date', 'birthdate', 'birthday']),
  personaEntry('gender', 'Gender as M, F or O.', ['gender', 'sex']),
  personaEntry('address.line1', 'First address line.', ['address_line1', 'address_line_1', 'address_1', 'address1', 'street', 'street_address', 'address_street', 'line1', 'line_1', 'address_line'], {
    weak: ['address'],
  }),
  personaEntry('address.line2', 'Second address line.', ['address_line2', 'address_line_2', 'address_2', 'address2', 'line2', 'line_2']),
  personaEntry('address.city', 'City; the postal code belongs to it.', ['city', 'town', 'address_city', 'city_name']),
  personaEntry('address.state', 'State or province; agrees with the city.', ['state', 'province', 'address_state', 'state_code', 'region']),
  personaEntry('address.postal_code', 'Real pincode (IN) or ZIP (US) that belongs to the city.', ['postal_code', 'pincode', 'pin_code', 'zip', 'zip_code', 'zipcode', 'postcode', 'address_postal_code', 'address_zip']),
  personaEntry('address.country', 'ISO country code of the address.', ['country', 'country_code', 'address_country', 'residence_country']),

  // ---- persona: national IDs ----
  personaEntry('ids.pan', 'Indian PAN that matches the persona name. Same value as kyc_ids(type=pan) but coherent with the customer.', ['pan', 'pan_number', 'pan_no', 'pan_card', 'pan_card_number', 'permanent_account_number'], {
    countries: ['IN'],
    formats: ['pan'],
    examples: [PAN],
  }),
  personaEntry('ids.ssn', 'US SSN with a valid structure (never-issued areas excluded).', ['ssn', 'social_security_number', 'social_security_no', 'ssn_number'], {
    countries: ['US'],
    formats: ['ssn'],
    examples: [SSN],
  }),

  // ---- kyc_ids ----
  {
    id: 'kyc_ids(type=pan).value',
    tool: 'kyc_ids',
    args: { type: 'pan' },
    output: 'value',
    countries: ['IN'],
    description: 'Indian PAN with a valid structure. Use persona.ids.pan instead when the PAN must match the customer name.',
    names: ['pan', 'pan_number', 'pan_no', 'pan_card', 'pan_card_number', 'permanent_account_number'],
    weak: GENERIC_TAX_ID,
    formats: ['pan'],
    examples: [PAN],
  },
  {
    id: 'kyc_ids(type=aadhaar).value',
    tool: 'kyc_ids',
    args: { type: 'aadhaar' },
    output: 'value',
    countries: ['IN'],
    description: 'Aadhaar number that passes the Verhoeff checksum.',
    names: ['aadhaar', 'aadhaar_number', 'aadhaar_no', 'aadhar', 'aadhar_number', 'aadhar_no', 'uid', 'uidai', 'aadhaar_id'],
    formats: ['aadhaar'],
    examples: [{ pattern: '^[2-9][0-9]{3} ?[0-9]{4} ?[0-9]{4}$', confidence: 0.55 }],
  },
  {
    id: 'kyc_ids(type=gstin).value',
    tool: 'kyc_ids',
    args: { type: 'gstin' },
    output: 'value',
    countries: ['IN'],
    description: 'GSTIN with a valid structure and check character (for business customers).',
    names: ['gstin', 'gst_number', 'gst_no', 'gst_id', 'gstin_number', 'gst_identification_number'],
    formats: ['gstin'],
    examples: [{ pattern: '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$', confidence: 0.92 }],
  },
  {
    id: 'kyc_ids(type=ssn).value',
    tool: 'kyc_ids',
    args: { type: 'ssn' },
    output: 'value',
    countries: ['US'],
    description: 'US SSN with a valid structure (never-issued areas excluded).',
    names: ['ssn', 'social_security_number', 'social_security_no', 'ssn_number'],
    weak: GENERIC_TAX_ID,
    formats: ['ssn'],
    examples: [SSN],
  },
  {
    id: 'kyc_ids(type=itin).value',
    tool: 'kyc_ids',
    args: { type: 'itin' },
    output: 'value',
    countries: ['US'],
    description: 'US ITIN with a valid structure.',
    names: ['itin', 'itin_number', 'individual_taxpayer_identification_number'],
    examples: [{ pattern: '^9[0-9]{2}-[5-9][0-9]-[0-9]{4}$', confidence: 0.85 }],
  },
  {
    id: 'kyc_ids(type=ein).value',
    tool: 'kyc_ids',
    args: { type: 'ein' },
    output: 'value',
    countries: ['US'],
    description: 'US EIN with a valid structure (for business customers).',
    names: ['ein', 'ein_number', 'fein', 'employer_identification_number', 'employer_id'],
    examples: [{ pattern: '^[0-9]{2}-[0-9]{7}$', confidence: 0.85 }],
  },

  // ---- bank: India ----
  {
    id: 'bank(rail=account).details.account_number',
    tool: 'bank',
    args: { rail: 'account' },
    output: 'details.account_number',
    countries: ['IN'],
    description: 'Synthetic Indian bank account number.',
    names: ['account_number', 'bank_account_number', 'account_no', 'acct_number', 'acct_no', 'acc_no', 'beneficiary_account_number'],
    weak: ['account'],
  },
  {
    id: 'bank(rail=account).details.ifsc',
    tool: 'bank',
    args: { rail: 'account' },
    output: 'details.ifsc',
    countries: ['IN'],
    description: 'Real IFSC code of a real branch; matches bank_name and branch.',
    names: ['ifsc', 'ifsc_code', 'bank_ifsc', 'ifsc_number'],
    formats: ['ifsc'],
    examples: [{ pattern: '^[A-Z]{4}0[A-Z0-9]{6}$', confidence: 0.92 }],
  },
  {
    id: 'bank(rail=account).details.bank_name',
    tool: 'bank',
    args: { rail: 'account' },
    output: 'details.bank_name',
    countries: ['IN'],
    description: 'Name of the bank that owns the IFSC.',
    names: ['bank_name', 'name_of_bank', 'financial_institution'],
    weak: ['bank'],
  },
  {
    id: 'bank(rail=account).details.branch',
    tool: 'bank',
    args: { rail: 'account' },
    output: 'details.branch',
    countries: ['IN'],
    description: 'Branch of the IFSC.',
    names: ['branch', 'branch_name', 'bank_branch'],
  },
  {
    id: 'bank(rail=account).details.account_holder',
    tool: 'bank',
    args: { rail: 'account' },
    output: 'details.account_holder',
    countries: ['IN'],
    description: 'Name of the account holder.',
    names: ['account_holder', 'account_holder_name', 'holder_name', 'account_name', 'beneficiary_name', 'name_on_account'],
  },
  {
    id: 'bank(rail=upi).details.vpa',
    tool: 'bank',
    args: { rail: 'upi' },
    output: 'details.vpa',
    countries: ['IN'],
    description: 'UPI VPA (handle@psp) on a real PSP handle.',
    names: ['vpa', 'upi_id', 'upi_vpa', 'upi_handle', 'upi_address', 'virtual_payment_address', 'payer_vpa', 'upi'],
    formats: ['upi', 'vpa'],
    examples: [{ pattern: '^[A-Za-z0-9._-]{2,256}@[A-Za-z][A-Za-z0-9]{1,63}$', confidence: 0.85 }],
  },
  {
    id: 'bank(rail=upi).details.psp',
    tool: 'bank',
    args: { rail: 'upi' },
    output: 'details.psp',
    countries: ['IN'],
    description: 'UPI PSP handle of the VPA (the part after @).',
    names: ['psp', 'upi_psp', 'psp_handle', 'upi_provider'],
  },

  // ---- bank: United States ----
  ...usBank('ach'),
  ...usBank('wire'),

  // ---- wallets ----
  {
    id: 'wallet_create.address',
    tool: 'wallet_create',
    output: 'address',
    countries: [],
    description: 'Address of a new test wallet. Pass `network` (base-sepolia, ethereum-sepolia, solana-devnet); testnet and devnet only.',
    names: ['wallet_address', 'deposit_address', 'destination_address', 'destination_wallet', 'crypto_address', 'blockchain_address', 'to_address', 'payout_address', 'receiving_address', 'recipient_address', 'onchain_address', 'wallet'],
    weak: ['address'],
    context: ['wallet', 'crypto', 'chain', 'onchain', 'blockchain', 'destination', 'deposit', 'usdc', 'token'],
    examples: [
      { pattern: '^0x[a-fA-F0-9]{40}$', confidence: 0.95, args: { network: 'base-sepolia' } },
      { pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$', confidence: 0.6, args: { network: 'solana-devnet' } },
    ],
  },
];

/** Advice for fields that are not generator output: the agent decides or carries them. Matched on the last name segment. */
export interface Hint {
  names: string[];
  hint: string;
}

export const HINTS: Hint[] = [
  { names: ['network', 'chain', 'blockchain'], hint: 'Choose a test network: base-sepolia, ethereum-sepolia or solana-devnet. Never a mainnet.' },
  { names: ['currency', 'fiat_currency', 'source_currency'], hint: 'Fiat currency of the country: INR for IN, USD for US.' },
  { names: ['asset', 'token', 'crypto_currency', 'destination_currency'], hint: 'Stablecoin to receive. StageBank supports USDC only.' },
  { names: ['amount', 'amount_in', 'amount_out', 'quantity'], hint: 'Pick the amount yourself. Cover a normal amount, the minimum, and an over-limit one.' },
  { names: ['idempotency_key', 'request_id', 'reference', 'reference_id', 'client_reference_id', 'external_id'], hint: 'Use a fresh unique string (UUID). Reuse the same value to test duplicate handling.' },
  { names: ['callback_url', 'webhook_url', 'notification_url', 'return_url', 'redirect_url'], hint: 'URL of your app or a local receiver that can accept the partner webhook.' },
  { names: ['tx_hash', 'transaction_hash', 'txid', 'tx_id'], hint: 'Comes from `fund` (tx_hash) or `wait_for_deposit` (tx_hashes) once testnet funds move.' },
];

export const COUNTRIES: Country[] = ['IN', 'US'];
