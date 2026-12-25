// The one road in for what rides with a message, for every composer: an
// agent's, a room's, and the one a member of the workspace writes in.
//
// A file comes by the picker, a drop or a paste, and each goes through
// the same sorting (src/lib/attachments.ts), shows the same chip, and is
// refused in the same words. What differs between the boxes is passed in:
// where the files go, since a member's are kept apart from the owner's
// and named by an id, and the words, which each box has of its own.
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent as ReactDragEvent } from "react";
import { File as FileIcon } from "@/components/icons";
import { FileImage } from "@/components/icons";
import { Plus } from "@/components/icons";
import { destination, intakeFiles, isLongPaste, OWNER_PLACE, pasteAttachment, uploadFileAttachment, uploadImageAttachment, type AttachPlace, type Attachment } from "@/lib/attachments";
import { heldLine } from "@/lib/pendingImages";
import { uploadPendingImage, usePendingImages } from "./Attachments";
import { BoxButton } from "./Shell";
import { RANK, type Notice } from "./Tray";

export type AttachIntake = ReturnType<typeof useAttachIntake>;

export function useAttachIntake({
  onAdd,
  words,
  place = OWNER_PLACE,
  off = false,
}: {
  /** Chips to join the draft, in the order they were added. */
  onAdd: (added: Attachment[]) => void;
  /** What the box says as a file goes, or does not. */
  words: { sendingFile: (name: string) => string; sendingTheFile: () => string; imageFailed: (name: string, error: string) => string };
  /** Where the files go. */
  place?: AttachPlace;
  /** Nothing can be attached here: a drop and a paste are left alone. */
  off?: boolean;
}) {
  /** Why something did not become a chip, said once, dismissible. */
  const [said, setSaid] = useState<string | null>(null);
  // A picture is a chip from the moment it lands, and joins the draft
  // once the server has it (lib/pendingImages).
  const images = usePendingImages({
    upload: (file, onUploading) => uploadPendingImage(file, onUploading, place),
    onReady: onAdd,
    onFailed: (name, error) => setSaid(words.imageFailed(name, error)),
  });
  // Send pressed while a picture still held it: the tray says why until
  // nothing holds it any more.
  const [sendHeld, setSendHeld] = useState(false);
  const heldBy = heldLine(images.items);
  useEffect(() => {
    if (!heldBy) setSendHeld(false);
  }, [heldBy]);

  const intake = (files: File[]) => {
    if (!files.length || off) return;
    void intakeFiles(files, {
      pathOf: (file) => window.bloks?.filePath?.(file) ?? "",
      uploadImage: (file) => uploadImageAttachment(file, undefined, undefined, undefined, place),
      // a path from here is no use to a server elsewhere: the file goes
      uploadFile: (file) => uploadFileAttachment(file, undefined, place),
      sameComputer: async () => (await destination(undefined, place)).sameComputer,
      onSending: (file) => setSaid(file.name ? words.sendingFile(file.name) : words.sendingTheFile()),
      // each picture is its own chip at once, and settles by itself
      onImage: (file) => images.add([file]),
    }).then(({ attachments: added, refused }) => {
      if (added.length) onAdd(added);
      // pictures alone have nothing to say here: each chip says its own
      if (added.length || refused) setSaid(refused);
    });
  };

  // A file dropped anywhere in the window attaches here, not only one
  // dropped on this box: aiming at the bottom edge is fiddly, and with a
  // hidden Dock it brings the Dock up instead. A drop something else in
  // the window already took (it called preventDefault) is left to it.
  const intakeRef = useRef(intake);
  intakeRef.current = intake;
  const [dropping, setDropping] = useState(false);
  useEffect(() => {
    if (off) return;
    let depth = 0;
    const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes("Files"));
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDropping(true);
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDropping(false);
    };
    const over = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      depth = 0;
      setDropping(false);
      if (e.defaultPrevented || !e.dataTransfer?.files.length) return;
      e.preventDefault();
      intakeRef.current([...e.dataTransfer.files]);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      setDropping(false);
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [off]);

  const notices: Notice[] = [
    ...(said
      ? [{ id: "attach", tone: "warn" as const, rank: RANK.feedback, icon: <FileIcon size={14} />, title: said, onDismiss: () => setSaid(null) }]
      : []),
    ...(sendHeld && heldBy
      ? [{ id: "images-held", tone: "info" as const, rank: RANK.feedback, icon: <FileImage size={14} />, title: heldBy, onDismiss: () => setSendHeld(false) }]
      : []),
  ];

  return {
    images,
    intake,
    dropping,
    notices,
    /** Whether a picture still on its way, or one that failed, holds the
     * message; the tray says so from then until nothing does. */
    holds: () => {
      if (!heldLine(images.now())) return false;
      setSendHeld(true);
      return true;
    },
    /** The message went: what was said about its files is over. */
    clear: () => setSaid(null),
    /** Files in the clipboard become chips; so does a paste long enough
     * to bury the conversation. */
    onPaste: (e: ClipboardEvent) => {
      if (off) return;
      const files = [...e.clipboardData.files];
      if (files.length) {
        e.preventDefault();
        intake(files);
        return;
      }
      const pasted = e.clipboardData.getData("text/plain");
      if (pasted && isLongPaste(pasted)) {
        e.preventDefault();
        onAdd([pasteAttachment(pasted)]);
      }
    },
    /** For the box's own frame, which takes a drop before the window. */
    box: {
      onDragOver: (e: ReactDragEvent) => {
        if (!off && e.dataTransfer.types.includes("Files")) e.preventDefault();
      },
      onDrop: (e: ReactDragEvent) => {
        if (off || !e.dataTransfer.files.length) return;
        e.preventDefault();
        intake([...e.dataTransfer.files]);
      },
    },
  };
}

/** Over the window while a file is held above it: the whole window is the
 * target, so it says so where the eye is. */
export function DropTarget({ label }: { label: string }) {
  return (
    <div className="pointer-events-none fixed inset-2 z-50 flex animate-pop-in items-center justify-center rounded-2xl border-2 border-dashed border-brand/50 bg-background/70">
      <span className="rounded-xl bg-popover px-3.5 py-2 text-body text-foreground shadow-lg shadow-(color:--shadow-color)">{label}</span>
    </div>
  );
}

/** The + at the start of the box, and the picker it opens. */
export function AttachButton({ title, onFiles, disabled }: { title: string; onFiles: (files: File[]) => void; disabled?: boolean }) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={picker}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
      <BoxButton title={title} disabled={disabled} onClick={() => picker.current?.click()}>
        <Plus size={18} />
      </BoxButton>
    </>
  );
}
