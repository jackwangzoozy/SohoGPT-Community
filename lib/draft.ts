export type DraftCompany = {
  whatsapp?: string | null;
  name?: string | null;
  product?: string | null;
  advantage?: string | null;
  website?: string | null;
  signature?: string | null;
};

export type DraftLead = {
  companyName?: string | null;
  country?: string | null;
  notes?: string | null;
};

/** 模板开发信：不冒充 AI，只做可靠的第一版；AI 可在对话里改写 */
export function templateDraft(company: DraftCompany, lead: DraftLead) {
  const product = company.product?.trim() || "[your product]";
  const companyName = company.name?.trim() || "[Your company]";
  const advantage = company.advantage?.trim() || "[Add one verified product advantage here.]";
  const target = lead.companyName?.trim() || "there";
  const country = lead.country?.trim();

  const subject = `${product} supply for ${target}`;
  const body = [
    `Hello ${target} team,`,
    "",
    `I'm reaching out from ${companyName}. We supply ${product}${country ? `, and we work with buyers in ${country}` : ""}.`,
    "",
    advantage,
    "",
    "Would it be useful if I sent a short product overview with specifications and MOQ for your review?",
    "",
    // 0114：按业主要求删除退订句，模板信也不再加。
    "Best regards,",
    company.signature?.trim() || companyName,
    company.website?.trim() || "",
  ]
    .filter((l) => l !== undefined)
    .join("\n");

  return { subject: subject.slice(0, 120), body };
}
