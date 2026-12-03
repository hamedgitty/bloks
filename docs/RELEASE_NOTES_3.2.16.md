**Dictation in your own language, in a browser too, and the team conversation can no longer be closed away.**

## What changed

- **Dictation that hears your language.** With a hearer set up in Settings, Voices, Hearing, the microphone in the message box records until you press Stop and sends the clip to it, so dictation works in a browser and in any language your hearer knows, mixed ones included. It shows the time and a level as you speak, adds the words to your draft without sending, and keeps the clip to try again if the hearer fails. In the Mac app you choose which the microphone uses, and the Mac's own recognizer now listens in your language instead of always in US English. Thanks @pycckuu (#558)
- **Antigravity plan usage.** The Gemini pool and the Claude and GPT pool of an Antigravity plan, and the plan's name, show in the context ring, on the Usage page and in limit notices. Thanks @wwCarl (#559)
- **Mentions stand out in rooms.** An @mention is drawn as a pill in your own messages and in everyone else's, the same as while you type it. Thanks @wwCarl (#560)
- **`bloks say --thread`.** An agent can name which of another agent's conversations it is writing to, and a tab opened with `bloks tab` is where its next `bloks say` goes, even before the other agent has answered. Thanks @jrhorne (#563, #564)

- **A server's own key file, for hearing only.** A self-hosted server whose operator keeps an OpenAI key in a managed file (`BLOKS_KEYS_FILE`) can offer it for turning speech into text and nothing else. The owner approves it in Settings, Voices, Bloks reads the current key from the file when it hears, and agents never get it. Thanks @rpavlovs (#574)
- **Your agent hears what Bloks told you in Telegram.** When Bloks itself writes in your paired Telegram chat, that a voice note or file did not arrive, that a turn ended without words, or that a file was not sent, your agent is told the same words, marked as Bloks', so its next answer does not contradict them. A file that failed to download for some other reason no longer tells you to make it smaller. Thanks @rpavlovs (#575)

## Fixes

- **The team conversation stays.** Closing an agent's Team tab deleted the conversation every member shares, and the next member to open Team started an empty one. Team now stays open like an agent's first conversation, and clearing it keeps it the team's. Thanks @po-trottier (#567)
- **Links in an HTML preview open.** A link in an HTML file's preview left a blank panel. It now opens the way a link in chat does, in the browser you chose, and the preview stays. Thanks @pycckuu (#562)
- **A failed routine has no borrowed summary.** A routine that failed before answering, such as on a sign-in that had run out, showed the conversation's last earlier reply as its result. It now has none. Thanks @alexnayko (#566)
- **Links in Telegram cards stay links.** Text with a link and more than one line in a card sent to Telegram arrived as a code block, and a link in a step's details arrived as raw Markdown. Both now keep their links and lines. Thanks @alexnayko (#565)
- **A Telegram answer keeps its tables on the backup engine.** A Telegram request that moved to the backup engine, was tried again, or joined a turn already running sent only the words around a card, and its tables were lost. It now arrives the way a direct answer does. Thanks @alexnayko (#573)
- **An answer that cannot reach Telegram says so.** A final answer Telegram did not take was dropped with no trace. Now the log says why, the conversation notes that it did not arrive, and when Telegram refused it outright the chat is told it is in Bloks. Thanks @alexnayko (#576)
- **Characters stay whole.** An emoji, or a letter in Cyrillic or Chinese, could arrive as replacement marks when a long request was split across reads. Thanks @rpavlovs (#561)
- Electron 45.4.1, and updated build actions.
