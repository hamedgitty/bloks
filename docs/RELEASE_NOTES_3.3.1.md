**Update Claude and the other engines on a hosted workspace from your own window, and a few fixes.**

## Fixes

- **Engines update on a hosted workspace.** The model picker said a newer Claude was out and to update it on the computer Bloks runs on, which on a hosted workspace is a machine nobody sits at. The owner now has the Update button there, in the model picker and in Settings, Engines, from any device paired as theirs.
  - Where the engine was installed by the system and can't be changed in place, Bloks installs a copy of its own and starts that one, so the newest models show up when it's done.
  - Turns that are running finish first.
  - The same goes for a self-hosted server whose owner has the terminal turned on. Members and agents still can't update an engine.
- **The notch gives your mouse back.** After the pointer left the agents in the notch, clicks near the top of the screen could go nowhere until you opened it again. Thanks @pycckuu (#615)
- **Telegram sends say what went wrong.** When the connection to Telegram fails, the agent is told why, a send that never left is tried once more, and one that may have arrived is no longer called unsent, so you don't get it twice. Thanks @alexnayko (#602)
- **An instruction's earlier answer says so.** Asked twice to carry out the same message about models, an agent now reads that it is the earlier result, and from when. Thanks @rpavlovs (#608)
- **Clearer watchers.** A finding held at a watcher's hourly limit is no longer promised a turn, and the page says the latest look failed until a newer one works. Thanks @rpavlovs (#603)
