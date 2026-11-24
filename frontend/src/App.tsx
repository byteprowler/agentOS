import { useEffect, useRef, useState } from "react";

import type {
	FormEvent,
	KeyboardEvent,
} from "react";

import {
	Activity,
	Archive,
	ArchiveRestore,
	ArrowUp,
	BookOpen,
	BrainCircuit,
	Check,
	ChevronDown,
	ChevronRight,
	Code2,
	Ellipsis,
	FileText,
	History,
	Menu,
	MessageSquare,
	PanelLeftClose,
	PanelLeftOpen,
	Pencil,
	Plus,
	Search,
	Settings,
	ShieldCheck,
	Sparkles,
	X,
} from "lucide-react";

import ConversationSearch from "./components/ConversationSearch";

// ==========================================
// TYPES
// ==========================================

type Role = "user" | "assistant";

type ChatMessage = {
	id: string;
	role: Role;
	content: string;
};

type Conversation = {
	id: string;
	title: string;
	titleSource?: "default" | "generated" | "manual";
	archivedAt: number | null;
	createdAt: number;
	updatedAt: number;
};

type StoredMessage = {
	model?: Array<{
		role?: string;
		content?:
		| string
		| Array<{
			type: string;
			text?: string;
		}>;
	}>;
};

type AgentResponse = {
	status: string;
	text?: string | null;
	reason?: string | null;
	conversation?: Conversation;
};

// ==========================================
// CONSTANTS
// ==========================================

const LEGACY_ID = "qwen-test";

const CONVERSATIONS_URL = "/api/conversations";

const agentUrl = (id: string) =>
	`/agents/assistant/${encodeURIComponent(id)}`;

const sections = [
	{
		title: "Workspace",
		items: [
			{
				label: "Chat",
				icon: MessageSquare,
				available: true,
			},
			{
				label: "Research",
				icon: BookOpen,
				available: false,
			},
			{
				label: "Code Studio",
				icon: Code2,
				available: false,
			},
			{
				label: "Documents",
				icon: FileText,
				available: false,
			},
		],
	},
	{
		title: "System",
		items: [
			{
				label: "Agents",
				icon: BrainCircuit,
				available: false,
			},
			{
				label: "Settings",
				icon: Settings,
				available: false,
			},
		],
	},
];

// ==========================================
// HELPERS
// ==========================================

function extractContent(message: StoredMessage): string {
	const content = message.model?.[0]?.content;

	if (typeof content === "string") {
		return content;
	}

	if (Array.isArray(content)) {
		return content
			.filter((part) => part.type === "text")
			.map((part) => part.text ?? "")
			.join("\n");
	}

	return "";
}

function isConversation(
	value: unknown
): value is Conversation {
	if (
		typeof value !== "object" ||
		value === null
	) {
		return false;
	}

	const record = value as Record<string, unknown>;

	return (
		typeof record.id === "string" &&
		typeof record.title === "string" &&
		typeof record.createdAt === "number" &&
		typeof record.updatedAt === "number" &&
		(
			record.archivedAt === null ||
			typeof record.archivedAt === "number"
		) &&
		(
			record.titleSource === undefined ||
			record.titleSource === "default" ||
			record.titleSource === "generated" ||
			record.titleSource === "manual"
		)
	);
}

async function readJson(
	response: Response
): Promise<unknown> {
	if (!response.ok) {
		let message = `HTTP ${response.status}`;

		try {
			const data = await response.json() as {
				error?: unknown;
			};

			if (typeof data.error === "string") {
				message = data.error;
			}
		} catch {
			// Retain HTTP status message.
		}

		throw new Error(message);
	}

	return response.json();
}

function asError(error: unknown): string {
	return error instanceof Error
		? error.message
		: "Unexpected error";
}

function sortConversations(
	conversations: Conversation[]
): Conversation[] {
	return [...conversations].sort(
		(a, b) => b.updatedAt - a.updatedAt
	);
}

// ==========================================
// APP
// ==========================================

function App() {
	const [sidebarOpen, setSidebarOpen] = useState(true);

	const [mobileSidebarOpen, setMobileSidebarOpen] =
		useState(false);

	const [searchOpen, setSearchOpen] = useState(false);

	const [conversations, setConversations] =
		useState<Conversation[]>([]);

	const [activeId, setActiveId] = useState(LEGACY_ID);

	const [openMenuId, setOpenMenuId] =
		useState<string | null>(null);

	const [editingId, setEditingId] =
		useState<string | null>(null);

	const [renameValue, setRenameValue] = useState("");

	const [renaming, setRenaming] = useState(false);

	const [renameError, setRenameError] =
		useState<string | null>(null);

	const [archiveOpen, setArchiveOpen] = useState(false);

	const [archiveBusyId, setArchiveBusyId] =
		useState<string | null>(null);

	const [registryLoading, setRegistryLoading] =
		useState(true);

	const [historyLoading, setHistoryLoading] =
		useState(true);

	const [creating, setCreating] = useState(false);

	const [sending, setSending] = useState(false);

	const [messages, setMessages] =
		useState<ChatMessage[]>([]);

	const [input, setInput] = useState("");

	const [status, setStatus] = useState("Connecting...");

	const [error, setError] =
		useState<string | null>(null);

	const bottomRef = useRef<HTMLDivElement>(null);

	const renameLock = useRef(false);
	const archiveLock = useRef(false);
	const sendLock = useRef(false);
	const createLock = useRef(false);

	const archiveBusy = archiveBusyId !== null;

	const activeConversations = conversations.filter(
		(conversation) => conversation.archivedAt === null
	);

	const archivedConversations = conversations.filter(
		(conversation) => conversation.archivedAt !== null
	);

	const activeTitle =
		activeId === LEGACY_ID
			? "Original conversation"
			: conversations.find(
				(conversation) => conversation.id === activeId
			)?.title ?? "Conversation";

	const controlsBusy =
		sending ||
		creating ||
		renaming ||
		archiveBusy ||
		historyLoading;

	// ========================================
	// GLOBAL KEYBOARD SHORTCUTS
	// ========================================

	useEffect(() => {
		function handleShortcut(event: globalThis.KeyboardEvent) {
			if (event.isComposing || event.repeat) {
				return;
			}

			if (
				(event.ctrlKey || event.metaKey) &&
				event.key.toLowerCase() === "k"
			) {
				event.preventDefault();

				if (registryLoading) {
					return;
				}

				setOpenMenuId(null);

				setSearchOpen((previous) => !previous);
			}
		}

		window.addEventListener(
			"keydown",
			handleShortcut
		);

		return () => {
			window.removeEventListener(
				"keydown",
				handleShortcut
			);
		};
	}, [registryLoading]);

	// ========================================
	// LOAD CONVERSATION REGISTRY
	// ========================================

	useEffect(() => {
		let cancelled = false;

		async function loadRegistry() {
			try {
				const response = await fetch(CONVERSATIONS_URL, {
					credentials: "same-origin",
					cache: "no-store",
				});

				const data = await readJson(response);

				if (
					typeof data !== "object" ||
					data === null ||
					!("conversations" in data) ||
					!Array.isArray(data.conversations)
				) {
					throw new Error("Invalid conversation list");
				}

				const records = (
					data.conversations as unknown[]
				).filter(isConversation);

				if (!cancelled) {
					setConversations(
						sortConversations(records)
					);
				}
			} catch (err) {
				if (!cancelled) {
					setError(
						`Conversation list: ${asError(err)}`
					);
				}
			} finally {
				if (!cancelled) {
					setRegistryLoading(false);
				}
			}
		}

		void loadRegistry();

		return () => {
			cancelled = true;
		};
	}, []);

	// ========================================
	// LOAD CONVERSATION HISTORY
	// ========================================

	useEffect(() => {
		const controller = new AbortController();

		async function loadHistory() {
			try {
				const response = await fetch(
					agentUrl(activeId),
					{
						credentials: "same-origin",
						cache: "no-store",
						signal: controller.signal,
					}
				);

				const data = await readJson(response);

				if (!Array.isArray(data)) {
					throw new Error(
						"Invalid conversation history"
					);
				}

				const restored = (
					data as StoredMessage[]
				)
					.map((message, index) => ({
						id: `history-${index}`,
						role: message.model?.[0]?.role,
						content: extractContent(message),
					}))
					.filter(
						(message): message is ChatMessage =>
							(
								message.role === "user" ||
								message.role === "assistant"
							) &&
							message.content.trim().length > 0
					);

				if (!controller.signal.aborted) {
					setMessages(restored);
					setStatus("Online");
				}
			} catch (err) {
				if (!controller.signal.aborted) {
					setStatus("Disconnected");

					setError(
						`History: ${asError(err)}`
					);
				}
			} finally {
				if (!controller.signal.aborted) {
					setHistoryLoading(false);
				}
			}
		}

		void loadHistory();

		return () => controller.abort();
	}, [activeId]);

	// ========================================
	// AUTO SCROLL
	// ========================================

	useEffect(() => {
		bottomRef.current?.scrollIntoView({
			behavior: "smooth",
		});
	}, [messages, sending]);

	// ========================================
	// CONVERSATION SWITCHING
	// ========================================

	function switchConversation(id: string) {
		setInput("");
		setMessages([]);
		setHistoryLoading(true);
		setStatus("Loading history...");
		setError(null);
		setOpenMenuId(null);
		setSearchOpen(false);
		setActiveId(id);
		setMobileSidebarOpen(false);
	}

	function selectConversation(id: string) {
		if (
			sendLock.current ||
			createLock.current ||
			archiveLock.current ||
			renameLock.current
		) {
			return;
		}

		if (id === activeId) {
			setSearchOpen(false);
			setMobileSidebarOpen(false);
			return;
		}

		if (id !== LEGACY_ID) {
			const conversation = conversations.find(
				(item) => item.id === id
			);

			if (
				!conversation ||
				conversation.archivedAt !== null
			) {
				return;
			}
		}

		setEditingId(null);
		setRenameValue("");
		setRenameError(null);

		switchConversation(id);
	}

	// ========================================
	// SEARCH CONTROLS
	// ========================================

	function openConversationSearch() {
		if (registryLoading) {
			return;
		}

		setOpenMenuId(null);
		setSearchOpen(true);
	}

	function handleSearchSelect(id: string) {
		if (controlsBusy) {
			return;
		}

		selectConversation(id);
	}

	function handleSearchRestore(id: string) {
		if (controlsBusy) {
			return;
		}

		const conversation = conversations.find(
			(item) =>
				item.id === id &&
				item.archivedAt !== null
		);

		if (!conversation) {
			return;
		}

		const confirmed = window.confirm(
			`Restore and open "${conversation.title}"?`
		);

		if (!confirmed) {
			return;
		}

		void changeArchiveState(
			conversation,
			false,
			true
		);
	}

	// ========================================
	// CREATE CONVERSATION
	// ========================================

	async function createConversation() {
		if (
			createLock.current ||
			sendLock.current ||
			archiveLock.current ||
			renameLock.current ||
			historyLoading ||
			registryLoading
		) {
			return;
		}

		createLock.current = true;

		setCreating(true);
		setError(null);

		try {
			const response = await fetch(CONVERSATIONS_URL, {
				method: "POST",
				credentials: "same-origin",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					title: "New conversation",
				}),
			});

			const data = await readJson(response) as {
				conversation?: unknown;
			};

			if (!isConversation(data.conversation)) {
				throw new Error("Invalid create response");
			}

			const record = data.conversation;

			setConversations((previous) =>
				sortConversations([
					record,
					...previous,
				])
			);

			setEditingId(null);
			setRenameValue("");
			setRenameError(null);

			switchConversation(record.id);
		} catch (err) {
			setError(
				`Create conversation: ${asError(err)}`
			);
		} finally {
			createLock.current = false;
			setCreating(false);
		}
	}

	// ========================================
	// MANUAL RENAMING
	// ========================================

	function beginRename(conversation: Conversation) {
		if (
			renameLock.current ||
			archiveLock.current ||
			sendLock.current ||
			createLock.current
		) {
			return;
		}

		setOpenMenuId(null);
		setEditingId(conversation.id);
		setRenameValue(conversation.title);
		setRenameError(null);
	}

	function cancelRename() {
		if (renameLock.current) {
			return;
		}

		setEditingId(null);
		setRenameValue("");
		setRenameError(null);
	}

	async function renameConversation(id: string) {
		if (
			renameLock.current ||
			archiveLock.current ||
			sendLock.current ||
			createLock.current
		) {
			return;
		}

		const title = renameValue.trim();

		if (!title || title.length > 120) {
			setRenameError(
				"Enter a title between 1 and 120 characters."
			);

			return;
		}

		const existing = conversations.find(
			(conversation) => conversation.id === id
		);

		if (!existing) {
			setRenameError("Conversation not found.");
			return;
		}

		if (
			existing.title === title &&
			existing.titleSource === "manual"
		) {
			cancelRename();
			return;
		}

		renameLock.current = true;

		setRenaming(true);
		setRenameError(null);

		try {
			const response = await fetch(
				`${CONVERSATIONS_URL}/${encodeURIComponent(id)}`,
				{
					method: "PATCH",
					credentials: "same-origin",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ title }),
				}
			);

			const data = await readJson(response) as {
				conversation?: unknown;
			};

			if (
				!isConversation(data.conversation) ||
				data.conversation.id !== id
			) {
				throw new Error("Invalid rename response");
			}

			const updated = data.conversation;

			setConversations((previous) =>
				sortConversations(
					previous.map((conversation) =>
						conversation.id === updated.id
							? updated
							: conversation
					)
				)
			);

			setEditingId(null);
			setRenameValue("");
			setOpenMenuId(null);
		} catch (err) {
			setRenameError(
				`Unable to rename: ${asError(err)}`
			);
		} finally {
			renameLock.current = false;
			setRenaming(false);
		}
	}

	// ========================================
	// ARCHIVE AND RESTORE
	// ========================================

	async function changeArchiveState(
		conversation: Conversation,
		archived: boolean,
		openAfterRestore = false
	) {
		if (
			archiveLock.current ||
			renameLock.current ||
			sendLock.current ||
			createLock.current ||
			historyLoading ||
			conversation.id === LEGACY_ID
		) {
			return;
		}

		archiveLock.current = true;

		setArchiveBusyId(conversation.id);
		setOpenMenuId(null);
		setError(null);

		try {
			const response = await fetch(
				`${CONVERSATIONS_URL}/${encodeURIComponent(
					conversation.id
				)}`,
				{
					method: "PATCH",
					credentials: "same-origin",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						archived,
					}),
				}
			);

			const data = await readJson(response) as {
				conversation?: unknown;
			};

			if (
				!isConversation(data.conversation) ||
				data.conversation.id !== conversation.id
			) {
				throw new Error("Invalid archive response");
			}

			const updated = data.conversation;

			if (
				archived
					? updated.archivedAt === null
					: updated.archivedAt !== null
			) {
				throw new Error(
					"Unexpected conversation archive state"
				);
			}

			setConversations((previous) =>
				sortConversations(
					previous.map((item) =>
						item.id === updated.id
							? updated
							: item
					)
				)
			);

			if (editingId === conversation.id) {
				cancelRename();
			}

			if (archived) {
				setArchiveOpen(true);
			}

			if (
				archived &&
				activeId === conversation.id
			) {
				switchConversation(LEGACY_ID);
			}

			// Restore and open a conversation selected
			// directly from the search interface.

			if (!archived && openAfterRestore) {
				setEditingId(null);
				setRenameValue("");
				setRenameError(null);

				if (activeId !== updated.id) {
					switchConversation(updated.id);
				} else {
					setSearchOpen(false);
				}
			}
		} catch (err) {
			setSearchOpen(false);

			setError(
				`${archived ? "Archive" : "Restore"}: ${asError(err)}`
			);
		} finally {
			archiveLock.current = false;
			setArchiveBusyId(null);
		}
	}

	// ========================================
	// SEND MESSAGE
	// ========================================

	async function sendMessage(
		event: FormEvent<HTMLFormElement>
	) {
		event.preventDefault();

		const text = input.trim();

		if (
			!text ||
			sendLock.current ||
			createLock.current ||
			renameLock.current ||
			archiveLock.current ||
			historyLoading ||
			status !== "Online"
		) {
			return;
		}

		sendLock.current = true;

		const destinationId = activeId;

		setMessages((previous) => [
			...previous,
			{
				id: crypto.randomUUID(),
				role: "user",
				content: text,
			},
		]);

		setInput("");
		setSending(true);
		setStatus("Thinking...");
		setError(null);

		try {
			const response = await fetch(
				agentUrl(destinationId),
				{
					method: "POST",
					credentials: "same-origin",
					headers: {
						"Content-Type": "text/plain",
					},
					body: text,
				}
			);

			const data =
				await readJson(response) as AgentResponse;

			if (data.status !== "done") {
				throw new Error(
					data.reason ?? "Agent did not complete"
				);
			}

			const updated = data.conversation;

			if (
				isConversation(updated) &&
				updated.id === destinationId
			) {
				setConversations((previous) =>
					sortConversations(
						previous.map((conversation) => {
							if (conversation.id !== updated.id) {
								return conversation;
							}

							if (
								conversation.updatedAt >
								updated.updatedAt
							) {
								return conversation;
							}

							if (
								conversation.titleSource === "manual" &&
								updated.titleSource !== "manual"
							) {
								return conversation;
							}

							return updated;
						})
					)
				);
			}

			setMessages((previous) => [
				...previous,
				{
					id: crypto.randomUUID(),
					role: "assistant",
					content:
						data.text || "No response generated.",
				},
			]);

			setStatus("Online");
		} catch (err) {
			setError(
				`Message: ${asError(err)}. Refresh this conversation to reconcile its saved history before retrying.`
			);

			setStatus("Error");
		} finally {
			sendLock.current = false;
			setSending(false);
		}
	}

	function handleInputKey(
		event: KeyboardEvent<HTMLTextAreaElement>
	) {
		if (
			event.key === "Enter" &&
			!event.shiftKey &&
			!event.nativeEvent.isComposing
		) {
			event.preventDefault();

			event.currentTarget.form?.requestSubmit();
		}
	}

	// ========================================
	// INTERFACE
	// ========================================

	return (
		<div className="flex h-dvh overflow-hidden bg-[#09090b] text-zinc-100">

			{/* Conversation search dialog */}

			{searchOpen && (
				<ConversationSearch
					conversations={conversations}
					activeId={activeId}
					busy={controlsBusy}
					onClose={() => setSearchOpen(false)}
					onSelect={handleSearchSelect}
					onRestore={handleSearchRestore}
				/>
			)}

			{/* Mobile overlay */}

			{mobileSidebarOpen && (
				<button
					type="button"
					aria-label="Close navigation"
					onClick={() => setMobileSidebarOpen(false)}
					className="fixed inset-0 z-40 bg-black/70 lg:hidden"
				/>
			)}

			{/* Sidebar */}

			<aside
				className={`
          fixed inset-y-0 left-0 z-50
          flex flex-col border-r border-white/7
          bg-[#101013] transition-all duration-300
          lg:relative lg:z-auto
          ${mobileSidebarOpen
						? "translate-x-0"
						: "-translate-x-full lg:translate-x-0"
					}
          ${sidebarOpen
						? "w-70"
						: "w-70 lg:w-19"
					}
        `}
			>

				{/* Branding */}

				<div className="flex h-19 items-center justify-between border-b border-white/6 px-5">

					<div className="flex items-center gap-3 overflow-hidden">

						<div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-400">
							<BrainCircuit size={21} />
						</div>

						{sidebarOpen && (
							<div>

								<div className="text-lg font-bold tracking-tight">
									Agent
									<span className="text-indigo-400">
										OS
									</span>
								</div>

								<div className="text-[10px] uppercase tracking-[0.18em] text-zinc-500">
									Intelligence Hub
								</div>

							</div>
						)}

					</div>

					<button
						type="button"
						onClick={() => setMobileSidebarOpen(false)}
						className="text-zinc-400 lg:hidden"
						aria-label="Close sidebar"
					>
						<X size={20} />
					</button>

				</div>

				{/* Search launcher */}

				<div className="px-3 pb-1 pt-4">

					<button
						type="button"
						title="Search conversations (Ctrl+K)"
						aria-label="Search conversations"
						aria-haspopup="dialog"
						disabled={registryLoading}
						onClick={openConversationSearch}
						className="
              flex w-full items-center gap-3
              rounded-xl border border-white/7
              bg-white/3 px-3 py-3
              text-left text-sm text-zinc-400
              transition-colors
              hover:border-indigo-500/30
              hover:bg-indigo-500/5
              hover:text-indigo-300
              disabled:opacity-40
            "
					>

						<Search
							size={18}
							className="shrink-0"
						/>

						{sidebarOpen && (
							<>

								<span className="min-w-0 flex-1 truncate text-xs">
									Search conversations
								</span>

								<kbd className="hidden shrink-0 rounded-md border border-white/10 px-1.5 py-1 text-[9px] text-zinc-500 lg:block">
									Ctrl K
								</kbd>

							</>
						)}

					</button>

				</div>

				{/* Navigation */}

				<nav className="flex-1 space-y-6 overflow-y-auto px-3 py-5">

					{sections.map((section) => (
						<section key={section.title}>

							{sidebarOpen && (
								<h3 className="mb-2 px-3 text-[10px] font-semibold uppercase tracking-[0.15em] text-zinc-600">
									{section.title}
								</h3>
							)}

							{section.items.map((item) => {
								const Icon = item.icon;

								return (
									<button
										key={item.label}
										type="button"
										disabled={!item.available}
										title={
											item.available
												? item.label
												: `${item.label} — Coming soon`
										}
										className={`
                      mb-1 flex w-full items-center
                      gap-3 rounded-xl px-3 py-2.5
                      text-sm
                      ${item.available
												? "bg-indigo-500/10 text-indigo-300 hover:bg-indigo-500/15"
												: "cursor-not-allowed text-zinc-600 opacity-60"
											}
                    `}
									>

										<Icon
											size={19}
											className="shrink-0"
										/>

										{sidebarOpen && (
											<span className="flex-1 text-left">
												{item.label}
											</span>
										)}

										{sidebarOpen && !item.available && (
											<span className="text-[9px]">
												SOON
											</span>
										)}

									</button>
								);
							})}

						</section>
					))}

					{/* Active conversations */}

					<section>

						<div className="mb-2 flex items-center justify-between gap-1 px-2">

							{sidebarOpen && (
								<h3 className="text-[10px] font-semibold uppercase tracking-[0.15em] text-zinc-500">
									Conversations
								</h3>
							)}

							<button
								type="button"
								title="New conversation"
								aria-label="New conversation"
								disabled={
									controlsBusy ||
									registryLoading
								}
								onClick={() => void createConversation()}
								className="rounded-lg p-2 text-indigo-300 hover:bg-indigo-500/10 disabled:opacity-40"
							>
								<Plus size={19} />
							</button>

						</div>

						{sidebarOpen && registryLoading && (
							<p className="px-3 text-xs text-zinc-500">
								Loading conversations...
							</p>
						)}

						{/* Original conversation */}

						<button
							type="button"
							title="Original conversation"
							disabled={
								sending ||
								creating ||
								renaming ||
								archiveBusy
							}
							onClick={() =>
								selectConversation(LEGACY_ID)
							}
							className={`
                mb-1 flex w-full items-center gap-3
                rounded-xl px-3 py-2.5 text-left text-xs
                ${activeId === LEGACY_ID
									? "bg-indigo-500/10 text-indigo-300"
									: "text-zinc-400 hover:bg-white/5"
								}
              `}
						>

							<History
								size={17}
								className="shrink-0"
							/>

							{sidebarOpen && (
								<span className="truncate">
									Original conversation
								</span>
							)}

						</button>

						{/* Saved conversations */}

						{activeConversations.map((conversation) => {
							const isEditing =
								editingId === conversation.id;

							const isActive =
								activeId === conversation.id;

							const isMenuOpen =
								openMenuId === conversation.id;

							return (
								<div
									key={conversation.id}
									className="relative mb-1"
								>

									{isEditing ? (
										<div className="rounded-xl border border-indigo-500/30 bg-indigo-500/5 p-2">

											<form
												onSubmit={(event) => {
													event.preventDefault();

													void renameConversation(
														conversation.id
													);
												}}
											>

												<input
													autoFocus
													aria-label="Conversation title"
													type="text"
													value={renameValue}
													maxLength={120}
													disabled={renaming}
													onFocus={(event) =>
														event.currentTarget.select()
													}
													onChange={(event) => {
														setRenameValue(
															event.target.value
														);

														setRenameError(null);
													}}
													onKeyDown={(event) => {
														if (event.key === "Escape") {
															event.preventDefault();
															cancelRename();
														}
													}}
													className="w-full rounded-lg border border-white/10 bg-zinc-900 px-2 py-2 text-xs text-zinc-100 outline-none focus:border-indigo-500/60"
												/>

												<div className="mt-2 flex items-center justify-between">

													<span className="text-[10px] text-zinc-500">
														{renameValue.length}/120
													</span>

													<div className="flex items-center gap-1">

														<button
															type="button"
															aria-label="Cancel rename"
															title="Cancel"
															disabled={renaming}
															onClick={cancelRename}
															className="rounded-md p-1.5 text-zinc-400 hover:bg-white/10 disabled:opacity-40"
														>
															<X size={14} />
														</button>

														<button
															type="submit"
															aria-label="Save conversation title"
															title="Save"
															disabled={
																renaming ||
																!renameValue.trim()
															}
															className="rounded-md bg-indigo-500/15 p-1.5 text-indigo-300 hover:bg-indigo-500/25 disabled:opacity-40"
														>
															<Check size={14} />
														</button>

													</div>

												</div>

												{renaming && (
													<p className="mt-2 text-[10px] text-zinc-500">
														Saving...
													</p>
												)}

												{renameError && (
													<p
														role="alert"
														className="mt-2 text-[10px] text-red-400"
													>
														{renameError}
													</p>
												)}

											</form>

										</div>
									) : (
										<div
											className={`
                        group flex items-center
                        rounded-xl transition-colors
                        ${isActive
													? "bg-indigo-500/10 text-indigo-300"
													: "text-zinc-400 hover:bg-white/5"
												}
                      `}
										>

											<button
												type="button"
												title={conversation.title}
												disabled={
													sending ||
													creating ||
													renaming ||
													archiveBusy
												}
												onClick={() =>
													selectConversation(
														conversation.id
													)
												}
												className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-left text-xs"
											>

												<MessageSquare
													size={17}
													className="shrink-0"
												/>

												{sidebarOpen && (
													<span className="truncate">
														{conversation.title}
													</span>
												)}

											</button>

											{sidebarOpen && (
												<button
													type="button"
													aria-label={`Options for ${conversation.title}`}
													aria-expanded={isMenuOpen}
													title="Conversation options"
													disabled={controlsBusy}
													onClick={() => {
														setOpenMenuId((previous) =>
															previous === conversation.id
																? null
																: conversation.id
														);
													}}
													className="mr-1 shrink-0 rounded-lg p-2 text-zinc-500 hover:bg-white/10 hover:text-zinc-200 disabled:opacity-40"
												>
													<Ellipsis size={16} />
												</button>
											)}

										</div>
									)}

									{isMenuOpen &&
										!isEditing &&
										sidebarOpen && (
											<div
												className="absolute right-1 top-full z-30 mt-1 w-40 rounded-xl border border-white/10 bg-[#1c1c21] p-1 shadow-xl"
												onKeyDown={(event) => {
													if (event.key === "Escape") {
														setOpenMenuId(null);
													}
												}}
											>

												<button
													type="button"
													disabled={controlsBusy}
													onClick={() =>
														beginRename(conversation)
													}
													className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-zinc-300 hover:bg-white/5 disabled:opacity-40"
												>
													<Pencil size={14} />
													Rename
												</button>

												<button
													type="button"
													disabled={controlsBusy}
													onClick={() =>
														void changeArchiveState(
															conversation,
															true
														)
													}
													className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-zinc-300 hover:bg-white/5 disabled:opacity-40"
												>
													<Archive size={14} />
													Archive
												</button>

											</div>
										)}

								</div>
							);
						})}

					</section>

					{/* Archived conversations */}

					{sidebarOpen && (
						<section className="border-t border-white/6 pt-4">

							<button
								type="button"
								aria-expanded={archiveOpen}
								onClick={() =>
									setArchiveOpen((previous) => !previous)
								}
								className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-zinc-500 hover:bg-white/5 hover:text-zinc-300"
							>

								<div className="flex items-center gap-2">

									<Archive size={15} />

									<span className="text-[10px] font-semibold uppercase tracking-wider">
										Archived
									</span>

									<span className="rounded-md bg-white/5 px-1.5 py-0.5 text-[10px]">
										{archivedConversations.length}
									</span>

								</div>

								{archiveOpen ? (
									<ChevronDown size={15} />
								) : (
									<ChevronRight size={15} />
								)}

							</button>

							{archiveOpen && (
								<div className="mt-2 space-y-1">

									{archivedConversations.length === 0 && (
										<p className="px-3 py-3 text-xs text-zinc-600">
											No archived conversations.
										</p>
									)}

									{archivedConversations.map(
										(conversation) => (
											<div
												key={conversation.id}
												className="flex items-center gap-2 rounded-xl px-3 py-2.5 text-zinc-500 hover:bg-white/5"
											>

												<Archive
													size={15}
													className="shrink-0"
												/>

												<span
													title={conversation.title}
													className="min-w-0 flex-1 truncate text-xs"
												>
													{conversation.title}
												</span>

												<button
													type="button"
													title="Restore conversation"
													aria-label={`Restore ${conversation.title}`}
													disabled={controlsBusy}
													onClick={() =>
														void changeArchiveState(
															conversation,
															false
														)
													}
													className="shrink-0 rounded-lg p-2 text-zinc-500 hover:bg-indigo-500/10 hover:text-indigo-300 disabled:opacity-40"
												>
													<ArchiveRestore size={15} />
												</button>

											</div>
										)
									)}

								</div>
							)}

						</section>
					)}

				</nav>

				{/* Sidebar footer */}

				<div className="border-t border-white/6 p-4">

					<div className="flex items-center gap-3">

						<div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-zinc-800 text-zinc-300">
							<ShieldCheck size={18} />
						</div>

						{sidebarOpen && (
							<div className="min-w-0">

								<p className="text-xs font-medium">
									Private Workspace
								</p>

								<p className="text-[11px] text-zinc-500">
									Cloudflare Access protected
								</p>

							</div>
						)}

					</div>

				</div>

			</aside>

			{/* Main workspace */}

			<div className="flex min-w-0 flex-1 flex-col">

				{/* Header */}

				<header className="flex h-19 shrink-0 items-center justify-between border-b border-white/6 px-5 lg:px-8">

					<div className="flex min-w-0 items-center gap-4">

						<button
							type="button"
							onClick={() => {
								if (window.innerWidth < 1024) {
									setSidebarOpen(true);
									setMobileSidebarOpen(true);
								} else {
									setSidebarOpen((value) => !value);
								}
							}}
							className="rounded-lg p-2 text-zinc-400 hover:bg-zinc-800 hover:text-white"
							aria-label="Toggle sidebar"
						>

							<Menu
								size={20}
								className="lg:hidden"
							/>

							<span className="hidden lg:block">

								{sidebarOpen ? (
									<PanelLeftClose size={20} />
								) : (
									<PanelLeftOpen size={20} />
								)}

							</span>

						</button>

						<div className="min-w-0">

							<h2 className="truncate text-sm font-semibold">
								{activeTitle}
							</h2>

							<p className="text-[11px] text-zinc-500">
								Assistant / Qwen
							</p>

						</div>

					</div>

					<div className="flex items-center gap-3">

						{/* Quick search */}

						<button
							type="button"
							title="Search conversations"
							aria-label="Open conversation search"
							aria-haspopup="dialog"
							disabled={registryLoading}
							onClick={openConversationSearch}
							className="
                flex h-9 w-9 items-center
                justify-center rounded-xl
                text-zinc-400
                hover:bg-white/5
                hover:text-indigo-300
                disabled:opacity-40
              "
						>
							<Search size={18} />
						</button>

						<div className="hidden items-center gap-2 rounded-full border border-white/6 bg-white/3 px-3 py-1.5 text-xs sm:flex">

							<Activity
								size={13}
								className={
									status === "Online"
										? "text-emerald-400"
										: "text-amber-400"
								}
							/>

							<span className="text-zinc-400">
								{status}
							</span>

						</div>

						<div className="flex h-9 w-9 items-center justify-center rounded-full border border-indigo-500/20 bg-indigo-500/10 text-indigo-300">
							<Sparkles size={17} />
						</div>

					</div>

				</header>

				{/* Chat */}

				<main className="flex min-h-0 flex-1 flex-col">

					<div className="flex-1 overflow-y-auto px-4 py-8 lg:px-10">

						<div className="mx-auto max-w-3xl">

							{!historyLoading && messages.length === 0 && (
								<div className="flex min-h-[55vh] flex-col items-center justify-center text-center">

									<div className="mb-8 flex h-16 w-16 items-center justify-center rounded-2xl border border-indigo-500/20 bg-indigo-500/10 text-indigo-400">
										<BrainCircuit size={32} />
									</div>

									<div className="mb-4 rounded-full border border-indigo-500/20 bg-indigo-500/5 px-3 py-1.5 text-[11px] text-indigo-300">
										Your Intelligence Workspace
									</div>

									<h1 className="mb-4 text-3xl font-semibold tracking-tight sm:text-5xl">
										What can we{" "}
										<span className="text-indigo-400">
											explore?
										</span>
									</h1>

									<p className="max-w-md text-sm leading-7 text-zinc-500">
										Start a conversation with your
										Cloudflare-hosted AI assistant.
									</p>

								</div>
							)}

							{historyLoading && (
								<p className="py-10 text-center text-sm text-zinc-500">
									Loading conversation history...
								</p>
							)}

							<div className="space-y-8">

								{messages.map((message) => (
									<div
										key={message.id}
										className={`
                      flex gap-4
                      ${message.role === "user"
												? "justify-end"
												: "justify-start"
											}
                    `}
									>

										{message.role === "assistant" && (
											<div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-500/10 text-indigo-400">
												<BrainCircuit size={19} />
											</div>
										)}

										<div
											className={`
                        max-w-[85%]
                        whitespace-pre-wrap
                        wrap-break-words
                        text-sm leading-7
                        ${message.role === "user"
													? "rounded-2xl border border-white/7 bg-zinc-800/70 px-5 py-3"
													: "pt-1 text-zinc-300"
												}
                      `}
										>
											{message.content}
										</div>

									</div>
								))}

								{sending && (
									<div className="flex items-center gap-4">

										<div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-500/10 text-indigo-400">
											<BrainCircuit size={19} />
										</div>

										<span className="text-sm text-zinc-500">
											AgentOS is thinking...
										</span>

									</div>
								)}

								<div ref={bottomRef} />

							</div>

						</div>

					</div>

					{/* Error notification */}

					{error && (
						<div className="mx-auto w-full max-w-3xl px-4 pb-3">

							<div
								role="alert"
								className="rounded-xl border border-red-500/20 bg-red-500/5 px-4 py-3 text-xs text-red-300"
							>
								{error}
							</div>

						</div>
					)}

					{/* Message composer */}

					<div className="shrink-0 px-4 pb-5 pt-3 lg:px-8">

						<form
							onSubmit={(event) => void sendMessage(event)}
							className="mx-auto max-w-3xl"
						>

							<div className="rounded-2xl border border-white/9 bg-[#18181c] p-3 shadow-[0_10px_50px_rgba(0,0,0,0.2)] focus-within:border-indigo-500/40">

								<textarea
									value={input}
									onChange={(event) =>
										setInput(event.target.value)
									}
									onKeyDown={handleInputKey}
									rows={2}
									maxLength={4000}
									placeholder="Ask AgentOS anything..."
									className="max-h-48 min-h-16 w-full resize-none bg-transparent px-2 py-2 text-sm leading-6 text-white outline-none placeholder:text-zinc-600"
								/>

								<div className="flex items-center justify-between">

									<div className="flex items-center gap-2 px-2">

										<div className="flex items-center gap-2 rounded-lg bg-white/4 px-3 py-2 text-xs text-zinc-400">

											<BrainCircuit
												size={14}
												className="text-indigo-400"
											/>

											Qwen

										</div>

									</div>

									<button
										type="submit"
										disabled={
											!input.trim() ||
											controlsBusy ||
											status !== "Online"
										}
										aria-label="Send message"
										className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-500 text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-40"
									>
										<ArrowUp size={18} />
									</button>

								</div>

							</div>

							<p className="mt-3 text-center text-[10px] text-zinc-600">
								AgentOS can make mistakes. Verify important information.
							</p>

						</form>

					</div>

				</main>

			</div>

		</div>
	);
}

export default App;
