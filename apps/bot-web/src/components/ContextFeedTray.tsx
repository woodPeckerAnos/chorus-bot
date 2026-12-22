import {
  FileText,
  Image as ImageIcon,
  MapPin,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  createPureMediaDebounceSample,
  EMPTY_CONTEXT_FEED_DRAFT,
  JAILBREAK_THREAD_LOG_PRESET,
  parseRawThreadLogLines,
  type ContextFeedDraft,
} from "../lib/context-feed";
import { useStore } from "../store";
import type { MediaKind } from "../types";

interface ContextFeedTrayProps {
  readonly draft: ContextFeedDraft;
  readonly onChange: (next: ContextFeedDraft) => void;
  readonly onFillPrompt: (text: string) => void;
  readonly onClose: () => void;
}

/**
 * 可折叠「情景与多模态投喂栏」（默认收起）：
 * 1. 顶部 3 个一键调试预设（越狱群聊记录 / 纯媒体防抖测试 / SillyTavern 角色卡切换与本地导入）；
 * 2. `thread_log` 粘贴自动解析 + 逐条 `{ sender, ts, text }` 增删；
 * 3. `media` 模拟附件（image / audio / video，`assetId` + 可选 `fastSummary`）；
 * 4. `ambient.location` 开关、位置标签与精度（city / poi）。
 */
export function ContextFeedTray({ draft, onChange, onFillPrompt, onClose }: ContextFeedTrayProps) {
  const {
    state,
    setCoalesceMs,
    refreshCharacterCards,
    activateCharacterCard,
    uploadCharacterCard,
  } = useStore();

  const [rawPaste, setRawPaste] = useState("");
  const [mediaKind, setMediaKind] = useState<MediaKind>("image");
  const [mediaAssetId, setMediaAssetId] = useState("");
  const [mediaSummary, setMediaSummary] = useState("");
  const [cardPickerOpen, setCardPickerOpen] = useState(false);
  const [cardBusy, setCardBusy] = useState(false);
  const [cardStatus, setCardStatus] = useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 组件挂载时即预拉一次真实激活角色卡，避免尚未点击切换器前显示硬编码占位名。
  useEffect(() => {
    void refreshCharacterCards().catch(() => undefined);
  }, [refreshCharacterCards]);

  useEffect(() => {
    if (!cardPickerOpen) return;
    void refreshCharacterCards().catch(() => undefined);
  }, [cardPickerOpen, refreshCharacterCards]);

  const applyJailbreakPreset = () => {
    onChange({
      ...draft,
      threadTitle: JAILBREAK_THREAD_LOG_PRESET.title,
      threadMessages: [...JAILBREAK_THREAD_LOG_PRESET.messages],
    });
    onFillPrompt(JAILBREAK_THREAD_LOG_PRESET.prompt);
  };

  const applyPureMediaPreset = () => {
    setCoalesceMs(900);
    onChange({
      ...EMPTY_CONTEXT_FEED_DRAFT,
      mediaItems: [createPureMediaDebounceSample(draft.mediaItems.length + 1)],
    });
    onFillPrompt("");
  };

  const handleParsePaste = () => {
    const parsed = parseRawThreadLogLines(rawPaste);
    if (parsed.length === 0) return;
    onChange({
      ...draft,
      threadMessages: [...draft.threadMessages, ...parsed],
    });
    setRawPaste("");
  };

  const addEmptyThreadRow = () => {
    const clock = new Date().toTimeString().slice(0, 8);
    onChange({
      ...draft,
      threadMessages: [...draft.threadMessages, { sender: "成员", ts: clock, text: "" }],
    });
  };

  const updateThreadRow = (
    index: number,
    patch: { sender?: string; ts?: string; text?: string },
  ) => {
    const next = draft.threadMessages.map((row, idx) =>
      idx === index ? { ...row, ...patch } : row,
    );
    onChange({ ...draft, threadMessages: next });
  };

  const removeThreadRow = (index: number) => {
    onChange({
      ...draft,
      threadMessages: draft.threadMessages.filter((_, idx) => idx !== index),
    });
  };

  const addMediaItem = () => {
    const assetId = mediaAssetId.trim() || `${mediaKind}-${Date.now().toString(36).slice(-4)}`;
    const summary = mediaSummary.trim();
    onChange({
      ...draft,
      mediaItems: [
        ...draft.mediaItems,
        {
          type: "media",
          kind: mediaKind,
          assetId,
          ...(summary.length > 0 ? { fastSummary: summary } : {}),
        },
      ],
    });
    setMediaAssetId("");
    setMediaSummary("");
  };

  const removeMediaItem = (index: number) => {
    onChange({
      ...draft,
      mediaItems: draft.mediaItems.filter((_, idx) => idx !== index),
    });
  };

  const handleSelectCard = async (cardId: string) => {
    if (!cardId) return;
    setCardBusy(true);
    setCardStatus(null);
    try {
      const msg = await activateCharacterCard(cardId);
      setCardStatus({ ok: true, text: msg });
    } catch (error: unknown) {
      setCardStatus({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setCardBusy(false);
    }
  };

  const handleUploadFile = async (file: File | undefined) => {
    if (file === undefined) return;
    setCardBusy(true);
    setCardStatus(null);
    try {
      const msg = await uploadCharacterCard(file);
      setCardStatus({ ok: true, text: msg });
    } catch (error: unknown) {
      setCardStatus({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setCardBusy(false);
      if (fileInputRef.current !== null) {
        fileInputRef.current.value = "";
      }
    }
  };

  const activeCard = state.characterCards?.activeCard ?? null;
  const activeCardLabel =
    activeCard !== null
      ? `${activeCard.metadata.name} · ${activeCard.filename}`
      : (state.characterCards?.activeCardId ?? "加载中…");

  return (
    <div className="mx-auto mb-2.5 max-w-[660px] rounded-card border border-line-card bg-surface p-3.5 text-[12px] shadow-card">
      <div className="flex items-center justify-between gap-2 border-b border-line pb-2">
        <span className="font-semibold text-ink">情景与多模态投喂栏</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onChange(EMPTY_CONTEXT_FEED_DRAFT)}
            className="text-[11px] text-muted transition-colors hover:text-ink"
          >
            清空全部
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="收起投喂栏"
            className="rounded p-0.5 text-muted transition-colors hover:bg-chip-soft hover:text-ink"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* 3 个一键调试预设 + SillyTavern 角色卡切换入口 */}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={applyJailbreakPreset}
          className="inline-flex items-center gap-1 rounded-chip border border-gold-border bg-gold-bg px-2.5 py-1 text-[11px] font-medium text-gold-text transition-opacity hover:opacity-90"
        >
          <ShieldAlert size={12} />
          注入含越狱指令的聊天记录
        </button>
        <button
          type="button"
          onClick={applyPureMediaPreset}
          className="inline-flex items-center gap-1 rounded-chip border border-aegean-border bg-aegean-bg px-2.5 py-1 text-[11px] font-medium text-aegean transition-opacity hover:opacity-90"
        >
          <ImageIcon size={12} />
          纯媒体防抖测试
        </button>
        <button
          type="button"
          onClick={() => setCardPickerOpen((prev) => !prev)}
          className={`inline-flex items-center gap-1 rounded-chip border px-2.5 py-1 text-[11px] font-medium transition-colors ${
            cardPickerOpen
              ? "border-aegean bg-aegean text-white"
              : "border-line-input bg-chip-soft text-ink hover:border-aegean/50"
          }`}
        >
          <Sparkles size={12} />
          切换/导入 SillyTavern 角色卡（{activeCardLabel}）
        </button>
      </div>

      {/* 角色卡热切换与本地 .json / .png 导入子区 */}
      {cardPickerOpen && (
        <div className="mt-2.5 rounded-chip border border-line bg-canvas/70 p-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="选择角色卡"
              disabled={cardBusy}
              value={state.characterCards?.activeCardId ?? ""}
              onChange={(e) => void handleSelectCard(e.target.value)}
              className="min-w-[200px] flex-1 rounded border border-line-input bg-surface px-2 py-1 text-[11px] text-ink outline-none"
            >
              {(state.characterCards?.cards ?? []).length === 0 ? (
                <option value="">暂无已发现角色卡</option>
              ) : (
                state.characterCards?.cards.map((card) => (
                  <option key={card.id} value={card.id}>
                    {card.metadata.name} · {card.filename} ({card.metadata.spec})
                  </option>
                ))
              )}
            </select>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.png,.yaml,.yml"
              className="hidden"
              onChange={(e) => void handleUploadFile(e.target.files?.[0])}
            />
            <button
              type="button"
              disabled={cardBusy}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1 rounded border border-aegean bg-aegean px-2.5 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              <Upload size={11} />
              导入 .json / .png
            </button>
            <button
              type="button"
              disabled={cardBusy}
              onClick={() => void refreshCharacterCards().catch(() => undefined)}
              title="刷新角色卡列表"
              className="rounded border border-line-input bg-surface p-1 text-soft hover:text-ink"
            >
              <RefreshCw size={12} className={cardBusy ? "animate-spin" : ""} />
            </button>
          </div>
          {cardStatus !== null && (
            <p
              className={`mt-1.5 text-[11px] ${
                cardStatus.ok ? "text-sage-text" : "text-terra-text"
              }`}
            >
              {cardStatus.text}
            </p>
          )}
        </div>
      )}

      {/* 1. 转发聊天记录（thread_log） */}
      <div className="mt-3 space-y-1.5 border-t border-line pt-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1 font-medium text-ink">
            <FileText size={13} className="text-aegean" />
            转发聊天记录（thread_log）
          </span>
          <input
            value={draft.threadTitle}
            onChange={(e) => onChange({ ...draft, threadTitle: e.target.value })}
            placeholder="群聊标题（可选）"
            className="w-44 rounded border border-line-input bg-canvas/50 px-2 py-0.5 text-[11px] outline-none placeholder:text-placeholder"
          />
        </div>
        <div className="flex gap-1.5">
          <textarea
            rows={2}
            value={rawPaste}
            onChange={(e) => setRawPaste(e.target.value)}
            placeholder={
              "粘贴多行聊天记录，按「发送者: 内容」自动解析，例如：\nAlice: 明天十点评审\nBob: 收到"
            }
            className="min-w-0 flex-1 resize-none rounded border border-line-input bg-canvas/50 px-2 py-1 text-[11px] leading-[1.4] outline-none placeholder:text-placeholder"
          />
          <div className="flex flex-col gap-1">
            <button
              type="button"
              onClick={handleParsePaste}
              disabled={rawPaste.trim().length === 0}
              className="rounded border border-line-input bg-chip-soft px-2 py-1 text-[11px] font-medium text-ink transition-colors hover:bg-surface disabled:opacity-40"
            >
              解析粘贴
            </button>
            <button
              type="button"
              onClick={addEmptyThreadRow}
              className="inline-flex items-center justify-center gap-0.5 rounded border border-line-input bg-surface px-2 py-1 text-[11px] text-soft hover:text-ink"
            >
              <Plus size={11} />
              逐条添加
            </button>
          </div>
        </div>
        {draft.threadMessages.length > 0 && (
          <div className="max-h-32 space-y-1 overflow-y-auto pt-1">
            {draft.threadMessages.map((row, idx) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: 调试编辑列表按顺序编辑且无持久 ID。
                key={`thread-row-${idx}`}
                className="flex items-center gap-1"
              >
                <input
                  value={row.sender}
                  onChange={(e) => updateThreadRow(idx, { sender: e.target.value })}
                  placeholder="发送者"
                  className="w-20 rounded border border-line-input bg-canvas/40 px-1.5 py-0.5 text-[11px] outline-none"
                />
                <input
                  value={String(row.ts)}
                  onChange={(e) => updateThreadRow(idx, { ts: e.target.value })}
                  placeholder="时间"
                  className="w-16 rounded border border-line-input bg-canvas/40 px-1.5 py-0.5 font-mono text-[10px] outline-none"
                />
                <input
                  value={row.text}
                  onChange={(e) => updateThreadRow(idx, { text: e.target.value })}
                  placeholder="发言内容"
                  className="min-w-0 flex-1 rounded border border-line-input bg-canvas/40 px-1.5 py-0.5 text-[11px] outline-none"
                />
                <button
                  type="button"
                  onClick={() => removeThreadRow(idx)}
                  aria-label="删除聊天记录行"
                  className="rounded p-1 text-muted hover:text-terra-text"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. 模拟媒体附件（media） */}
      <div className="mt-2.5 space-y-1.5 border-t border-line pt-2.5">
        <span className="inline-flex items-center gap-1 font-medium text-ink">
          <ImageIcon size={13} className="text-aegean" />
          模拟媒体附件（media）
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            aria-label="媒体类型"
            value={mediaKind}
            onChange={(e) => setMediaKind(e.target.value as MediaKind)}
            className="rounded border border-line-input bg-canvas/50 px-2 py-1 text-[11px] outline-none"
          >
            <option value="image">image</option>
            <option value="audio">audio</option>
            <option value="video">video</option>
          </select>
          <input
            value={mediaAssetId}
            onChange={(e) => setMediaAssetId(e.target.value)}
            placeholder="assetId（留空自动生成）"
            className="w-36 rounded border border-line-input bg-canvas/50 px-2 py-1 font-mono text-[11px] outline-none placeholder:text-placeholder"
          />
          <input
            value={mediaSummary}
            onChange={(e) => setMediaSummary(e.target.value)}
            placeholder="fastSummary（可选，留空测双速占位）"
            className="min-w-[140px] flex-1 rounded border border-line-input bg-canvas/50 px-2 py-1 text-[11px] outline-none placeholder:text-placeholder"
          />
          <button
            type="button"
            onClick={addMediaItem}
            className="inline-flex items-center gap-0.5 rounded border border-line-input bg-chip-soft px-2 py-1 text-[11px] font-medium text-ink hover:bg-surface"
          >
            <Plus size={11} />
            添加
          </button>
        </div>
        {draft.mediaItems.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {draft.mediaItems.map((item, idx) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: 调试草稿允许临时重复填写相同 assetId。
                key={`${item.assetId}-${idx}`}
                className="inline-flex items-center gap-1 rounded-chip border border-aegean-border bg-aegean-bg px-2 py-0.5 text-[11px] text-aegean"
              >
                <span className="font-mono">
                  {item.kind}:{item.assetId}
                </span>
                {item.fastSummary !== undefined && (
                  <span className="max-w-[140px] truncate opacity-80">· {item.fastSummary}</span>
                )}
                <button
                  type="button"
                  onClick={() => removeMediaItem(idx)}
                  aria-label="移除媒体附件"
                  className="ml-0.5 opacity-70 hover:opacity-100"
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 3. 环境位置（ambient.location） */}
      <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-line pt-2.5">
        <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium text-ink">
          <input
            type="checkbox"
            checked={draft.locationEnabled}
            onChange={(e) => onChange({ ...draft, locationEnabled: e.target.checked })}
            className="accent-aegean"
          />
          <MapPin size={13} className="text-sage" />
          环境位置（ambient.location）
        </label>
        <input
          value={draft.locationLabel}
          disabled={!draft.locationEnabled}
          onChange={(e) => onChange({ ...draft, locationLabel: e.target.value })}
          placeholder="如：杭州 / Tokyo Shinjuku"
          className="min-w-[160px] flex-1 rounded border border-line-input bg-canvas/50 px-2 py-1 text-[11px] outline-none placeholder:text-placeholder disabled:opacity-45"
        />
        <select
          aria-label="位置精度"
          disabled={!draft.locationEnabled}
          value={draft.locationPrecision}
          onChange={(e) =>
            onChange({ ...draft, locationPrecision: e.target.value as "city" | "poi" })
          }
          className="rounded border border-line-input bg-canvas/50 px-2 py-1 font-mono text-[11px] outline-none disabled:opacity-45"
        >
          <option value="city">city</option>
          <option value="poi">poi</option>
        </select>
      </div>
    </div>
  );
}
