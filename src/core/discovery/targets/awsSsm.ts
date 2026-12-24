import type { Catalog, DiscoveredTarget, DiscoveryInput } from '../scan';
import { type TargetPlugin, extension, isCode, isEnvFile, markerLines } from './common';

function awsSsm(input: DiscoveryInput, catalog: Catalog): DiscoveredTarget[] {
  const rule = catalog.infrastructure['aws-ssm'];
  const candidates = input.files.filter((file) => {
    if (isEnvFile(file.path)) return false;
    const ext = extension(file.path);
    return ext === '.tf' || ext === '.yml' || ext === '.yaml' || ext === '.json' || ext === '.sh' || isCode(file.path);
  });
  const found = candidates.flatMap((file) => markerLines(file, rule.textMarkers));
  if (found.length === 0) return [];
  return [{
    target: 'aws-ssm',
    label: rule.label,
    found: found.slice(0, 10),
    environments: [],
    adapters: awsSsmTarget.adapters,
    needs: awsSsmTarget.needs,
  }];
}

export const awsSsmTarget = {
  id: 'aws-ssm',
  needs: 'AWS credentials on the machine that deploys, and the parameter path to write to. Setup cannot connect it yet; `capy deploy` does.', // COPY-FLAG
  adapters: ['aws-ssm'],
  detect: awsSsm,
} as const satisfies TargetPlugin;
