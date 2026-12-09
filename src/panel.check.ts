import { defineCheck } from 'orca/testing'

export default defineCheck({
  empty: {
    results: {
      'workspace.readContext': null,
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] },
      'agent.listSessions': { sessions: [], truncated: false }
    }
  }
})
