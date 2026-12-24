// Initialize the module before replacing its snapshot for this isolated suite.
import '../../src/config/connectorRelease';
import { mock } from 'bun:test';

// Only the small set of names exercised in the setup regression fixtures.
// This module is loaded by those tests only, never by a CLI entrypoint.
const services = [
  { id: 'stripe', label: 'Stripe', logo: 'stripe', connector: true, env: ['^STRIPE_'], packages: { go: ['github.com/stripe/stripe-go'] } },
  { id: 'workos', label: 'WorkOS', logo: 'workos', connector: true, env: ['^WORKOS_'] },
  { id: 'garden', label: 'Garden', logo: 'garden', env: ['^BED_(HEIGHT|WIDTH)$'], packages: { pypi: ['plot-layout'] } },
  { id: 'fielddesk', label: 'Field desk', logo: 'field', env: ['^SURVEY_'], packages: { npm: ['@trail/'] } },
  { id: 'weather', label: 'Weather', logo: 'rain', env: ['^RAIN_LIMIT$'], packages: { gem: ['cloud-gauge'] } },
  { id: 'chimes', label: 'Chimes', logo: 'chimes', env: ['^BELL_'], packages: { npm: ['wire-clock'] } },
  { id: 'trail-map', label: 'Trail map', logo: 'trail', env: ['^PARK_MAP_'], packages: { pypi: ['trail-index'] } },
] as const;
mock.module('../../src/config/connectorRelease', () => ({ connectorRelease: { discovery: services } }));
export const fixtureServiceCount = services.length;
