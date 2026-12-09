export const START = "<!-- forkpoint:start -->";
export const END = "<!-- forkpoint:end -->";

export const RULES = `## Forkpoint: the user makes the design decisions

This project uses Forkpoint. You write the code; the user makes the important design decisions.

**Before implementing an important design choice**, call the \`open_decision\` tool (forkpoint MCP server),
show the user the message it returns, then **stop and wait for their reply**. Do not write code for that
part until you have called \`record_decision\` with their answer.

Important design choices:
- choosing a library, framework, or external service (including adding a dependency)
- database choice, schema, or data model shape
- API style or communication pattern (REST, GraphQL, gRPC, WebSockets, queues, events)
- authentication / session approach
- caching, concurrency or async model, retries and error-handling strategy
- project or module structure, deployment and infrastructure

Not decisions (just do them): naming, formatting, small refactors, bug fixes that keep the design,
and anything already recorded. Call \`list_decisions\` if unsure.

Rules:
- Give 2-4 real alternatives with honest pros and cons. Put your own pick in \`ai_recommendation\`;
  it stays hidden until the user decides, so they think for themselves first.
- Record the user's reason in their own words. Do not rewrite it.
- If the user says "skip", record \`skipped: true\` and use your recommendation.
- Implement what the user chose, even if it differs from your pick. If it has a serious problem
  (security hole, data loss, cannot work), say so once, plainly, then follow their final answer.
- At most one open decision at a time. Batch small related choices into one decision.
- When the user asks to be quizzed or to prepare for a viva or interview, call \`defend_decision\`.
`;

export function wrapped(): string {
  return `${START}\n${RULES}${END}\n`;
}

/** Insert or replace the Forkpoint block inside an existing markdown file's content. */
export function upsertBlock(existing: string): string {
  const block = wrapped();
  const start = existing.indexOf(START);
  const end = existing.indexOf(END);
  if (start !== -1 && end !== -1 && end > start) {
    return existing.slice(0, start) + block + existing.slice(end + END.length + 1);
  }
  if (!existing.trim()) return block;
  return existing.replace(/\s*$/, "\n\n") + block;
}

export const CURSOR_RULE = `---
description: Forkpoint decision points — the user makes the design decisions
alwaysApply: true
---

${RULES}`;
