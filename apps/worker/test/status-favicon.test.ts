import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  bannerFaviconStatus,
  faviconPath,
  monitorFaviconStatus,
} from '../../web/src/utils/statusFavicon';

describe('status favicon', () => {
  it('maps the public status and monitor status to consistent icons', () => {
    expect(bannerFaviconStatus('operational')).toBe('up');
    expect(bannerFaviconStatus('partial_outage')).toBe('partial');
    expect(bannerFaviconStatus('major_outage')).toBe('down');
    expect(bannerFaviconStatus('maintenance')).toBe('maintenance');
    expect(bannerFaviconStatus('unknown')).toBe('neutral');
    expect(bannerFaviconStatus(undefined)).toBe('neutral');
    expect(monitorFaviconStatus('paused')).toBe('neutral');
    expect(monitorFaviconStatus('unknown')).toBe('neutral');
    expect(monitorFaviconStatus('up')).toBe('up');
    expect(monitorFaviconStatus('down')).toBe('down');
  });

  it('uses the supplied Uptimer waveform mark with a status-specific bottom glow', () => {
    const assets = (['neutral', 'up', 'down', 'maintenance', 'partial'] as const).map((status) =>
      readFileSync(new URL('../../web/public' + faviconPath(status), import.meta.url), 'utf8'),
    );
    for (const asset of assets) {
      expect(asset).toContain('d="M5 32H22L30 24L38 40L46 30H59"');
      expect(asset).toContain('fill="#232838"');
      expect(asset).toContain('translate(32 64)');
      expect(asset).toContain('stroke="#ffffff"');
    }
    expect(assets[0]).toContain('#232838');
    expect(assets[1]).toContain('#20e68c');
    expect(assets[2]).toContain('#ff4e60');
    expect(assets[2]).not.toContain('#20e68c');
    expect(assets[2]).not.toContain('#22c55e');
    expect(assets[2]).toContain('#ff4e60');
    expect(assets[1]).not.toContain('#ff4e60');
    expect(faviconPath('partial')).toBe('/uptimer-mark-partial-v2.svg');
    expect(assets[4]).toContain('#facc15');
    expect(assets[4]).not.toContain('#fbbf24');
    expect(assets[4]).not.toContain('#ff4e60');
    expect(assets[4]).not.toContain('#20e68c');
  });

  it('uses warning yellow for partial outages and red for major outages', () => {
    const styles = readFileSync(new URL('../../web/src/styles.css', import.meta.url), 'utf8');
    expect(styles).toMatch(
      /\.ui-robot-summary-card\[data-status='partial_outage'\] \.ui-robot-summary-mark\s*\{\s*background:\s*#eab308;/,
    );
    expect(styles).toMatch(
      /\.ui-robot-summary-card\[data-status='major_outage'\] \.ui-robot-summary-mark\s*\{\s*background:\s*#ed515d;/,
    );
    expect(styles).toMatch(
      /\.ui-robot-summary-card\[data-status='partial_outage'\] \.ui-robot-summary-title strong\s*\{\s*color:\s*#b98508;/,
    );
    expect(styles).toMatch(
      /\.ui-robot-summary-card\[data-status='major_outage'\] \.ui-robot-summary-title strong\s*\{\s*color:\s*#ed515d;/,
    );
  });
});
