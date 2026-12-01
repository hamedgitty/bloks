**Dictation in your own language, in a browser too, and the team conversation can no longer be closed away.**

## What changed

- **Dictation that hears your language.** With a hearer set up in Settings, Voices, Hearing, the microphone in the message box records until you press Stop and sends the clip to it, so dictation works in a browser and in any language your hearer knows, mixed ones included. It shows the time and a level as you speak, adds the words to your draft without sending, and keeps the clip to try again if the hearer fails. In the Mac app you choose which the microphone uses, and the Mac's own recognizer now listens in your language instead of always in US English. Thanks @pycckuu (#558)
- **Antigravity plan usage.** The Gemini pool and the Claude and GPT pool of an Antigravity plan, and the plan's name, show in the context ring, on the Usage page and in limit notices. Thanks @wwCarl (#559)
- **Mentions stand out in rooms.** An @mention is drawn as a pill in your own messages and in everyone else's, the same as while you type it. Thanks @wwCarl (#560)
- **`bloks say --thread`.** An agent can name which of another agent's conversations it is writing to, and a tab opened with `bloks tab` is where its next `bloks say` goes, even before the other agent has answered. Thanks @jrhorne (#563, #564)

## Fixes

- **The team conversation stays.** Closing an agent's Team tab deleted the conversation every member shares, and the next member to open Team started an empty one. Team now stays open like an agent's first conversation, and clearing it keeps it the team's. Thanks @po-trottier (#567)
- **Links in an HTML preview open.** A link in an HTML file's preview left a blank panel. It now opens the way a link in chat does, in the browser you chose, and the preview stays. Thanks @pycckuu (#562)
- **A failed routine has no borrowed summary.** A routine that failed before answering, such as on a sign-in that had run out, showed the conversation's last earlier reply as its result. It now has none. Thanks @alexnayko (#566)
- **Links in Telegram cards stay links.** Text with a link and more than one line in a card sent to Telegram arrived as a code block. It now keeps its links and lines. Thanks @alexnayko (#565)
- **Characters stay whole.** An emoji, or a letter in Cyrillic or Chinese, could arrive as replacement marks when a long request was split across reads. Thanks @rpavlovs (#561)
- Electron 45.4.1, and updated build actions.
