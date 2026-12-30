// What the Library's page, its canvases and the side panel's Canvas all
// do to it, in one place: every change asks the server
// (server/library-routes.ts), says so when it fails, and leaves the
// redraw to the stream, which tells every window at once.
import { api } from "@/state/store";
import { confirm } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import { t } from "@/lib/i18n";
import { titleOf, type LibraryCollection, type LibraryFile, type LibraryItem } from "@/lib/library";

const failed = (error: unknown) => {
  toast.error((error as Error).message);
  return false;
};

export function setStar(item: LibraryItem, starred: boolean): Promise<boolean> {
  return api("/api/library/star", { method: "PUT", body: JSON.stringify({ key: item.key, starred }) }).then(() => true, failed);
}

export function include(collection: string, item: LibraryItem, on: boolean): Promise<boolean> {
  const route = `/api/library/collections/${collection}/items`;
  return (on
    ? api(route, { method: "POST", body: JSON.stringify({ key: item.key }) })
    : api(`${route}?key=${encodeURIComponent(item.key)}`, { method: "DELETE" })
  ).then(() => true, failed);
}

export function newCollection(name: string): Promise<LibraryCollection | null> {
  return api("/api/library/collections", { method: "POST", body: JSON.stringify({ name }) }).then(
    (r: { collection: LibraryCollection }) => r.collection,
    (error: unknown) => (failed(error), null),
  );
}

export function renameCollection(id: string, name: string): Promise<boolean> {
  return api(`/api/library/collections/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }).then(() => true, failed);
}

export async function deleteCollection(collection: LibraryCollection): Promise<boolean> {
  const yes = await confirm({
    title: t("library.deleteCollectionTitle", { name: collection.name }),
    body: t("library.deleteCollectionBody"),
    confirmLabel: t("library.deleteCollection"),
    destructive: true,
  });
  if (!yes) return false;
  return api(`/api/library/collections/${collection.id}`, { method: "DELETE" }).then(() => true, failed);
}

/** A new canvas, by the name the person's language gives an untitled one. */
export function newCanvas(): Promise<string | null> {
  return api("/api/canvases", { method: "POST", body: JSON.stringify({ name: t("canvas.untitled") }) }).then(
    (r: { canvas: { id: string } }) => r.canvas.id,
    (error: unknown) => (failed(error), null),
  );
}

export function renameCanvas(id: string, name: string): Promise<boolean> {
  return api(`/api/canvases/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }).then(() => true, failed);
}

/** A copy of a canvas, to change without changing the first. */
export function duplicateCanvas(canvas: { id: string; name: string }): Promise<string | null> {
  return api("/api/canvases", { method: "POST", body: JSON.stringify({ from: canvas.id, name: t("canvas.copyName", { name: canvas.name }) }) }).then(
    (r: { canvas: { id: string; name: string } }) => {
      toast.success(t("canvas.copied", { name: r.canvas.name }));
      return r.canvas.id;
    },
    (error: unknown) => (failed(error), null),
  );
}

/** Things put on a canvas as they are named, laid out by the server. */
export function addToCanvas(id: string, items: unknown[]): Promise<boolean> {
  return api(`/api/canvases/${id}/elements`, { method: "POST", body: JSON.stringify({ items }) }).then(() => true, failed);
}

/** The last thing an agent did to a canvas, or the change named, undone. */
export function undoAgentChange(id: string, change?: string): Promise<void> {
  return api(`/api/canvases/${id}/undo`, { method: "POST", body: JSON.stringify(change ? { change } : {}) }).then(() => {});
}

/** Deleting, asked first, in words that say what goes and what stays. */
export async function deleteItem(item: LibraryItem): Promise<boolean> {
  const file = item.kind === "file" ? (item as LibraryFile) : null;
  const yes = await confirm({
    title: file ? t("library.deleteFileTitle", { name: titleOf(item) }) : t("library.deleteCanvasTitle", { name: titleOf(item) }),
    body: file ? t("library.deleteFileBody", { agent: file.agent }) : t("library.deleteCanvasBody"),
    confirmLabel: t("library.delete"),
    destructive: true,
  });
  if (!yes) return false;
  const route = file
    ? `/api/library/file?agent=${encodeURIComponent(file.botId)}&name=${encodeURIComponent(file.name)}`
    : `/api/canvases/${item.kind === "canvas" ? item.id : ""}`;
  return api(route, { method: "DELETE" }).then(() => {
    toast.success(t("library.deleted", { name: titleOf(item) }));
    return true;
  }, failed);
}
