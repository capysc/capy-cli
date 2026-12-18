import { retrieveWith, type Request } from './retrievalEngine';
import { supabaseProvider, type SupabaseAccess } from './supabaseProvider';

export type { Mode } from './retrievalEngine';
export { mappings } from './supabaseProvider';

// Compatibility entry point for the built-in and the existing fixture harness.
export function retrieve(run:Parameters<typeof retrieveWith>[1],req:Request & SupabaseAccess,deadline:number) {
  return retrieveWith(supabaseProvider(req),run,req,deadline);
}
