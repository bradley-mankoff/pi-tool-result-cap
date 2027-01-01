# pi-tool-result-cap

One limit on every tool result: 48,000 bytes. A result over the limit is stored whole in a file, and the agent sees a notice of at most 16,384 bytes instead, so one noisy command does not fill the conversation. There is no exception for a file or a diff the agent opens by name: what it asks for by name comes whole up to the limit, and past the limit the notice says what is hidden and where the whole of it is.

The notice holds:

- the first lines and the last lines, so the error at the end of a failed command stays visible;
- between them, a list of at most 4,096 bytes of what the hidden part holds, with line numbers: a diff's file names first, then labels printed between commands, then headings, so a script's `#` comment lines cannot crowd the labels out. A run of neighbouring `#` lines lists once, and a tier with more landmarks than fit is spread over the hidden part rather than filled from its top. Text holding no such line says how many lines are hidden;
- the size in bytes, the number of lines, and the path of the file holding the whole result;
- how to get more out of that file with `grep`, `wc`, `head`, `tail` and `sed`.

Where pi itself cut a result before this package saw it — a command printing more than pi passes on, for instance — the whole result is recovered from the full output pi saved, so the file the notice names holds everything, including the part pi cut. Where the whole could not be recovered, the notice says what is missing from its file instead of claiming it holds everything. Where nothing could be stored, the result passes on as it came: nothing is blocked.

A file opened with pi's read tool gets the same notice, but naming the file itself, which holds the whole file. Reading on from a line (`offset`) then gives whole pages of the file up to the limit, each naming the line to go on from, so the pages put together equal the file.

A result of 48,000 bytes or less reaches the agent whole. Where pi cut it by lines, this package restores it whole from the saved full output or the file itself, in place of pi's showing of it. Images pass through beside the notice. Stored files go to the system's scratch area (`$TMPDIR`), one folder per session, outside the working tree. There is nothing to set.

Install: `pi install git:github.com/bradley-mankoff/pi-tool-result-cap`

## Working on it

```sh
npm ci
npm run check
```

The check runs the linter, the type checker and the tests. The tests start real pi sessions against a scripted model, so they need no login; they also use `git`, `python3` and ripgrep (for pi's grep tool).
