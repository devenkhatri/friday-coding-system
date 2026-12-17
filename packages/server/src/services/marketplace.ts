import { getSetting } from '../db.js';
import { workflowFromYaml, type WorkflowDef } from '../workflow-schema.js';
import { errorMessage, HttpError, str } from '../util.js';
import type { MarketplaceEntry } from '@friday/shared';

// The fields read out of one entry in the registry's index.json.
interface MarketplaceIndexEntry {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  author?: unknown;
  tags?: unknown;
  version?: unknown;
  file?: unknown;
}
type MarketplaceIndexRaw = MarketplaceIndexEntry[] | { workflows?: MarketplaceIndexEntry[] };

// The marketplace is a community-run GitHub registry repo:
//   <registry>/index.json                 - list of published workflows
//   <registry>/workflows/<file>.yaml      - the definitions
// Publishing = a pull request to that repo. Friday only ever reads from it.
// The registry base URL points at raw content, e.g.
//   https://raw.githubusercontent.com/<owner>/friday-workflows/main

export function registryUrl(): string | null {
  const url = getSetting('marketplace_url');
  return url ? url.replace(/\/+$/, '') : null;
}

async function fetchText(url: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'friday-ai-workplace' } });
  } catch (err) {
    throw new HttpError(502, `could not reach the marketplace registry: ${errorMessage(err)}`);
  }
  if (!res.ok) throw new HttpError(502, `marketplace registry returned ${res.status} for ${url}`);
  return res.text();
}

export async function fetchIndex(): Promise<MarketplaceEntry[]> {
  const base = registryUrl();
  if (!base) throw new HttpError(400, 'marketplace registry URL is not configured (Settings > Marketplace)');
  let parsed: MarketplaceIndexRaw;
  try {
    parsed = JSON.parse(await fetchText(`${base}/index.json`)) as MarketplaceIndexRaw;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, 'marketplace index.json is not valid JSON');
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.workflows;
  if (!Array.isArray(list)) throw new HttpError(502, 'marketplace index.json has an unexpected shape');
  return list
    .map((e): MarketplaceEntry => ({
      id: str(e.id),
      name: str(e.name),
      description: str(e.description),
      author: str(e.author) || 'unknown',
      tags: Array.isArray(e.tags) ? e.tags.map(t => str(t)) : [],
      version: str(e.version) || '1.0.0',
      file: str(e.file),
    }))
    .filter(e => e.id && e.name && e.file);
}

export async function fetchWorkflowDef(file: string): Promise<WorkflowDef> {
  const base = registryUrl();
  if (!base) throw new HttpError(400, 'marketplace registry URL is not configured');
  if (!/^[\w./-]+\.ya?ml$/i.test(file) || file.includes('..'))
    throw new HttpError(400, 'invalid workflow file reference');
  const text = await fetchText(`${base}/${file.replace(/^\/+/, '')}`);
  return workflowFromYaml(text);
}
