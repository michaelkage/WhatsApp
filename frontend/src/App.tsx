import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Activity as ActivityIcon, ArrowLeft, Check, CircleHelp, FileText, History as HistoryIcon,
  LogOut, MessageCircle, MessageSquareText, RefreshCw, Search, Send, Images, ArrowDown, Wrench,
  Settings2, ShieldCheck, Smartphone, Sparkles, Wifi, X, LoaderCircle, Download, Reply, Trash2, Copy,
  Moon as MoonIcon, Contrast as ContrastIcon, Sun as SunIcon
} from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { ChatsCircle, UsersThree, Sparkle } from "@phosphor-icons/react";
import { api, apiFetch, clearConfig, savedConfig, saveConfig, getAccountProfiles, getActiveAccountId, addAccountProfile, switchAccountProfile, removeAccountProfile, renameAccountProfile, getCurrentSessionId, getSendRequestKey, clearSendRequestKey, type AccountProfile, type Activity, type Chat, type DailyDigest, type DeviceSession, type MessageRecord, type Output, type ReplyMode, type StatusWatcherContact, type WhatsAppStatus } from "./lib/api";
import SetupGuide from "./components/SetupGuide";
import SummaryContent from "./components/SummaryContent";
import ChatAskPanel from "./components/ChatAskPanel";
import AIPersonalitySettings from "./components/AIPersonalitySettings";
import AutomationCenter from "./components/AutomationCenter";
import RecoveryCenter from "./components/RecoveryCenter";
import { MediaPreview } from "./components/MessageMedia";
import type { ChatMessage, MessageReaction } from "./types/messages";

type Tab = "drafts" | "summaries" | "digests" | "automations" | "chats" | "history" | "activity" | "recovery";
type ChatRule = { id: number; name: string; triggerKeyword: string; responseText: string; enabled: boolean };
type MediaPage = { items: ChatMessage[]; hasMore: boolean; nextCursor: { before: string; beforeId: string } | null };
type GroupInsights = { days: number; totalMessages: number; unsummarizedMessages: number; participants: Array<{ name: string; messageCount: number; lastSeen: string }>; dailyActivity: Array<{ day: string; message_count: number }> };
type QueueDiagnostics = { jobs: Array<{ status: string; count: number }>; outbound?: Array<{ status: string; count: number }>; scheduled?: Array<{ status: string; count: number }>; uptimeSeconds: number; memoryMb: { rss: number; heapUsed: number; heapTotal: number }; whatsapp: string; database?: string; pool?: { total: number; idle: number; waiting: number }; queue?: { oldestPendingSeconds: number | null; processingCount: number; oldestProcessingSeconds?: number | null; staleProcessingCount?: number }; connection?: { lastConnectedAt: string | null; lastDisconnectedAt: string | null; lastMessageReceivedAt: string | null; lastHistorySyncAt: string | null; lastHistorySyncCount: number | null; lastHistorySyncReceivedCount: number | null; lastHistorySyncSkippedCount: number | null } };
type PrivacySettings = { statusWatcherEnabled: boolean; readReceiptsEnabled: boolean; messageRetentionDays: number };
type FailedMessageJob = { id: string; attempts: number; lastError: string | null; createdAt: string };
type UncertainDelivery = { id: string; chatJid: string; chatName: string; source: string; sourceId: string | null; content: string; lastError: string | null; updatedAt: string };
interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}
const TIME_FORMAT_KEY = "wa-assistant-time-format";
type TimeFormat = "12h" | "24h";
const MEDIA_CACHE_LIMIT = 24 * 1024 * 1024;
const mediaObjectUrlCache = new Map<string, { url: string; bytes: number }>();
let mediaObjectUrlBytes = 0;
function getCachedMediaUrl(key: string): string | undefined {
  const cached = mediaObjectUrlCache.get(key);
  if (!cached) return undefined;
  mediaObjectUrlCache.delete(key);
  mediaObjectUrlCache.set(key, cached);
  return cached.url;
}
function isCachedMediaUrl(key: string, url: string | undefined): url is string {
  return Boolean(url && mediaObjectUrlCache.get(key)?.url === url);
}
function cacheMediaObjectUrl(key: string, blob: Blob): string {
  const existing = mediaObjectUrlCache.get(key);
  if (existing) return existing.url;
  const url = URL.createObjectURL(blob);
  mediaObjectUrlCache.set(key, { url, bytes: blob.size });
  mediaObjectUrlBytes += blob.size;
  while (mediaObjectUrlBytes > MEDIA_CACHE_LIMIT && mediaObjectUrlCache.size > 1) {
    const oldestKey = mediaObjectUrlCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const oldest = mediaObjectUrlCache.get(oldestKey);
    if (!oldest) break;
    URL.revokeObjectURL(oldest.url);
    mediaObjectUrlBytes -= oldest.bytes;
    mediaObjectUrlCache.delete(oldestKey);
  }
  return url;
}

const fmt = (value: string) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: localStorage.getItem(TIME_FORMAT_KEY) !== "24h" }).format(new Date(value));
const busyDescription = (id: string) => id.startsWith("sum-") ? "Summarising group messages…" : id === "send-message" ? "Sending your message…" : id.startsWith("generate-") ? "Writing a reply with conversation context…" : id.startsWith("history-") ? "Requesting older messages…" : id.startsWith("recent-") ? "Fetching the latest saved messages…" : id.startsWith("draft-") ? "Updating reply suggestion…" : id === "pair" ? "Preparing WhatsApp pairing code…" : id === "ai-test" ? "Checking AI connection…" : id === "logout" ? "Logging out of WhatsApp…" : id.startsWith("cleanup-") ? "Cleaning this chat from the local database…" : "Saving your changes…";
const mediaTitle = (message: ChatMessage) => message.mediaType === "IMAGE" ? "Picture" : message.mediaType === "VOICE_NOTE" ? "Voice note" + (message.mediaDuration ? " · " + message.mediaDuration + " seconds" : "") : message.mediaType === "STICKER" ? "Sticker" : message.mediaType === "VIDEO" ? "Video" + (message.mediaDuration ? " · " + message.mediaDuration + " seconds" : "") : message.mediaType === "DOCUMENT" ? "Document" + (message.mediaFileName ? " · " + message.mediaFileName : "") : message.mediaType === "AUDIO" ? "Audio" : "";
const localDayKey = (value: string) => {
  const date = new Date(value);
  return date.getFullYear() + "-" + date.getMonth() + "-" + date.getDate();
};
const dateDividerLabel = (value: string) => {
  const date = new Date(value);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (localDayKey(value) === localDayKey(today.toISOString())) return "Today";
  if (localDayKey(value) === localDayKey(yesterday.toISOString())) return "Yesterday";
  return new Intl.DateTimeFormat(undefined, {
    weekday: "long", month: "long", day: "numeric",
    year: date.getFullYear() === today.getFullYear() ? undefined : "numeric"
  }).format(date);
};
const sameMessageGroup = (a: ChatMessage | undefined, b: ChatMessage | undefined) => Boolean(
  a && b && a.fromMe === b.fromMe && (b.fromMe || a.senderJid === b.senderJid) &&
  localDayKey(a.timestamp) === localDayKey(b.timestamp) &&
  Math.abs(new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()) <= 5 * 60_000
);
const reactionChoices = ["❤️", "😂", "👍", "🙏", "🔥", "🥰", "😍", "👏", "😭", "😮", "😢", "🤣", "💯", "🎉", "🤔", "🙌", "💀", "😎", "😘", "🤝", "❤️‍🔥", "🥳", "😅", "🫡", "👀", "🤦", "💔", "✨"];
const groupedReactions = (reactions: MessageReaction[]) => {
  const grouped = new Map<string, { count: number; names: string[]; own: boolean }>();
  for (const reaction of reactions) {
    const item = grouped.get(reaction.emoji) ?? { count: 0, names: [], own: false };
    item.count++;
    item.names.push(reaction.reactorName);
    item.own ||= reaction.reactorName === "You";
    grouped.set(reaction.emoji, item);
  }
  return [...grouped.entries()].map(([emoji, item]) => ({ emoji, ...item }));
};
const modeLabel: Record<ReplyMode, string> = { DRAFT_ONLY: "Draft", AUTO_REPLY: "Auto", IGNORE: "Ignore" };
export default function App() {
  const [config, setConfig] = useState(savedConfig);
  const [accounts, setAccounts] = useState<AccountProfile[]>(getAccountProfiles);
  const [activeAccountId, setActiveAccountId] = useState<string | null>(getActiveAccountId);
  const [accountManagerOpen, setAccountManagerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [statusPeopleOpen, setStatusPeopleOpen] = useState(false);
  const [systemOpen, setSystemOpen] = useState(false);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [deviceSessions, setDeviceSessions] = useState<DeviceSession[]>([]);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [systemLoading, setSystemLoading] = useState(false);
  const [systemDiagnostics, setSystemDiagnostics] = useState<QueueDiagnostics | null>(null);
  const [failedMessageJobs, setFailedMessageJobs] = useState<FailedMessageJob[]>([]);
  const [uncertainDeliveries, setUncertainDeliveries] = useState<UncertainDelivery[]>([]);
  const [statusPeople, setStatusPeople] = useState<StatusWatcherContact[]>([]);
  const [privacySettings, setPrivacySettings] = useState<PrivacySettings>({ statusWatcherEnabled: false, readReceiptsEnabled: true, messageRetentionDays: 7 });
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [statusPeopleLoading, setStatusPeopleLoading] = useState(false);
  const [statusPeopleSearch, setStatusPeopleSearch] = useState("");
  const [newAccountName, setNewAccountName] = useState("");
  const [newAccountBackend, setNewAccountBackend] = useState("");
  const [newAccountKey, setNewAccountKey] = useState("");
  const [backend, setBackend] = useState(config.backend);
  const [key, setKey] = useState(config.key);
  const [connected, setConnected] = useState(Boolean(config.backend && config.key));
  const [tab, setTab] = useState<Tab>("chats");
  const [theme, setTheme] = useState<"dark" | "oled" | "light">(() => {
    const stored = localStorage.getItem("wa-dashboard-theme");
    return stored === "oled" || stored === "light" ? stored : "dark";
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("wa-dashboard-theme", theme);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "light" ? "#f5f7f5" : theme === "oled" ? "#000000" : "#090d0b");
  }, [theme]);
  const [status, setStatus] = useState<WhatsAppStatus | null>(null);
  const [drafts] = useState<Output[]>([]);
  const [summaries, setSummaries] = useState<Output[]>([]);
  const [dailyDigests, setDailyDigests] = useState<DailyDigest[]>([]);
  const [chats, setChats] = useState<Chat[]>([]);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [messageHistory, setMessageHistory] = useState<MessageRecord[]>([]);
  const [historySearch, setHistorySearch] = useState("");
  const [messageSearch, setMessageSearch] = useState("");
  const [composer, setComposer] = useState("");
  const [avatarUrls, setAvatarUrls] = useState<Record<string, string>>({});
  const avatarRequests = useRef(new Set<string>());
  const [summarySearch, setSummarySearch] = useState("");
  const [historyScope, setHistoryScope] = useState<{ chatJid: string; senderName: string } | null>(null);
  const [search, setSearch] = useState("");
  const [chatFilter, setChatFilter] = useState<"all" | "unread" | "groups" | "direct" | "muted" | "archived">("all");
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [profileAvatarUrl, setProfileAvatarUrl] = useState<string | null>(null);
  const profileMenuRef = useRef<HTMLDivElement | null>(null);
  const chatLongPressTimer = useRef<number | null>(null);
  const suppressChatClick = useRef(false);
  const messageSwipeStart = useRef<{ id: string; x: number; y: number } | null>(null);
  const [summaryChatLoading, setSummaryChatLoading] = useState<string | null>(null);
  const [chatSummaryPreview, setChatSummaryPreview] = useState<{ chat: Chat; output: Output; processedChats: number; processedMessages: number } | null>(null);
  const [selectedChatJid, setSelectedChatJid] = useState<string | null>(null);
  const [mobileConversationOpen, setMobileConversationOpen] = useState(false);
  const [selectedChatTab, setSelectedChatTab] = useState<"messages" | "media" | "replies" | "summaries" | "ask" | "activity" | "rules" | "settings">("messages");
  const [selectedMessages, setSelectedMessages] = useState<ChatMessage[]>([]);
  const [pendingEvidence, setPendingEvidence] = useState<{ chatJid: string; messageId: string } | null>(null);
  const [mediaGallery, setMediaGallery] = useState<ChatMessage[]>([]);
  const [mediaFilter, setMediaFilter] = useState<"ALL" | "IMAGE" | "VIDEO" | "VOICE_NOTE" | "STICKER" | "AUDIO" | "DOCUMENT">("ALL");
  const [mediaGalleryHasMore, setMediaGalleryHasMore] = useState(false);
  const [mediaGalleryCursor, setMediaGalleryCursor] = useState<{ before: string; beforeId: string } | null>(null);
  const [groupInsights, setGroupInsights] = useState<GroupInsights | null>(null);
  const [mediaUrls, setMediaUrls] = useState<Record<string, string>>({});
  const [mediaLoading, setMediaLoading] = useState<Record<string, boolean>>({});
  const mediaContextRef = useRef({ chatJid: selectedChatJid, accountId: activeAccountId });
  mediaContextRef.current = { chatJid: selectedChatJid, accountId: activeAccountId };
  const conversationContentRef = useRef<HTMLDivElement | null>(null);
  const messageListRef = useRef<VirtuosoHandle | null>(null);
  const conversationScrollPending = useRef(false);
  const messageSearchRef = useRef<HTMLInputElement | null>(null);
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  const [quoteReplyEnabled, setQuoteReplyEnabled] = useState(true);
  const [messageMenuId, setMessageMenuId] = useState<string | null>(null);
  const [reactionPickerId, setReactionPickerId] = useState<string | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const messageMenuTimer = useRef<number | null>(null);
  const [permissionLoading, setPermissionLoading] = useState(false);
  const [selectedOutputs, setSelectedOutputs] = useState<Output[]>([]);
  const [selectedActivity, setSelectedActivity] = useState<Activity[]>([]);
  const [selectedRules, setSelectedRules] = useState<ChatRule[]>([]);
  const [phone, setPhone] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [pairCodeExpiresAt, setPairCodeExpiresAt] = useState<number | null>(null);
  const [pairCodeRemaining, setPairCodeRemaining] = useState(0);
  const [pairingMethod, setPairingMethod] = useState<"phone" | "qr">("phone");
  const [busy, setBusy] = useState<string | null>(null);
  const [busyLabel, setBusyLabel] = useState("");
  const [timeFormat, setTimeFormat] = useState<TimeFormat>(() => localStorage.getItem(TIME_FORMAT_KEY) === "24h" ? "24h" : "12h");
  const [dashboardLoaded, setDashboardLoaded] = useState(false);
  const [workspaceLoadFailed, setWorkspaceLoadFailed] = useState(false);
  const [workspaceLoadError, setWorkspaceLoadError] = useState("");
  const workspaceHasLoaded = useRef(false);
  const [conversationLoading, setConversationLoading] = useState(false);
  const [savedOlderLoading, setSavedOlderLoading] = useState(false);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [activityLoading, setActivityLoading] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [promptDraft, setPromptDraft] = useState("");
  const [thresholdDraft, setThresholdDraft] = useState("30");
  const [summaryToneDraft, setSummaryToneDraft] = useState("");
  const [replyToneDraft, setReplyToneDraft] = useState("");
  const [summaryPersonalityDraft, setSummaryPersonalityDraft] = useState("");
  const [replyPersonalityDraft, setReplyPersonalityDraft] = useState("");
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);
  const [appUpdateReady, setAppUpdateReady] = useState(false);
  const refreshInFlight = useRef(false);
  const refresh = useCallback(async () => {
    if (!connected || !navigator.onLine || document.visibilityState === "hidden" || refreshInFlight.current) return;
    refreshInFlight.current = true;
    try {
      const [s, c, dg] = await Promise.all([
        api<WhatsAppStatus>("/api/whatsapp/status"),
        api<Chat[]>("/api/chats"),
        api<DailyDigest[]>("/api/digests?limit=30")
      ]);
      setStatus(s); setChats(c); setDailyDigests(dg); setError(""); setWorkspaceLoadError(""); setWorkspaceLoadFailed(false); workspaceHasLoaded.current = true; setDashboardLoaded(true);
    } catch (e) {
      const message = e instanceof Error ? e.message : "Could not load dashboard";
      if (!workspaceHasLoaded.current) { setWorkspaceLoadError(message); setWorkspaceLoadFailed(true); }
      else setError(message);
      setDashboardLoaded(true);
    } finally {
      refreshInFlight.current = false;
    }
  }, [connected]);
  useEffect(() => { const onAuthExpired = () => { setKey(""); setConnected(false); setError("Your device session expired or was revoked. Sign in again with this account’s backend API key."); }; const onAuthEstablished = () => { setKey("__SESSION__"); setConfig((current) => ({ ...current, key: "__SESSION__" })); }; window.addEventListener("wa-auth-expired", onAuthExpired); window.addEventListener("wa-auth-established", onAuthEstablished); return () => { window.removeEventListener("wa-auth-expired", onAuthExpired); window.removeEventListener("wa-auth-established", onAuthEstablished); }; }, []);
  useEffect(() => {
    void refresh();
    if (!connected) return;
    const poll = window.setInterval(() => {
      if (document.visibilityState === "visible" && navigator.onLine) void refresh();
    }, 30_000);
    const onVisible = () => { if (document.visibilityState === "visible" && navigator.onLine) void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    return () => {
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [refresh, connected]);
  useEffect(() => {
    const onUpdate = () => setAppUpdateReady(true);
    const onWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type === "APP_UPDATED") onUpdate();
    };
    navigator.serviceWorker?.addEventListener("message", onWorkerMessage);
    return () => {
      navigator.serviceWorker?.removeEventListener("message", onWorkerMessage);
    };
  }, []);
  useEffect(() => {
    setMediaUrls({});
    setMediaLoading({});
  }, [selectedChatJid, activeAccountId]);
  useEffect(() => () => {
    for (const cached of mediaObjectUrlCache.values()) URL.revokeObjectURL(cached.url);
    mediaObjectUrlCache.clear();
    mediaObjectUrlBytes = 0;
  }, []);
  useEffect(() => {
    if (!conversationScrollPending.current || !selectedMessages.length) return;
    const frame = window.requestAnimationFrame(() => {
      messageListRef.current?.scrollToIndex({ index: selectedMessages.length - 1, align: "end", behavior: "smooth" });
      conversationScrollPending.current = false;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selectedMessages]);
  useEffect(() => {
    if (!connected || !selectedChatJid) return;
    const jid = encodeURIComponent(selectedChatJid);
    const query = messageSearch.trim() ? "&q=" + encodeURIComponent(messageSearch.trim()) : "";
    let active = true;
    const timer = window.setTimeout(() => {
      setConversationLoading(true);
      void Promise.all([
        api<ChatMessage[]>(`/api/chats/${jid}/messages?limit=200${query}`),
        api<Output[]>(`/api/outputs?chatJid=${jid}&limit=100`),
        api<Activity[]>(`/api/activity?chatJid=${jid}&limit=60`),
        api<ChatRule[]>(`/api/automation-rules?chatJid=${jid}`)
      ]).then(([messages, outputs, events, rules]) => {
        if (!active) return;
        setSelectedMessages(messages);
        setSelectedOutputs(outputs);
        setSelectedActivity(events);
        setSelectedRules(rules);
      }).catch((e) => { if (active) setError(e instanceof Error ? e.message : "Could not open conversation"); })
        .finally(() => { if (active) setConversationLoading(false); });
    }, messageSearch.trim() ? 220 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [connected, selectedChatJid, messageSearch]);
  useEffect(() => {
    if (!pendingEvidence || pendingEvidence.chatJid !== selectedChatJid || conversationLoading) return;
    let active = true;
    void api<ChatMessage>("/api/chats/" + encodeURIComponent(pendingEvidence.chatJid) + "/messages/" + encodeURIComponent(pendingEvidence.messageId))
      .then((original) => {
        if (!active) return;
        setSelectedMessages((current) => {
          const updated = [original, ...current.filter((item) => item.id !== original.id)]
            .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime() || b.id.localeCompare(a.id));
          const timelineIndex = updated.slice().reverse().findIndex((item) => item.id === original.id);
          window.requestAnimationFrame(() => messageListRef.current?.scrollToIndex({ index: Math.max(0, timelineIndex), align: "center", behavior: "smooth" }));
          return updated;
        });
        window.requestAnimationFrame(() => window.setTimeout(() => {
          const target = document.getElementById("message-" + original.id);
          target?.scrollIntoView({ behavior: "smooth", block: "center" });
          setHighlightedMessageId(original.id);
          window.setTimeout(() => setHighlightedMessageId((current) => current === original.id ? null : current), 2200);
        }, 80));
      })
      .catch((error) => notify(error instanceof Error ? error.message : "The original message could not be opened."))
      .finally(() => { if (active) setPendingEvidence(null); });
    return () => { active = false; };
  }, [pendingEvidence, selectedChatJid, conversationLoading]);
  useEffect(() => {
    if (!connected || !selectedChatJid || selectedChatTab !== "media") return;
    let active = true;
    const jid = encodeURIComponent(selectedChatJid);
    setMediaGallery([]);
    setMediaFilter("ALL");
    setMediaGalleryCursor(null);
    setMediaGalleryHasMore(false);
    void api<MediaPage>(`/api/chats/${jid}/media?limit=60`).then((page) => {
      if (!active) return;
      setMediaGallery(page.items); setMediaGalleryHasMore(page.hasMore); setMediaGalleryCursor(page.nextCursor);
    }).catch((e) => { if (active) setError(e instanceof Error ? e.message : "Could not load chat media."); });
    return () => { active = false; };
  }, [connected, selectedChatJid, selectedChatTab, activeAccountId]);

  useEffect(() => {
    const selected = chats.find((chat) => chat.jid === selectedChatJid);
    if (!connected || !selectedChatJid || selectedChatTab !== "summaries" || !selected?.isGroup) {
      setGroupInsights(null);
      return;
    }
    let active = true;
    void api<GroupInsights>(`/api/chats/${encodeURIComponent(selectedChatJid)}/insights?days=7`)
      .then((result) => { if (active) setGroupInsights(result); })
      .catch(() => { if (active) setGroupInsights(null); });
    return () => { active = false; };
  }, [connected, selectedChatJid, selectedChatTab, activeAccountId, chats]);

  useEffect(() => {
    const updateOnline = () => setIsOnline(navigator.onLine);
    window.addEventListener("online", updateOnline);
    window.addEventListener("offline", updateOnline);
    return () => {
      window.removeEventListener("online", updateOnline);
      window.removeEventListener("offline", updateOnline);
    };
  }, []);

  useEffect(() => {
    if (!connected) { setProfileAvatarUrl(null); return; }
    let active = true;
    void api<{ url: string | null }>("/api/whatsapp/avatar")
      .then(({ url }) => { if (active) setProfileAvatarUrl(url); })
      .catch(() => { if (active) setProfileAvatarUrl(null); });
    return () => { active = false; };
  }, [connected, activeAccountId, status?.state]);
  useEffect(() => {
    if (!profileMenuOpen) return;
    const close = (event: PointerEvent) => {
      if (event.target instanceof Node && !profileMenuRef.current?.contains(event.target)) setProfileMenuOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [profileMenuOpen]);
  useEffect(() => {
    if (!connected) return;
    let active = true;
    void api<PrivacySettings>("/api/privacy/settings")
      .then((settings) => { if (active) setPrivacySettings(settings); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [connected, activeAccountId]);

  useEffect(() => {
    if (!connected || !selectedChatJid || !mobileConversationOpen) return;
    const markVisibleMessagesRead = () => {
      const jid = encodeURIComponent(selectedChatJid);
      void api<{ whatsappRead: boolean }>(`/api/chats/${jid}/read`, { method: "POST" })
        .then(() => setChats((current) => current.map((chat) => chat.jid === selectedChatJid ? { ...chat, unreadCount: 0 } : chat)))
        .catch(() => undefined);
    };
    markVisibleMessagesRead();
    const timer = window.setInterval(markVisibleMessagesRead, 5_000);
    return () => window.clearInterval(timer);
  }, [connected, selectedChatJid, mobileConversationOpen]);
  const requestGroupAvatar = useCallback(async (jid: string) => {
    if (avatarRequests.current.has(jid)) return;
    avatarRequests.current.add(jid);
    try {
      const { url } = await api<{ url: string | null }>(`/api/chats/${encodeURIComponent(jid)}/avatar`);
      if (url) setAvatarUrls((current) => ({ ...current, [jid]: url }));
    } catch {
      avatarRequests.current.delete(jid);
    }
  }, []);
  useEffect(() => {
    const selected = chats.find((chat) => chat.jid === selectedChatJid);
    if (connected && selected?.isGroup) void requestGroupAvatar(selected.jid);
  }, [connected, selectedChatJid, chats, requestGroupAvatar]);
  useEffect(() => {
    if (!connected || tab !== "history" || historyScope) return;
    let active = true;
    const query = historySearch.trim();
    const timer = window.setTimeout(() => {
      setHistoryLoading(true);
      const url = "/api/messages?limit=120" + (query ? "&q=" + encodeURIComponent(query) : "");
      void api<MessageRecord[]>(url)
        .then((rows) => { if (active) setMessageHistory(rows); })
        .catch((e) => { if (active) setError(e instanceof Error ? e.message : "Could not load message history"); })
        .finally(() => { if (active) setHistoryLoading(false); });
    }, query ? 250 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [connected, tab, historyScope, historySearch]);

  useEffect(() => {
    if (!connected || tab !== "activity") return;
    setActivityLoading(true);
    void api<Activity[]>("/api/activity?limit=100")
      .then(setActivity)
      .catch((e) => setError(e instanceof Error ? e.message : "Could not load activity"))
      .finally(() => setActivityLoading(false));
  }, [connected, tab]);

  useEffect(() => {
    if (!connected || tab !== "summaries") return;
    const timer = window.setTimeout(() => {
      setSummaryLoading(true);
      const query = summarySearch.trim();
      const url = "/api/outputs?type=SUMMARY&limit=100" + (query ? "&q=" + encodeURIComponent(query) : "");
      void api<Output[]>(url).then(setSummaries).catch((e) => setError(e instanceof Error ? e.message : "Summary search failed")).finally(() => setSummaryLoading(false));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [connected, tab, summarySearch]);
  useEffect(() => {
    if (!pairCodeExpiresAt) { setPairCodeRemaining(0); return; }
    const updateRemaining = () => {
      const remaining = Math.max(0, Math.ceil((pairCodeExpiresAt - Date.now()) / 1000));
      setPairCodeRemaining(remaining);
      if (remaining === 0) { setPairCode(""); setPairCodeExpiresAt(null); }
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 1000);
    return () => window.clearInterval(timer);
  }, [pairCodeExpiresAt]);
  useEffect(() => {
    if (status?.state === "connected") { setPairCode(""); setPairCodeExpiresAt(null); }
  }, [status?.state]);
  useEffect(() => {
    const handleInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", handleInstallPrompt);
    return () => window.removeEventListener("beforeinstallprompt", handleInstallPrompt);
  }, []);
  const installApp = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    setInstallPrompt(null);
  };
  const filteredChats = useMemo(() => chats.filter((chat) => {
    const matchesSearch = `${chat.name} ${chat.jid}`.toLowerCase().includes(search.toLowerCase());
    const active = !chat.isArchived && !chat.isMuted;
    const matchesView = chatFilter === "all" ? active
      : chatFilter === "unread" ? active && chat.unreadCount > 0
      : chatFilter === "groups" ? active && chat.isGroup
      : chatFilter === "direct" ? active && !chat.isGroup
      : chatFilter === "archived" ? chat.isArchived
      : chat.isMuted;
    return matchesSearch && matchesView;
  }).sort((a, b) => {
    const aTime = a.lastMessageAt ? Date.parse(a.lastMessageAt) || 0 : 0;
    const bTime = b.lastMessageAt ? Date.parse(b.lastMessageAt) || 0 : 0;
    if (chatFilter !== "archived" && chatFilter !== "muted" && Boolean(a.unreadCount) !== Boolean(b.unreadCount)) return Number(Boolean(b.unreadCount)) - Number(Boolean(a.unreadCount));
    if (a.unreadCount > 0 && b.unreadCount > 0 && aTime === bTime) return b.unreadCount - a.unreadCount;
    return bTime - aTime;
  }), [chats, search, chatFilter]);
  useEffect(() => {
    if (selectedChatJid && !chats.some((chat) => chat.jid === selectedChatJid)) {
      setSelectedChatJid(null);
      setMobileConversationOpen(false);
    }
  }, [chats, selectedChatJid]);
  const selectedChat = chats.find((chat) => chat.jid === selectedChatJid) ?? null;
  useEffect(() => {
    if (!connected || !selectedChatJid) { setPermissionLoading(false); return; }
    const selected = chats.find((chat) => chat.jid === selectedChatJid);
    if (!selected?.isGroup) { setPermissionLoading(false); return; }
    let active = true;
    setPermissionLoading(true);
    void api<{ canSend: boolean }>("/api/chats/" + encodeURIComponent(selectedChatJid) + "/permissions")
      .then(({ canSend }) => { if (active) setChats((current) => current.map((chat) => chat.jid === selectedChatJid ? { ...chat, canSend } : chat)); })
      .catch(() => { if (active) setChats((current) => current.map((chat) => chat.jid === selectedChatJid ? { ...chat, canSend: false } : chat)); })
      .finally(() => { if (active) setPermissionLoading(false); });
    return () => { active = false; };
  }, [connected, selectedChatJid]);
  const summaryGroups = useMemo(() => {
    const grouped = new Map<string, Output[]>();
    for (const item of summaries) grouped.set(item.chatName, [...(grouped.get(item.chatName) ?? []), item]);
    return [...grouped.entries()];
  }, [summaries]);
  const notify = (message: string) => { setToast(message); window.setTimeout(() => setToast(""), 2600); };
  const summarizeFromInbox = async (chat: Chat) => {
    if (summaryChatLoading) return;
    setSummaryChatLoading(chat.jid);
    try {
      const result = await api<{ id: number; processedChats: number; processedMessages: number }>("/api/chats/" + encodeURIComponent(chat.jid) + "/summarize", { method: "POST" });
      const outputs = await api<Output[]>("/api/outputs?chatJid=" + encodeURIComponent(chat.jid) + "&type=SUMMARY&limit=10");
      const output = outputs.find((item) => item.id === result.id);
      if (!output) throw new Error("The summary was created but could not be loaded.");
      setChatSummaryPreview({ chat, output, processedChats: result.processedChats, processedMessages: result.processedMessages });
      notify("Summary ready. Choose whether to clear this chat's unread state.");
    } catch (e) { notify(e instanceof Error ? e.message : "Could not summarise this chat."); }
    finally { setSummaryChatLoading(null); }
  };
  const openChatAssistant = (jid: string) => {
    setTab("chats");
    setSelectedChatJid(jid);
    setSelectedChatTab("ask");
    setMessageSearch("");
    setSelectedMessages([]);
    setSelectedOutputs([]);
    setSelectedActivity([]);
    setSelectedRules([]);
    setMobileConversationOpen(true);
    setReplyTarget(null);
  };

  const fetchRecentMessages = async (jid: string) => {
    const [latest] = await Promise.all([
      api<ChatMessage[]>("/api/chats/" + encodeURIComponent(jid) + "/messages?limit=200"),
      refresh()
    ]);
    if (selectedChatJid === jid) { conversationScrollPending.current = true; setSelectedMessages(latest); }
    notify("Fetched " + latest.length + " latest saved messages.");
  };

  const loadPrivacySettings = async () => {
    const settings = await api<PrivacySettings>("/api/privacy/settings");
    setPrivacySettings(settings);
    return settings;
  };
  const updatePrivacySettings = async (patch: Partial<PrivacySettings>) => {
    try {
      const settings = await api<PrivacySettings>("/api/privacy/settings", { method: "PATCH", body: JSON.stringify(patch) });
      setPrivacySettings(settings);
      notify("Privacy settings saved.");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save privacy settings.");
    }
  };
  const openPrivacySettings = async () => {
    setStatusPeopleOpen(true);
    setStatusPeopleLoading(true);
    try {
      const [people, settings] = await Promise.all([
        api<StatusWatcherContact[]>("/api/status-watchers"),
        loadPrivacySettings()
      ]);
      setStatusPeople(people);
      setPrivacySettings(settings);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not load privacy settings.");
    } finally { setStatusPeopleLoading(false); }
  };
  const exportWorkspaceData = async () => {
    const data = await api<Record<string, unknown>>("/api/data/export");
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "whatsapp-workspace-export.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify("Workspace export prepared. Media binaries and WhatsApp login credentials are excluded.");
  };
  const clearWorkspaceData = async () => {
    if (!window.confirm("Permanently clear this app's chats, messages, drafts, summaries, schedules, rules and activity? Your WhatsApp linked session will remain connected.")) return;
    const confirmation = window.prompt("Type CLEAR_LOCAL_WORKSPACE to confirm.");
    if (confirmation !== "CLEAR_LOCAL_WORKSPACE") return;
    // Stop status auto-viewing before its local contact allowlist is removed.
    await api<PrivacySettings>("/api/privacy/settings", { method: "PATCH", body: JSON.stringify({ statusWatcherEnabled: false }) });
    await api("/api/data/clear", { method: "POST", body: JSON.stringify({ confirmation }) });
    setChats([]);
    setSelectedMessages([]);
    setSelectedOutputs([]);
    setSelectedActivity([]);
    setSelectedRules([]);
    setDailyDigests([]);
    setActivity([]);
    setMessageHistory([]);
    setFailedMessageJobs([]);
    notify("Local workspace data cleared. WhatsApp remains linked.");
    setStatusPeople([]);
    await loadPrivacySettings();
    await loadSystemDiagnostics();
  };
  const loadDeviceSessions = async () => {
    setDevicesLoading(true);
    try { setDeviceSessions(await api<DeviceSession[]>("/api/auth/sessions")); }
    catch (error) { setError(error instanceof Error ? error.message : "Could not load device sessions."); }
    finally { setDevicesLoading(false); }
  };
  const revokeDeviceSession = async (session: DeviceSession) => {
    if (session.id === getCurrentSessionId()) {
      notify("Use Sign out on this device to end its current session.");
      return;
    }
    if (!window.confirm(`Revoke access for ${session.deviceName}?`)) return;
    try {
      await api(`/api/auth/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
      setDeviceSessions((current) => current.filter((item) => item.id !== session.id));
      notify("Device access revoked.");
    } catch (error) { setError(error instanceof Error ? error.message : "Could not revoke device access."); }
  };
  const revokeOtherDeviceSessions = async () => {
    if (!window.confirm("Sign out every other dashboard device? This device will stay signed in.")) return;
    try {
      const result = await api<{ success: boolean; revoked: number }>("/api/auth/sessions/others", { method: "DELETE" });
      await loadDeviceSessions();
      notify(`Signed out ${result.revoked} other device${result.revoked === 1 ? "" : "s"}.`);
    } catch (error) { setError(error instanceof Error ? error.message : "Could not sign out other devices."); }
  };
  const loadSystemDiagnostics = async () => {
    setSystemLoading(true);
    try {
      const [overview, failed, uncertain] = await Promise.all([
        api<QueueDiagnostics>("/api/operations/queue"),
        api<FailedMessageJob[]>("/api/operations/queue/failed"),
        api<UncertainDelivery[]>("/api/operations/outbound/uncertain").catch(() => [])
      ]);
      setSystemDiagnostics(overview);
      setFailedMessageJobs(failed);
      setUncertainDeliveries(uncertain);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not load system diagnostics.");
    } finally {
      setSystemLoading(false);
    }
  };

  const run = async (id: string, fn: () => Promise<void>) => {
    setBusy(id); setBusyLabel(busyDescription(id)); setError("");
    try { await fn(); await refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); }
    finally { setBusy(null); setBusyLabel(""); }
  };
  if (!connected) return <SetupGuide
    backend={backend}
    apiKey={key}
    onBackendChange={setBackend}
    onApiKeyChange={setKey}
    onConnect={() => { saveConfig(backend.trim(), key.trim()); setConfig(savedConfig()); setAccounts(getAccountProfiles()); setActiveAccountId(getActiveAccountId()); setConnected(true); }}
  />;

  const updateMode = async (chat: Chat, replyMode: ReplyMode) => {
    await api(`/api/chats/${encodeURIComponent(chat.jid)}`, { method: "PATCH", body: JSON.stringify({ replyMode }) });
    notify(`${chat.name}: ${modeLabel[replyMode]} mode`);
  };
  const saveChatSettings = async (chat: Chat) => {
    await api(`/api/chats/${encodeURIComponent(chat.jid)}`, {
      method: "PATCH", body: JSON.stringify({ customPrompt: promptDraft.trim() || null, autoSummaryThreshold: Math.max(5, Math.min(500, Number(thresholdDraft) || 30)), summaryTone: summaryToneDraft || null, replyTone: replyToneDraft || null, summaryPersonalityEnabled: summaryPersonalityDraft === "" ? null : summaryPersonalityDraft === "true", replyPersonalityEnabled: replyPersonalityDraft === "" ? null : replyPersonalityDraft === "true" })
    });
    setChats((current) => current.map((item) => item.jid === chat.jid ? { ...item, customPrompt: promptDraft.trim() || null, summaryTone: summaryToneDraft || null, replyTone: replyToneDraft || null, summaryPersonalityEnabled: summaryPersonalityDraft === "" ? null : summaryPersonalityDraft === "true", replyPersonalityEnabled: replyPersonalityDraft === "" ? null : replyPersonalityDraft === "true", autoSummaryThreshold: Math.max(5, Math.min(500, Number(thresholdDraft) || 30)) } : item));
    notify("Chat settings saved.");
  };
  const loadSavedOlderMessages = async () => {
    if (!selectedChatJid || !selectedMessages.length || savedOlderLoading || messageSearch.trim()) return;
    const oldest = selectedMessages[selectedMessages.length - 1];
    if (!oldest) return;
    const container = conversationContentRef.current;
    const previousHeight = container?.scrollHeight ?? 0;
    setSavedOlderLoading(true);
    try {
      const older = await api<ChatMessage[]>(
        `/api/chats/${encodeURIComponent(selectedChatJid)}/messages?limit=100&before=${encodeURIComponent(oldest.timestamp)}&beforeId=${encodeURIComponent(oldest.id)}`
      );
      if (!older.length) { notify("No earlier saved messages in this chat."); return; }
      setSelectedMessages((current) => {
        const known = new Set(current.map((message) => message.id));
        return [...current, ...older.filter((message) => !known.has(message.id))];
      });
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
        if (container) container.scrollTop += container.scrollHeight - previousHeight;
      }));
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not load earlier saved messages.");
    } finally {
      setSavedOlderLoading(false);
    }
  };
  const loadOlderMedia = async () => {
    if (!selectedChatJid || !mediaGalleryCursor || !mediaGalleryHasMore) return;
    setSavedOlderLoading(true);
    try {
      const query = new URLSearchParams({ limit: "60", before: mediaGalleryCursor.before, beforeId: mediaGalleryCursor.beforeId });
      const page = await api<MediaPage>(`/api/chats/${encodeURIComponent(selectedChatJid)}/media?${query.toString()}`);
      setMediaGallery((current) => [...current, ...page.items]);
      setMediaGalleryHasMore(page.hasMore); setMediaGalleryCursor(page.nextCursor);
    } catch (e) { notify(e instanceof Error ? e.message : "Could not load older media."); }
    finally { setSavedOlderLoading(false); }
  };
  const loadMessageMedia = async (message: ChatMessage) => {
    const requestContext = { ...mediaContextRef.current };
    if (!requestContext.chatJid) return;
    const cacheKey = [requestContext.accountId ?? "default", requestContext.chatJid, message.id].join(":");
    const cachedUrl = getCachedMediaUrl(cacheKey);
    if (cachedUrl) {
      setMediaUrls((current) => current[message.id] ? current : ({ ...current, [message.id]: cachedUrl }));
      return;
    }
    // A component can retain a revoked URL after LRU eviction; that must not block a fresh fetch.
    if (mediaLoading[message.id]) return;
    setMediaLoading((current) => ({ ...current, [message.id]: true }));
    const requestStillTargetsVisibleChat = () =>
      mediaContextRef.current.chatJid === requestContext.chatJid &&
      mediaContextRef.current.accountId === requestContext.accountId;
    try {
      const response = await apiFetch(`/api/chats/${encodeURIComponent(requestContext.chatJid)}/messages/${encodeURIComponent(message.id)}/media`);
      if (!response.ok) {
        const result = await response.json().catch(() => ({})) as { error?: string };
        if (response.status === 401) throw new Error("Your dashboard session was rejected while loading this sticker. Reconnect this account in Settings, then try again.");
        if (response.status === 403) throw new Error("This device is not allowed to open this media. Check its access in Settings → Devices.");
        throw new Error(result.error || `Could not load this media (HTTP ${response.status}).`);
      }
      const length = Number(response.headers.get("content-length") || 0);
      if (length > 20 * 1024 * 1024) throw new Error("This file is larger than the 20 MB preview limit.");
      const blob = await response.blob();
      if (blob.size > 20 * 1024 * 1024) throw new Error("This file is larger than the 20 MB preview limit.");
      if (!requestStillTargetsVisibleChat()) return;
      const url = cacheMediaObjectUrl(cacheKey, blob);
      setMediaUrls((current) => ({ ...current, [message.id]: url }));
    } catch (e) {
      if (requestStillTargetsVisibleChat()) notify(e instanceof Error ? e.message : "Could not load media.");
    } finally {
      if (requestStillTargetsVisibleChat()) setMediaLoading((current) => ({ ...current, [message.id]: false }));
    }
  };
  const reactToMessage = async (message: ChatMessage, emoji: string) => {
    setMessageMenuId(null);
    setReactionPickerId(null);
    try {
      const result = await api<{ reaction: MessageReaction | null }>("/api/chats/" + encodeURIComponent(selectedChatJid ?? "") + "/messages/" + encodeURIComponent(message.id) + "/reaction", { method: "POST", body: JSON.stringify({ emoji }) });
      setSelectedMessages((current) => current.map((item) => {
        if (item.id !== message.id) return item;
        const reactions = (item.reactions ?? []).filter((reaction) => reaction.reactorName !== "You");
        return { ...item, reactions: result.reaction ? [...reactions, result.reaction] : reactions };
      }));
      notify(emoji ? "Reaction sent." : "Reaction removed.");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not send reaction"); }
  };
  const openEvidenceSource = (source: { chatJid: string; messageId: string }) => {
    if (source.chatJid !== selectedChatJid) setConversationLoading(true);
    setTab("chats");
    setSelectedChatJid(source.chatJid);
    setSelectedChatTab("messages");
    setMessageSearch("");
    setSelectedMessages([]);
    setMobileConversationOpen(true);
    setPendingEvidence(source);
  };
  const openQuotedMessage = async (message: ChatMessage) => {
    if (!message.quotedMessageId || !selectedChatJid) return;
    const targetId = message.quotedMessageId;
    const scrollToTarget = () => {
      window.setTimeout(() => {
        const target = document.getElementById("message-" + targetId);
        if (!target) return;
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        setHighlightedMessageId(targetId);
        window.setTimeout(() => setHighlightedMessageId((current) => current === targetId ? null : current), 1900);
      }, 90);
    };
    if (selectedMessages.some((item) => item.id === targetId)) {
      scrollToTarget();
      return;
    }
    try {
      const original = await api<ChatMessage>("/api/chats/" + encodeURIComponent(selectedChatJid) + "/messages/" + encodeURIComponent(targetId));
      setSelectedMessages((current) => [...current.filter((item) => item.id !== original.id), original]
        .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime() || b.id.localeCompare(a.id)));
      scrollToTarget();
    } catch (e) {
      notify(e instanceof Error ? e.message : "The original message could not be opened.");
    }
  };
  useEffect(() => {
    setReactionPickerId(null);
    setMessageMenuId(null);
    setHighlightedMessageId(null);
  }, [selectedChatJid]);

  useEffect(() => {
    if (!reactionPickerId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setReactionPickerId(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [reactionPickerId]);

  const generateMessageReply = (message: ChatMessage) => {
    setMessageMenuId(null);
    setQuoteReplyEnabled(true);
    void run("generate-" + message.id, async () => {
      const result = await api<{ content: string }>("/api/chats/" + encodeURIComponent(selectedChatJid ?? "") + "/messages/" + encodeURIComponent(message.id) + "/generate-reply", { method: "POST" });
      setReplyTarget(message);
      setQuoteReplyEnabled(true);
      setComposer(result.content);
      notify("Reply drafted with recent conversation context. Review before sending.");
    });
  };
  const deleteChatMessage = (message: ChatMessage, scope: "me" | "everyone") => {
    setMessageMenuId(null);
    if (scope === "everyone" && !confirm("Delete this message for everyone in the chat?")) return;
    void run("delete-" + message.id, async () => {
      await api("/api/chats/" + encodeURIComponent(selectedChatJid ?? "") + "/messages/" + encodeURIComponent(message.id), { method: "DELETE", body: JSON.stringify({ scope }) });
      setSelectedMessages((current) => scope === "me" ? current.filter((item) => item.id !== message.id) : current.map((item) => item.id === message.id ? { ...item, content: "[Message deleted]", mediaType: null, mediaThumbnail: null } : item));
      if (replyTarget?.id === message.id) setReplyTarget(null);
      notify(scope === "me" ? "Message deleted for you." : "Delete request sent to WhatsApp.");
    });
  };
  const timelineMessages = useMemo(() => selectedMessages.slice().reverse(), [selectedMessages]);
  const mediaViewerItems = useMemo(() => (selectedChatTab === "media" ? mediaGallery : selectedMessages).filter((item) => item.mediaType === "IMAGE" || item.mediaType === "STICKER" || item.mediaType === "VIDEO"), [selectedChatTab, mediaGallery, selectedMessages]);
  const cachedMediaUrls = useMemo(() => {
    const urls: Record<string, string> = {};
    for (const message of [...selectedMessages, ...mediaGallery]) {
      const url = mediaUrls[message.id];
      const cacheKey = [activeAccountId ?? "default", selectedChatJid ?? "", message.id].join(":");
      if (isCachedMediaUrl(cacheKey, url)) urls[message.id] = url;
    }
    return urls;
  }, [selectedMessages, mediaGallery, mediaUrls, activeAccountId, selectedChatJid]);
  const loadViewerMedia = useCallback((message: ChatMessage) => { void loadMessageMedia(message); }, [loadMessageMedia]);
  if (connected && (!dashboardLoaded || workspaceLoadFailed)) return <main className="workspace-gate animate__animated animate__fadeIn" role="status" aria-live="polite">
    <div className="workspace-gate-card animate__animated animate__fadeInUp">
      <div className="workspace-gate-mark"><MessageCircle size={28}/><span className="workspace-gate-pulse"/></div>
      {workspaceLoadFailed ? <><div className="eyebrow">WORKSPACE UNAVAILABLE</div><h1>We couldn't open your workspace.</h1><p>{workspaceLoadError || "The backend did not respond. Check your connection and try again."}</p><button className="primary workspace-gate-button" onClick={() => { workspaceHasLoaded.current = false; setWorkspaceLoadFailed(false); setDashboardLoaded(false); void refresh(); }}><RefreshCw size={16}/> Try again</button></> : <><div className="eyebrow">SECURE WHATSAPP SESSION</div><h1>Opening your workspace</h1><p>Connecting your chats, unread counts and recent activity. You can start working as soon as everything is ready.</p><div className="workspace-gate-track"><span/></div><small>THIS CAN TAKE A MOMENT ON SLEEPING HOSTS</small></>}
    </div>
  </main>;
  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark small"><ChatsCircle size={21} weight="duotone"/></div><div><strong>wa / assistant</strong><small>PERSONAL INSTANCE</small></div></div>
      <div className="side-status"><span className={status?.state === "connected" ? "pulse-dot" : "status-dot"} /> <span>{status?.state?.replace("_", " ") ?? "checking"}</span><span className="mono">LIVE</span></div>
      <nav><div className="nav-label">WORKSPACE</div>
        <button className={tab === "chats" ? "nav-item active" : "nav-item"} onClick={() => setTab("chats")}><MessageCircle size={17} /> WhatsApp chats <b>{chats.filter((c) => !c.isArchived && !c.isMuted).length}</b></button>
        <button className={tab === "digests" ? "nav-item active" : "nav-item"} onClick={() => setTab("digests")}><FileText size={17} /> Daily digests <b>{dailyDigests.length}</b></button>
        <button className={tab === "automations" ? "nav-item active" : "nav-item"} onClick={() => setTab("automations")}><Settings2 size={17} /> Automations</button>
        <button className={tab === "history" ? "nav-item active" : "nav-item"} onClick={() => setTab("history")}><HistoryIcon size={17} /> History</button>
        <button className={tab === "recovery" ? "nav-item active" : "nav-item"} onClick={() => setTab("recovery")}><HistoryIcon size={17} /> Recover messages</button>
      </nav>
      <div className="sidebar-bottom"><div className="privacy-note"><ShieldCheck size={17} /><span>Replies stay drafts until you approve them. Auto-reply is per chat.</span></div><button className="nav-item" onClick={() => { clearConfig(); setKey(""); setConfig(savedConfig()); setConnected(false); }}><LogOut size={16} /> Disconnect dashboard</button></div>
    </aside>
    <main className="main">
      <header className="topbar">
        <div><div className="eyebrow">WHATSAPP / CONTROL ROOM</div><h1>{({ drafts: "Draft queue", summaries: "Conversation summaries", digests: "Daily digests", automations: "Automations", chats: "WhatsApp", history: "Message history", activity: "Activity", recovery: "Message recovery" } as const)[tab]}</h1></div>
        <div className="top-actions">
          <div className="theme-switcher" role="group" aria-label="Colour theme">
            <button type="button" aria-label="Dark theme" title="Dark theme" aria-pressed={theme === "dark"} className={theme === "dark" ? "active" : ""} onClick={() => setTheme("dark")}><MoonIcon/></button>
            <button type="button" aria-label="OLED black theme" title="OLED black theme" aria-pressed={theme === "oled"} className={theme === "oled" ? "active" : ""} onClick={() => setTheme("oled")}><ContrastIcon/></button>
            <button type="button" aria-label="Light theme" title="Light theme" aria-pressed={theme === "light"} className={theme === "light" ? "active" : ""} onClick={() => setTheme("light")}><SunIcon/></button>
          </div>
          {installPrompt && <button className="secondary install-btn" onClick={() => void installApp()}><Download size={14}/> Install</button>}
          <span className={status?.state === "connected" ? "connection good" : "connection"}><span className="status-dot"/> {status?.state ?? "loading"}</span>
          <div className="profile-menu-wrap" ref={profileMenuRef}>
            <button type="button" className="profile-avatar-button" title="Open account menu" aria-label="Open account menu" aria-expanded={profileMenuOpen} onClick={() => setProfileMenuOpen((open) => !open)}>
              {profileAvatarUrl ? <img src={profileAvatarUrl} alt="Your WhatsApp profile"/> : <span>{(status?.account?.name || accounts.find((account) => account.id === activeAccountId)?.name || "WA").split(/\s+/).slice(0,2).map((part) => part[0]?.toUpperCase()).join("")}</span>}
              <i className={status?.state === "connected" ? "profile-online-dot" : "profile-offline-dot"}/>
            </button>
            {profileMenuOpen && <div className="profile-menu" role="menu">
              <div className="profile-menu-identity"><strong>{status?.account?.name || accounts.find((account) => account.id === activeAccountId)?.name || "WhatsApp account"}</strong><small>{status?.account?.phoneNumber ? "+" + status.account.phoneNumber : status?.state ?? "Not connected"}</small></div>
              {accounts.length > 1 && <div className="profile-menu-account-list" aria-label="Switch WhatsApp account">
                <small>SWITCH ACCOUNT</small>
                {accounts.map((account) => <button key={account.id} type="button" className={account.id === activeAccountId ? "active" : ""} onClick={() => {
                  const nextAccount = switchAccountProfile(account.id);
                  if (!nextAccount) return;
                  const next = savedConfig();
                  setActiveAccountId(nextAccount.id); setConfig(next); setBackend(next.backend); setKey(next.key);
                  setStatus(null); setStatusPeople([]); setChats([]); setDailyDigests([]); setSelectedMessages([]); setReplyTarget(null);
                  setSelectedOutputs([]); setSelectedActivity([]); setSelectedRules([]); setError(""); setSelectedChatJid(null);
                  setMobileConversationOpen(false); setProfileAvatarUrl(null); setProfileMenuOpen(false);
                  workspaceHasLoaded.current = false; setWorkspaceLoadFailed(false); setDashboardLoaded(false); void refresh();
                }}>{account.name}{account.id === activeAccountId ? " · Active" : ""}</button>)}
              </div>}
              <div className="profile-menu-divider"/>
              <button role="menuitem" onClick={() => { setProfileMenuOpen(false); setAccountManagerOpen(true); }}><Smartphone size={16}/> Manage accounts</button>
              <button role="menuitem" onClick={() => { setProfileMenuOpen(false); setSettingsOpen(true); }}><Settings2 size={16}/> Settings</button>
              <button role="menuitem" onClick={() => { setProfileMenuOpen(false); void openPrivacySettings(); }}><ShieldCheck size={16}/> Privacy</button>
              <button role="menuitem" onClick={() => { setProfileMenuOpen(false); setDevicesOpen(true); }}><Smartphone size={16}/> Connected devices</button>
              <button role="menuitem" onClick={() => { setProfileMenuOpen(false); setSystemOpen(true); }}><ActivityIcon size={16}/> System status</button>
              <button role="menuitem" onClick={() => { setProfileMenuOpen(false); setBusy("refresh"); setBusyLabel("Refreshing your WhatsApp workspace…"); void refresh().finally(() => { setBusy(null); setBusyLabel(""); }); }}><RefreshCw size={16}/> Refresh workspace</button>
              <div className="profile-menu-divider"/>
              <button className="profile-menu-danger" role="menuitem" onClick={() => { setProfileMenuOpen(false); clearConfig(); setKey(""); setConfig(savedConfig()); setConnected(false); }}><LogOut size={16}/> Disconnect dashboard</button>
            </div>}
          </div>
        </div>
      </header>
      {appUpdateReady && <div className="app-update-banner" role="status"><span>A new version is ready.</span><button type="button" onClick={() => window.location.reload()}>Refresh app</button></div>}{!isOnline && <div className="offline-banner" role="status"><Wifi size={14}/> Offline — your WhatsApp data cannot refresh. Messages will not be queued or sent until you reconnect.</div>}
      {busy && <div className="request-progress" role="status" aria-live="polite"><div className="request-progress-track"><span/></div><span>{busyLabel || "Working…"}</span></div>}
      {!dashboardLoaded && <div className="request-progress" role="status"><div className="request-progress-track"><span/></div><span>Connecting to your WhatsApp workspace…</span></div>}
      <section className={status?.state === "connected" ? "connection-panel connection-panel-hidden" : "connection-panel"}>
        <div className="connection-copy"><div className="connection-icon"><Wifi size={19} /></div><div><strong>WhatsApp connection</strong><p>{status?.state === "connected" ? "Your account is online and listening for new messages." : status?.reconnectInSeconds ? `Connection interrupted. Automatic retry in ${status.reconnectInSeconds}s.` : "Link your personal WhatsApp account to start."}</p></div></div>
        <span className={status?.state === "connected" ? "state-pill online" : "state-pill"}>{status?.state ?? "checking"}</span>
        {status?.state === "connected" && status.account && <span className="session-account">Linked · +{status.account.phoneNumber}{status.account.name ? ` · ${status.account.name}` : ""}</span>}
        {status?.state === "connected" && <button className="quiet-btn" onClick={() => { if (confirm("Log out this WhatsApp session? You will need to link it again.")) void run("logout", async () => { await api("/api/whatsapp/logout", { method: "POST" }); notify("WhatsApp logged out."); }); }}>Log out WhatsApp</button>}
        {status?.state !== "connected" && <div className="pair-area">
          <div className="pair-methods" role="tablist" aria-label="WhatsApp linking method">
            <button type="button" className={pairingMethod === "phone" ? "active" : ""} onClick={() => { setPairingMethod("phone"); setPairCode(""); setPairCodeExpiresAt(null); }}>Phone number <span>Recommended</span></button>
            <button type="button" className={pairingMethod === "qr" ? "active" : ""} onClick={() => { setPairingMethod("qr"); setPairCode(""); setPairCodeExpiresAt(null); }}>QR code</button>
          </div>
          {pairingMethod === "phone" ? <div className="phone-pair-card">
            <div className="pair-step"><span>01</span><div><strong>Enter the number on your WhatsApp account</strong><p>Include your country code. For Nigeria, start with 234 — leave out the leading zero and the + sign.</p></div></div>
            <div className="pair-row"><input inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="2348012345678" aria-label="WhatsApp phone number" /><button className="primary" disabled={!!busy || phone.replace(/\D/g, "").length < 8} onClick={() => void run("pair", async () => { const result = await api<{ code: string; expiresInSeconds?: number }>("/api/whatsapp/pair-code", { method: "POST", body: JSON.stringify({ phoneNumber: phone }) }); setPairCode(result.code); setPairCodeExpiresAt(Date.now() + (result.expiresInSeconds ?? 60) * 1000); notify("Pairing code generated."); })}>{busy === "pair" ? <LoaderCircle className="spin" size={15} /> : <Smartphone size={15} />} Get pairing code</button></div>
            {pairCode && <div className="pair-code-wrap"><small>ENTER THIS CODE IN WHATSAPP</small><div className="pair-code">{pairCode}</div><p>Expires in <b>{pairCodeRemaining}s</b>. Switch back to WhatsApp and enter it before it runs out.</p></div>}
            <div className="pair-step instructions"><span>02</span><div><strong>Open WhatsApp on this same phone</strong><p>Settings → Linked Devices → Link a Device → <b>Link with phone number instead</b>.</p></div></div>
            <div className="pair-step instructions"><span>03</span><div><strong>Enter the code shown above</strong><p>Switch back here to read it, then return to WhatsApp and enter it. No camera or second device needed.</p></div></div>
            {status?.state === "disconnected" && <button className="secondary reconnect-btn" disabled={!!busy} onClick={() => void run("reconnect", async () => { await api("/api/whatsapp/connect", { method: "POST" }); notify("Connection retry started."); })}><RefreshCw size={14} /> Retry connection now</button>}
          </div> : <div className="qr-pair-card">
            {status?.qr ? <div className="qr"><QRCodeSVG value={status.qr} size={160} bgColor="#ffffff" fgColor="#111815" /></div> : <div className="qr-wait"><LoaderCircle className="spin" size={22} /><span>{status?.state === "disconnected" ? "Waiting for the connection to start…" : "Preparing QR code…"}</span></div>}
            <p>Use another device to scan this code with WhatsApp → Linked Devices.</p>
            {status?.state === "disconnected" && <button className="secondary" disabled={!!busy} onClick={() => void run("connect", async () => { await api("/api/whatsapp/connect", { method: "POST" }); })}>Start connection</button>}
          </div>}
        </div>}
      </section>
      {error && <div className="error-banner"><CircleHelp size={16} /> {error}<button onClick={() => setError("")}><X size={15} /></button></div>}
      {chatSummaryPreview && <div className="chat-summary-overlay" role="presentation" onClick={() => setChatSummaryPreview(null)}>
        <section className="chat-summary-dialog" role="dialog" aria-modal="true" aria-labelledby="chat-summary-title" onClick={(event) => event.stopPropagation()}>
          <div className="chat-summary-dialog-head"><div><div className="eyebrow">CHAT RECAP</div><h2 id="chat-summary-title">{chatSummaryPreview.chat.name}</h2><p>{chatSummaryPreview.processedChats} chat processed · {chatSummaryPreview.processedMessages} messages included</p></div><button className="icon-btn" aria-label="Close summary" onClick={() => setChatSummaryPreview(null)}><X size={18}/></button></div>
          <div className="chat-summary-dialog-content"><SummaryContent content={chatSummaryPreview.output.content} chatJid={chatSummaryPreview.chat.jid} onPersonClick={(name) => { setHistoryScope({ chatJid: chatSummaryPreview.chat.jid, senderName: name }); setHistorySearch(""); setTab("history"); setChatSummaryPreview(null); void api<MessageRecord[]>("/api/messages?chatJid=" + encodeURIComponent(chatSummaryPreview.chat.jid) + "&sender=" + encodeURIComponent(name) + "&limit=200").then(setMessageHistory).catch((e) => setError(e instanceof Error ? e.message : "Could not load participant messages")); }}/></div>
          <div className="chat-summary-decision"><p>Was this recap enough to catch you up?</p><div>
            <button className="secondary" onClick={() => { const jid = chatSummaryPreview.chat.jid; setChatSummaryPreview(null); openChatAssistant(jid); }}><Sparkles size={14}/> Ask AI about this chat</button>
            <button className="secondary" onClick={() => setChatSummaryPreview(null)}>Leave chat unread</button>
            <button className="primary" onClick={() => { const jid = chatSummaryPreview.chat.jid; void api<{success:boolean;readCount:number}>("/api/chats/" + encodeURIComponent(jid) + "/read", { method: "POST" }).then((result) => { setChats((current) => current.map((item) => item.jid === jid ? { ...item, unreadCount: 0 } : item)); setChatSummaryPreview(null); notify(`Marked ${result.readCount} incoming messages as viewed.`); }).catch((e) => notify(e instanceof Error ? e.message : "Could not mark chat as viewed.")); }}><Check size={15}/> Mark all as viewed</button>
          </div></div>
        </section>
      </div>}

      {tab === "drafts" && <section className="content"><div className="section-head"><div><div className="eyebrow">NEEDS YOUR APPROVAL</div><h2>Suggested replies <span className="count">{drafts.length}</span></h2><p>AI suggestions are never sent from this queue without your approval.</p></div></div>
        {drafts.length === 0 ? <Empty icon={<Sparkles />} title="Nothing waiting" body="New incoming messages will appear here as editable reply drafts." /> : <div className="draft-list">{drafts.map((item) => <DraftCard key={item.id} item={item} busy={busy === `draft-${item.id}`} onSend={(content) => run(`draft-${item.id}`, async () => { await api(`/api/outputs/${item.id}/send`, { method: "POST", body: JSON.stringify({ editedContent: content }) }); notify("Reply sent."); })} onRegenerate={() => run(`draft-${item.id}`, async () => { await api(`/api/outputs/${item.id}/regenerate`, { method: "POST" }); notify("Draft regenerated."); })} onDismiss={() => run(`draft-${item.id}`, async () => { await api(`/api/outputs/${item.id}/dismiss`, { method: "POST" }); notify("Draft dismissed."); })} />)}</div>}
      </section>}
      {tab === "summaries" && <section className="content"><div className="section-head"><div><div className="eyebrow">CONVERSATION INTELLIGENCE</div><h2>Recent summaries</h2><p>Automatic threshold summaries, daily digests and on-demand recaps.</p></div></div><div className="search-box"><Search size={16} /><input placeholder="Search summaries, people or topics..." value={summarySearch} onChange={(e) => setSummarySearch(e.target.value)} /></div>{summaryLoading && <div className="request-progress" role="status"><div className="request-progress-track"><span/></div><span>Searching summaries…</span></div>}
        {summaries.length === 0 ? <Empty icon={<FileText />} title="No summaries yet" body="Conversation summaries appear when you request a recap; selected groups can also be summarised automatically." /> : <div className="summary-list">{summaryGroups.map(([name, items]) => <section className="summary-group" key={name}><div className="summary-group-title">{name}<span>{items.length} {items.length === 1 ? "summary" : "summaries"}</span></div>{items.map((item) => <article className="summary-card" key={item.id}><div className="summary-top"><div><span className="tag">CHAT SUMMARY</span><h3>{item.chatName}</h3></div><time>{fmt(item.createdAt)}</time></div><SummaryContent content={item.content} chatJid={item.chatJid} onPersonClick={(name) => { setHistoryScope({ chatJid: item.chatJid, senderName: name }); setHistorySearch(""); setTab("history"); void api<MessageRecord[]>("/api/messages?chatJid=" + encodeURIComponent(item.chatJid) + "&sender=" + encodeURIComponent(name) + "&limit=200").then(setMessageHistory).catch((e) => setError(e instanceof Error ? e.message : "Could not load participant messages")); }} /><div className="summary-foot"><span>{item.model ?? "AI summary"}</span><div className="summary-card-actions"><button className="text-btn" onClick={() => openChatAssistant(item.chatJid)}><Sparkles size={14}/> Ask AI about this chat</button><button className="text-btn" onClick={() => void navigator.clipboard.writeText(item.content)}><FileText size={14} /> Copy summary</button></div></div></article>)}</section>)}</div>}
      </section>}
      {tab === "digests" && <section className="content"><div className="section-head"><div><div className="eyebrow">ONE REPORT · SELECTED GROUPS</div><h2>Daily digests</h2><p>One consolidated report across the groups marked Digest on in Chats & rules. The scheduled report uses the last 24 hours.</p></div></div>
        {dailyDigests.length === 0 ? <Empty icon={<FileText />} title="No daily digests yet" body="Enable Digest on for the groups you want included. The next scheduled daily run will create one combined report." /> : <div className="digest-list">{dailyDigests.map((digest) => <article className="digest-card" key={digest.id}><div className="summary-top"><div><span className="tag">CONSOLIDATED DAILY REPORT</span><h3>{digest.reportDate}</h3></div><time>{fmt(digest.createdAt)}</time></div><div className="digest-groups">{digest.groupNames.map((name) => <span key={name}>{name}</span>)}</div><div className="summary-body">{digest.content}</div><div className="summary-foot"><span>{digest.groupNames.length} chats processed · Africa/Lagos</span><button className="text-btn" onClick={() => void navigator.clipboard.writeText(digest.content)}><FileText size={14}/> Copy report</button></div></article>)}</div>}
      </section>}
      {tab === "automations" && <AutomationCenter chats={chats} timeFormat={timeFormat} />}
      {tab === "recovery" && <RecoveryCenter />}
      {tab === "chats" && <section className="content chat-content"><div className="section-head"><div><div className="eyebrow">YOUR WHATSAPP</div><h2>Chats</h2><p>Pick a person or group to open its messages and tools. Nothing from different conversations is mixed together.</p></div></div>
        <div className="search-box"><Search size={16} /><input placeholder="Search names or numbers..." value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        <div className="chat-filters" role="tablist" aria-label="Chat folders">
          <button className={chatFilter === "all" ? "selected" : ""} onClick={() => setChatFilter("all")}>All <span>{chats.filter((c) => !c.isArchived && !c.isMuted).length}</span></button>
          <button className={chatFilter === "unread" ? "selected" : ""} onClick={() => setChatFilter("unread")}>Unread <span>{chats.filter((c) => !c.isArchived && !c.isMuted && c.unreadCount > 0).length}</span></button>
          <button className={chatFilter === "groups" ? "selected" : ""} onClick={() => setChatFilter("groups")}>Groups <span>{chats.filter((c) => !c.isArchived && !c.isMuted && c.isGroup).length}</span></button>
          <button className={chatFilter === "direct" ? "selected" : ""} onClick={() => setChatFilter("direct")}>Chats <span>{chats.filter((c) => !c.isArchived && !c.isMuted && !c.isGroup).length}</span></button>
          <button className={chatFilter === "muted" ? "selected" : ""} onClick={() => setChatFilter("muted")}>Muted <span>{chats.filter((c) => c.isMuted).length}</span></button>
          <button className={chatFilter === "archived" ? "selected" : ""} onClick={() => setChatFilter("archived")}>Archived <span>{chats.filter((c) => c.isArchived).length}</span></button>
        </div>
        <div className={mobileConversationOpen ? "chat-workspace conversation-open" : "chat-workspace"}>
          <div className="chat-list chat-list-pane">
            {!filteredChats.length ? <Empty icon={<MessageCircle/>} title="No chats here" body="Try another folder or search."/> : filteredChats.map((chat) => <button type="button" title="Hold a chat to summarise it" className={["chat-list-item", selectedChatJid === chat.jid ? "selected-chat" : "", chat.unreadCount > 0 ? "unread-chat" : ""].filter(Boolean).join(" ")} key={chat.jid}
              onContextMenu={(event) => { event.preventDefault(); if (!suppressChatClick.current) void summarizeFromInbox(chat); }}
              onTouchStart={() => { if (chatLongPressTimer.current) window.clearTimeout(chatLongPressTimer.current); suppressChatClick.current = false; chatLongPressTimer.current = window.setTimeout(() => { suppressChatClick.current = true; void summarizeFromInbox(chat); }, 620); }}
              onTouchEnd={() => { if (chatLongPressTimer.current) window.clearTimeout(chatLongPressTimer.current); }}
              onTouchMove={() => { if (chatLongPressTimer.current) window.clearTimeout(chatLongPressTimer.current); }}
              onTouchCancel={() => { if (chatLongPressTimer.current) window.clearTimeout(chatLongPressTimer.current); }}
              onDragStart={(event) => event.preventDefault()}
              onClick={() => { if (suppressChatClick.current) { suppressChatClick.current = false; return; } setSelectedChatJid(chat.jid); setSelectedChatTab("messages"); setMessageSearch(""); setComposer(""); conversationScrollPending.current = true; setSelectedMessages([]); setSelectedOutputs([]); setSelectedActivity([]); setSelectedRules([]); setConversationLoading(true); setReplyTarget(null); setQuoteReplyEnabled(true); setMessageMenuId(null); setPromptDraft(chat.customPrompt ?? ""); setThresholdDraft(String(chat.autoSummaryThreshold)); setSummaryToneDraft(chat.summaryTone ?? ""); setReplyToneDraft(chat.replyTone ?? ""); setSummaryPersonalityDraft(chat.summaryPersonalityEnabled == null ? "" : String(chat.summaryPersonalityEnabled)); setReplyPersonalityDraft(chat.replyPersonalityEnabled == null ? "" : String(chat.replyPersonalityEnabled)); setMobileConversationOpen(true); }}>
              <span className={chat.isGroup ? "chat-avatar group" : "chat-avatar"}>{avatarUrls[chat.jid] ? <img src={avatarUrls[chat.jid]} alt=""/> : chat.isGroup ? <UsersThree size={19} weight="duotone"/> : <ChatsCircle size={19} weight="duotone"/>}</span>
              <span className="chat-list-copy"><strong>{chat.name}</strong><small>{chat.lastMessageFromMe ? "You: " : chat.isGroup && chat.lastMessageSenderName ? `${chat.lastMessageSenderName}: ` : ""}{chat.lastMessagePreview || (chat.isGroup ? "Group conversation" : "No messages yet")}</small></span>
              <span className="chat-list-meta">{chat.lastMessageAt && <time>{fmt(chat.lastMessageAt)}</time>}{summaryChatLoading === chat.jid ? <LoaderCircle className="spin" size={15}/> : chat.unreadCount > 0 && <b className="unread-badge" aria-label={chat.unreadCount + " unread messages"}>{chat.unreadCount > 99 ? "99+" : chat.unreadCount}</b>}</span>
            </button>)}
          </div>
          {selectedChat ? <section key={selectedChat.jid} className="chat-conversation-pane">
            <div className="conversation-toolbar">
              <div className="conversation-head">
              <button className="conversation-exit" onClick={() => { setSelectedChatJid(null); setMobileConversationOpen(false); setSelectedChatTab("messages"); setReplyTarget(null); setMessageMenuId(null); }} aria-label="Close conversation"><ArrowLeft size={16}/><span>Chats</span></button>
              <div className={selectedChat.isGroup ? "chat-avatar group" : "chat-avatar"}>
                {avatarUrls[selectedChat.jid] ? <img src={avatarUrls[selectedChat.jid]} alt="" /> : selectedChat.isGroup ? <MessageCircle size={19}/> : <Smartphone size={18}/>}
              </div>
              <div className="conversation-identity"><strong>{selectedChat.name}</strong><small>{selectedChat.isGroup ? "WhatsApp group" : "Personal chat"}{selectedChat.unreadCount > 0 ? " · Unread" : ""}</small></div>
              {selectedChat.isGroup && <button className="secondary small-btn" disabled={!!busy} onClick={() => setSelectedChatTab("summaries")}><FileText size={14}/> Summaries</button>}
              <button className="icon-btn" title="Conversation settings" onClick={() => setSelectedChatTab("settings")}><Settings2 size={17}/></button>
            </div>
            <div className="conversation-tabs">
              {(selectedChat.isGroup ? ["messages", "media", "summaries", "ask", "activity", "settings"] as const : ["messages", "media", "summaries", "ask", "replies", "activity", "rules", "settings"] as const).map((panel) =>
                <button key={panel} className={selectedChatTab === panel ? "active" : ""} onClick={() => setSelectedChatTab(panel)}>{panel === "ask" ? "Ask AI" : panel}</button>
              )}
              </div>
            </div>
            <div className="conversation-content" ref={conversationContentRef}>{conversationLoading && <div className="conversation-loading" role="status"><div className="request-progress-track"><span/></div><span>Loading this conversation…</span></div>}
              {selectedChatTab === "messages" && <div className="chat-message-panel">
                <div className="chat-message-tools"><div className="search-box"><Search size={15}/><input ref={messageSearchRef} value={messageSearch} onChange={(e) => setMessageSearch(e.target.value)} placeholder="Search this conversation..."/></div>
                  <button className="quiet-btn small-btn" disabled={savedOlderLoading || !!busy || !!messageSearch.trim() || selectedMessages.length < 1} onClick={() => void loadSavedOlderMessages()}><HistoryIcon size={14}/>{savedOlderLoading ? "Loading saved…" : "Show saved earlier"}</button>
                  <button className="quiet-btn small-btn" disabled={!!busy || !isOnline} onClick={() => void run(`recent-${selectedChat.jid}`, () => fetchRecentMessages(selectedChat.jid))}><RefreshCw size={14}/> Fetch recent messages</button>
                  <button className="quiet-btn small-btn" disabled={!!busy} onClick={() => void run(`history-${selectedChat.jid}`, async () => { const result = await api<{requested:number}>(`/api/chats/${encodeURIComponent(selectedChat.jid)}/history`, {method:"POST",body:JSON.stringify({count:50})}); notify(`Asked WhatsApp for up to ${result.requested} older messages.`); window.setTimeout(() => { if (selectedChatJid === selectedChat.jid) void api<ChatMessage[]>(`/api/chats/${encodeURIComponent(selectedChat.jid)}/messages?limit=200`).then(setSelectedMessages); }, 4500); })}><HistoryIcon size={14}/> Load older</button>
                </div>
                {selectedMessages.length ? <Virtuoso key={selectedChatJid ?? "empty-chat"} ref={messageListRef} className="conversation-messages" style={{ height: "100%", width: "100%" }} data={timelineMessages} computeItemKey={(_index, message) => message.id} increaseViewportBy={{ top: 420, bottom: 560 }} initialTopMostItemIndex={Math.max(0, timelineMessages.length - 1)} followOutput="smooth" atBottomThreshold={120} itemContent={(index, message) => {
                  const previous = timelineMessages[index - 1];
                  const next = timelineMessages[index + 1];
                  const startsGroup = !sameMessageGroup(previous, message);
                  const endsGroup = !sameMessageGroup(message, next);
                  const showDate = !previous || localDayKey(previous.timestamp) !== localDayKey(message.timestamp);
                  const reactions = groupedReactions(message.reactions ?? []);
                  return <div className="message-timeline-entry" key={message.id}>
                  {showDate && <div className="conversation-date-separator"><span>{dateDividerLabel(message.timestamp)}</span></div>}
                  <article id={"message-" + message.id} className={["conversation-bubble", message.fromMe ? "mine" : "", startsGroup ? "group-start" : "group-middle", endsGroup ? "group-end" : "", highlightedMessageId === message.id ? "message-highlighted" : ""].filter(Boolean).join(" ")}
                  onContextMenu={(event) => { event.preventDefault(); setMessageMenuId(message.id); }}
                  onTouchStart={(event) => { if (messageMenuTimer.current) window.clearTimeout(messageMenuTimer.current); const touch = event.touches[0]; messageSwipeStart.current = { id: message.id, x: touch.clientX, y: touch.clientY }; messageMenuTimer.current = window.setTimeout(() => { setMessageMenuId(message.id); }, 520); }}
                  onDragStart={(event) => event.preventDefault()}
                  onTouchEnd={(event) => { if (messageMenuTimer.current) window.clearTimeout(messageMenuTimer.current); const start = messageSwipeStart.current; const touch = event.changedTouches[0]; messageSwipeStart.current = null; if (start?.id === message.id && touch.clientX - start.x > 58 && Math.abs(touch.clientY - start.y) < 42 && selectedChat.canSend) { setReplyTarget(message); setQuoteReplyEnabled(true); setMessageMenuId(null); } }}
                  onTouchMove={(event) => { const start = messageSwipeStart.current; const touch = event.touches[0]; if (start && (Math.abs(touch.clientX - start.x) > 12 || Math.abs(touch.clientY - start.y) > 12) && messageMenuTimer.current) window.clearTimeout(messageMenuTimer.current); }}
                  onTouchCancel={() => { if (messageMenuTimer.current) window.clearTimeout(messageMenuTimer.current); messageSwipeStart.current = null; }}>
                  {reactionPickerId === message.id && <div className="message-reaction-picker" role="group" aria-label="Choose a message reaction" onClick={(event) => event.stopPropagation()}>
                    <div className="reaction-picker-heading"><span>React to message</span><button type="button" aria-label="Close reaction picker" onClick={() => setReactionPickerId(null)}>×</button></div>
                    <div className="reaction-picker-grid">{reactionChoices.map((emoji) => {
                      const ownReaction = (message.reactions ?? []).find((reaction) => reaction.reactorName === "You");
                      return <button type="button" key={emoji} aria-label={"React with " + emoji} aria-pressed={ownReaction?.emoji === emoji} title={emoji} onClick={() => void reactToMessage(message, ownReaction?.emoji === emoji ? "" : emoji)}>{emoji}</button>;
                    })}</div>
                    {(message.reactions ?? []).some((reaction) => reaction.reactorName === "You") && <button type="button" className="reaction-remove-button" onClick={() => void reactToMessage(message, "")}>Remove my reaction</button>}
                  </div>}
                  {selectedChat.isGroup && startsGroup && !message.fromMe && <div className="message-sender">{message.senderName}</div>}
                  {message.quotedMessageId && <button type="button" className={"quoted-message-preview " + (message.quotedFromMe ? "quoted-mine" : "")} onClick={() => void openQuotedMessage(message)} aria-label={"Open quoted message from " + (message.quotedSenderName || "original sender")}><strong>{message.quotedSenderName || "Original message"}</strong><span>{message.quotedContent || "Message"}</span><small>Tap to view original <span aria-hidden="true">↗</span></small></button>}
                  {message.mediaType && <MediaPreview message={message} chatJid={selectedChat.jid} url={cachedMediaUrls[message.id]} loading={!!mediaLoading[message.id]} onLoad={() => void loadMessageMedia(message)} viewerItems={mediaViewerItems} viewerUrls={cachedMediaUrls} viewerLoading={mediaLoading} onLoadViewerItem={loadViewerMedia}/>}
                  {message.content && !/^\[(Picture|Voice note|Sticker|Video|Document|Audio)/i.test(message.content) && !/^Transcript: /i.test(message.content) && <p>{message.content}</p>}
                  <div className="message-footer"><time>{fmt(message.timestamp)}</time>{message.fromMe && <span className={"message-receipt " + (["READ", "PLAYED"].includes(message.receiptStatus ?? "") ? "read" : "")} aria-label={"Message " + (message.receiptStatus ?? "sent").toLowerCase()}>{["READ", "PLAYED"].includes(message.receiptStatus ?? "") || message.receiptStatus === "DELIVERED" ? "✓✓" : "✓"}</span>}</div>
                  {reactions.length > 0 && <div className="message-reactions" aria-label="Message reactions">{reactions.map((reaction) => <span key={reaction.emoji} className={reaction.own ? "message-reaction-chip own" : "message-reaction-chip"} title={reaction.names.join(", ")}><span>{reaction.emoji}</span>{reaction.count > 1 && <small>{reaction.count}</small>}</span>)}</div>}
                  {messageMenuId === message.id && <div className="message-actions-menu" onClick={(event) => event.stopPropagation()}>
                    <div className="message-action-buttons">
                      {selectedChat.canSend && <button onClick={() => { setReplyTarget(message); setQuoteReplyEnabled(true); setMessageMenuId(null); }}><Reply size={13}/> Reply</button>}
                      {message.content && <button onClick={() => { void navigator.clipboard.writeText(message.content).then(() => notify("Message copied."), () => notify("Clipboard access is unavailable.")); setMessageMenuId(null); }}><Copy size={13}/> Copy text</button>}
                      {!selectedChat.isGroup && !message.fromMe && <button onClick={() => generateMessageReply(message)}><Sparkles size={13}/> Generate reply</button>}
                    </div>
                    <button className="message-open-reactions" type="button" onClick={() => { setReactionPickerId(message.id); setMessageMenuId(null); }}>Choose reaction <span>😊</span></button>
                    <div className="message-action-buttons">
                      <button onClick={() => deleteChatMessage(message, "me")}><Trash2 size={13}/> Delete for me</button>
                      {message.fromMe && <button className="danger-action" onClick={() => deleteChatMessage(message, "everyone")}><Trash2 size={13}/> Delete for everyone</button>}
                    </div>
                  </div>}
                </article></div>;
                }} /> : <Empty icon={<MessageCircle/>} title={messageSearch ? "No matching messages" : "No messages in this chat yet"} body={messageSearch ? "Try another word or phrase." : "Messages from this conversation will appear here."}/>}
                {!selectedChat.isGroup && selectedOutputs.some((item) => item.type === "DRAFT" && item.status === "PENDING") && <button className="secondary full" onClick={() => setSelectedChatTab("replies")}>View suggested replies ({selectedOutputs.filter((item) => item.type === "DRAFT" && item.status === "PENDING").length})</button>}
                {selectedChat.isGroup && !selectedChat.canSend && <div className="send-restricted-note">{permissionLoading ? "Checking group permissions…" : "Only group admins can send messages in this group. You can still read its messages and summaries."}</div>}
                {selectedChat.canSend && <div className="composer-wrap">
                  {replyTarget && <div className="reply-preview"><div><strong>{quoteReplyEnabled ? `Replying to ${replyTarget.fromMe ? "You" : replyTarget.senderName}` : `Draft based on ${replyTarget.fromMe ? "your message" : replyTarget.senderName + "'s message"}`}</strong><span>{replyTarget.content.slice(0, 120)}</span><label className="quote-reply-toggle"><input type="checkbox" checked={quoteReplyEnabled} onChange={(event) => setQuoteReplyEnabled(event.target.checked)}/> Quote original in WhatsApp</label></div><button type="button" title="Cancel reply" onClick={() => { setReplyTarget(null); setQuoteReplyEnabled(true); }}>×</button></div>}
                  <form className="chat-composer" onSubmit={(event) => { event.preventDefault(); const content = composer.trim(); if (!content) return; void run("send-message", async () => { const requestIdentity = [activeAccountId ?? "", selectedChat.jid, content, quoteReplyEnabled ? replyTarget?.id ?? "" : ""].join("|"); const requestId = await getSendRequestKey(requestIdentity); const result = await api<{saved:boolean}>("/api/chats/" + encodeURIComponent(selectedChat.jid) + "/messages", {method:"POST",headers:{"Idempotency-Key":requestId},body:JSON.stringify({content, ...(quoteReplyEnabled && replyTarget ? { quotedMessageId: replyTarget.id } : {})})}); const messages = await api<ChatMessage[]>("/api/chats/" + encodeURIComponent(selectedChat.jid) + "/messages?limit=200"); conversationScrollPending.current = true; setSelectedMessages(messages); await clearSendRequestKey(requestIdentity); setComposer(""); setReplyTarget(null); setQuoteReplyEnabled(true); notify(result.saved ? "Message sent." : "Message sent, but its local history copy could not be saved."); }); }}>
                    <textarea rows={2} value={composer} onChange={(e) => setComposer(e.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} placeholder={!isOnline ? "Offline — reconnect before sending" : status?.state === "connected" ? (replyTarget ? "Write your reply..." : "Type a message...") : "Connect WhatsApp to send messages"} aria-label="Message text. Press Ctrl or Command plus Enter to send." disabled={!isOnline || status?.state !== "connected" || permissionLoading}/>
                    <button className="primary" type="submit" disabled={!composer.trim() || !isOnline || status?.state !== "connected" || permissionLoading || !!busy}>{busy === "send-message" ? <LoaderCircle className="spin" size={15}/> : <Send size={15}/>} Send</button>
                  </form>
                  <small className="composer-hint"><span>Messages are sent from your linked WhatsApp account</span><span>Ctrl / ⌘ + Enter to send</span></small>
                </div>}

              </div>}
              {selectedChatTab === "media" && <div className="conversation-results media-gallery"><div className="media-filter-row" role="group" aria-label="Filter shared media">{([{value:"ALL",label:"All"},{value:"IMAGE",label:"Photos"},{value:"VIDEO",label:"Videos"},{value:"VOICE_NOTE",label:"Voice notes"},{value:"STICKER",label:"Stickers"},{value:"AUDIO",label:"Audio"},{value:"DOCUMENT",label:"Files"}] as const).map((filter) => <button type="button" key={filter.value} className={mediaFilter === filter.value ? "active" : ""} aria-pressed={mediaFilter === filter.value} onClick={() => setMediaFilter(filter.value)}>{filter.label}<span>{filter.value === "ALL" ? mediaGallery.length : mediaGallery.filter((item) => item.mediaType === filter.value).length}</span></button>)}</div>{mediaGallery.filter((message) => mediaFilter === "ALL" || message.mediaType === mediaFilter).length ? <>{mediaGallery.filter((message) => mediaFilter === "ALL" || message.mediaType === mediaFilter).map((message) => <article className={"media-gallery-item " + (message.mediaType === "STICKER" ? "media-gallery-sticker" : "")} key={message.id}><small>{message.fromMe ? "You" : message.senderName} · {fmt(message.timestamp)}</small><MediaPreview message={message} chatJid={selectedChat.jid} url={cachedMediaUrls[message.id]} loading={!!mediaLoading[message.id]} onLoad={() => void loadMessageMedia(message)} viewerItems={mediaViewerItems} viewerUrls={cachedMediaUrls} viewerLoading={mediaLoading} onLoadViewerItem={loadViewerMedia}/>{message.content && !/^\[(Picture|Voice note|Sticker|Video|Document|Audio)/i.test(message.content) && <p>{message.content}</p>}</article>)}{mediaGalleryHasMore && <button className="secondary full" disabled={savedOlderLoading} onClick={() => void loadOlderMedia()}>{savedOlderLoading ? "Loading older media…" : "Load older media"}</button>}</> : <Empty icon={<Images/>} title={mediaGallery.length ? "Nothing in this filter" : "No media in this chat"} body={mediaGallery.length ? "Choose another media type to see the rest of this conversation." : "Photos, stickers, videos, voice notes and documents will appear here when available."}/>}</div>}
              {selectedChatTab === "replies" && !selectedChat.isGroup && (selectedOutputs.filter((item) => item.type === "DRAFT" && item.status === "PENDING").length ?
                <div className="conversation-results">{selectedOutputs.filter((item) => item.type === "DRAFT" && item.status === "PENDING").map((item) =>
                  <DraftCard key={item.id} item={item} busy={busy === `draft-${item.id}`}
                    onSend={(content) => void run(`draft-${item.id}`, async () => { await api(`/api/outputs/${item.id}/send`, {method:"POST",body:JSON.stringify({editedContent:content})}); setSelectedOutputs((current) => current.filter((output) => output.id !== item.id)); notify("Reply sent."); })}
                    onRegenerate={() => void run(`draft-${item.id}`, async () => { const result = await api<{content:string}>(`/api/outputs/${item.id}/regenerate`, {method:"POST"}); setSelectedOutputs((current) => current.map((output) => output.id === item.id ? {...output,content:result.content} : output)); notify("Suggestion refreshed."); })}
                    onDismiss={() => void run(`draft-${item.id}`, async () => { await api(`/api/outputs/${item.id}/dismiss`, {method:"POST"}); setSelectedOutputs((current) => current.filter((output) => output.id !== item.id)); notify("Suggestion dismissed."); })}
                  />
                )}</div> : <Empty icon={<MessageSquareText/>} title="No reply suggestions" body="Suggestions are created only for messages sent to you, never for messages you sent." />)}
              {selectedChatTab === "summaries" && <div className="conversation-results">
                <div className="conversation-action-row"><div><strong>Conversation summary</strong><small>Only messages from this chat are included.</small></div><button className="primary" disabled={!!busy || selectedChat.isMuted} onClick={() => void run("sum-" + selectedChat.jid, async () => { const result = await api<{id:number;processedChats:number;processedMessages:number}>("/api/chats/" + encodeURIComponent(selectedChat.jid) + "/summarize", {method:"POST"}); const outputs = await api<Output[]>("/api/outputs?chatJid=" + encodeURIComponent(selectedChat.jid) + "&type=SUMMARY&limit=100"); setSelectedOutputs(outputs); notify("Summary created from " + result.processedMessages + " messages."); })}><Sparkles size={14}/> Summarise now</button></div>
                {selectedChat.isGroup && groupInsights && <section className="group-insights"><div className="group-insights-head"><strong>Last 7 days</strong><span>{groupInsights.totalMessages} messages · {groupInsights.unsummarizedMessages} not yet summarised</span></div><div className="group-insights-people">{groupInsights.participants.map((person) => <div key={person.name}><span>{person.name}</span><b>{person.messageCount}</b></div>)}</div><div className="group-insights-days">{groupInsights.dailyActivity.map((day) => <span key={day.day}><b>{day.message_count}</b><small>{day.day.slice(5)}</small></span>)}</div></section>}
                {selectedOutputs.filter((item) => item.type === "SUMMARY").length ? selectedOutputs.filter((item) => item.type === "SUMMARY").map((item) =>
                  <article className="summary-card" key={item.id}><div className="summary-top"><span className="tag">SUMMARY · 1 CHAT</span><time>{fmt(item.createdAt)}</time></div><SummaryContent content={item.content} chatJid={item.chatJid} onPersonClick={(name) => { setSelectedChatTab("messages"); setMessageSearch(name); }}/></article>
                ) : <Empty icon={<FileText/>} title="No summaries yet" body="Summaries for this conversation will appear here. Use Summarise now when you want a recap."/>}
                <ChatAskPanel key={selectedChat.jid + "-summary-ask"} chatJid={selectedChat.jid} chatName={selectedChat.name} availableChats={chats.map(({ jid, name }) => ({ jid, name }))} onOpenSource={openEvidenceSource}/>
              </div>}
              {selectedChatTab === "ask" && <div className="conversation-results"><ChatAskPanel key={selectedChat.jid + "-ask"} chatJid={selectedChat.jid} chatName={selectedChat.name} availableChats={chats.map(({ jid, name }) => ({ jid, name }))} onOpenSource={openEvidenceSource}/></div>}
              {selectedChatTab === "activity" && (selectedActivity.length ? <div className="activity-list">{selectedActivity.map((event) => <article className="activity-row" key={event.id}><div className="activity-symbol"><ActivityIcon size={15}/></div><div className="activity-info"><strong>{event.action.replaceAll("_", " ")}</strong><small>{event.detail ?? event.provider ?? "Activity"}</small></div><time>{fmt(event.createdAt)}</time></article>)}</div> : <Empty icon={<ActivityIcon/>} title="No activity yet" body="Events for this conversation will appear here." />)}
              {selectedChatTab === "rules" && !selectedChat.isGroup && (selectedRules.length ? <div className="automation-rows">{selectedRules.map((rule) => <article className="automation-row" key={rule.id}><div className="automation-row-main"><strong>{rule.name}</strong><p>Keyword: {rule.triggerKeyword}</p><small>{rule.responseText}</small></div><span className={rule.enabled ? "rule-enabled" : "rule-paused"}>{rule.enabled ? "Enabled" : "Paused"}</span></article>)}</div> : <Empty icon={<Settings2/>} title="No rules for this chat" body="Create a keyword rule from Automations." />)}
              {selectedChatTab === "settings" && <div className="conversation-settings">
                <section className="settings-panel"><h3>Reply behaviour</h3>{selectedChat.isGroup ? <span className="group-replies-off">Replies are disabled for groups</span> : <div className="mode-switch">{(["DRAFT_ONLY", "AUTO_REPLY", "IGNORE"] as ReplyMode[]).map((mode) => <button key={mode} className={selectedChat.replyMode === mode ? `selected ${mode.toLowerCase()}` : ""} onClick={() => void run(`mode-${selectedChat.jid}`, () => updateMode(selectedChat, mode))}>{modeLabel[mode]}</button>)}</div>}
                  <div className="settings-actions"><button className="quiet-btn small-btn" onClick={() => void run(`mute-${selectedChat.jid}`, async () => { await api(`/api/chats/${encodeURIComponent(selectedChat.jid)}`, {method:"PATCH",body:JSON.stringify({isMuted:!selectedChat.isMuted})}); notify(selectedChat.isMuted ? "Chat unmuted." : "Chat muted."); })}>{selectedChat.isMuted ? "Unmute chat" : "Mute chat"}</button>
                    <button className="quiet-btn small-btn" onClick={() => void run(`archive-${selectedChat.jid}`, async () => { await api(`/api/chats/${encodeURIComponent(selectedChat.jid)}`, {method:"PATCH",body:JSON.stringify({isArchived:!selectedChat.isArchived})}); notify(selectedChat.isArchived ? "Chat restored." : "Chat archived."); })}>{selectedChat.isArchived ? "Restore chat" : "Archive chat"}</button>
                    {selectedChat.isGroup && <button className="quiet-btn small-btn" onClick={() => void run(`digest-${selectedChat.jid}`, async () => { await api(`/api/chats/${encodeURIComponent(selectedChat.jid)}`, {method:"PATCH",body:JSON.stringify({digestEnabled:!selectedChat.digestEnabled})}); notify(selectedChat.digestEnabled ? "Automatic summaries disabled for this group." : "Automatic summaries enabled for this group."); })}>{selectedChat.digestEnabled ? "Auto summaries on" : "Auto summaries off"}</button>}
                  </div>
                </section>
                <section className="settings-panel"><h3>AI personality for this chat</h3><p>Choose specific tones for this conversation, or leave them on the account default.</p><label>Summary personality</label><select value={summaryPersonalityDraft} onChange={(event) => setSummaryPersonalityDraft(event.target.value)}><option value="">Use account default</option><option value="true">On</option><option value="false">Off</option></select><label>Summary tone</label><select value={summaryToneDraft} onChange={(event) => setSummaryToneDraft(event.target.value)}><option value="">Use account default</option><option value="CASUAL">Casual</option><option value="NEUTRAL">Neutral</option><option value="PROFESSIONAL">Professional</option><option value="CONCISE">Concise</option><option value="PLAYFUL">Playful</option></select><label>Automatic reply personality</label><select value={replyPersonalityDraft} onChange={(event) => setReplyPersonalityDraft(event.target.value)}><option value="">Use account default</option><option value="true">On</option><option value="false">Off</option></select><label>Automatic reply tone</label><select value={replyToneDraft} onChange={(event) => setReplyToneDraft(event.target.value)}><option value="">Use account default</option><option value="FRIENDLY">Friendly</option><option value="WARM">Warm</option><option value="PROFESSIONAL">Professional</option><option value="CONCISE">Short &amp; direct</option><option value="PLAYFUL">Playful</option></select><small>Personality can still be switched off globally in Settings.</small></section><section className="settings-panel"><h3>Conversation instructions</h3><label>Custom AI instructions</label><textarea rows={3} value={promptDraft} onChange={(e) => setPromptDraft(e.target.value)} placeholder="Keep replies casual and short..."/>{selectedChat.isGroup && <><label>Summary threshold (messages)</label><input type="number" min="5" max="500" value={thresholdDraft} onChange={(e) => setThresholdDraft(e.target.value)}/></>}<button className="primary" onClick={() => void run(`settings-${selectedChat.jid}`, () => saveChatSettings(selectedChat))}><Check size={15}/> Save settings</button></section>
                <section className="settings-panel danger-zone"><h3>Local database cleanup</h3><p>Remove this conversation and its saved messages, suggestions, summaries, rules and scheduled messages from this app's database. WhatsApp itself will not be changed.</p><button className="danger-btn" onClick={() => { if (!confirm(`Remove all locally stored data for “${selectedChat.name}”? This does not delete anything from WhatsApp. Pending scheduled messages for this chat will also be removed.`)) return; void run(`cleanup-${selectedChat.jid}`, async () => { if (!selectedChat.isGroup) await api(`/api/status-watchers/${encodeURIComponent(selectedChat.jid)}`, {method:"PATCH",body:JSON.stringify({enabled:false})}); await api(`/api/chats/${encodeURIComponent(selectedChat.jid)}/cleanup`, {method:"DELETE"}); setSelectedChatJid(null); setMobileConversationOpen(false); setSelectedMessages([]); setSelectedOutputs([]); notify("Local chat data removed. WhatsApp was not changed."); }); }}><X size={14}/> Remove chat data from this app</button></section>
              </div>}
            </div>
            {selectedChatTab === "messages" && (
                <div className="conversation-quickbar" role="toolbar" aria-label="Conversation quick actions">
                  <button type="button" onClick={() => conversationContentRef.current?.scrollTo({ top: conversationContentRef.current.scrollHeight, behavior: "smooth" })}><ArrowDown size={14}/> Latest</button>
                  <button type="button" onClick={() => setSelectedChatTab("media")}><Images size={14}/> Media</button>
                  <button type="button" disabled={!!busy} onClick={() => void run(`history-${selectedChat.jid}`, async () => { const result = await api<{requested:number}>(`/api/chats/${encodeURIComponent(selectedChat.jid)}/history`, {method:"POST",body:JSON.stringify({count:50})}); notify(`Asked WhatsApp for up to ${result.requested} older messages.`); window.setTimeout(() => { if (selectedChatJid === selectedChat.jid) void api<ChatMessage[]>(`/api/chats/${encodeURIComponent(selectedChat.jid)}/messages?limit=200`).then(setSelectedMessages); }, 4500); })}><HistoryIcon size={14}/> Older</button>
                  <button type="button" onClick={() => messageSearchRef.current?.focus()}><Search size={14}/> Search</button>
                  <button type="button" onClick={() => setSelectedChatTab("settings")}><Wrench size={14}/> Tools</button>
                </div>
            )}
          </section> : <div className="conversation-empty"><MessageCircle size={28}/><strong>Open a conversation</strong><span>Choose a chat or group to see its messages, summaries and controls.</span></div>}
        </div>
      </section>}
      {tab === "history" && <section className="content"><div className="section-head"><div><div className="eyebrow">MESSAGE ARCHIVE</div><h2>{historyScope ? historyScope.senderName + " in this chat" : "Recent messages"}</h2><p>{historyScope ? "Messages are filtered to this exact person and the originating group." : `Search the messages this dashboard has recorded. History is retained for ${privacySettings.messageRetentionDays} days.`}</p></div>{historyScope && <button className="quiet-btn" onClick={() => { setHistoryScope(null); }}>Clear person filter</button>}</div><div className="search-box"><Search size={16} /><input placeholder="Search message text, sender or chat..." value={historySearch} onChange={(e) => setHistorySearch(e.target.value)} />{historySearch && <button className="text-btn" type="button" onClick={() => setHistorySearch("")} aria-label="Clear message search">Clear</button>}</div>{historyLoading && <div className="request-progress" role="status"><div className="request-progress-track"><span/></div><span>Loading message history…</span></div>}<div className="message-history">{messageHistory.map((message) => <article className={message.fromMe ? "history-message mine" : "history-message"} key={message.id}><div className="history-meta"><strong>{message.chatName}</strong><time>{fmt(message.timestamp)}</time></div><div className="history-sender">{message.fromMe ? "You" : message.senderName}</div>{message.mediaType && <div className="message-media-placeholder"><span className="message-media-icon">{message.mediaType === "VOICE_NOTE" ? "🎙️" : message.mediaType === "STICKER" ? "🏷️" : message.mediaType === "IMAGE" ? "🖼️" : message.mediaType === "VIDEO" ? "▶" : message.mediaType === "DOCUMENT" ? "📄" : "♪"}</span><span>{mediaTitle(message as ChatMessage)}</span></div>}{["IMAGE", "VIDEO", "DOCUMENT"].includes(message.mediaType ?? "") && message.mediaThumbnail && <img className="message-media-thumb" src={`data:image/jpeg;base64,${message.mediaThumbnail}`} alt="Shared picture preview"/>}{message.content && !/^\[(Picture|Voice note|Sticker|Video|Document|Audio|IMAGE|VOICE_NOTE|STICKER|VIDEO|DOCUMENT)/i.test(message.content) && <p>{message.content}</p>}</article>)}{messageHistory.length === 0 && <Empty icon={<HistoryIcon />} title={historySearch.trim() ? "No matching messages" : "No messages recorded yet"} body={historySearch.trim() ? "Try another word, sender name or chat name." : "Once WhatsApp is connected, incoming and outgoing text messages will appear here."} />}</div></section>}
      {tab === "activity" && <section className="content"><div className="section-head"><div><div className="eyebrow">SYSTEM ACTIVITY</div><h2>Activity ledger</h2><p>Automation, AI checks, replies, summaries and connection events.</p></div></div>
        {activityLoading && <div className="request-progress" role="status"><div className="request-progress-track"><span/></div><span>Loading activity…</span></div>}<div className="activity-list">{activity.map((event) => <article className="activity-row" key={event.id}><div className="activity-symbol"><ActivityIcon size={16} /></div><div className="activity-info"><strong>{event.action.replaceAll("_", " ")}</strong><small>{event.chatName ?? event.chatJid ?? "WhatsApp"}{event.detail ? ` · ${event.detail}` : ""}</small></div><div className="activity-meta"><span>{event.model ?? event.provider ?? "System"}</span><time>{fmt(event.createdAt)}</time></div></article>)}</div>
      </section>}
      <footer className="footer"><span>WHATSAPP CONTROL WORKSPACE</span><span>Messages retained for {privacySettings.messageRetentionDays} days · Session keys stored in Neon</span></footer>
    </main>
    {settingsOpen && <div className="modal-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget) setSettingsOpen(false); }}><section className="account-manager-modal app-settings-modal animate__animated animate__fadeInUp" role="dialog" aria-modal="true" aria-labelledby="app-settings-title"><div className="section-head"><div><div className="eyebrow">WORKSPACE PREFERENCES</div><h2 id="app-settings-title">Settings</h2><p>Account-wide tools and diagnostics for this WhatsApp workspace.</p></div><button className="icon-btn" onClick={() => setSettingsOpen(false)} aria-label="Close settings"><X size={17}/></button></div><section className="settings-panel ai-settings-panel"><div className="settings-panel-icon"><Sparkle size={21} weight="duotone"/></div><div><h3>AI connection</h3><p>Check whether your configured AI provider is reachable and generating responses.</p></div><button className="primary" disabled={!!busy} onClick={() => void run("ai-test", async () => { const result = await api<{success:boolean;provider:string;model:string;latencyMs:number;response:string}>("/api/ai/test", {method:"POST"}); notify(`AI ready · ${result.provider} · ${result.latencyMs} ms`); })}>{busy === "ai-test" ? <LoaderCircle className="spin" size={15}/> : <Sparkle size={15} weight="duotone"/>} Test AI</button></section><AIPersonalitySettings/><section className="settings-panel"><h3>Display</h3><p>Choose how message times appear across the workspace.</p><button className="secondary" onClick={() => { const next:TimeFormat = timeFormat === "12h" ? "24h" : "12h"; localStorage.setItem(TIME_FORMAT_KEY,next); setTimeFormat(next); }}>{timeFormat} time · Switch to {timeFormat === "12h" ? "24h" : "12h"}</button></section><section className="settings-panel"><h3>Account and access</h3><div className="settings-actions"><button className="secondary" onClick={() => { setSettingsOpen(false); setAccountManagerOpen(true); }}> <Smartphone size={14}/> Manage accounts</button><button className="secondary" onClick={() => { setSettingsOpen(false); void openPrivacySettings(); }}><ShieldCheck size={14}/> Privacy</button><button className="secondary" onClick={() => { setSettingsOpen(false); setDevicesOpen(true); void loadDeviceSessions(); }}><Smartphone size={14}/> Devices</button><button className="secondary" onClick={() => { setSettingsOpen(false); setSystemOpen(true); void loadSystemDiagnostics(); }}><ActivityIcon size={14}/> System status</button></div></section></section></div>}
    {statusPeopleOpen && <div className="modal-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget) setStatusPeopleOpen(false); }}><section className="account-manager-modal status-people-modal" role="dialog" aria-modal="true" aria-labelledby="status-people-title"><div className="section-head"><div><div className="eyebrow">PRIVACY & DATA CONTROLS</div><h2 id="status-people-title">Privacy settings</h2><p>Choose what this linked WhatsApp account does automatically. Contact selections are kept when the master switch is paused.</p></div><button className="icon-btn" onClick={() => setStatusPeopleOpen(false)} aria-label="Close privacy settings"><X size={17}/></button></div>
      <div className="privacy-controls">
        <label className="privacy-setting-row"><span><strong>Status auto-view</strong><small>{privacySettings.statusWatcherEnabled ? "Only selected contacts are viewed." : "Paused. No statuses will be marked as viewed automatically."}</small></span><input type="checkbox" checked={privacySettings.statusWatcherEnabled} onChange={(event) => void updatePrivacySettings({ statusWatcherEnabled: event.target.checked })}/></label>
        <label className="privacy-setting-row"><span><strong>Automatic read receipts</strong><small>When enabled, opening a conversation marks incoming messages as read on WhatsApp.</small></span><input type="checkbox" checked={privacySettings.readReceiptsEnabled} onChange={(event) => void updatePrivacySettings({ readReceiptsEnabled: event.target.checked })}/></label>
        <label className="privacy-retention-row"><span><strong>Message history retention</strong><small>Older locally stored messages are deleted automatically. WhatsApp messages are not deleted.</small></span><select value={privacySettings.messageRetentionDays} onChange={(event) => void updatePrivacySettings({ messageRetentionDays: Number(event.target.value) })}><option value={1}>1 day</option><option value={7}>7 days</option><option value={14}>14 days</option><option value={30}>30 days</option><option value={90}>90 days</option><option value={180}>180 days</option><option value={365}>1 year</option><option value={3650}>10 years</option></select></label>
      </div>
      <div className="status-people-subhead"><strong>People whose statuses may be viewed</strong><small>Enable only the people you explicitly choose. The master switch above can pause all of them at once.</small></div>
      <input className="status-people-search" value={statusPeopleSearch} onChange={(event) => setStatusPeopleSearch(event.target.value)} placeholder="Find a person…"/>{statusPeopleLoading ? <div className="request-progress"><div className="request-progress-track"><span/></div><span>Loading people…</span></div> : <div className="status-people-list">{statusPeople.filter((person) => (person.name + " " + person.jid).toLowerCase().includes(statusPeopleSearch.toLowerCase())).map((person) => <label className="status-person-row" key={person.jid}><span><strong>{person.name}</strong><small>{person.jid}</small></span><input type="checkbox" checked={person.enabled} onChange={(event) => { const enabled = event.target.checked; void run(`status-person-${person.jid}`, async () => { const result = await api<{jid:string;enabled:boolean}>(`/api/status-watchers/${encodeURIComponent(person.jid)}`, {method:"PATCH",body:JSON.stringify({enabled})}); setStatusPeople((current) => current.map((item) => item.jid === result.jid ? {...item,enabled:result.enabled} : item)); await loadPrivacySettings(); notify(result.enabled ? `Auto-view enabled for ${person.name}.` : `Auto-view disabled for ${person.name}.`); }); }}/></label>)}{!statusPeople.length && <p className="empty-state">No direct-chat contacts yet. People will appear here after their chats are synced.</p>}</div>}<div className="status-people-footer">{statusPeople.filter((person) => person.enabled).length} selected · {privacySettings.statusWatcherEnabled ? "Viewing enabled" : "All viewing paused"} · Preferences apply only to this WhatsApp account.</div></section></div>}
    {devicesOpen && <div className="modal-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget) setDevicesOpen(false); }}><section className="account-manager-modal device-sessions-modal" role="dialog" aria-modal="true" aria-labelledby="device-sessions-title"><div className="section-head"><div><div className="eyebrow">ACCOUNT SECURITY</div><h2 id="device-sessions-title">Connected devices</h2><p>Each device gets its own expiring access token. Revoke access from devices you no longer use.</p></div><button className="icon-btn" onClick={() => setDevicesOpen(false)} aria-label="Close connected devices"><X size={17}/></button></div><div className="system-diagnostics-actions"><button className="quiet-btn small-btn" disabled={devicesLoading} onClick={() => void loadDeviceSessions()}><RefreshCw size={13}/> Refresh</button><button className="quiet-btn small-btn danger" disabled={devicesLoading || deviceSessions.length <= 1} onClick={() => void revokeOtherDeviceSessions()}>Sign out other devices</button></div>{devicesLoading && <div className="request-progress"><div className="request-progress-track"><span/></div><span>Loading connected devices…</span></div>}<div className="device-session-list">{deviceSessions.map((session) => <article key={session.id}><div className="device-session-icon"><Smartphone size={17}/></div><div className="device-session-details"><strong>{session.deviceName}{session.id === getCurrentSessionId() ? " · This device" : ""}</strong><small>Last active {fmt(session.lastSeenAt)} · Expires {fmt(session.expiresAt)}</small></div>{session.id !== getCurrentSessionId() && <button className="quiet-btn small-btn danger" onClick={() => void revokeDeviceSession(session)}>Revoke</button>}</article>)}</div>{!devicesLoading && deviceSessions.length === 0 && <p className="system-clean-state">No active device sessions found.</p>}</section></div>}
    {systemOpen && <div className="modal-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget) setSystemOpen(false); }}><section className="account-manager-modal system-diagnostics-modal" role="dialog" aria-modal="true" aria-labelledby="system-diagnostics-title"><div className="section-head"><div><div className="eyebrow">SERVICE HEALTH</div><h2 id="system-diagnostics-title">System status</h2><p>Queue activity, memory use, failed processing jobs and outbound messages whose delivery needs confirmation.</p></div><button className="icon-btn" onClick={() => setSystemOpen(false)} aria-label="Close system status"><X size={17}/></button></div><div className="system-diagnostics-actions"><button className="quiet-btn small-btn" disabled={systemLoading} onClick={() => void loadSystemDiagnostics()}><RefreshCw size={13}/> Refresh</button><button className="quiet-btn small-btn" onClick={() => void exportWorkspaceData()}><Download size={13}/> Export data</button><button className="quiet-btn small-btn danger" onClick={() => void clearWorkspaceData()}>Clear local data</button></div>{systemLoading && <div className="request-progress"><div className="request-progress-track"><span/></div><span>Reading service status…</span></div>}{systemDiagnostics && <><div className="system-metrics"><article><small>WhatsApp</small><strong>{systemDiagnostics.whatsapp}</strong></article><article><small>Database</small><strong>{systemDiagnostics.database ?? "unknown"}</strong></article><article><small>Service uptime</small><strong>{Math.floor(systemDiagnostics.uptimeSeconds / 3600)}h {Math.floor((systemDiagnostics.uptimeSeconds % 3600) / 60)}m</strong></article><article><small>Memory · RSS</small><strong>{systemDiagnostics.memoryMb.rss} MB</strong></article><article><small>Heap used</small><strong>{systemDiagnostics.memoryMb.heapUsed} / {systemDiagnostics.memoryMb.heapTotal} MB</strong></article><article><small>Database pool</small><strong>{systemDiagnostics.pool ? `${systemDiagnostics.pool.idle}/${systemDiagnostics.pool.total} idle` : "unknown"}</strong></article><article><small>Oldest queued</small><strong>{systemDiagnostics.queue?.oldestPendingSeconds == null ? "Clear" : `${systemDiagnostics.queue.oldestPendingSeconds}s`}</strong></article><article><small>Stale processing</small><strong>{systemDiagnostics.queue?.staleProcessingCount ?? 0}</strong></article><article><small>Oldest processing</small><strong>{systemDiagnostics.queue?.oldestProcessingSeconds == null ? "None" : `${systemDiagnostics.queue.oldestProcessingSeconds}s`}</strong></article><article><small>Last live inbound</small><strong>{systemDiagnostics.connection?.lastMessageReceivedAt ? fmt(systemDiagnostics.connection.lastMessageReceivedAt) : "Not recorded"}</strong></article><article><small>Last connected</small><strong>{systemDiagnostics.connection?.lastConnectedAt ? fmt(systemDiagnostics.connection.lastConnectedAt) : "Not recorded"}</strong></article><article><small>Last disconnected</small><strong>{systemDiagnostics.connection?.lastDisconnectedAt ? fmt(systemDiagnostics.connection.lastDisconnectedAt) : "Not recorded"}</strong></article><article><small>Last catch-up batch</small><strong>{systemDiagnostics.connection?.lastHistorySyncAt ? `${fmt(systemDiagnostics.connection.lastHistorySyncAt)} · ${systemDiagnostics.connection.lastHistorySyncReceivedCount ?? 0} received · ${systemDiagnostics.connection.lastHistorySyncCount ?? 0} eligible · ${systemDiagnostics.connection.lastHistorySyncSkippedCount ?? 0} skipped` : "Not recorded"}</strong></article><article><small>Connection gap</small><strong>{systemDiagnostics.connection?.lastDisconnectedAt && (!systemDiagnostics.connection.lastConnectedAt || new Date(systemDiagnostics.connection.lastDisconnectedAt).getTime() > new Date(systemDiagnostics.connection.lastConnectedAt).getTime()) ? "Disconnected — recovery pending" : systemDiagnostics.connection?.lastDisconnectedAt ? "Recovered" : "No gap recorded"}</strong></article></div><div className="system-queue-list"><h3>Incoming message queue · {systemDiagnostics.queue?.processingCount ?? 0} processing</h3>{["PENDING","PROCESSING","COMPLETED","FAILED"].map((statusName) => <div key={statusName}><span>{statusName.toLowerCase()}</span><strong>{systemDiagnostics.jobs.find((job) => job.status === statusName)?.count ?? 0}</strong></div>)}</div><div className="system-queue-list"><h3>Outbound delivery</h3>{["PENDING","PROCESSING","SENT","UNCERTAIN"].map((statusName) => <div key={statusName}><span>{statusName.toLowerCase()}</span><strong>{(systemDiagnostics.outbound ?? []).find((job) => job.status === statusName)?.count ?? 0}</strong></div>)}</div><div className="system-queue-list"><h3>Scheduled messages</h3>{["SCHEDULED","SENDING","SENT","FAILED","UNCERTAIN","CANCELLED"].map((statusName) => <div key={statusName}><span>{statusName.toLowerCase()}</span><strong>{(systemDiagnostics.scheduled ?? []).find((job) => job.status === statusName)?.count ?? 0}</strong></div>)}</div></>}{uncertainDeliveries.length > 0 && <div className="system-failed-list"><h3>Delivery needs confirmation</h3><p>These messages may already have reached WhatsApp. Check the conversation before sending anything again. The app will not retry them automatically.</p>{uncertainDeliveries.map((delivery) => <article key={delivery.id}><div><strong>{delivery.chatName} · {delivery.source.replaceAll("_", " ")}</strong><small>{delivery.content}</small><small>{delivery.lastError || "Delivery result is unknown"} · {fmt(delivery.updatedAt)}</small></div></article>)}</div>}{failedMessageJobs.length > 0 && <div className="system-failed-list"><h3>Processing failures</h3>{failedMessageJobs.map((job) => <article key={job.id}><div><strong>{job.id}</strong><small>{job.lastError || "Processing failed"} · {job.attempts} attempts</small></div><button className="quiet-btn small-btn" disabled={systemLoading} onClick={() => void (async () => { try { await api("/api/operations/queue/" + encodeURIComponent(job.id) + "/retry", { method: "POST" }); notify("Message queued for another processing attempt."); await loadSystemDiagnostics(); } catch (error) { setError(error instanceof Error ? error.message : "Could not retry this message."); } })()}>Retry</button></article>)}</div>}{!systemLoading && !failedMessageJobs.length && !uncertainDeliveries.length && <p className="system-clean-state">No message-processing failures or uncertain deliveries need attention.</p>}</section></div>}
    {accountManagerOpen && <div className="modal-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget) setAccountManagerOpen(false); }}><section className="account-manager-modal" role="dialog" aria-modal="true" aria-labelledby="account-manager-title"><div className="section-head"><div><div className="eyebrow">CONNECTED WORKSPACES</div><h2 id="account-manager-title">WhatsApp accounts</h2><p>Each account uses its own backend and database, keeping WhatsApp sessions isolated and lightweight.</p></div><button className="icon-btn" onClick={() => setAccountManagerOpen(false)} aria-label="Close account manager"><X size={17}/></button></div><div className="account-profile-list">{accounts.map((account) => <article className="account-profile-row" key={account.id}><div><strong>{account.name}</strong><small>{account.backend.replace(/^https?:\/\//, "").replace(/\/$/, "")}</small></div><span>{account.id === activeAccountId ? "Active" : "Saved"}</span><button className="quiet-btn small-btn" onClick={() => { const nextName = window.prompt("Rename this WhatsApp account", account.name); if (nextName?.trim()) setAccounts(renameAccountProfile(account.id, nextName)); }}>Rename</button><button className="quiet-btn small-btn" disabled={accounts.length <= 1} onClick={() => { if (!confirm("Remove this saved account profile from this browser? Its WhatsApp account and database will not be deleted.")) return; const nextAccounts = removeAccountProfile(account.id); setAccounts(nextAccounts); const next = savedConfig(); setActiveAccountId(getActiveAccountId()); setConfig(next); setBackend(next.backend); setKey(next.key); setConnected(Boolean(next.backend && next.key)); setStatus(null); setChats([]); setDailyDigests([]); setSelectedMessages([]); setSelectedOutputs([]); setSelectedActivity([]); setSelectedRules([]); setError(""); workspaceHasLoaded.current = false; setWorkspaceLoadFailed(false); setDashboardLoaded(false); setSelectedChatJid(null); void refresh(); }}>Remove</button></article>)}</div><form className="account-add-form" onSubmit={(event) => { event.preventDefault(); const profile = addAccountProfile(newAccountName || "WhatsApp account " + (accounts.length + 1), newAccountBackend.trim(), newAccountKey.trim()); const next = savedConfig(); setAccounts(getAccountProfiles()); setActiveAccountId(profile.id); setConfig(next); setBackend(next.backend); setKey(next.key); setConnected(true); setStatus(null); setChats([]); setDailyDigests([]); setSelectedMessages([]); setSelectedOutputs([]); setSelectedActivity([]); setSelectedRules([]); setError(""); workspaceHasLoaded.current = false; setWorkspaceLoadFailed(false); setDashboardLoaded(false); setSelectedChatJid(null); setNewAccountName(""); setNewAccountBackend(""); setNewAccountKey(""); setAccountManagerOpen(false); void refresh(); }}><h3>Add another account</h3><p>Deploy a separate backend instance and link the other WhatsApp number there first.</p><label>Account label</label><input value={newAccountName} onChange={(event) => setNewAccountName(event.target.value)} placeholder="e.g. Work WhatsApp"/><label>Backend URL</label><input required type="url" value={newAccountBackend} onChange={(event) => setNewAccountBackend(event.target.value)} placeholder="https://your-other-backend.onrender.com"/><label>Backend API key</label><input required type="password" value={newAccountKey} onChange={(event) => setNewAccountKey(event.target.value)} placeholder="API key for this backend"/><button className="primary full" type="submit">Save and switch account</button></form></section></div>}{toast && <div className="toast"><Check size={16} /> {toast}</div>}
  </div>;
}

function DraftCard({ item, busy, onSend, onRegenerate, onDismiss }: {
  item: Output & { triggerMessageContent?: string | null }; busy: boolean;
  onSend: (content: string) => void; onRegenerate: () => void; onDismiss: () => void;
}) {
  const [content, setContent] = useState(item.content);
  return <article className="draft-card"><div className="draft-head"><div className="contact"><div className="contact-avatar"><MessageCircle size={17} /></div><div><strong>{item.chatName}</strong><small>{item.chatJid}</small></div></div><time>{fmt(item.createdAt)}</time></div>
    {item.triggerMessageContent && <div className="incoming"><small>INCOMING MESSAGE</small><p>{item.triggerMessageContent}</p></div>}
    <label className="reply-label">YOUR REPLY <span>EDIT BEFORE SENDING</span></label><textarea value={content} onChange={(e) => setContent(e.target.value)} rows={3} />
    <div className="draft-actions"><button className="quiet-btn" disabled={busy} onClick={onDismiss}><X size={15} /> Dismiss</button><button className="quiet-btn" disabled={busy} onClick={onRegenerate}><RefreshCw size={15} /> Regenerate</button><button className="primary" disabled={busy || !content.trim()} onClick={() => onSend(content)}>{busy ? <LoaderCircle className="spin" size={15} /> : <Send size={15} />} Send reply</button></div>
  </article>;
}
function Empty({ icon, title, body }: { icon: ReactNode; title: string; body: string }) {
  return <div className="empty-state"><div>{icon}</div><h3>{title}</h3><p>{body}</p></div>;
}
