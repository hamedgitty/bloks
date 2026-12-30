**A canvas your agents can really draw on, a Bloks that is far lighter while they work, and your Agents page with favorites, teams and drag and drop.**

## The canvas

- **Ask from the board.** Every canvas has an Ask box. Pick a few things, or nothing for the whole board, choose an agent, and it answers right there. You see its cursor and what it draws as it draws it, with Undo and Show beside the answer.
- **Agents draw properly.** An agent says what leads to what, and Bloks lays the diagram out with room between the steps, arrows that stay attached and words that fit. It can also put up a board of columns, and change, join or remove what is already there.
- **Every change can be taken back.** What an agent did is one step you can undo from the canvas, without touching what you drew since.
- **A blank canvas offers a start.** A flow, a mind map or a board, or say what you want on it.
- **It looks like Bloks.** The tools, menus and colors follow your theme, light and dark, and the Library shows what is on each canvas.
- **Nothing is lost.** Strokes made just before you close a tab, lose the connection or switch canvases are kept and saved.

## Lighter

- **An agent writing in the background no longer slows the chat you have open.** With three agents at work elsewhere, an idle chat went from more than a whole processor core to a few percent of one.
- **An idle window rests.** The light beside the chat moves only when you point at it, so the graphics card is no longer kept busy by a window nobody touches.
- **The Timeline** follows a running turn at a fraction of the power. Turning on Reduce motion is no longer needed for any of this. Thanks @pycckuu (#618)

## Agents and rooms

- **Agents and teams.** Favorites, each team and agents in no team have a place in the column, and you can drag an agent onto a team or a favorite. Every drag has the same choice in the agent's menu. Thanks @iamvince (#525)
- **A room's side panel shows one agent's tools.** Pick a face and see that agent's terminal, files, changes, computer and timeline without leaving the room. A dot says who is working and who waits on you. Thanks @iamvince (#522, #523)
- **A Plan panel** keeps the steps an agent is working through in view, and where each one stands.
- **Windows and sides of their own.** The computer and the timeline open in their own windows, and one shell can move to any side from its tab's menu.
- **A room's lead can move work into topics** when it runs on an API engine too. (#523)
- **The Library and Agents pages** keep their column as every other page does: drag its edge, fold it with ⌘B, and it is remembered.

## Hearing, set up by an agent

- **Ask an agent to set up OpenAI hearing,** and Bloks shows a card with the key it would use, what it hears, where that goes and who pays. No key is read or sent until you approve, from your phone or a browser you signed in to.
- **One tick lets that agent reconnect it** if it stops working: the same key, never another. Take it back any time in Settings, Voices.
- On Linux the key can stay in a file of your own. Thanks @rpavlovs (#586, #604)

## Also new

- **Change how much one turn may do from a chat.** Send /turnchanges 12 or /turnchanges 24 in a private chat with an agent on Auto or Full access, or to its Telegram bot. Thanks @rpavlovs (#601)
- **Browser extensions can fill the page in front.** An extension's popup now knows which tab you have open, so a password manager that fills from its popup works in the desktop app. Thanks @pycckuu (#510)
- **An agent on a Mac over SSH** knows that Mac's macOS and Xcode, and that it cannot see the screen there. A first step toward lending a whole computer. Thanks @codiak (#592)
- **All seven languages are complete again,** the canvas and the Library included.

## Fixes

- **Devin carries on.** An empty reply continues in the same session, and its compaction is waited for instead of ending the turn. Thanks @po-trottier (#616)
- **No more half answers.** A message gets one retry even when Bloks restarts in the middle of it, and silence after "Let me check" is not taken for an answer.
- "Rename tab" works for a terminal in the side panel.
- Computer use on cua-driver 0.84.0, Electron 45.8.3 with Chromium's latest security fixes, and updated libraries.
