import type { useI18n } from '../app/I18nContext';

type Translate = ReturnType<typeof useI18n>['t'];

/** Region label lookup shared by the probes page and the monitor form. */
export function probeRegionLabel(region: string, fallback: string, t: Translate): string {
  switch (region) {
    case 'cn':
      return t('probes.region_cn');
    case 'apac-ne':
      return t('probes.region_apac_ne');
    case 'apac-se':
      return t('probes.region_apac_se');
    case 'weur':
      return t('probes.region_weur');
    case 'eeur':
      return t('probes.region_eeur');
    case 'enam':
      return t('probes.region_enam');
    case 'wnam':
      return t('probes.region_wnam');
    case 'oc':
      return t('probes.region_oc');
    case 'overseas':
      return t('probes.region_overseas');
    default:
      return fallback;
  }
}
