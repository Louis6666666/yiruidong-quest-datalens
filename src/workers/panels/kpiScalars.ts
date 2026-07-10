import type { ChartKpi } from '@scraper/analyticsCsvClient';

export function kpiNumeric(kpis: ChartKpi[] | undefined, label: string): number | undefined {
  const hit = kpis?.find(k => k.label === label);
  return hit?.numeric ?? undefined;
}

export function engagementScalarsFromKpis(kpis: ChartKpi[] | undefined): Record<string, number | undefined> {
  return {
    active_users: kpiNumeric(kpis, 'engagement_kpi_active_users'),
    new_users: kpiNumeric(kpis, 'engagement_kpi_growth_new_users'),
    retained_7d: kpiNumeric(kpis, 'engagement_kpi_growth_retained_previous_7_days'),
    retained_30d: kpiNumeric(kpis, 'engagement_kpi_growth_retained_previous_30_days'),
    resurrected_7d: kpiNumeric(kpis, 'engagement_kpi_growth_resurrected_previous_7_days'),
    resurrected_30d: kpiNumeric(kpis, 'engagement_kpi_growth_resurrected_previous_30_days'),
    avg_time_per_user_minutes: kpiNumeric(kpis, 'engagement_kpi_avg_time_per_user'),
    avg_time_per_session_minutes: kpiNumeric(kpis, 'engagement_kpi_avg_time_per_session'),
  };
}

export function addonScalarsFromKpis(kpis: ChartKpi[] | undefined): Record<string, number | undefined> {
  return {
    total_entitlements: kpiNumeric(kpis, 'addon_kpi_entitlements'),
    first_time_entitlements: kpiNumeric(kpis, 'addon_kpi_first_time_vs_recurring'),
    total_bundles: kpiNumeric(kpis, 'addon_kpi_bundles'),
    arpu: kpiNumeric(kpis, 'addon_kpi_arpu'),
    arppu: kpiNumeric(kpis, 'addon_kpi_arppu'),
  };
}
