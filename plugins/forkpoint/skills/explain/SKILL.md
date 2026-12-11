---
name: explain
description: Map and explain the current project with Forkpoint, as a visual walkthrough of its parts, design decisions and request flows. Use when the user asks how their project works, wants it mapped, or is preparing to present it or for an interview.
argument-hint: "[subfolder]"
---

Map this project with Forkpoint.

1. Call the `forkpoint_explain` tool without `map`. If the user named a subfolder ($ARGUMENTS), pass its absolute path as `project_path`.
2. Read the code it points you to, then call `forkpoint_explain` again with the full `map`: real `file:line` references, the decisions with their likely reasons, and 1-3 request flows.
3. Give the user the walkthrough link it returns.
4. Ask the user, one at a time, whether each inferred reason was really theirs.
