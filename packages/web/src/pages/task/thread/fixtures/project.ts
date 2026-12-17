// The project a thread fixture's task belongs to. The cards need it for two
// things only - who wrote the ask, and which repository a run was on - but
// ProjectDetail is fifty lines of shape either way, so it lives here beside the
// task scenarios rather than being rebuilt in every test that renders a card.

import type { ProjectDetail } from '../../../../api';

export function makeProjectDetail(overrides: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    project: {
      id: 1,
      name: 'Reports',
      role: 'admin',
      auto_run: false,
      max_concurrent: 2,
      max_run_cost: 0,
      auto_approve_plans: false,
      path: '/tmp/reports',
      prefix: null,
      default_repo_id: 1,
      default_workflow_id: 1,
      github_account: null,
    },
    repos: [
      {
        id: 1,
        project_id: 1,
        name: 'reports',
        path: '/tmp/reports',
        default_branch: 'main',
        has_remote: 1,
        full_name: 'acme/reports',
        clone_url: null,
        source: 'local',
        is_reference: 0,
        last_synced_at: null,
        role: null,
        role_source: 'proposed',
        consumes: [],
      },
    ],
    labels: [],
    members: [
      { id: 2, email: 'ana@example.com', name: 'Ana', role: 'admin', avatar_color: '#6e8bff', project_role: 'admin' },
      {
        id: 3,
        email: 'grace@example.com',
        name: 'Grace',
        role: 'member',
        avatar_color: '#3fce7c',
        project_role: 'member',
      },
    ],
    workflows: [{ id: 1, name: 'Feature', description: '', source: 'builtin' }],
    spend: 0,
    ...overrides,
  };
}
