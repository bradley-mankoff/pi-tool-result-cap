# pi-tool-result-cap

A tool result over 16KB is stored whole in a file, and the agent sees its first and last lines, so one noisy command does not fill the conversation.

pi lets a tool result of up to 50KB into the conversation, where it stays and is sent again with every later request. Most of a long test log or search listing is never needed. With this package the agent gets a preview of at most 16KB instead. The preview holds:

- the first lines and the last lines, so the error at the end of a failed command stays visible;
- the size in bytes, the number of lines and the path of the stored file;
- how to get more from that file with `grep`, `wc`, `head` and `tail`, and the advice to hand a synthesis of the whole result to a Scout, meaning a sub-agent that reads it and reports back.

**A file or a diff the agent opens passes whole**, up to pi's own 50KB limit. That covers pi's read tool, and shell commands that only print a file or a diff: `cat`, `head`, `tail`, `nl`, `sed -n`, `git diff`, `git show` and `gh pr diff`, also after a `cd`, between `echo` labels, or piped into `head`, `tail`, `nl` or `sed -n`. A command that also runs anything else is capped. So the agent can open a stored result whole when it needs to.

A result of 16KB or less is not touched. Images pass through beside the preview. Stored files go to the system's scratch area (`$TMPDIR`), one folder per session, outside the working tree. There is nothing to set.

Install: `pi install git:github.com/bradley-mankoff/pi-tool-result-cap`

## Working on it

```sh
npm ci
npm run check
```

The check runs the linter, the type checker and the tests. The tests start real pi sessions against a scripted model, so they need no login; they also use `git` and `python3`.
