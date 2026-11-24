import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { KeyboardEvent } from "react";

import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  CornerDownLeft,
  History,
  MessageSquare,
  Search,
  X,
} from "lucide-react";

export type SearchConversation = {
  id: string;
  title: string;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
};

type ConversationSearchProps = {
  conversations: SearchConversation[];
  activeId: string;
  onClose: () => void;
  onSelect: (id: string) => void;
  onRestore: (id: string) => void;
  busy?: boolean;
};

const LEGACY_ID = "qwen-test";

function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(timestamp);
}

export default function ConversationSearch({
  conversations,
  activeId,
  onClose,
  onSelect,
  onRestore,
  busy = false,
}: ConversationSearchProps) {
  const [query, setQuery] = useState("");

  const [selectedIndex, setSelectedIndex] =
    useState(0);

  const inputRef = useRef<HTMLInputElement>(null);

  const dialogRef = useRef<HTMLDialogElement>(null);

  const resultRefs = useRef<
    Array<HTMLButtonElement | null>
  >([]);

  const results = useMemo(() => {
    const normalized = query
      .trim()
      .toLowerCase();

    const terms = normalized
      .split(/\s+/)
      .filter(Boolean);

    const original: SearchConversation = {
      id: LEGACY_ID,
      title: "Original conversation",
      archivedAt: null,
      createdAt: 0,
      updatedAt: 0,
    };

    const records = [
      ...conversations,
      original,
    ];

    return records
      .filter((conversation) => {
        if (!terms.length) {
          return true;
        }

        const title =
          conversation.title.toLowerCase();

        return terms.every((term) =>
          title.includes(term)
        );
      })
      .sort((a, b) => {
        if (normalized) {
          const aExact =
            a.title.toLowerCase() === normalized;

          const bExact =
            b.title.toLowerCase() === normalized;

          if (aExact !== bExact) {
            return aExact ? -1 : 1;
          }

          const aStarts =
            a.title
              .toLowerCase()
              .startsWith(normalized);

          const bStarts =
            b.title
              .toLowerCase()
              .startsWith(normalized);

          if (aStarts !== bStarts) {
            return aStarts ? -1 : 1;
          }
        }

        const aArchived =
          a.archivedAt !== null;

        const bArchived =
          b.archivedAt !== null;

        if (aArchived !== bArchived) {
          return aArchived ? 1 : -1;
        }

        return b.updatedAt - a.updatedAt;
      });
  }, [conversations, query]);

  const safeIndex = Math.min(
    selectedIndex,
    Math.max(results.length - 1, 0)
  );

  useEffect(() => {
    const dialog = dialogRef.current;

    if (dialog && !dialog.open) {
      dialog.showModal();
    }

    inputRef.current?.focus();

    return () => {
      if (dialog?.open) {
        dialog.close();
      }
    };
  }, []);

  useEffect(() => {
    resultRefs.current[safeIndex]?.scrollIntoView({
      block: "nearest",
    });
  }, [safeIndex, results]);

  function activateResult(
    conversation: SearchConversation
  ) {
    if (busy) {
      return;
    }

    if (conversation.archivedAt !== null) {
      onRestore(conversation.id);
      return;
    }

    onSelect(conversation.id);
  }

  function handleKeyboard(
    event: KeyboardEvent<HTMLDialogElement>
  ) {
    if (event.nativeEvent.isComposing) {
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }

    if (
      event.key === "ArrowDown" &&
      results.length
    ) {
      event.preventDefault();

      setSelectedIndex(
        (safeIndex + 1) % results.length
      );

      return;
    }

    if (
      event.key === "ArrowUp" &&
      results.length
    ) {
      event.preventDefault();

      setSelectedIndex(
        (safeIndex - 1 + results.length) %
          results.length
      );

      return;
    }

    if (
      event.key === "Enter" &&
      event.target === inputRef.current &&
      results.length
    ) {
      event.preventDefault();

      activateResult(results[safeIndex]);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="conversation-search-title"
      onKeyDown={handleKeyboard}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      className="
        fixed inset-0 m-auto
        w-[calc(100%-2rem)] max-w-xl
        overflow-hidden rounded-2xl
        border border-white/10
        bg-[#141417] p-0 text-zinc-100
        shadow-2xl
        backdrop:bg-black/70
        backdrop:backdrop-blur-sm
      "
    >
      <div className="flex flex-col">

        {/* Header */}

        <div className="flex items-center gap-3 border-b border-white/8 px-5 py-4">

          <Search
            size={20}
            className="shrink-0 text-indigo-400"
          />

          <div className="min-w-0 flex-1">

            <h2
              id="conversation-search-title"
              className="sr-only"
            >
              Search conversations
            </h2>

            <input
              ref={inputRef}
              type="search"
              autoComplete="off"
              aria-label="Search conversation titles"
              placeholder="Search conversations..."
              value={query}
              maxLength={120}
              onChange={(event) => {
                setQuery(event.target.value);
                setSelectedIndex(0);
              }}
              className="
                w-full bg-transparent
                text-sm text-zinc-100
                outline-none
                placeholder:text-zinc-500
              "
            />

          </div>

          <button
            type="button"
            aria-label="Close search"
            onClick={onClose}
            className="rounded-lg p-2 text-zinc-500 hover:bg-white/5 hover:text-white"
          >
            <X size={17} />
          </button>

        </div>

        {/* Search summary */}

        <div
          aria-live="polite"
          className="flex items-center justify-between px-5 pb-2 pt-4"
        >

          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            {query.trim()
              ? "Search results"
              : "Recent conversations"}
          </span>

          <span className="text-[10px] text-zinc-600">
            {results.length} results
          </span>

        </div>

        {/* Results */}

        <div className="max-h-[50dvh] min-h-32 overflow-y-auto px-2 pb-3">

          {results.length === 0 && (
            <div className="flex flex-col items-center justify-center px-6 py-12 text-center">

              <div className="mb-4 rounded-xl bg-white/5 p-4 text-zinc-600">
                <Search size={24} />
              </div>

              <p className="text-sm font-medium text-zinc-300">
                No conversations found
              </p>

              <p className="mt-2 text-xs text-zinc-500">
                Try a different search term.
              </p>

            </div>
          )}

          {results.map((conversation, index) => {
            const archived =
              conversation.archivedAt !== null;

            const selected =
              index === safeIndex;

            const Icon =
              conversation.id === LEGACY_ID
                ? History
                : archived
                  ? Archive
                  : MessageSquare;

            return (
              <button
                key={conversation.id}
                ref={(element) => {
                  resultRefs.current[index] =
                    element;
                }}
                type="button"
                disabled={busy}
                onMouseEnter={() =>
                  setSelectedIndex(index)
                }
                onFocus={() =>
                  setSelectedIndex(index)
                }
                onClick={() =>
                  activateResult(conversation)
                }
                className={`
                  mb-1 flex w-full items-center
                  gap-3 rounded-xl px-4 py-3
                  text-left transition-colors
                  disabled:opacity-40
                  ${
                    selected
                      ? "bg-indigo-500/10"
                      : "hover:bg-white/5"
                  }
                `}
              >

                <div
                  className={`
                    flex h-9 w-9 shrink-0
                    items-center justify-center
                    rounded-lg
                    ${
                      archived
                        ? "bg-white/5 text-zinc-500"
                        : "bg-indigo-500/10 text-indigo-400"
                    }
                  `}
                >
                  <Icon size={17} />
                </div>

                <div className="min-w-0 flex-1">

                  <div className="truncate text-sm text-zinc-200">
                    {conversation.title}
                  </div>

                  <div className="mt-1 flex items-center gap-2 text-[10px] text-zinc-500">

                    {archived && (
                      <span>Archived</span>
                    )}

                    {conversation.id === LEGACY_ID && (
                      <span>Original session</span>
                    )}

                    {conversation.id === activeId && (
                      <span className="text-indigo-400">
                        Current
                      </span>
                    )}

                    {conversation.updatedAt > 0 && (
                      <span>
                        {formatDate(
                          conversation.updatedAt
                        )}
                      </span>
                    )}

                  </div>

                </div>

                {archived ? (
                  <ArchiveRestore
                    size={16}
                    className="shrink-0 text-zinc-500"
                  />
                ) : (
                  selected && (
                    <CornerDownLeft
                      size={16}
                      className="shrink-0 text-indigo-400"
                    />
                  )
                )}

              </button>
            );
          })}

        </div>

        {/* Keyboard hints */}

        <div className="flex flex-wrap items-center gap-4 border-t border-white/8 px-5 py-3 text-[10px] text-zinc-500">

          <div className="flex items-center gap-1">

            <kbd className="rounded border border-white/10 p-1">
              <ArrowUp size={11} />
            </kbd>

            <kbd className="rounded border border-white/10 p-1">
              <ArrowDown size={11} />
            </kbd>

            Navigate

          </div>

          <div className="flex items-center gap-1">

            <kbd className="rounded border border-white/10 px-1.5 py-1">
              Enter
            </kbd>

            Select

          </div>

          <div className="flex items-center gap-1">

            <kbd className="rounded border border-white/10 px-1.5 py-1">
              Esc
            </kbd>

            Close

          </div>

        </div>

      </div>
    </dialog>
  );
}
