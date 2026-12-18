/** Decision-maker candidates are leads to review. Ranking never creates ownership or delivery proof. */
import { emailBelongsToSite, freeMailbox } from "./lead-identity";
import { excludedMailboxReason, emailPurpose, normalizeEmail, sharedMailbox } from "./email-kind";
import { isRelevantProcurementRole, onCompanySite } from "./outreach-recipient";
import { companyishName } from "./recipient-name";

export type BuyerContactCandidate = {
  name?: string; title?: string; email?: string; source?: string; company?: string; emailStatus?: string; heldReason?: string;
};
type Lead = { website?: string; companyName?: string; buyerType?: string; email?: string; contactName?: string };
export type RankedBuyerContact = {
  name: string; title: string; email: string; source: string; company: string;
  relationship: "official_company" | "professional_company";
  addressStatus: "same_record" | "missing" | "held_shared" | "held_domain_mismatch" | "held_name_mismatch" | "held_guess" | "held_conflict";
  rank: number;
};
const str = (v: unknown) => typeof v === "string" ? v.trim() : "";
const norm = (v: unknown) => str(v).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function companyKey(v: unknown) {
  return norm(v).replace(/\b(?:incorporated|corporation|company|limited|llc|inc|ltd|corp|gmbh|plc|co)\b/g, " ").replace(/\s+/g, " ").trim();
}
function localNamePair(email: string, name: string) {
  const ascii = (v: string) => v.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const parts = ascii(name).split(/[^a-z]+/).filter((p) => p.length >= 2 && !/^(mr|mrs|ms|dr|jr|sr)$/.test(p));
  if (!parts.length || companyishName(name)) return false;
  const raw = ascii(email.split("@")[0] || "").split("+")[0] || "";
  const local = raw.replace(/\d+$/, "").replace(/[^a-z]/g, "");
  const first = parts[0]!, last = parts.at(-1)!;
  return new Set([first, parts.join(""), [...parts].reverse().join(""), first + last, first[0] + last, first + last[0]]).has(local);
}
const OBSERVED_HELD = new Set(["held_shared","held_domain_mismatch","held_name_mismatch","held_guess","held_conflict"]);
const isProfessional = (url: URL) => /^(?:[a-z]{2,3}\.|www\.)?linkedin\.com$/.test(url.hostname.toLowerCase()) && /^\/in\/[^/]+\/?$/.test(url.pathname);
function publicSource(value: unknown) {
  try {
    const url = new URL(str(value));
    if (url.protocol !== "https:" || url.username || url.password || url.port || !url.hostname.includes(".")) return null;
    url.hash = "";
    url.search = "";
    return url;
  } catch { return null; }
}
function priority(role: string, buyerType: string) {
  const small = /independent|small shop|local|小店|独立/.test(buyerType.toLowerCase());
  if (/category\s+(?:buyer|lead|manager|head|director)|procurement|purchasing|买手|采购|品类负责人/i.test(role)) return 60;
  if (/\bbuyer\b|sourcing|merchandising|寻源/i.test(role)) return 52;
  if (/owner|founder|店主|创始人/i.test(role)) return small ? 55 : 32;
  return 24;
}

export function rankBuyerContactCandidates(candidates: readonly BuyerContactCandidate[], lead: Lead): RankedBuyerContact[] {
  const website = lead.website || "", company = companyKey(lead.companyName);
  const entries: RankedBuyerContact[] = [];
  for (const candidate of candidates.slice(0, 100)) {
    if (!candidate || typeof candidate !== "object") continue;
    const name = str(candidate.name).slice(0, 120), title = str(candidate.title).slice(0, 160);
    if (!name || !/\p{L}/u.test(name) || !isRelevantProcurementRole(title) ||
      /^(?:buyer|purchase|procurement|operations|sales|team|n a|unknown|姓名不详)$/i.test(norm(name)) ||
      /(?:https?:|@|\d{3,})/i.test(name)) continue;
    const source = publicSource(candidate.source);
    if (!source) continue;
    const employer = companyKey(candidate.company);
    if (employer && company && employer !== company) continue;
    const official = onCompanySite(source.href, website);
    const professional = isProfessional(source) && !!company && employer === company;
    if (!official && !professional) continue;
    const raw = normalizeEmail(str(candidate.email));
    let addressStatus: RankedBuyerContact["addressStatus"] = OBSERVED_HELD.has(str(candidate.heldReason))
      ? str(candidate.heldReason) as RankedBuyerContact["addressStatus"] : "missing";
    if (raw) {
      if (/guess|pattern|generated|inferred|predict|invalid|catch[-_ ]?all|accept[-_ ]all/i.test(str(candidate.emailStatus))) addressStatus = "held_guess";
      else if (sharedMailbox(raw) || excludedMailboxReason(raw) || emailPurpose(raw).purpose !== "person") addressStatus = "held_shared";
      else if (!emailBelongsToSite(raw, website) || freeMailbox(raw)) addressStatus = "held_domain_mismatch";
      else if (!localNamePair(raw, name)) addressStatus = "held_name_mismatch";
      else addressStatus = "same_record";
    }
    const rank = priority(title, lead.buyerType || "") + (official ? 25 : 7) + (addressStatus === "same_record" ? 12 : 0);
    entries.push({ name, title, email: addressStatus === "same_record" ? raw : "", source: source.href, company: str(candidate.company),
      relationship: official ? "official_company" : "professional_company", addressStatus, rank });
  }
  // The same prospective address cannot be paired to two candidates; same person with inconsistent mailboxes is also review-only.
  const addressOwners = new Map<string, Set<string>>(), nameAddresses = new Map<string, Set<string>>();
  for (const row of entries) if (row.email) {
    const who = norm(row.name);
    const owners = addressOwners.get(row.email) ?? new Set<string>();
    owners.add(who);
    addressOwners.set(row.email, owners);
    const addresses = nameAddresses.get(who) ?? new Set<string>();
    addresses.add(row.email);
    nameAddresses.set(who, addresses);
  }
  for (const row of entries) if (row.email &&
    (addressOwners.get(row.email)!.size > 1 || nameAddresses.get(norm(row.name))!.size > 1)) {
    row.email = ""; row.addressStatus = "held_conflict"; row.rank -= 12;
  }
  entries.sort((a,b) => b.rank - a.rank || a.name.localeCompare(b.name) || a.source.localeCompare(b.source));
  const names = new Set<string>();
  return entries.filter((row) => {
    const key = norm(row.name);
    if (names.has(key)) return false;
    names.add(key);
    return true;
  }).slice(0, 8);
}

/** Customer-facing evidence preview. Verification of the selected address is returned by the separate send gate. */
export function buyerContactReview(lead: Lead, sources: { channel: string; evidence: string; sourceUrl: string }[]) {
  const observed: BuyerContactCandidate[] = [];
  for (const source of sources.slice(0, 80)) {
    if (!["content","linkedin","search","profile","people_lookup","decision_maker","contact_candidates","people_web","ai_research","contact_identity"].includes(source.channel)) continue;
    try {
      const row = JSON.parse(source.evidence);
      if (!row || typeof row !== "object") continue;
      const people = Array.isArray(row.contactCandidates) ? row.contactCandidates
        : Array.isArray(row.people) ? row.people
          : source.channel === "contact_identity" ? [row] : [];
      for (const person of people.slice(0, 12)) if (person && typeof person === "object") {
        observed.push({ name: str(person.name), title: str(person.title) || str(person.role),
          source: str(person.source) || str(person.linkedinUrl) || (source.channel === "contact_identity" ? source.sourceUrl : ""),
          company: str(person.company) || str(person.companyName), email: str(person.email) || (source.channel === "contact_identity" ? str(person.address) : ""),
          emailStatus: str(person.emailStatus), heldReason: str(person.addressStatus) });
      }
    } catch { /* historical source may be plain text */ }
  }
  return { candidates: rankBuyerContactCandidates(observed, lead), selectedAddress: normalizeEmail(lead.email || "") };
}
