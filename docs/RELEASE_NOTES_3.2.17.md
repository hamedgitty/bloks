**A quiet notch, a side panel that stays with its conversation, and Telegram that says why a voice message was not heard.**

## What changed

- **Telegram says why a voice message was not heard.** In your paired chat, a voice message that could not be turned into words now gets the same explanation Settings would give, whether a key file went missing, a key waits for your approval, or OpenAI refused the request and why, and a reminder that the recording was not kept, so it has to be sent again or typed. Your agent hears the same words and is told they give it no new permission. Other chats only learn which service did not answer, never anything about your setup. Thanks @rpavlovs (#582)
- **Tooltips everywhere.** The message box's own buttons, the chat and room headers, the find bar and a workflow's Run now show the app's tooltip instead of the browser's slow one, and a button that is unavailable still says why when you rest on it.

## Fixes

- **The notch goes still.** While an agent worked, the island in the notch kept the Mac's graphics busy on every frame, even closed. A working face now breathes a few times and keeps a quiet ring, the dot of one waiting on you beats a few times and stops, and the closed island checks in every two seconds. Thanks @pycckuu (#583)
- **Resting on a button no longer hides the browser's page.** Every tooltip counted as a menu drawn over the page, so the page went away under the pointer, and after a menu it could stay away. Escape and the sidebar's arrow keys also stopped working while a tooltip showed.
- **The side panel stays with its conversation.** Meeting notes went on recording when you opened another agent, and Stop then tried to open the meeting in the wrong agent's conversation. An expanded panel stayed expanded for the next agent, and after it was hidden. Both now belong to the conversation they were opened in.
- **Only the agent's tabs** in the browser's menu now changes the tabs you see.
- **A browser moved to another side** closes when its last page does, and is known to be open there.
- **A panel in its own window** no longer overwrites the side panel you arranged in the main window, or the other way round.
- **The Files tree** no longer shows the previous agent's files for a moment after you switch.
- **Meeting notes follow the newest words** while you are at the end of the transcript, and stay where you scrolled when you read back.
- **Smaller touches.** A long room name shortens instead of pushing the menu away, closing a room uses the app's own dialog (Escape closes it), a tab's title no longer shifts when its page finishes loading, the voice level meters move without laying the page out again, and with reduced motion on, nothing loops and flickers.
- Electron 45.6.2, and updated libraries.
