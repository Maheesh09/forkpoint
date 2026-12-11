---
name: mode
description: Show or change how often Forkpoint stops for a decision (quick, learn or adaptive).
argument-hint: "[quick|learn|adaptive]"
disable-model-invocation: true
---

Run:

```
npx -y forkpoint-mcp@0.7.0 mode $ARGUMENTS
```

Show the user the result. If no mode was given, it prints the current one; then explain the three in one line each:

- quick: stops only for major decisions.
- learn: stops for every decision, with short checks.
- adaptive (default): stops for the topics the user does not know well yet.
