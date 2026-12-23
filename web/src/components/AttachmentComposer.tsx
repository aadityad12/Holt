/**
 * Shared attachment upload state and UI for the New chat screen and running chats.
 *
 * File names are strictly untrusted data: always rendered as plain React text,
 * never as HTML or inline styles.
 */
import {
  CHAT_ATTACHMENT_MAX_FILE_BYTES,
  CHAT_ATTACHMENT_MAX_FILES_PER_MESSAGE,
  CHAT_ATTACHMENT_RASTER_MEDIA_TYPES,
  chatAttachmentUrl,
  formatAttachmentSize,
  type ChatAttachmentDto,
} from "@holt/shared";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
} from "react";
import {
  ApiResponseError,
  deleteChatAttachment,
  UnauthorizedError,
  uploadChatAttachment,
} from "../api.js";
import { CrossIcon, FileIcon, PaperclipIcon } from "./icons.js";

export interface DraftAttachment {
  localId: string;
  name: string;
  size: number;
  state: "uploading" | "ready" | "failed";
  attachment?: ChatAttachmentDto | undefined;
  error?: string | undefined;
}

const RASTER_SET: ReadonlySet<string> = new Set(CHAT_ATTACHMENT_RASTER_MEDIA_TYPES);

let nextLocalId = 0;
function makeLocalId(): string {
  nextLocalId += 1;
  return `draft-att-${nextLocalId}`;
}

function errorReason(error: unknown): string {
  if (error instanceof ApiResponseError && error.detail) return error.detail;
  return "Upload failed.";
}

export interface UseAttachmentsOptions {
  sessionId?: string | undefined;
  disabled?: boolean | undefined;
  onUnauthorized?: (() => void) | undefined;
}

export function useAttachments({ sessionId, disabled, onUnauthorized }: UseAttachmentsOptions) {
  const [items, setItems] = useState<DraftAttachment[]>([]);
  const [limitNote, setLimitNote] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const itemsRef = useRef<DraftAttachment[]>(items);
  itemsRef.current = items;
  const inflight = useRef(new Map<string, Promise<void>>());
  const aborts = useRef(new Map<string, AbortController>());
  const dragDepth = useRef(0);
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  useEffect(() => {
    const controllers = aborts.current;
    return () => {
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
    };
  }, []);

  const addFiles = useCallback(
    (incoming: FileList | readonly File[]) => {
      if (disabled) return;
      const list = Array.from(incoming);
      if (list.length === 0) return;
      setLimitNote("");

      const currentCount = itemsRef.current.length;
      const remaining = Math.max(0, CHAT_ATTACHMENT_MAX_FILES_PER_MESSAGE - currentCount);
      if (list.length > remaining) {
        setLimitNote(
          `At most ${CHAT_ATTACHMENT_MAX_FILES_PER_MESSAGE} files can be attached to one message.`,
        );
      }
      const accepted = list.slice(0, remaining);
      if (accepted.length === 0) return;

      const added: DraftAttachment[] = [];
      const toUpload: { localId: string; file: File }[] = [];

      for (const file of accepted) {
        const localId = makeLocalId();
        const name = file.name || "attachment";
        const size = file.size;
        if (size === 0) {
          added.push({ localId, name, size, state: "failed", error: "File is empty." });
          continue;
        }
        if (size > CHAT_ATTACHMENT_MAX_FILE_BYTES) {
          added.push({
            localId,
            name,
            size,
            state: "failed",
            error: "Exceeds 25 MB limit.",
          });
          continue;
        }
        added.push({ localId, name, size, state: "uploading" });
        toUpload.push({ localId, file });
      }

      const nextList = [...itemsRef.current, ...added];
      itemsRef.current = nextList;
      setItems(nextList);

      for (const { localId, file } of toUpload) {
        const controller = new AbortController();
        aborts.current.set(localId, controller);
        const work = uploadChatAttachment(file, {
          ...(sessionId === undefined ? {} : { sessionId }),
          signal: controller.signal,
          ...(onUnauthorizedRef.current === undefined
            ? {}
            : { onUnauthorized: onUnauthorizedRef.current }),
        })
          .then(
            ({ attachment }) => {
              if (controller.signal.aborted) return;
              setItems((current) => {
                const updated = current.map((entry) =>
                  entry.localId === localId
                    ? {
                        ...entry,
                        name: attachment.name,
                        size: attachment.size_bytes,
                        state: "ready" as const,
                        attachment,
                        error: undefined,
                      }
                    : entry,
                );
                itemsRef.current = updated;
                return updated;
              });
            },
            (failure: unknown) => {
              if (controller.signal.aborted) return;
              if (failure instanceof UnauthorizedError) {
                onUnauthorizedRef.current?.();
                return;
              }
              const reason = errorReason(failure);
              setItems((current) => {
                const updated = current.map((entry) =>
                  entry.localId === localId
                    ? { ...entry, state: "failed" as const, error: reason }
                    : entry,
                );
                itemsRef.current = updated;
                return updated;
              });
            },
          )
          .finally(() => {
            aborts.current.delete(localId);
            inflight.current.delete(localId);
          });
        inflight.current.set(localId, work);
      }
    },
    [disabled, sessionId],
  );

  const remove = useCallback((localId: string) => {
    const controller = aborts.current.get(localId);
    if (controller !== undefined) {
      controller.abort();
      aborts.current.delete(localId);
    }
    inflight.current.delete(localId);
    const target = itemsRef.current.find((entry) => entry.localId === localId);
    if (target?.state === "ready" && target.attachment !== undefined) {
      void deleteChatAttachment(target.attachment.id).catch(() => undefined);
    }
    setLimitNote("");
    setItems((current) => {
      const updated = current.filter((entry) => entry.localId !== localId);
      itemsRef.current = updated;
      return updated;
    });
  }, []);

  const waitForUploads = useCallback(async (): Promise<
    { ok: true; ids: string[] } | { ok: false; reason: string }
  > => {
    while (inflight.current.size > 0) {
      await Promise.allSettled([...inflight.current.values()]);
    }
    const settled = itemsRef.current;
    if (settled.some((entry) => entry.state === "failed")) {
      return { ok: false, reason: "Remove failed files before sending." };
    }
    const ids = settled
      .filter(
        (entry): entry is DraftAttachment & { attachment: ChatAttachmentDto } =>
          entry.state === "ready" && entry.attachment !== undefined,
      )
      .map((entry) => entry.attachment.id);
    return { ok: true, ids };
  }, []);

  const clear = useCallback(() => {
    for (const controller of aborts.current.values()) controller.abort();
    aborts.current.clear();
    inflight.current.clear();
    itemsRef.current = [];
    setItems([]);
    setLimitNote("");
  }, []);

  const onPaste = useCallback(
    (event: ClipboardEvent) => {
      const files = event.clipboardData?.files;
      if (files !== undefined && files.length > 0) {
        event.preventDefault();
        addFiles(files);
      }
    },
    [addFiles],
  );

  const onDragEnter = useCallback(
    (event: DragEvent) => {
      if (disabled) return;
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      dragDepth.current += 1;
      setDragOver(true);
    },
    [disabled],
  );

  const onDragOver = useCallback(
    (event: DragEvent) => {
      if (disabled) return;
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    [disabled],
  );

  const onDragLeave = useCallback((event: DragEvent) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragOver(false);
  }, []);

  const onDrop = useCallback(
    (event: DragEvent) => {
      dragDepth.current = 0;
      setDragOver(false);
      if (disabled) return;
      const files = event.dataTransfer?.files;
      if (files !== undefined && files.length > 0) {
        event.preventDefault();
        addFiles(files);
      }
    },
    [addFiles, disabled],
  );

  const hasUploading = items.some((entry) => entry.state === "uploading");
  const hasFailed = items.some((entry) => entry.state === "failed");

  return {
    items,
    limitNote,
    dragOver,
    hasUploading,
    hasFailed,
    addFiles,
    remove,
    waitForUploads,
    clear,
    onPaste,
    onDragEnter,
    onDragOver,
    onDragLeave,
    onDrop,
  };
}

export function AttachButton({
  disabled,
  onFiles,
}: {
  disabled?: boolean | undefined;
  onFiles: (files: FileList) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={picker}
        type="file"
        multiple
        className="visually-hidden"
        tabIndex={-1}
        aria-hidden="true"
        disabled={disabled}
        onChange={(event) => {
          const files = event.currentTarget.files;
          if (files !== null && files.length > 0) onFiles(files);
          event.currentTarget.value = "";
        }}
      />
      <button
        type="button"
        className="chat-attach-btn"
        aria-label="Attach files"
        title="Attach files"
        disabled={disabled}
        onClick={() => picker.current?.click()}
      >
        <PaperclipIcon />
      </button>
    </>
  );
}

export function AttachmentList({
  items,
  limitNote,
  disabled,
  onRemove,
}: {
  items: readonly DraftAttachment[];
  limitNote?: string | undefined;
  disabled?: boolean | undefined;
  onRemove: (localId: string) => void;
}) {
  if (items.length === 0 && !limitNote) return null;
  return (
    <div className="chat-attachments-wrap">
      {items.length > 0 ? (
        <ul className="chat-attachments" aria-label="Attached files">
          {items.map((item) => (
            <li
              key={item.localId}
              className="chat-attachment-chip"
              data-state={item.state}
            >
              <span className="chat-attachment-icon" aria-hidden="true">
                {item.state === "uploading" ? (
                  <span className="chat-attachment-spinner" />
                ) : (
                  <FileIcon />
                )}
              </span>
              <span className="chat-attachment-meta">
                <span className="chat-attachment-name" title={item.name}>
                  {item.name}
                </span>
                <span className="chat-attachment-sub">
                  <span>{formatAttachmentSize(item.size)}</span>
                  {item.state === "uploading" ? (
                    <span className="chat-attachment-status" role="status">
                      Uploading…
                    </span>
                  ) : item.state === "failed" ? (
                    <span className="chat-attachment-error" role="alert">
                      {item.error ?? "Upload failed."}
                    </span>
                  ) : (
                    <span className="visually-hidden">Ready</span>
                  )}
                </span>
              </span>
              <button
                type="button"
                className="chat-attachment-remove"
                aria-label={`Remove ${item.name}`}
                title={`Remove ${item.name}`}
                disabled={disabled}
                onClick={() => onRemove(item.localId)}
              >
                <CrossIcon />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {limitNote ? (
        <p className="chat-attachment-note" role="alert">
          {limitNote}
        </p>
      ) : null}
    </div>
  );
}

export function MessageAttachments({
  attachments,
}: {
  attachments: readonly ChatAttachmentDto[] | undefined;
}) {
  if (attachments === undefined || attachments.length === 0) return null;
  return (
    <ul className="chat-msg-attachments" aria-label="Attached files">
      {attachments.map((att) => {
        const href = chatAttachmentUrl(att.id);
        const showThumb = att.kind === "image" && RASTER_SET.has(att.media_type);
        return (
          <li key={att.id} className="chat-msg-attachment-item">
            <a className="chat-msg-attachment" href={href} download={att.name}>
              {showThumb ? (
                <img
                  className="chat-msg-attachment-thumb"
                  src={href}
                  alt=""
                  loading="lazy"
                />
              ) : (
                <span className="chat-msg-attachment-icon" aria-hidden="true">
                  <FileIcon />
                </span>
              )}
              <span className="chat-msg-attachment-info">
                <span className="chat-msg-attachment-name" title={att.name}>
                  {att.name}
                </span>
                <span className="chat-msg-attachment-size">
                  {formatAttachmentSize(att.size_bytes)}
                </span>
              </span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}
