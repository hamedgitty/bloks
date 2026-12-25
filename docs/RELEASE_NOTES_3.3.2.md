**Files in shared workspaces, Oh My Pi as an engine, and a tidier app in a small window and on a touch screen.**

## What changed

- **Members can attach photos and files.** Someone you share a workspace with can add pictures and files to a message, to an agent they can talk to or in a room, from the browser and the Mac app. Pictures show in the conversation. Bloks for iPhone and Android can do the same from 3.1.6, on a workspace running this version. Asked for by @Marlonso189 (#605)
- **Oh My Pi is an engine.** It's in the first run wizard, Settings, Engines and the model picker, beside Pi, with its own install, sign in and updates. Its questions about files come to you for a yes or no. By @po-trottier (#606)
- **The Team conversation can be cleared.** Clear it from its tab or from the sidebar. It asks first, and says whose messages go. Asked for by @po-trottier (#607)

## Polish

- **On a touch screen**, controls that only appeared under a mouse are there to tap, small ones are easier to hit, and an info tip opens on a tap.
- **In a small window**, Automations, Settings and the invite fit. The week in Automations opens on today, and a canvas opens on the board.
- A button's tooltip no longer comes back when its menu closes.
- The last two dates under the usage chart no longer run together.

## Fixes

- **A model change with an exception in it is read whole or not at all.** "Switch everyone except Ada Primary to Opus 5.5" could change Ada Primary too. When words in an instruction could be a limit that Bloks didn't read, nothing changes and the agent is told which words. By @rpavlovs (#609)
- **A turn cut off by an engine restarting is picked up in a large folder too.** It could be turned away as "already running", and on Telegram that went out as the answer.
- **A room open to everyone stays open after a member's first post.** It could close to the whole workspace instead.
- **A path on your computer isn't shown to members.** The name of a file you attach is all they see of it.

## Under the hood

- Electron 45.8.2, computer use on cua-driver 0.82.1, and newer versions of the libraries Bloks is built with.
