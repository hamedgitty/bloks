// A sentence from the server that names a command the way a README does,
// between backticks. Printed as it came, the marks showed: "`codex` CLI not
// found". The command is set in the code face instead, and nothing else in
// the sentence is read as Markdown.
import { Fragment } from "react";

export function CodeWords({ text }: { text: string }) {
  return (
    <>
      {text.split(/`([^`]+)`/).map((part, i) => (
        // every second part is what stood between two backticks
        <Fragment key={i}>{i % 2 ? <code className="font-mono text-[0.94em]">{part}</code> : part}</Fragment>
      ))}
    </>
  );
}
