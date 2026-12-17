import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { FileText } from 'lucide-react';
import { api, DOC_REF_RE, type Doc } from '../api';

// `@doc:<slug>` written in any text is a reference to a project document. In
// rendered markdown it becomes a chip that links to the document, titled by the
// document's name, and turns to the warning colour when no document by that slug
// exists - so a broken reference is visible right where it was written.

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
}

const HAS_REF = /@doc:[a-z0-9]/;

// A remark plugin: splits text nodes around each reference and puts a `doc-ref`
// element in its place. Code and inline code are their own node types, so a
// reference quoted inside a snippet stays literal, and the inside of a link is
// left alone rather than nesting a chip in an anchor.
export function remarkDocRefs() {
  return (tree: MdNode) => {
    walk(tree);
  };
}

function walk(node: MdNode): void {
  if (!node.children) return;
  const next: MdNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && child.value && HAS_REF.test(child.value)) {
      let last = 0;
      for (const m of child.value.matchAll(DOC_REF_RE)) {
        const at = m.index ?? 0;
        if (at > last) next.push({ type: 'text', value: child.value.slice(last, at) });
        next.push({ type: 'docRef', data: { hName: 'doc-ref', hProperties: { slug: m[1] } } });
        last = at + m[0].length;
      }
      if (last < child.value.length) next.push({ type: 'text', value: child.value.slice(last) });
    } else {
      if (child.type !== 'link') walk(child);
      next.push(child);
    }
  }
  node.children = next;
}

export function useDocs(projectId: string | number | undefined, enabled = true) {
  return useQuery<{ docs: Doc[] }>({
    queryKey: ['docs', String(projectId)],
    queryFn: () => api.get(`/api/projects/${projectId}/docs`),
    enabled: !!projectId && enabled,
    staleTime: 30_000,
  });
}

export function DocRef({ slug }: { slug: string }) {
  const { projectId } = useParams();
  const { data } = useDocs(projectId);
  const doc = data?.docs.find(d => d.slug === slug);
  const missing = !!data && !doc;
  const cls = `inline-flex items-center gap-1 align-baseline rounded-md border px-1.5 py-px text-[0.92em] font-medium leading-[1.5] no-underline! transition-colors ${
    missing ? 'border-warn/40 text-warn bg-warn/10' : 'border-accent/30 text-accent bg-accent-soft hover:border-accent'
  }`;
  const label = doc ? doc.title : `@doc:${slug}`;
  const title = missing ? `No document called @doc:${slug} in this project` : doc?.description || `@doc:${slug}`;
  if (!projectId)
    return (
      <span className={cls} title={title}>
        <FileText size={12} /> {label}
      </span>
    );
  return (
    <Link to={`/projects/${projectId}/docs/${slug}`} className={cls} title={title}>
      <FileText size={12} /> {label}
    </Link>
  );
}
