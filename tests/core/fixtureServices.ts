import { mock } from 'bun:test';

// Only the small set of names exercised in the setup regression fixtures.
// This module is loaded by those tests only, never by a CLI entrypoint.
const services = [
  { id: 'stripe', label: 'Stripe', logo: 'stripe', connector: true, env: ['^STRIPE_'], packages: { go: ['github.com/stripe/stripe-go'] } },
  { id: 'workos', label: 'WorkOS', logo: 'workos', connector: true, env: ['^WORKOS_'] },
  { id: 'openai', label: 'OpenAI', logo: 'openai', env: ['^OPENAI_'] },
  { id: 'anthropic', label: 'Anthropic', logo: 'anthropic', env: ['^ANTHROPIC_'], packages: { pypi: ['anthropic'] } },
  { id: 'postmark', label: 'Postmark', logo: 'postmark', env: ['^POSTMARK_'] },
  { id: 'twilio', label: 'Twilio', logo: 'twilio', env: ['^TWILIO_'], packages: { gem: ['twilio-ruby'] } },
  { id: 'clerk', label: 'Clerk', logo: 'clerk', env: ['^CLERK_'], packages: { npm: ['@clerk/'] } },
  { id: 'sentry', label: 'Sentry', logo: 'sentry', env: ['^SENTRY_'], packages: { npm: ['@sentry/'] } },
  { id: 'posthog', label: 'PostHog', logo: 'posthog', env: ['^POSTHOG_'] },
  { id: 'datadog', label: 'Datadog', logo: 'datadog', env: ['^DD_SERVICE$'] },
  { id: 'mongodb-atlas', label: 'MongoDB', logo: 'mongodb', env: ['^MONGODB_ATLAS_'] },
  { id: 'aws', label: 'AWS', logo: 'amazonwebservices', env: ['^AWS_REGION$'], packages: { pypi: ['boto3'] } }
] as const;
mock.module('../../src/config/serviceCatalog.json', () => ({ default: services }));
export const fixtureServiceCount = services.length;
