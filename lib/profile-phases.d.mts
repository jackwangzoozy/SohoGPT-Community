/** 两阶段建档的运行时实现保留参考产品格式；写库字段映射由调用方负责。 */
export type Contact = {
  name?: string;
  contactName?: string;
  position?: string;
  email?: string;
  phone?: string;
  whatsapp?: string;
};
export type Certification = {
  name: string;
  source?: string;
  sourceUrl?: string;
  holder?: string;
  number?: string;
  expiry?: string;
  scope?: string;
};
export type Evidence = {
  field: string;
  quote: string;
  value?: string;
  source?: string;
  sourceUrl?: string;
  kind?: "text" | "image";
};
export type ProfileFacts = {
  name: string;
  website: string;
  industry: string;
  founded: string;
  categories: string;
  products: string[];
  markets: string[];
  certifications: Certification[];
  contact: Contact;
};
export type Marketing = {
  description: string;
  strengths: string;
  buyerPersonas: string[];
  applications: string[];
  differentiators: string;
  brandPositioning: string;
  deliveryCapabilities: string;
  contentExclusions: string;
};
export type FactResult = {
  facts: ProfileFacts;
  evidence: Evidence[];
  warnings: string[];
  missingFields: string[];
};
export type MarketingResult = {
  marketing: Marketing;
  inferred: string[];
  evidence: Evidence[];
  warnings: string[];
};
export type PhaseStatus = {
  facts: {
    ok: boolean;
    certifications: number;
    droppedCertifications: number;
    products: number;
    markets: number;
    evidence: number;
  };
  marketing: { ok: boolean; fields: number; inferred: number };
};
export type ProfileDraft = Omit<ProfileFacts, "certifications"> & Marketing & {
  certifications: string[];
  certificationsDetail: Certification[];
  signature: string;
  evidence: Evidence[];
  inferred: string[];
  warnings: string[];
  missingFields: string[];
  phases: PhaseStatus | null;
  revised?: string[];
};
export type PhaseDraft = ProfileDraft;
export type FactInput = {
  orgId?: string;
  userId?: string;
  text?: string;
  hint?: string;
  url?: string;
  ocrText?: string;
  sourceNames?: string[];
};
export const MAX_CERTIFICATIONS: number;
export const MAX_PRODUCTS: number;
export const MAX_MARKETS: number;
export const MAX_EVIDENCE: number;
export const MAX_PERSONAS: number;
export const MAX_APPLICATIONS: number;
export const STAGE1_CHARS: number;
export const INFERABLE_FIELDS: ReadonlySet<string>;
export const FIELDS: readonly (readonly [key: string, label: string, group: string, aliases?: readonly string[]])[];
export const CONTACT_KEYS: readonly (readonly [key: string, max: number])[];
export function fitMaterial(text: string, limit?: number): string;
export function extractFacts(input: FactInput): Promise<FactResult | null>;
export function composeMarketing(input: {
  orgId?: string;
  userId?: string;
  facts: Partial<ProfileFacts>;
  hint?: string;
}): Promise<MarketingResult | null>;
export function buildSignature(input: {
  company?: string;
  facts?: Partial<ProfileFacts>;
  marketing?: Partial<Marketing>;
}): string;
export function reviseDraft(input: {
  orgId?: string;
  userId?: string;
  baseline?: Partial<ProfileDraft>;
  instruction?: string;
}): Promise<Record<string, unknown> | null>;
export function applyRevision(baseline?: Partial<ProfileDraft>, patch?: Record<string, unknown>): ProfileDraft;
export function assembleDraft(input: {
  facts: Partial<ProfileFacts>;
  evidence?: Evidence[];
  marketing: Partial<Marketing>;
  marketingResult?: MarketingResult | null;
  url?: string;
  company?: string;
}): ProfileDraft;
