// Keep the same rules in onboarding, agent files, help and connector authoring.
export const SECRET_HANDLING = [
  'Never write plaintext secrets anywhere or generate code that does. This applies to local and remote work, containers, CI, tests and debugging. Temporary files, ignored files and owner-only files are no exception. Keep secrets out of .env files, JSON, scripts, logs, caches, chat and command arguments.',
  'Store secrets through Capy. Use protected Keep input or pipe an authorized source directly to capy add or capy edit. Never ask for secrets in chat. Use names in code and configuration. Run trusted consumers with capy run. Never dump the environment or redirect decrypted output to a file.',
  'If access is missing or a tool requires a plaintext file, stop that step and report the missing capability. Never bypass Capy. Report any existing plaintext secret by location only and preserve the source until migration is verified.',
] as const;
