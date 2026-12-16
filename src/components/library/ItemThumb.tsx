// What a thing in the Library looks like before it is opened: a picture
// as itself, a text by its first lines, a canvas and everything else by
// an icon of its kind. Only what is cheap: the picture is the file the
// browser fetches anyway when it scrolls into view, and the first lines
// came with the list; nothing renders a page or a PDF to show a corner of
// it.
import { useState } from "react";
import { File, FileCode, FileImage, FileSpreadsheet, FileText, FileVideo, Presentation, Shapes } from "@/components/icons";
import { cn } from "@/lib/cn";
import { formatNumber, t } from "@/lib/i18n";
import { typeOf, type ItemType, type LibraryItem } from "@/lib/library";

export function TypeIcon({ type, size = 18 }: { type: ItemType; size?: number }) {
  switch (type) {
    case "document":
      return <FileText size={size} />;
    case "sheet":
      return <FileSpreadsheet size={size} />;
    case "slides":
      return <Presentation size={size} />;
    case "page":
      return <FileCode size={size} />;
    case "image":
      return <FileImage size={size} />;
    case "video":
      return <FileVideo size={size} />;
    case "canvas":
      return <Shapes size={size} />;
    default:
      return <File size={size} />;
  }
}

export const typeLabel = (type: ItemType) => t(`library.type.${type}`);

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return t("artifacts.size.bytes", { n: bytes });
  if (bytes < 1024 * 1024) return t("artifacts.size.kb", { n: formatNumber(bytes / 1024, { maximumFractionDigits: 0 }) });
  return t("artifacts.size.mb", { n: formatNumber(bytes / 1024 / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) });
}

/** The grid's picture of an item, filling the box it is given. */
export function ItemThumb({ item, className, small = false }: { item: LibraryItem; className?: string; small?: boolean }) {
  const type = typeOf(item);
  const [broken, setBroken] = useState(false);
  if (item.kind === "file" && type === "image" && !broken) {
    return (
      <img
        src={item.href}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => setBroken(true)}
        className={cn("size-full object-cover", className)}
      />
    );
  }
  // a row's small square has no room for words: the icon says it better
  if (item.kind === "file" && item.preview && !small) {
    return (
      <div className={cn("size-full overflow-hidden bg-card px-3 py-2.5", className)}>
        <p className="line-clamp-6 whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.45] text-muted-foreground">{item.preview}</p>
      </div>
    );
  }
  return (
    <div className={cn("flex size-full flex-col items-center justify-center gap-1.5 text-muted-foreground", item.kind === "canvas" ? "bg-brand-soft text-brand-ink" : "bg-muted/60", className)}>
      <TypeIcon type={type} size={small ? 15 : 26} />
      {item.kind === "canvas" && !small && <span className="text-small">{t("library.things", { count: item.elements })}</span>}
    </div>
  );
}
