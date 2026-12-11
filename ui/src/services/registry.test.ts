import { describe, expect, it } from 'vitest';
import { getVisibleServices, readySetCloudServices } from './registry';

describe('readySetCloudServices', () => {
  it('includes the default ReadySetCloud app manifest entries', () => {
    expect(readySetCloudServices.map((service) => service.id)).toEqual([
      'readysetcloud',
      'booked',
      'outboxed',
      'bootcamp',
      'olivias-garden-foundation',
      'fantasy',
      'updraft',
      'audio-enhancer'
    ]);
  });
});

describe('fantasy service entry', () => {
  it('is live in the launcher', () => {
    const fantasy = readySetCloudServices.find((service) => service.id === 'fantasy');
    expect(fantasy?.href).toBe('https://fantasy.readysetcloud.io');
    expect(fantasy?.active).toBe(true);
  });
});

describe('updraft service entry', () => {
  it('is live in the launcher', () => {
    const updraft = readySetCloudServices.find((service) => service.id === 'updraft');
    expect(updraft?.href).toBe('https://updraft.readysetcloud.io');
    expect(updraft?.active).toBe(true);
  });
});

describe('audio-enhancer service entry', () => {
  // Registered ahead of launch so its badges are in the catalog before any activity arrives; flip `active`
  // once audio.readysetcloud.io is live.
  it('is registered but hidden from the launcher until the app is live', () => {
    const audio = readySetCloudServices.find((service) => service.id === 'audio-enhancer');
    expect(audio?.href).toBe('https://audio.readysetcloud.io');
    expect(audio?.active).toBe(false);
    expect(getVisibleServices(readySetCloudServices).map((service) => service.id)).not.toContain('audio-enhancer');
  });
});
