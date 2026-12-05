import { matterChoices } from '../../data/matterChoices.ts';
import { requestCategoryChoices } from '../../data/requestChoices.ts';
import { slaStages, type SlaConfiguration } from '../../types/sla.ts';
import { getSlaStageApplicability, getUnavailableEnabledSlaRules } from './configurationEditor.ts';

export type SlaBrowserFilters = {
  type: SlaConfiguration['configurationType'];
  matter?: string;
  category?: string;
  status?: 'all' | SlaConfiguration['status'] | 'off';
  query?: string;
};

export function paginateSlaConfigurations(records: readonly SlaConfiguration[], requestedPage: number) {
  const pageCount = Math.max(1, Math.ceil(records.length / 20));
  const page = Number.isFinite(requestedPage) ? Math.min(pageCount, Math.max(1, Math.floor(requestedPage))) : 1;
  const offset = (page - 1) * 20;
  return { items: records.slice(offset, offset + 20), page, pageCount, start: records.length ? offset + 1 : 0, end: Math.min(offset + 20, records.length), total: records.length };
}

export function formatSlaRuleDuration(duration: { amount: number; unit: 'days' | 'hours' }): string {
  const minutes = duration.amount * 60;
  if (duration.unit === 'hours' && duration.amount > 0 && duration.amount < 1 && Math.abs(minutes - Math.round(minutes)) < 1e-8 && Math.round(minutes) > 0) {
    const amount = Math.round(minutes);
    return `${amount} business minute${amount === 1 ? '' : 's'}`;
  }
  const amount = Number(duration.amount.toPrecision(6));
  const unit = duration.unit === 'days' ? 'day' : 'hour';
  return `${amount === duration.amount ? '' : '≈ '}${amount} business ${unit}${amount === 1 ? '' : 's'}`;
}

export function summarizeSlaConfiguration(record: SlaConfiguration) {
  if (record.configurationType === 'holidays') return { matter: 'Holiday calendar', category: 'Malaysia', tracked: [], supportedCount: 0, unavailableCount: 0 };
  const policy = record.document;
  const applicability = getSlaStageApplicability(policy);
  const keys = [...applicability.normal, ...applicability.conditional];
  const tracked = slaStages.flatMap(stage => {
    const rule = policy.rules.find(rule => rule.stepKey === stage.key && rule.enabled);
    if (!rule || !keys.includes(stage.key)) return [];
    return [{ key: stage.key, label: stage.label, duration: formatSlaRuleDuration(rule.duration) }];
  });
  return {
    matter: policy.matter === null ? 'All request types' : matterChoices.find(choice => choice.value === policy.matter)?.code ?? 'Unknown matter',
    category: policy.category === null ? 'All categories' : requestCategoryChoices.find(choice => choice.value === policy.category)?.label ?? 'Unknown category',
    tracked,
    supportedCount: keys.length,
    unavailableCount: getUnavailableEnabledSlaRules(policy).length,
  };
}

/** Browsing is read-only. Broad scopes match only compatible request families. */
export function filterSlaConfigurations(records: readonly SlaConfiguration[], filters: SlaBrowserFilters): SlaConfiguration[] {
  const matter = matterChoices.find(choice => String(choice.value) === filters.matter);
  const category = requestCategoryChoices.find(choice => String(choice.value) === filters.category);
  const query = filters.query?.trim().toLocaleLowerCase() ?? '';
  return records.filter(record => {
    if (record.configurationType !== filters.type) return false;
    const summary = summarizeSlaConfiguration(record);
    if (filters.status === 'off') {
      if (record.configurationType !== 'policy' || record.status !== 'Published' || record.document.rules.some(rule => rule.enabled)) return false;
    } else if (filters.status && filters.status !== 'all' && record.status !== filters.status) return false;
    if (record.configurationType === 'policy') {
      if (category && record.document.category !== null && record.document.category !== category.value) return false;
      const recordMatter = matterChoices.find(choice => choice.value === record.document.matter);
      if (category && recordMatter && recordMatter.channel !== category.label.toLowerCase()) return false;
      if (matter) {
        if (record.document.matter !== null && record.document.matter !== matter.value) return false;
        const policyCategory = requestCategoryChoices.find(choice => choice.value === record.document.category);
        if (policyCategory && policyCategory.label.toLowerCase() !== matter.channel) return false;
        if (category && category.label.toLowerCase() !== matter.channel) return false;
      }
    }
    const matterName = record.configurationType === 'policy' ? matterChoices.find(choice => choice.value === record.document.matter)?.label ?? '' : '';
    return !query || `${record.name} ${summary.matter} ${summary.category} ${matterName}`.toLocaleLowerCase().includes(query);
  });
}
