**A Library for everything your agents make, a Canvas you and your agents draw on together, and more room for teams of agents that check their own work.**

## What changed

- **The Library.** A new place on the rail with everything your agents made, from every agent, in one view.
  - A grid with previews, or a list, sorted by when it changed, name, type, agent or size.
  - Filter by agent and type, and search by name.
  - Star what matters and keep files in collections of your own, like Launch or Contracts, without moving anything on disk.
  - Open a file in the app's viewer, download it, go back to the conversation it came from, or delete it, after a confirm that says what that removes.
  - Agents can read their own files and the ones you kept with `bloks library`.
- **Canvases.** Boards you and your agents draw on together, built on Excalidraw and loaded only when you open one.
  - Start one in the Library, or show one beside a chat or room in the side panel.
  - Drag files from the Library onto it.
  - Your agents add notes, shapes, arrows and their own files with `bloks canvas add`, and what they add appears as you watch.
  - Every change saves itself, merged so neither of you overwrites the other.

- **Room for teams of agents.** Settings, Behaviour now allows up to 100 turns in a row and up to 300 across separate tasks, and the budget across tasks reaches every way agents keep each other going:
  - A tab an agent opens is a task of its own, with `bloks tab --task`, or by its title.
  - Watchers, routines and jobs an agent sets going count under the budget instead of stopping at the consecutive limit.
  - A coordinator hearing back from parallel tasks at once keeps a task.

  Your budget still bounds the whole chain, whatever the tasks are called. Thanks @pycckuu (#596)
- **12 or 24 changes in a turn.** Settings, Behaviour lets one turn of your own agents make 24 workspace changes instead of 12, with a report to another agent still kept back after the last. Thanks @rpavlovs (#595)
- **Middle click closes a tab,** in the conversation strip and the side panel, browser and terminal tabs included, with the same confirmation as its ×. Thanks @po-trottier (#593)

## Fixes

- **The team conversation comes back.** A team agent whose Team conversation was closed before 3.2.16 has Open the team conversation in its menu, and it is the same one your members write in. Thanks @po-trottier (#567)
- **Clearer recovery when an agent changes its own model.** With a clear, allowed request, the agent uses the supported way to recover and reads back what was saved, rather than asking you again. Thanks @rpavlovs (#594)
- **A flaky check of custom engine headers** now reads every page of the settings it looks through. Thanks @rpavlovs (#587)
- Computer use on cua-driver 0.73.7, and updated libraries.
