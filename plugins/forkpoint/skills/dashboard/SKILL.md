---
name: dashboard
description: Open the Forkpoint dashboard (decision journal, practice and skill profile) in the browser.
disable-model-invocation: true
---

Start the Forkpoint dashboard from the current project folder. It is a local server that keeps running, so run it in the background, not in the foreground:

```
npx -y forkpoint-mcp@0.7.0 dashboard $ARGUMENTS
```

It opens the browser by itself. Tell the user the URL it prints (usually http://localhost:4777), and that it stops when this session ends or when they stop the background task.
