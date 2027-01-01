import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Blend,
  Check,
  Clapperboard,
  Copy,
  CornerDownRight,
  Download,
  Film,
  GripVertical,
  Image as ImageIcon,
  Layers,
  Library,
  Loader2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Scissors,
  Search,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Volume2,
  VolumeX,
  Wand2,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { useToast } from '@/context/ToastContext';
import type {
  FlowAspectRatio,
  FlowExport,
  FlowJob,
  FlowProject,
  FlowSceneClip,
} from '@/types/flow';
import { FlowExportModal } from './FlowExportModal';

export interface FlowScenebuilderProps {
  project: FlowProject;
  clips: FlowSceneClip[];
  jobs: FlowJob[];
  exports: FlowExport[];
  ffmpegAvailable: boolean;
  onAddClip: (job: FlowJob, outputIndex?: number, insertAfterClipId?: string) => Promise<void>;
  onUpdateClip: (
    clipId: string,
    patch: {
      trim_start_sec?: number;
      trim_end_sec?: number;
      title?: string;
      transition?: 'cut' | 'fade';
      notes?: string;
    },
  ) => Promise<void>;
  onReorderClips: (clipIds: string[]) => Promise<void>;
  onDeleteClip: (clipId: string) => Promise<void>;
  onExtendClip: (clip: FlowSceneClip) => Promise<void>;
  onJumpToAfterClip: (clip: FlowSceneClip) => void;
  onStartExport: (payload: {
    export_type: 'mp4' | 'zip';
    resolution: '720p' | '1080p';
    aspect_ratio: FlowAspectRatio;
    fps: 24 | 30;
  }) => Promise<void>;
}

interface TimelineSegment {
  clip: FlowSceneClip;
  index: number;
  durationSec: number;
  trimStart: number;
  trimEnd: number;
  effectiveDuration: number;
  globalStart: number;
  globalEnd: number;
  displayTitle: string;
  barColor: string;
  softBg: string;
}

interface AvailableMediaItem {
  key: string;
  job: FlowJob;
  outputIndex: number;
  mediaType: 'video' | 'image';
  url: string;
  thumbUrl: string;
  durationSec: number;
  resolution: string;
  prompt: string;
  modelName: string;
  createdAt: string;
}

interface ConnectorMenuState {
  clip: FlowSceneClip;
  top: number;
  left: number;
}

const MIN_TRIM_DURATION = 0.2;

const SEGMENT_PALETTE = [
  { barColor: 'bg-[#2563EB]', softBg: 'bg-[#DBEAFE]' },
  { barColor: 'bg-[#0EA5E9]', softBg: 'bg-[#E0F2FE]' },
  { barColor: 'bg-[#4F46E5]', softBg: 'bg-[#E0E7FF]' },
  { barColor: 'bg-[#059669]', softBg: 'bg-[#D1FAE5]' },
  { barColor: 'bg-[#0284C7]', softBg: 'bg-[#E0F2FE]' },
  { barColor: 'bg-[#6366F1]', softBg: 'bg-[#EEF2FF]' },
];

function roundTenth(val: number): number {
  return Math.round(val * 10) / 10;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function formatTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe - mins * 60;
  const wholeSecs = Math.floor(secs);
  const tenths = Math.floor((secs - wholeSecs) * 10 + 1e-6);
  return `${String(mins).padStart(2, '0')}:${String(wholeSecs).padStart(2, '0')}.${tenths}`;
}

function formatShortSec(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  return `${safe.toFixed(1)}s`;
}

function formatClipIndex(idx: number): string {
  return `#${String(idx + 1).padStart(2, '0')}`;
}

function isVideoMediaUrl(url: string, mimeType?: string): boolean {
  if (mimeType && mimeType.startsWith('video/')) return true;
  const clean = url.split('?')[0].toLowerCase();
  return clean.endsWith('.mp4') || clean.endsWith('.webm') || clean.endsWith('.mov') || clean.endsWith('.m4v');
}

function getStageAspectClass(ratio: FlowAspectRatio): string {
  switch (ratio) {
    case '9:16':
      return 'aspect-[9/16] h-[320px] sm:h-[380px] w-auto';
    case '1:1':
      return 'aspect-square h-[300px] sm:h-[360px] w-auto';
    case '4:3':
      return 'aspect-[4/3] w-full max-w-[540px] max-h-[380px]';
    case '3:4':
      return 'aspect-[3/4] h-[320px] sm:h-[380px] w-auto';
    case '16:9':
    default:
      return 'aspect-video w-full max-w-[740px] max-h-[400px]';
  }
}

function locateTimelinePosition(
  segments: TimelineSegment[],
  globalTime: number,
): {
  index: number;
  segment: TimelineSegment | null;
  localOffset: number;
  mediaTime: number;
} {
  if (segments.length === 0) {
    return { index: -1, segment: null, localOffset: 0, mediaTime: 0 };
  }
  const safeTime = Math.max(0, globalTime);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const isLast = i === segments.length - 1;
    if (safeTime < seg.globalEnd - 1e-4 || isLast) {
      const localOffset = clamp(safeTime - seg.globalStart, 0, seg.effectiveDuration);
      return {
        index: i,
        segment: seg,
        localOffset,
        mediaTime: seg.trimStart + localOffset,
      };
    }
  }
  const last = segments[segments.length - 1];
  return {
    index: segments.length - 1,
    segment: last,
    localOffset: last.effectiveDuration,
    mediaTime: last.trimEnd,
  };
}

function extractAvailableMedia(jobs: FlowJob[]): AvailableMediaItem[] {
  const items: AvailableMediaItem[] = [];
  for (const job of jobs) {
    if (job.status !== 'succeeded') continue;
    const outputs = Array.isArray(job.outputs) ? job.outputs : [];
    if (outputs.length > 0) {
      outputs.forEach((out, idx) => {
        if (!out?.url) return;
        const outputIndex = typeof out.index === 'number' ? out.index : idx;
        const mediaType: 'video' | 'image' =
          job.unit_type === 'video' || isVideoMediaUrl(out.url, out.mime_type) ? 'video' : 'image';
        const thumbUrl =
          out.thumbUrl ||
          out.thumb_url ||
          (mediaType === 'video' ? job.poster_url || '' : out.url);
        const durationSec =
          mediaType === 'video'
            ? Number(out.duration_seconds || job.actual_quantity || job.requested_quantity || 5)
            : 4;
        items.push({
          key: `${job.id}_${outputIndex}`,
          job,
          outputIndex,
          mediaType,
          url: out.url,
          thumbUrl,
          durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 5,
          resolution: job.resolution || (mediaType === 'video' ? '1080p' : '1024x1024'),
          prompt: job.prompt || '',
          modelName: job.model_name || job.model_id,
          createdAt: job.created_at,
        });
      });
    } else if (job.video_url) {
      const durationSec = Number(job.actual_quantity || job.requested_quantity || 5);
      items.push({
        key: `${job.id}_0`,
        job,
        outputIndex: 0,
        mediaType: 'video',
        url: job.video_url,
        thumbUrl: job.poster_url || '',
        durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 5,
        resolution: job.resolution || '1080p',
        prompt: job.prompt || '',
        modelName: job.model_name || job.model_id,
        createdAt: job.created_at,
      });
    }
  }
  return items;
}

export function FlowScenebuilder({
  project,
  clips,
  jobs,
  exports: exportRecords,
  ffmpegAvailable,
  onAddClip,
  onUpdateClip,
  onReorderClips,
  onDeleteClip,
  onExtendClip,
  onJumpToAfterClip,
  onStartExport,
}: FlowScenebuilderProps) {
  const toast = useToast();

  // Sort clips defensively by position
  const orderedClips = useMemo(
    () => [...clips].sort((a, b) => a.position - b.position),
    [clips],
  );

  // Selected clip for Inspector
  const [selectedClipId, setSelectedClipId] = useState<string | null>(
    () => orderedClips[0]?.id ?? null,
  );

  // Local inspector draft state for zero-latency editing & live scrub preview
  const [draftTitle, setDraftTitle] = useState('');
  const [draftNotes, setDraftNotes] = useState('');
  const [draftTransition, setDraftTransition] = useState<'cut' | 'fade'>('cut');
  const [draftTrimStart, setDraftTrimStart] = useState(0);
  const [draftTrimEnd, setDraftTrimEnd] = useState(5);
  const [savingInspector, setSavingInspector] = useState(false);
  const [confirmDeleteClipId, setConfirmDeleteClipId] = useState<string | null>(null);
  const [busyClipActionId, setBusyClipActionId] = useState<string | null>(null);

  // Master player state
  const [isPlaying, setIsPlaying] = useState(false);
  const [globalTime, setGlobalTime] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(0.85);
  const [videoLoadFailedId, setVideoLoadFailedId] = useState<string | null>(null);
  const [hoverScrubInfo, setHoverScrubInfo] = useState<{
    time: number;
    percent: number;
    label: string;
  } | null>(null);

  // Timeline drag-and-drop reorder state
  const [dragClipId, setDragClipId] = useState<string | null>(null);
  const [dragOverClipId, setDragOverClipId] = useState<string | null>(null);
  const [reordering, setReordering] = useState(false);

  // Floating `+` connector menu state
  const [connectorMenu, setConnectorMenu] = useState<ConnectorMenuState | null>(null);
  const [extendingClipId, setExtendingClipId] = useState<string | null>(null);

  // Project media picker modal state
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerInsertAfterId, setPickerInsertAfterId] = useState<string | undefined>(undefined);
  const [pickerFilter, setPickerFilter] = useState<'all' | 'video' | 'image'>('all');
  const [pickerSearch, setPickerSearch] = useState('');
  const [addingMediaKey, setAddingMediaKey] = useState<string | null>(null);
  const [batchAddingProgress, setBatchAddingProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);

  // Export modal state
  const [exportModalOpen, setExportModalOpen] = useState(false);

  // Refs for smooth 60fps playback & drag interactions
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const trimTrackRef = useRef<HTMLDivElement | null>(null);
  const filmstripScrollRef = useRef<HTMLDivElement | null>(null);
  const connectorMenuRef = useRef<HTMLDivElement | null>(null);
  const connectorTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pickerPanelRef = useRef<HTMLDivElement | null>(null);
  const isPlayingRef = useRef(isPlaying);
  const globalTimeRef = useRef(globalTime);
  const pendingSeekRef = useRef<number | null>(null);
  const draggingTrimHandleRef = useRef<'start' | 'end' | null>(null);
  const latestTrimRef = useRef({ start: 0, end: 5 });
  const autoplayMuteNotifiedRef = useRef(false);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    globalTimeRef.current = globalTime;
  }, [globalTime]);

  useEffect(() => {
    latestTrimRef.current = { start: draftTrimStart, end: draftTrimEnd };
  }, [draftTrimStart, draftTrimEnd]);

  // Keep selectedClipId valid when clips list changes
  useEffect(() => {
    if (orderedClips.length === 0) {
      setSelectedClipId(null);
      setIsPlaying(false);
      setGlobalTime(0);
      return;
    }
    if (!selectedClipId || !orderedClips.some((c) => c.id === selectedClipId)) {
      setSelectedClipId(orderedClips[0].id);
    }
  }, [orderedClips, selectedClipId]);

  const selectedClip = useMemo(
    () => orderedClips.find((c) => c.id === selectedClipId) ?? null,
    [orderedClips, selectedClipId],
  );

  // Sync inspector draft state when selected clip or its persisted fields change
  useEffect(() => {
    if (!selectedClip) return;
    const maxDur =
      Number.isFinite(selectedClip.duration_sec) && selectedClip.duration_sec > 0
        ? selectedClip.duration_sec
        : 5;
    const safeStart = roundTenth(clamp(selectedClip.trim_start_sec ?? 0, 0, Math.max(0, maxDur - MIN_TRIM_DURATION)));
    const safeEnd = roundTenth(
      clamp(
        selectedClip.trim_end_sec ?? maxDur,
        Math.min(maxDur, safeStart + MIN_TRIM_DURATION),
        maxDur,
      ),
    );
    setDraftTitle(selectedClip.title || '');
    setDraftNotes(selectedClip.notes || '');
    setDraftTransition(selectedClip.transition === 'fade' ? 'fade' : 'cut');
    setDraftTrimStart(safeStart);
    setDraftTrimEnd(safeEnd);
    setConfirmDeleteClipId(null);
  }, [
    selectedClip?.id,
    selectedClip?.title,
    selectedClip?.notes,
    selectedClip?.transition,
    selectedClip?.trim_start_sec,
    selectedClip?.trim_end_sec,
    selectedClip?.duration_sec,
  ]);

  // Build derived timeline segments (applying live trim preview for selected clip)
  const segments = useMemo<TimelineSegment[]>(() => {
    let cursor = 0;
    return orderedClips.map((clip, index) => {
      const durationSec =
        Number.isFinite(clip.duration_sec) && clip.duration_sec > 0 ? clip.duration_sec : 5;
      const isSelected = clip.id === selectedClipId;
      const rawStart = isSelected ? draftTrimStart : Number(clip.trim_start_sec ?? 0);
      const rawEnd = isSelected ? draftTrimEnd : Number(clip.trim_end_sec ?? durationSec);
      const trimStart = clamp(rawStart, 0, Math.max(0, durationSec - 0.1));
      const trimEnd = clamp(rawEnd, Math.min(durationSec, trimStart + 0.1), durationSec);
      const effectiveDuration = Math.max(0.1, Number((trimEnd - trimStart).toFixed(3)));
      const globalStart = cursor;
      const globalEnd = cursor + effectiveDuration;
      cursor = globalEnd;

      const palette = SEGMENT_PALETTE[index % SEGMENT_PALETTE.length];
      const displayTitle =
        clip.title?.trim() ||
        (clip.prompt?.trim() ? clip.prompt.trim().slice(0, 22) : `分镜 ${formatClipIndex(index)}`);

      return {
        clip,
        index,
        durationSec,
        trimStart,
        trimEnd,
        effectiveDuration,
        globalStart,
        globalEnd,
        displayTitle,
        barColor: palette.barColor,
        softBg: palette.softBg,
      };
    });
  }, [orderedClips, selectedClipId, draftTrimStart, draftTrimEnd]);

  const totalDuration = useMemo(
    () => (segments.length > 0 ? segments[segments.length - 1].globalEnd : 0),
    [segments],
  );

  // Clamp globalTime when totalDuration shrinks
  useEffect(() => {
    if (globalTimeRef.current > totalDuration) {
      globalTimeRef.current = totalDuration;
      setGlobalTime(totalDuration);
    }
  }, [totalDuration]);

  const activePosition = useMemo(
    () => locateTimelinePosition(segments, globalTime),
    [segments, globalTime],
  );

  const activeSegment = activePosition.segment;
  const activeClip = activeSegment?.clip ?? null;
  const nextSegment =
    activePosition.index >= 0 && activePosition.index + 1 < segments.length
      ? segments[activePosition.index + 1]
      : null;

  const isActiveVideoPlayable = Boolean(
    activeClip &&
      activeClip.media_type === 'video' &&
      activeClip.url &&
      videoLoadFailedId !== activeClip.id,
  );

  // Compute fade opacity preview for clips with 'fade' transition
  const stageFadeOpacity = useMemo(() => {
    if (!activeSegment || segments.length <= 1) return 1;
    const prevSegment = activePosition.index > 0 ? segments[activePosition.index - 1] : null;
    const fadeDur = Math.min(0.4, activeSegment.effectiveDuration * 0.35);
    if (fadeDur <= 0.02) return 1;

    const fadeInActive =
      activePosition.index > 0 &&
      (activeSegment.clip.transition === 'fade' || prevSegment?.clip.transition === 'fade');
    if (fadeInActive && activePosition.localOffset < fadeDur) {
      return clamp(0.18 + (activePosition.localOffset / fadeDur) * 0.82, 0.18, 1);
    }

    const remaining = activeSegment.effectiveDuration - activePosition.localOffset;
    const fadeOutActive =
      activePosition.index < segments.length - 1 && activeSegment.clip.transition === 'fade';
    if (fadeOutActive && remaining < fadeDur) {
      return clamp(0.18 + (remaining / fadeDur) * 0.82, 0.18, 1);
    }
    return 1;
  }, [activeSegment, activePosition.index, activePosition.localOffset, segments]);

  // Helper to safely invoke video.play() with autoplay-policy fallback
  const safePlayVideo = useCallback(
    (video: HTMLVideoElement) => {
      video.muted = muted;
      video.volume = clamp(volume, 0, 1);
      const promise = video.play();
      if (!promise) return;
      promise.catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (err instanceof DOMException && err.name === 'NotAllowedError' && !video.muted) {
          video.muted = true;
          setMuted(true);
          if (!autoplayMuteNotifiedRef.current) {
            autoplayMuteNotifiedRef.current = true;
            toast.info('已切换静音联播', '浏览器限制自动发声，可随时点击右下角音量按钮恢复声音。');
          }
          video.play().catch(() => {
            setIsPlaying(false);
          });
          return;
        }
        setIsPlaying(false);
      });
    },
    [muted, volume, toast],
  );

  // Seek global playhead smoothly
  const seekGlobalTime = useCallback(
    (targetSec: number) => {
      if (segments.length === 0) return;
      const clamped = clamp(targetSec, 0, totalDuration);
      const located = locateTimelinePosition(segments, clamped);
      globalTimeRef.current = clamped;
      setGlobalTime(clamped);

      if (located.segment && located.segment.clip.media_type === 'video' && located.segment.clip.url) {
        const video = videoRef.current;
        const isSameUrl =
          activeClip?.media_type === 'video' && activeClip.url === located.segment.clip.url;
        if (video && isSameUrl && video.readyState >= 1) {
          try {
            video.currentTime = located.mediaTime;
          } catch {
            pendingSeekRef.current = located.mediaTime;
          }
        } else {
          pendingSeekRef.current = located.mediaTime;
        }
      }
    },
    [segments, totalDuration, activeClip?.media_type, activeClip?.url],
  );

  // Advance seamlessly to next segment or stop cleanly at timeline end
  const advanceToNextClip = useCallback(
    (currentIdx: number) => {
      const next = segments[currentIdx + 1];
      if (next) {
        pendingSeekRef.current = next.trimStart;
        globalTimeRef.current = next.globalStart;
        setGlobalTime(next.globalStart);
      } else {
        globalTimeRef.current = totalDuration;
        setGlobalTime(totalDuration);
        setIsPlaying(false);
        isPlayingRef.current = false;
        if (videoRef.current && !videoRef.current.paused) {
          videoRef.current.pause();
        }
      }
    },
    [segments, totalDuration],
  );

  // Sync mute & volume to active video element
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = muted;
    video.volume = clamp(volume, 0, 1);
  }, [muted, volume, activeClip?.url]);

  // Synchronize video element when active clip changes or playback toggles
  useEffect(() => {
    if (!isActiveVideoPlayable || !activeSegment) return;
    const video = videoRef.current;
    if (!video) return;

    const desiredTime =
      pendingSeekRef.current !== null ? pendingSeekRef.current : activePosition.mediaTime;

    if (video.readyState >= 1) {
      if (Math.abs(video.currentTime - desiredTime) > 0.12 || pendingSeekRef.current !== null) {
        try {
          video.currentTime = desiredTime;
        } catch {
          // Ignore seek errors before buffer is ready
        }
      }
      pendingSeekRef.current = null;
      if (isPlaying) {
        safePlayVideo(video);
      } else if (!video.paused) {
        video.pause();
      }
    } else {
      pendingSeekRef.current = desiredTime;
    }
  }, [activeSegment?.clip.id, activeSegment?.clip.url, isPlaying, isActiveVideoPlayable, safePlayVideo]);

  // Reset video load failure flag when switching clip
  useEffect(() => {
    if (videoLoadFailedId && activeClip && videoLoadFailedId !== activeClip.id) {
      setVideoLoadFailedId(null);
    }
  }, [activeClip?.id, videoLoadFailedId]);

  // Master playback 60fps RAF loop (handles BOTH trimmed video clips AND timed image clips seamlessly!)
  useEffect(() => {
    if (!isPlaying || !activeSegment) return;
    let rafId = 0;

    if (isActiveVideoPlayable) {
      const tickVideo = () => {
        const video = videoRef.current;
        if (!video || !isPlayingRef.current) return;

        if (video.readyState >= 2) {
          const mediaDuration =
            Number.isFinite(video.duration) && video.duration > 0 ? video.duration : activeSegment.durationSec;
          const effectiveEnd = Math.min(activeSegment.trimEnd, mediaDuration);

          if (video.ended || video.currentTime >= effectiveEnd - 0.03) {
            advanceToNextClip(activeSegment.index);
            return;
          }

          if (video.currentTime < activeSegment.trimStart - 0.15) {
            try {
              video.currentTime = activeSegment.trimStart;
            } catch {
              // ignore
            }
          }

          const localElapsed = clamp(
            video.currentTime - activeSegment.trimStart,
            0,
            activeSegment.effectiveDuration,
          );
          const nextGlobal = clamp(
            activeSegment.globalStart + localElapsed,
            activeSegment.globalStart,
            activeSegment.globalEnd,
          );
          globalTimeRef.current = nextGlobal;
          setGlobalTime(nextGlobal);
        }

        rafId = window.requestAnimationFrame(tickVideo);
      };

      rafId = window.requestAnimationFrame(tickVideo);
      return () => window.cancelAnimationFrame(rafId);
    }

    // Image clip (or fallback clip without playable video stream): precise wall-clock timer
    let lastTimestamp = performance.now();
    const tickImage = (now: number) => {
      if (!isPlayingRef.current) return;
      const dt = Math.min(0.12, Math.max(0, (now - lastTimestamp) / 1000));
      lastTimestamp = now;

      const nextGlobal = globalTimeRef.current + dt;
      if (nextGlobal >= activeSegment.globalEnd - 0.01) {
        advanceToNextClip(activeSegment.index);
        return;
      }

      globalTimeRef.current = nextGlobal;
      setGlobalTime(nextGlobal);
      rafId = window.requestAnimationFrame(tickImage);
    };

    rafId = window.requestAnimationFrame(tickImage);
    return () => window.cancelAnimationFrame(rafId);
  }, [isPlaying, activeSegment, isActiveVideoPlayable, advanceToNextClip]);

  // Toggle play / pause
  const handleTogglePlay = useCallback(() => {
    if (segments.length === 0) return;
    if (isPlayingRef.current) {
      setIsPlaying(false);
      isPlayingRef.current = false;
      if (videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }
      return;
    }

    // If at or near the end, restart from beginning cleanly
    if (globalTimeRef.current >= totalDuration - 0.05) {
      pendingSeekRef.current = segments[0].trimStart;
      globalTimeRef.current = 0;
      setGlobalTime(0);
    }
    setIsPlaying(true);
    isPlayingRef.current = true;
  }, [segments, totalDuration]);

  const handleJumpPrevClip = useCallback(() => {
    if (segments.length === 0) return;
    if (activePosition.localOffset > 0.6 && activeSegment) {
      seekGlobalTime(activeSegment.globalStart);
      return;
    }
    const prevIdx = Math.max(0, activePosition.index - 1);
    const target = segments[prevIdx];
    if (target) {
      seekGlobalTime(target.globalStart);
      setSelectedClipId(target.clip.id);
    }
  }, [segments, activePosition.index, activePosition.localOffset, activeSegment, seekGlobalTime]);

  const handleJumpNextClip = useCallback(() => {
    if (segments.length === 0) return;
    const nextIdx = Math.min(segments.length - 1, activePosition.index + 1);
    const target = segments[nextIdx];
    if (target) {
      seekGlobalTime(target.globalStart);
      setSelectedClipId(target.clip.id);
    }
  }, [segments, activePosition.index, seekGlobalTime]);

  // Global Spacebar shortcut (safely ignores form inputs & open modals)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (exportModalOpen || pickerOpen) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        target?.isContentEditable
      ) {
        return;
      }

      if (e.code === 'Space' || e.key === ' ') {
        if (segments.length === 0) return;
        e.preventDefault();
        handleTogglePlay();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [exportModalOpen, pickerOpen, segments.length, handleTogglePlay]);

  // Close floating `+` connector menu on any outside pointerdown (capture phase), Escape, or resize
  useEffect(() => {
    if (!connectorMenu) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (connectorMenuRef.current?.contains(target)) return;
      if (connectorTriggerRef.current?.contains(target)) return;
      connectorTriggerRef.current = null;
      setConnectorMenu(null);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        connectorTriggerRef.current = null;
        setConnectorMenu(null);
      }
    };

    const handleResize = () => {
      connectorTriggerRef.current = null;
      setConnectorMenu(null);
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleResize);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleResize);
    };
  }, [connectorMenu]);

  // Close project media picker overlay on any outside pointerdown (capture phase) or Escape
  useEffect(() => {
    if (!pickerOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (pickerPanelRef.current?.contains(target)) return;
      setPickerOpen(false);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setPickerOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [pickerOpen]);

  // Global scrubber pointer interactions
  const computeScrubTimeFromClientX = useCallback(
    (clientX: number): { time: number; percent: number } => {
      const el = scrubberRef.current;
      if (!el || totalDuration <= 0) return { time: 0, percent: 0 };
      const rect = el.getBoundingClientRect();
      const ratio = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
      return { time: ratio * totalDuration, percent: ratio * 100 };
    },
    [totalDuration],
  );

  const handleScrubberPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (segments.length === 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const { time } = computeScrubTimeFromClientX(e.clientX);
    seekGlobalTime(time);
  };

  const handleScrubberPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (segments.length === 0) return;
    const { time, percent } = computeScrubTimeFromClientX(e.clientX);
    const located = locateTimelinePosition(segments, time);
    setHoverScrubInfo({
      time,
      percent,
      label: located.segment
        ? `${formatClipIndex(located.index)} ${located.segment.displayTitle}`
        : '',
    });
    if (e.buttons === 1) {
      seekGlobalTime(time);
    }
  };

  // Inspector Trim Dual-Handle drag interactions
  const selectedMaxDuration = useMemo(() => {
    if (!selectedClip) return 5;
    return Number.isFinite(selectedClip.duration_sec) && selectedClip.duration_sec > 0
      ? selectedClip.duration_sec
      : 5;
  }, [selectedClip]);

  const commitClipPatch = useCallback(
    async (
      clipId: string,
      patch: {
        trim_start_sec?: number;
        trim_end_sec?: number;
        title?: string;
        transition?: 'cut' | 'fade';
        notes?: string;
      },
      silent = false,
    ) => {
      setSavingInspector(true);
      try {
        await onUpdateClip(clipId, patch);
        if (!silent) {
          toast.success('分镜参数已保存');
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '更新分镜失败';
        toast.error('保存分镜失败', msg);
      } finally {
        setSavingInspector(false);
      }
    },
    [onUpdateClip, toast],
  );

  const previewClipMediaTime = useCallback(
    (clipId: string, mediaSec: number) => {
      const seg = segments.find((s) => s.clip.id === clipId);
      if (!seg) return;
      const offset = clamp(mediaSec - seg.trimStart, 0, seg.effectiveDuration);
      seekGlobalTime(seg.globalStart + offset);
    },
    [segments, seekGlobalTime],
  );

  const updateTrimFromPointer = useCallback(
    (clientX: number, handle: 'start' | 'end') => {
      const track = trimTrackRef.current;
      if (!track || !selectedClip) return;
      const rect = track.getBoundingClientRect();
      const ratio = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
      const rawSec = roundTenth(ratio * selectedMaxDuration);

      if (handle === 'start') {
        const nextStart = roundTenth(
          clamp(rawSec, 0, Math.max(0, latestTrimRef.current.end - MIN_TRIM_DURATION)),
        );
        setDraftTrimStart(nextStart);
        latestTrimRef.current = { ...latestTrimRef.current, start: nextStart };
        if (!isPlayingRef.current) {
          previewClipMediaTime(selectedClip.id, nextStart);
        }
      } else {
        const nextEnd = roundTenth(
          clamp(
            rawSec,
            Math.min(selectedMaxDuration, latestTrimRef.current.start + MIN_TRIM_DURATION),
            selectedMaxDuration,
          ),
        );
        setDraftTrimEnd(nextEnd);
        latestTrimRef.current = { ...latestTrimRef.current, end: nextEnd };
        if (!isPlayingRef.current) {
          previewClipMediaTime(selectedClip.id, nextEnd);
        }
      }
    },
    [selectedClip, selectedMaxDuration, previewClipMediaTime],
  );

  const handleTrimHandlePointerDown = (
    e: React.PointerEvent<HTMLButtonElement>,
    handle: 'start' | 'end',
  ) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingTrimHandleRef.current = handle;
    updateTrimFromPointer(e.clientX, handle);
  };

  const handleTrimHandlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const handle = draggingTrimHandleRef.current;
    if (!handle) return;
    updateTrimFromPointer(e.clientX, handle);
  };

  const handleTrimHandlePointerUp = async (e: React.PointerEvent<HTMLButtonElement>) => {
    const handle = draggingTrimHandleRef.current;
    if (!handle || !selectedClip) return;
    draggingTrimHandleRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const { start, end } = latestTrimRef.current;
    await commitClipPatch(
      selectedClip.id,
      { trim_start_sec: start, trim_end_sec: end },
      true,
    );
  };

  const handleStepTrim = async (which: 'start' | 'end', delta: number) => {
    if (!selectedClip) return;
    let nextStart = draftTrimStart;
    let nextEnd = draftTrimEnd;
    if (which === 'start') {
      nextStart = roundTenth(
        clamp(draftTrimStart + delta, 0, Math.max(0, draftTrimEnd - MIN_TRIM_DURATION)),
      );
      setDraftTrimStart(nextStart);
    } else {
      nextEnd = roundTenth(
        clamp(
          draftTrimEnd + delta,
          Math.min(selectedMaxDuration, draftTrimStart + MIN_TRIM_DURATION),
          selectedMaxDuration,
        ),
      );
      setDraftTrimEnd(nextEnd);
    }
    await commitClipPatch(
      selectedClip.id,
      { trim_start_sec: nextStart, trim_end_sec: nextEnd },
      true,
    );
  };

  const handleNumericTrimCommit = async (which: 'start' | 'end', rawValue: string) => {
    if (!selectedClip) return;
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) return;
    let nextStart = draftTrimStart;
    let nextEnd = draftTrimEnd;
    if (which === 'start') {
      nextStart = roundTenth(
        clamp(parsed, 0, Math.max(0, draftTrimEnd - MIN_TRIM_DURATION)),
      );
      setDraftTrimStart(nextStart);
    } else {
      nextEnd = roundTenth(
        clamp(
          parsed,
          Math.min(selectedMaxDuration, draftTrimStart + MIN_TRIM_DURATION),
          selectedMaxDuration,
        ),
      );
      setDraftTrimEnd(nextEnd);
    }
    await commitClipPatch(
      selectedClip.id,
      { trim_start_sec: nextStart, trim_end_sec: nextEnd },
      true,
    );
  };

  const handleResetTrim = async () => {
    if (!selectedClip) return;
    const fullEnd = roundTenth(selectedMaxDuration);
    setDraftTrimStart(0);
    setDraftTrimEnd(fullEnd);
    await commitClipPatch(
      selectedClip.id,
      { trim_start_sec: 0, trim_end_sec: fullEnd },
      false,
    );
  };

  const handleTransitionChange = async (nextTransition: 'cut' | 'fade') => {
    if (!selectedClip || draftTransition === nextTransition) return;
    setDraftTransition(nextTransition);
    await commitClipPatch(selectedClip.id, { transition: nextTransition }, true);
  };

  const isTextMetaDirty = Boolean(
    selectedClip &&
      (draftTitle !== (selectedClip.title || '') || draftNotes !== (selectedClip.notes || '')),
  );

  const handleSaveTextMeta = async () => {
    if (!selectedClip || !isTextMetaDirty) return;
    await commitClipPatch(
      selectedClip.id,
      {
        title: draftTitle.trim(),
        notes: draftNotes.trim(),
      },
      false,
    );
  };

  const handleDuplicateClip = async (clip: FlowSceneClip) => {
    const matchedJob = jobs.find((j) => j.id === clip.job_id);
    if (!matchedJob) {
      toast.warning('未找到源生成任务', '该镜头的原始任务不在当前项目列表中，无法复制。');
      return;
    }
    setBusyClipActionId(clip.id);
    try {
      await onAddClip(matchedJob, clip.output_index, clip.id);
      toast.success('已复制分镜到紧邻位置');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '复制分镜失败';
      toast.error('复制分镜失败', msg);
    } finally {
      setBusyClipActionId(null);
    }
  };

  const handleConfirmDeleteClip = async (clipId: string) => {
    setBusyClipActionId(clipId);
    try {
      await onDeleteClip(clipId);
      setConfirmDeleteClipId(null);
      toast.success('分镜已从时间轴移除');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '移除分镜失败';
      toast.error('移除分镜失败', msg);
    } finally {
      setBusyClipActionId(null);
    }
  };

  // Reorder clips via move-left / move-right or Drag & Drop
  const executeReorder = useCallback(
    async (nextClipIds: string[]) => {
      if (reordering) return;
      const currentIds = orderedClips.map((c) => c.id);
      if (
        nextClipIds.length === currentIds.length &&
        nextClipIds.every((id, i) => id === currentIds[i])
      ) {
        return;
      }
      setReordering(true);
      try {
        await onReorderClips(nextClipIds);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '调整分镜顺序失败';
        toast.error('排序失败', msg);
      } finally {
        setReordering(false);
      }
    },
    [orderedClips, reordering, onReorderClips, toast],
  );

  const handleMoveClipByOffset = async (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= orderedClips.length) return;
    const ids = orderedClips.map((c) => c.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(targetIdx, 0, moved);
    await executeReorder(ids);
  };

  const handleCardDrop = async (targetClipId: string) => {
    const sourceId = dragClipId;
    setDragClipId(null);
    setDragOverClipId(null);
    if (!sourceId || sourceId === targetClipId) return;
    const ids = orderedClips.map((c) => c.id);
    const fromIdx = ids.indexOf(sourceId);
    const toIdx = ids.indexOf(targetClipId);
    if (fromIdx < 0 || toIdx < 0) return;
    const [moved] = ids.splice(fromIdx, 1);
    ids.splice(toIdx, 0, moved);
    await executeReorder(ids);
  };

  // Open floating `+` connector menu with viewport-safe positioning
  const openConnectorMenuAt = (
    e: React.MouseEvent<HTMLButtonElement>,
    clip: FlowSceneClip,
  ) => {
    e.stopPropagation();
    if (connectorMenu && connectorMenu.clip.id === clip.id) {
      connectorTriggerRef.current = null;
      setConnectorMenu(null);
      return;
    }
    connectorTriggerRef.current = e.currentTarget;
    const rect = e.currentTarget.getBoundingClientRect();
    const menuWidth = 288;
    const menuEstimatedHeight = 236;
    const minTop = 72;
    const centerLeft = rect.left + rect.width / 2 - menuWidth / 2;
    const left = clamp(centerLeft, 12, Math.max(12, window.innerWidth - menuWidth - 12));
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUpward = spaceBelow < menuEstimatedHeight + 24 && rect.top > menuEstimatedHeight + minTop;
    const rawTop = openUpward
      ? rect.top - menuEstimatedHeight - 10
      : Math.min(window.innerHeight - menuEstimatedHeight - 12, rect.bottom + 10);
    const top = Math.max(minTop, rawTop);

    setConnectorMenu({ clip, top, left });
  };

  const handleTriggerExtend = async (clip: FlowSceneClip) => {
    connectorTriggerRef.current = null;
    setConnectorMenu(null);
    setExtendingClipId(clip.id);
    try {
      await onExtendClip(clip);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '准备续写尾帧失败';
      toast.error('续写准备失败', msg);
    } finally {
      setExtendingClipId(null);
    }
  };

  const handleTriggerJumpTo = (clip: FlowSceneClip) => {
    connectorTriggerRef.current = null;
    setConnectorMenu(null);
    onJumpToAfterClip(clip);
  };

  const handleOpenPickerAfter = (insertAfterId?: string) => {
    connectorTriggerRef.current = null;
    setConnectorMenu(null);
    setPickerInsertAfterId(insertAfterId);
    setPickerFilter('all');
    setPickerSearch('');
    setPickerOpen(true);
  };

  // Available media from current project jobs
  const availableMediaNewest = useMemo(() => {
    const list = extractAvailableMedia(jobs);
    return list.sort((a, b) => {
      const ta = new Date(a.createdAt).getTime();
      const tb = new Date(b.createdAt).getTime();
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    });
  }, [jobs]);

  const availableMediaChronological = useMemo(
    () => [...availableMediaNewest].reverse(),
    [availableMediaNewest],
  );

  const clipUsageCountMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of orderedClips) {
      const key = `${c.job_id}_${c.output_index}`;
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  }, [orderedClips]);

  const filteredPickerMedia = useMemo(() => {
    const kw = pickerSearch.trim().toLowerCase();
    return availableMediaNewest.filter((item) => {
      if (pickerFilter !== 'all' && item.mediaType !== pickerFilter) return false;
      if (kw && !item.prompt.toLowerCase().includes(kw) && !item.modelName.toLowerCase().includes(kw)) {
        return false;
      }
      return true;
    });
  }, [availableMediaNewest, pickerFilter, pickerSearch]);

  const pendingJobsCount = useMemo(
    () => jobs.filter((j) => j.status === 'queued' || j.status === 'processing').length,
    [jobs],
  );

  const activeExportJob = useMemo(
    () => exportRecords.find((e) => e.status === 'queued' || e.status === 'processing') ?? null,
    [exportRecords],
  );

  const handlePickMediaInsert = async (item: AvailableMediaItem) => {
    setAddingMediaKey(item.key);
    try {
      await onAddClip(item.job, item.outputIndex, pickerInsertAfterId);
      toast.success(
        pickerInsertAfterId ? '已插入到指定镜头之后' : '已加入分镜时间轴',
        item.prompt ? item.prompt.slice(0, 42) : undefined,
      );
      setPickerOpen(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '添加镜头失败';
      toast.error('添加镜头失败', msg);
    } finally {
      setAddingMediaKey(null);
    }
  };

  const handleBatchAddAllMedia = async () => {
    if (availableMediaChronological.length === 0 || batchAddingProgress) return;
    const total = Math.min(30, availableMediaChronological.length);
    const itemsToAdd = availableMediaChronological.slice(0, total);
    setBatchAddingProgress({ current: 0, total });
    let added = 0;
    try {
      for (let i = 0; i < itemsToAdd.length; i += 1) {
        setBatchAddingProgress({ current: i + 1, total });
        const item = itemsToAdd[i];
        await onAddClip(item.job, item.outputIndex);
        added += 1;
      }
      toast.success(`已将 ${added} 个项目成片全部加入时间轴`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '批量加入中断';
      toast.error(`已加入 ${added} 个镜头，部分失败`, msg);
    } finally {
      setBatchAddingProgress(null);
    }
  };

  const playheadPercent = totalDuration > 0 ? clamp((globalTime / totalDuration) * 100, 0, 100) : 0;

  return (
    <div className="space-y-5">
      {/* Top Studio Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-[20px] border border-slate-900/[0.08] bg-white px-5 py-3.5 shadow-soft">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#2563EB] border border-[#C7D2FE]">
            <Clapperboard className="h-[18px] w-[18px]" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-bold text-[#0B1220] tracking-tight">
                Scenebuilder 分镜时间轴
              </h2>
              <Badge tone="blue" className="pf-num">
                {project.aspect_ratio || '16:9'}
              </Badge>
              <Badge tone="slate" className="pf-num">
                {segments.length} 镜 · {formatTimecode(totalDuration)}
              </Badge>
            </div>
            <p className="text-[11px] text-slate-500 mt-0.5">
              无缝大师联播预览 · 精准入出点裁剪 · Extend 尾帧续写 &amp; Jump To 跨镜跳切
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeExportJob && (
            <button
              type="button"
              onClick={() => setExportModalOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#C7D2FE] bg-[#EEF2FF] px-3 py-1.5 text-xs font-semibold text-[#1D4ED8] hover:bg-[#E0E7FF] transition-colors"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span className="pf-num">
                导出中 {Math.round(activeExportJob.progress ?? 0)}%
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={() => handleOpenPickerAfter(orderedClips[orderedClips.length - 1]?.id)}
            className="pf-btn-secondary !py-2 !px-3.5 !text-xs"
          >
            <Library className="h-3.5 w-3.5 text-[#2563EB]" />
            <span>从项目库插入镜头</span>
          </button>

          <button
            type="button"
            onClick={() => setExportModalOpen(true)}
            disabled={segments.length === 0 && exportRecords.length === 0}
            className="pf-btn-blue !py-2 !px-4 !text-xs"
          >
            <Download className="h-3.5 w-3.5" />
            <span>导出成片 / 分镜包</span>
          </button>
        </div>
      </div>

      {/* Empty State when no clips on timeline */}
      {segments.length === 0 ? (
        <div className="rounded-[22px] border border-slate-900/[0.08] bg-white p-6 sm:p-8 shadow-panel">
          <div className="max-w-2xl mx-auto text-center">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-[#EEF2FF] text-[#2563EB] border border-[#C7D2FE] shadow-soft">
              <Film className="h-7 w-7" />
            </div>
            <h3 className="mt-4 text-lg font-bold text-[#0B1220] tracking-tight">
              开始编排你的 Scenebuilder 电影时间轴
            </h3>
            <p className="mt-1.5 text-sm text-slate-500 leading-relaxed">
              把项目生成的视频与关键画面按叙事节奏排入轨道，支持双向裁剪、硬切/淡入淡出转场、尾帧续写与一键合片导出。
            </p>

            {availableMediaChronological.length > 0 && (
              <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  disabled={Boolean(batchAddingProgress)}
                  onClick={handleBatchAddAllMedia}
                  className="pf-btn-blue"
                >
                  {batchAddingProgress ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span className="pf-num">
                        正在加入 {batchAddingProgress.current} / {batchAddingProgress.total}...
                      </span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-4 w-4" />
                      <span>
                        一键全部加入时间轴（{Math.min(30, availableMediaChronological.length)} 个成片）
                      </span>
                    </>
                  )}
                </button>
                {exportRecords.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setExportModalOpen(true)}
                    className="pf-btn-secondary"
                  >
                    <Download className="h-4 w-4" />
                    <span>查看历史导出 ({exportRecords.length})</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {availableMediaChronological.length > 0 ? (
            <div className="mt-8">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-bold text-[#0B1220]">
                  项目已生成成片（点击任意镜头快速入轨）
                </span>
                <span className="text-[11px] text-slate-500">
                  按生成时间顺序排列 · 共 {availableMediaChronological.length} 项
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3.5">
                {availableMediaChronological.slice(0, 12).map((item) => {
                  const adding = addingMediaKey === item.key;
                  return (
                    <div
                      key={item.key}
                      className="group overflow-hidden rounded-2xl border border-slate-200/90 bg-[#F8F9FB] transition-all hover:border-[#2563EB]/50 hover:bg-white hover:shadow-panel"
                    >
                      <div className="relative aspect-video bg-[#F1F4F8] overflow-hidden">
                        {item.thumbUrl ? (
                          <img
                            src={item.thumbUrl}
                            alt={item.prompt || '项目镜头'}
                            loading="lazy"
                            decoding="async"
                            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                          />
                        ) : item.mediaType === 'video' ? (
                          <video
                            src={item.url}
                            muted
                            playsInline
                            preload="metadata"
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center text-slate-400">
                            <ImageIcon className="h-6 w-6" />
                          </div>
                        )}
                        <div className="absolute top-2 left-2 flex items-center gap-1">
                          <span className="inline-flex items-center gap-1 rounded-full bg-white/95 border border-slate-200/80 px-2 py-0.5 text-[10px] font-semibold text-[#0B1220] shadow-sm">
                            {item.mediaType === 'video' ? (
                              <Film className="h-2.5 w-2.5 text-[#2563EB]" />
                            ) : (
                              <ImageIcon className="h-2.5 w-2.5 text-emerald-600" />
                            )}
                            {item.mediaType === 'video' ? '视频' : '图像'}
                          </span>
                        </div>
                        <span className="absolute top-2 right-2 rounded-full bg-white/95 border border-slate-200/80 px-2 py-0.5 text-[10px] font-bold text-slate-700 pf-num shadow-sm">
                          {formatShortSec(item.durationSec)}
                        </span>
                      </div>
                      <div className="p-3">
                        <p className="text-xs font-medium text-[#0B1220] line-clamp-1">
                          {item.prompt || item.modelName}
                        </p>
                        <button
                          type="button"
                          disabled={adding || Boolean(batchAddingProgress)}
                          onClick={() => handlePickMediaInsert(item)}
                          className="mt-2.5 w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-white border border-slate-200/90 px-3 py-1.5 text-xs font-semibold text-[#0B1220] transition-colors hover:border-[#2563EB] hover:bg-[#EEF2FF] hover:text-[#2563EB] disabled:opacity-50"
                        >
                          {adding ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Plus className="h-3.5 w-3.5" />
                          )}
                          <span>加入时间轴</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="mt-7 max-w-3xl mx-auto">
              {pendingJobsCount > 0 && (
                <div className="mb-5 flex items-center justify-center gap-2.5 rounded-2xl border border-[#C7D2FE] bg-[#EEF2FF]/70 px-4 py-3 text-xs font-medium text-[#1D4ED8]">
                  <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                  <span>
                    当前项目有 {pendingJobsCount} 个镜头正在云端渲染中，生成完成后将自动出现于此，一键即可排入时间轴。
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                {[
                  {
                    step: '01',
                    title: '先生成第一个镜头',
                    desc: '在底部悬浮工作栏输入创意提示词，或前往「成片流 / 剧本拆镜」快速产出视频或关键帧画面。',
                  },
                  {
                    step: '02',
                    title: '精准裁剪与排序',
                    desc: '将多个镜头排入横向胶片轨道，微调入出点时长、配置硬切或淡入淡出转场并实时联播预演。',
                  },
                  {
                    step: '03',
                    title: 'Extend 续写与导出',
                    desc: '点击任意镜头右侧 + 号抽取尾帧无缝续写或跳切下一镜，完成后一键导出 MP4 或 ZIP 分镜包。',
                  },
                ].map((card) => (
                  <div
                    key={card.step}
                    className="rounded-2xl border border-slate-200/80 bg-[#F8F9FB] p-4 text-left"
                  >
                    <span className="inline-flex h-6 w-6 items-center justify-center rounded-lg bg-white border border-slate-200 text-[11px] font-bold text-[#2563EB] pf-num">
                      {card.step}
                    </span>
                    <h4 className="mt-2.5 text-xs font-bold text-[#0B1220]">{card.title}</h4>
                    <p className="mt-1 text-[11px] leading-relaxed text-slate-500">{card.desc}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Main NLE Top Area: Full-width Master Player + Right/Bottom Clip Inspector */}
          <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_360px] gap-4 items-stretch">
            {/* LEFT: Seamless Multi-Clip Master Player */}
            <div className="flex flex-col overflow-hidden rounded-[22px] border border-slate-900/[0.08] bg-white shadow-panel">
              {/* Viewport Canvas (Light Aurora Studio Mat — strictly light theme) */}
              <div className="relative flex-1 flex items-center justify-center bg-[#F1F4F8] px-4 py-5 sm:px-6 sm:py-6 min-h-[290px] sm:min-h-[380px] border-b border-slate-200/80">
                {/* Top-left floating clip badge */}
                {activeSegment && (
                  <div className="absolute top-3.5 left-4 z-10 flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-white/95 backdrop-blur-md border border-slate-200/90 px-3 py-1 text-xs font-bold text-[#0B1220] shadow-soft">
                      <span className="h-2 w-2 rounded-full bg-[#2563EB]" />
                      <span className="pf-num">{formatClipIndex(activeSegment.index)}</span>
                      <span className="max-w-[180px] truncate font-semibold">
                        {activeSegment.displayTitle}
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-full bg-white/90 backdrop-blur-md border border-slate-200/80 px-2.5 py-1 text-[11px] font-medium text-slate-600 shadow-soft">
                      {activeSegment.clip.media_type === 'video' ? (
                        <Film className="h-3 w-3 text-[#2563EB]" />
                      ) : (
                        <ImageIcon className="h-3 w-3 text-emerald-600" />
                      )}
                      {activeSegment.clip.transition === 'fade' ? '柔和淡入淡出' : '硬切 Cut'}
                    </span>
                  </div>
                )}

                {/* Top-right floating local clip timecode */}
                {activeSegment && (
                  <div className="absolute top-3.5 right-4 z-10 hidden sm:flex items-center gap-1.5 rounded-full bg-white/95 backdrop-blur-md border border-slate-200/90 px-3 py-1 text-[11px] font-medium text-slate-600 shadow-soft pf-num">
                    <span>片段内</span>
                    <span className="font-bold text-[#0B1220]">
                      {formatShortSec(activePosition.localOffset)}
                    </span>
                    <span className="text-slate-300">/</span>
                    <span>{formatShortSec(activeSegment.effectiveDuration)}</span>
                  </div>
                )}

                {/* Aspect-locked Preview Frame */}
                <div
                  className={`relative overflow-hidden rounded-2xl border border-slate-300/80 bg-white shadow-panel flex items-center justify-center ${getStageAspectClass(project.aspect_ratio || '16:9')}`}
                >
                  {activeClip && (
                    <div
                      className="relative h-full w-full flex items-center justify-center bg-[#E8EEF6] transition-opacity duration-75"
                      style={{ opacity: stageFadeOpacity }}
                    >
                      {isActiveVideoPlayable ? (
                        <video
                          ref={videoRef}
                          src={activeClip.url}
                          poster={activeClip.posterUrl || activeClip.thumbUrl || undefined}
                          playsInline
                          muted={muted}
                          preload="auto"
                          onLoadedMetadata={(e) => {
                            const vid = e.currentTarget;
                            vid.muted = muted;
                            vid.volume = clamp(volume, 0, 1);
                            const seekTarget =
                              pendingSeekRef.current !== null
                                ? pendingSeekRef.current
                                : activePosition.mediaTime;
                            pendingSeekRef.current = null;
                            try {
                              vid.currentTime = clamp(
                                seekTarget,
                                0,
                                Math.max(0, (vid.duration || activeSegment?.durationSec || 5) - 0.05),
                              );
                            } catch {
                              // ignore
                            }
                            if (isPlayingRef.current) {
                              safePlayVideo(vid);
                            }
                          }}
                          onEnded={() => {
                            if (isPlayingRef.current && activeSegment) {
                              advanceToNextClip(activeSegment.index);
                            }
                          }}
                          onError={() => {
                            setVideoLoadFailedId(activeClip.id);
                          }}
                          onClick={handleTogglePlay}
                          className="h-full w-full object-contain cursor-pointer"
                        />
                      ) : activeClip.url || activeClip.thumbUrl || activeClip.posterUrl ? (
                        <img
                          src={activeClip.url || activeClip.posterUrl || activeClip.thumbUrl}
                          alt={activeSegment?.displayTitle || '分镜预览'}
                          onClick={handleTogglePlay}
                          className="h-full w-full object-contain cursor-pointer select-none"
                        />
                      ) : (
                        <div className="flex flex-col items-center justify-center gap-2 text-slate-500 p-6 text-center">
                          <Loader2 className="h-6 w-6 animate-spin text-[#2563EB]" />
                          <span className="text-xs font-medium">镜头媒体正在渲染生成中...</span>
                        </div>
                      )}

                      {/* Subtle Center Play Overlay when Paused */}
                      {!isPlaying && (
                        <button
                          type="button"
                          onClick={handleTogglePlay}
                          aria-label="播放时间轴"
                          className="group absolute inset-0 flex items-center justify-center bg-white/10 hover:bg-white/20 transition-colors"
                        >
                          <span className="flex h-14 w-14 items-center justify-center rounded-full bg-white/95 border border-slate-200/90 text-[#0B1220] shadow-modal transition-transform group-hover:scale-105 group-hover:text-[#2563EB]">
                            <Play className="h-6 w-6 ml-0.5 fill-current" />
                          </span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Invisible lightweight next-clip preloader (pure DOM, zero fetch) */}
                {nextSegment?.clip.url &&
                  (nextSegment.clip.media_type === 'video' ? (
                    <video
                      key={`preload_${nextSegment.clip.id}`}
                      src={nextSegment.clip.url}
                      muted
                      preload="metadata"
                      aria-hidden="true"
                      className="hidden"
                    />
                  ) : (
                    <img
                      key={`preload_${nextSegment.clip.id}`}
                      src={nextSegment.clip.url}
                      alt=""
                      aria-hidden="true"
                      className="hidden"
                    />
                  ))}
              </div>

              {/* Master Scrubber & Transport Controls */}
              <div className="bg-white px-4 py-3.5 sm:px-5 space-y-3">
                {/* Segmented Global Timeline Progress Scrubber */}
                <div className="relative pt-1">
                  {hoverScrubInfo && (
                    <div
                      className="pointer-events-none absolute -top-7 z-20 -translate-x-1/2 whitespace-nowrap rounded-lg bg-[#0B1220] px-2 py-0.5 text-[10px] font-medium text-white shadow-soft pf-num"
                      style={{ left: `${clamp(hoverScrubInfo.percent, 8, 92)}%` }}
                    >
                      {formatTimecode(hoverScrubInfo.time)} · {hoverScrubInfo.label}
                    </div>
                  )}

                  <div
                    ref={scrubberRef}
                    role="slider"
                    aria-label="全局时间轴播放进度"
                    aria-valuemin={0}
                    aria-valuemax={Number(totalDuration.toFixed(1))}
                    aria-valuenow={Number(globalTime.toFixed(1))}
                    tabIndex={0}
                    onPointerDown={handleScrubberPointerDown}
                    onPointerMove={handleScrubberPointerMove}
                    onPointerLeave={() => setHoverScrubInfo(null)}
                    className="relative h-4 w-full cursor-pointer select-none touch-none rounded-full bg-[#F1F4F8] p-[3px] flex items-center gap-[2px] border border-slate-200/80"
                  >
                    {segments.map((seg) => {
                      const widthPct =
                        totalDuration > 0 ? (seg.effectiveDuration / totalDuration) * 100 : 0;
                      const segProgress =
                        globalTime <= seg.globalStart
                          ? 0
                          : globalTime >= seg.globalEnd
                            ? 100
                            : ((globalTime - seg.globalStart) / seg.effectiveDuration) * 100;
                      const isCurrent = activeSegment?.clip.id === seg.clip.id;

                      return (
                        <div
                          key={seg.clip.id}
                          style={{ width: `${widthPct}%` }}
                          className={`relative h-full overflow-hidden rounded-full transition-colors ${
                            isCurrent ? 'bg-[#DBEAFE]' : seg.softBg
                          }`}
                        >
                          <div
                            className={`h-full ${seg.barColor} transition-[width] duration-75`}
                            style={{ width: `${segProgress}%` }}
                          />
                        </div>
                      );
                    })}

                    {/* Cobalt Blue Playhead Needle & Thumb */}
                    <div
                      className="pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 z-10 flex flex-col items-center"
                      style={{ left: `${playheadPercent}%` }}
                    >
                      <span className="h-[18px] w-[18px] rounded-full bg-[#2563EB] border-2 border-white shadow-blue-glow" />
                    </div>
                  </div>
                </div>

                {/* Transport Buttons Row */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  {/* Left: Prev / Play / Next / Timecode */}
                  <div className="flex items-center gap-1.5 sm:gap-2">
                    <button
                      type="button"
                      onClick={handleJumpPrevClip}
                      title="上一段分镜"
                      className="flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                    >
                      <SkipBack className="h-3.5 w-3.5" />
                    </button>

                    <button
                      type="button"
                      onClick={handleTogglePlay}
                      title="播放 / 暂停 (Space)"
                      className={`flex h-9 w-9 items-center justify-center rounded-full text-white transition-all active:scale-95 ${
                        isPlaying
                          ? 'bg-[#2563EB] hover:bg-[#1D4ED8] shadow-blue-glow'
                          : 'bg-[#0B1220] hover:bg-[#1E293B] shadow-soft'
                      }`}
                    >
                      {isPlaying ? (
                        <Pause className="h-4 w-4 fill-current" />
                      ) : (
                        <Play className="h-4 w-4 ml-0.5 fill-current" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={handleJumpNextClip}
                      title="下一段分镜"
                      className="flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                    >
                      <SkipForward className="h-3.5 w-3.5" />
                    </button>

                    <div className="ml-1.5 flex items-baseline gap-1 rounded-xl bg-[#F8F9FB] border border-slate-200/80 px-2.5 py-1 text-xs pf-num">
                      <span className="font-bold text-[#0B1220]">{formatTimecode(globalTime)}</span>
                      <span className="text-slate-400">/</span>
                      <span className="text-slate-500">{formatTimecode(totalDuration)}</span>
                    </div>

                    <span className="hidden md:inline-flex items-center rounded-lg bg-[#F1F4F8] px-2 py-0.5 text-[10px] font-medium text-slate-500">
                      Space 播放
                    </span>
                  </div>

                  {/* Right: Volume + Quick Export */}
                  <div className="flex items-center gap-2.5">
                    <div className="flex items-center gap-1.5 rounded-full bg-[#F8F9FB] border border-slate-200/80 px-2.5 py-1">
                      <button
                        type="button"
                        onClick={() => setMuted((prev) => !prev)}
                        aria-label={muted ? '取消静音' : '静音'}
                        className="text-slate-600 hover:text-[#0B1220] transition-colors"
                      >
                        {muted || volume === 0 ? (
                          <VolumeX className="h-3.5 w-3.5 text-slate-400" />
                        ) : (
                          <Volume2 className="h-3.5 w-3.5 text-[#2563EB]" />
                        )}
                      </button>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={muted ? 0 : volume}
                        onChange={(e) => {
                          const nextVol = Number(e.target.value);
                          setVolume(nextVol);
                          if (nextVol > 0 && muted) setMuted(false);
                        }}
                        aria-label="音量调节"
                        className="w-16 sm:w-20 accent-[#2563EB] h-1 cursor-pointer"
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* RIGHT / BOTTOM: Selected Clip Inspector */}
            <aside className="flex flex-col rounded-[22px] border border-slate-900/[0.08] bg-white shadow-panel overflow-hidden">
              {selectedClip ? (
                <>
                  {/* Inspector Header */}
                  <div className="flex items-center justify-between gap-2 border-b border-slate-200/80 bg-[#F8F9FB] px-4 py-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <SlidersHorizontal className="h-4 w-4 text-[#2563EB] shrink-0" />
                      <span className="text-xs font-bold text-[#0B1220] truncate">
                        分镜精调 {formatClipIndex(orderedClips.findIndex((c) => c.id === selectedClip.id))}
                      </span>
                      {savingInspector && (
                        <Loader2 className="h-3 w-3 animate-spin text-[#2563EB] shrink-0" />
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={busyClipActionId === selectedClip.id}
                        onClick={() => handleDuplicateClip(selectedClip)}
                        title="复制此分镜"
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:border-slate-300 hover:text-[#0B1220] transition-colors disabled:opacity-50"
                      >
                        <Copy className="h-3 w-3" />
                        <span>复制</span>
                      </button>

                      {confirmDeleteClipId === selectedClip.id ? (
                        <div className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-1.5 py-0.5">
                          <button
                            type="button"
                            disabled={busyClipActionId === selectedClip.id}
                            onClick={() => handleConfirmDeleteClip(selectedClip.id)}
                            className="text-[11px] font-semibold text-rose-700 hover:text-rose-800 px-1"
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteClipId(null)}
                            className="text-slate-400 hover:text-slate-600"
                            aria-label="取消删除"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteClipId(selectedClip.id)}
                          title="从时间轴删除"
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-rose-600 hover:border-rose-200 hover:bg-rose-50 transition-colors"
                        >
                          <Trash2 className="h-3 w-3" />
                          <span>删除</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Inspector Body */}
                  <div className="flex-1 overflow-y-auto p-4 space-y-4">
                    {/* Trim Dual-Handle Range + Numeric Fine Tuning */}
                    <div className="rounded-2xl border border-slate-200/80 bg-[#F8F9FB] p-3.5 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <Scissors className="h-3.5 w-3.5 text-[#2563EB]" />
                          <span className="text-xs font-bold text-[#0B1220]">入点 / 出点裁剪</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Badge tone="blue" className="pf-num !py-0 !px-2 !text-[11px]">
                            有效 {formatShortSec(Math.max(0.1, draftTrimEnd - draftTrimStart))}
                          </Badge>
                          {(draftTrimStart > 0.05 || draftTrimEnd < selectedMaxDuration - 0.05) && (
                            <button
                              type="button"
                              onClick={handleResetTrim}
                              title="重置为完整素材时长"
                              className="rounded-md p-1 text-slate-400 hover:bg-white hover:text-[#2563EB] transition-colors"
                            >
                              <RotateCcw className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Dual-Handle Trim Track */}
                      {(() => {
                        const startPct = clamp((draftTrimStart / selectedMaxDuration) * 100, 0, 100);
                        const endPct = clamp((draftTrimEnd / selectedMaxDuration) * 100, 0, 100);
                        const playingThisClip = activeClip?.id === selectedClip.id;
                        const playheadInsidePct = playingThisClip
                          ? clamp((activePosition.mediaTime / selectedMaxDuration) * 100, 0, 100)
                          : null;

                        return (
                          <div className="space-y-1.5">
                            <div
                              ref={trimTrackRef}
                              className="relative h-9 w-full rounded-xl bg-[#E8EEF6] border border-slate-200/90 overflow-hidden select-none touch-none"
                            >
                              {/* Trimmed-out left/right regions */}
                              <div
                                className="absolute inset-y-0 left-0 bg-slate-300/45"
                                style={{ width: `${startPct}%` }}
                              />
                              <div
                                className="absolute inset-y-0 right-0 bg-slate-300/45"
                                style={{ width: `${100 - endPct}%` }}
                              />

                              {/* Active kept window */}
                              <div
                                className="absolute inset-y-0 bg-[#2563EB]/15 border-y-2 border-[#2563EB]"
                                style={{
                                  left: `${startPct}%`,
                                  width: `${Math.max(2, endPct - startPct)}%`,
                                }}
                              />

                              {/* Playhead hairline inside trim track */}
                              {playheadInsidePct !== null && (
                                <div
                                  className="pointer-events-none absolute inset-y-0 w-0.5 bg-[#0B1220]/70 z-10"
                                  style={{ left: `${playheadInsidePct}%` }}
                                />
                              )}

                              {/* Left Trim Start Handle */}
                              <button
                                type="button"
                                aria-label="调整入点"
                                onPointerDown={(e) => handleTrimHandlePointerDown(e, 'start')}
                                onPointerMove={handleTrimHandlePointerMove}
                                onPointerUp={handleTrimHandlePointerUp}
                                onPointerCancel={handleTrimHandlePointerUp}
                                style={{ left: `${startPct}%` }}
                                className="absolute top-0 bottom-0 z-20 w-3.5 -translate-x-1/2 cursor-ew-resize rounded-md bg-[#2563EB] border border-white shadow-soft flex items-center justify-center hover:bg-[#1D4ED8]"
                              >
                                <span className="h-3.5 w-0.5 rounded-full bg-white/90" />
                              </button>

                              {/* Right Trim End Handle */}
                              <button
                                type="button"
                                aria-label="调整出点"
                                onPointerDown={(e) => handleTrimHandlePointerDown(e, 'end')}
                                onPointerMove={handleTrimHandlePointerMove}
                                onPointerUp={handleTrimHandlePointerUp}
                                onPointerCancel={handleTrimHandlePointerUp}
                                style={{ left: `${endPct}%` }}
                                className="absolute top-0 bottom-0 z-20 w-3.5 -translate-x-1/2 cursor-ew-resize rounded-md bg-[#2563EB] border border-white shadow-soft flex items-center justify-center hover:bg-[#1D4ED8]"
                              >
                                <span className="h-3.5 w-0.5 rounded-full bg-white/90" />
                              </button>
                            </div>

                            <div className="flex items-center justify-between text-[10px] text-slate-400 pf-num">
                              <span>0.0s</span>
                              <span>原片总长 {formatShortSec(selectedMaxDuration)}</span>
                            </div>
                          </div>
                        );
                      })()}

                      {/* Precision Numeric Inputs + Steppers */}
                      <div className="grid grid-cols-2 gap-2.5">
                        <div>
                          <label className="block text-[11px] font-medium text-slate-600 mb-1">
                            入点 Trim Start (s)
                          </label>
                          <div className="flex items-center rounded-xl border border-slate-200 bg-white overflow-hidden">
                            <button
                              type="button"
                              onClick={() => handleStepTrim('start', -0.1)}
                              className="px-2 py-1.5 text-xs font-bold text-slate-500 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                            >
                              -
                            </button>
                            <input
                              type="number"
                              min={0}
                              max={Math.max(0, roundTenth(draftTrimEnd - MIN_TRIM_DURATION))}
                              step={0.1}
                              value={draftTrimStart}
                              onChange={(e) => {
                                const v = Number(e.target.value);
                                if (Number.isFinite(v)) setDraftTrimStart(v);
                              }}
                              onBlur={(e) => handleNumericTrimCommit('start', e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') e.currentTarget.blur();
                              }}
                              className="w-full min-w-0 bg-transparent text-center text-xs font-semibold text-[#0B1220] pf-num focus:outline-none py-1.5"
                            />
                            <button
                              type="button"
                              onClick={() => handleStepTrim('start', 0.1)}
                              className="px-2 py-1.5 text-xs font-bold text-slate-500 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                            >
                              +
                            </button>
                          </div>
                        </div>

                        <div>
                          <label className="block text-[11px] font-medium text-slate-600 mb-1">
                            出点 Trim End (s)
                          </label>
                          <div className="flex items-center rounded-xl border border-slate-200 bg-white overflow-hidden">
                            <button
                              type="button"
                              onClick={() => handleStepTrim('end', -0.1)}
                              className="px-2 py-1.5 text-xs font-bold text-slate-500 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                            >
                              -
                            </button>
                            <input
                              type="number"
                              min={roundTenth(draftTrimStart + MIN_TRIM_DURATION)}
                              max={roundTenth(selectedMaxDuration)}
                              step={0.1}
                              value={draftTrimEnd}
                              onChange={(e) => {
                                const v = Number(e.target.value);
                                if (Number.isFinite(v)) setDraftTrimEnd(v);
                              }}
                              onBlur={(e) => handleNumericTrimCommit('end', e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') e.currentTarget.blur();
                              }}
                              className="w-full min-w-0 bg-transparent text-center text-xs font-semibold text-[#0B1220] pf-num focus:outline-none py-1.5"
                            />
                            <button
                              type="button"
                              onClick={() => handleStepTrim('end', 0.1)}
                              className="px-2 py-1.5 text-xs font-bold text-slate-500 hover:bg-[#F1F4F8] hover:text-[#0B1220]"
                            >
                              +
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Clip Title */}
                    <div>
                      <label className="pf-label">镜头标题</label>
                      <input
                        type="text"
                        maxLength={80}
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        onBlur={handleSaveTextMeta}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.currentTarget.blur();
                          }
                        }}
                        placeholder="如：开场航拍建立镜头"
                        className="pf-input !py-2 !text-xs"
                      />
                    </div>

                    {/* Transition Selector */}
                    <div>
                      <span className="pf-label">转场方式（切换至下一镜）</span>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => handleTransitionChange('cut')}
                          className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-all ${
                            draftTransition === 'cut'
                              ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8] shadow-soft'
                              : 'border-slate-200 bg-white text-slate-600 hover:bg-[#F8F9FB]'
                          }`}
                        >
                          <Scissors className="h-3.5 w-3.5" />
                          <span>硬切 Cut</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleTransitionChange('fade')}
                          className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-all ${
                            draftTransition === 'fade'
                              ? 'border-[#2563EB] bg-[#EEF2FF] text-[#1D4ED8] shadow-soft'
                              : 'border-slate-200 bg-white text-slate-600 hover:bg-[#F8F9FB]'
                          }`}
                        >
                          <Blend className="h-3.5 w-3.5" />
                          <span>淡入淡出 Fade</span>
                        </button>
                      </div>
                    </div>

                    {/* Director Notes */}
                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <label className="text-xs font-semibold tracking-wide text-slate-600">
                          导演备注
                        </label>
                        {isTextMetaDirty && (
                          <button
                            type="button"
                            disabled={savingInspector}
                            onClick={handleSaveTextMeta}
                            className="inline-flex items-center gap-1 rounded-full bg-[#2563EB] px-2.5 py-0.5 text-[10px] font-semibold text-white hover:bg-[#1D4ED8]"
                          >
                            <Check className="h-3 w-3" />
                            保存备注
                          </button>
                        )}
                      </div>
                      <textarea
                        rows={2}
                        maxLength={500}
                        value={draftNotes}
                        onChange={(e) => setDraftNotes(e.target.value)}
                        onBlur={handleSaveTextMeta}
                        placeholder="记录配音旁白、音效节点或后期剪辑提示..."
                        className="pf-input !py-2 !text-xs resize-none"
                      />
                    </div>

                    {/* Quick Flow Actions from Inspector */}
                    <div className="grid grid-cols-2 gap-2 pt-1">
                      <button
                        type="button"
                        disabled={extendingClipId === selectedClip.id}
                        onClick={() => handleTriggerExtend(selectedClip)}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#C7D2FE] bg-[#EEF2FF]/70 px-3 py-2 text-xs font-semibold text-[#1D4ED8] hover:bg-[#EEF2FF] transition-colors disabled:opacity-50"
                      >
                        {extendingClipId === selectedClip.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Wand2 className="h-3.5 w-3.5" />
                        )}
                        <span>Extend 续写</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleTriggerJumpTo(selectedClip)}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50/75 px-3 py-2 text-xs font-semibold text-emerald-700 hover:bg-emerald-50 transition-colors"
                      >
                        <CornerDownRight className="h-3.5 w-3.5" />
                        <span>Jump To 跳切</span>
                      </button>
                    </div>

                    {/* Source Prompt Reference */}
                    {selectedClip.prompt && (
                      <div className="rounded-xl border border-slate-200/80 bg-[#F8F9FB] px-3 py-2.5">
                        <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500 mb-1">
                          <span>源提示词</span>
                          {selectedClip.model_name && (
                            <span className="truncate max-w-[150px] text-slate-400">
                              {selectedClip.model_name}
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-600 leading-relaxed line-clamp-3">
                          {selectedClip.prompt}
                        </p>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center p-6 text-center text-slate-400">
                  <SlidersHorizontal className="h-6 w-6 mb-2" />
                  <p className="text-xs font-medium text-slate-600">点击下方任意分镜卡开始精调</p>
                </div>
              )}
            </aside>
          </div>

          {/* BOTTOM: Horizontal Filmstrip Timeline */}
          <section className="rounded-[22px] border border-slate-900/[0.08] bg-white shadow-panel overflow-hidden">
            {/* Timeline Track Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 px-5 py-3 bg-white">
              <div className="flex items-center gap-2.5">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[#0B1220]">
                  <Layers className="h-4 w-4 text-[#2563EB]" />
                  横向分镜胶片轨道
                </span>
                <span className="text-[11px] text-slate-400 hidden sm:inline">
                  拖拽卡片排序，或使用左右微调按钮；点击镜头右侧 <strong className="text-[#2563EB]">+</strong> 续写 Extend / 跳切 Jump To
                </span>
              </div>
              <div className="flex items-center gap-2 text-xs text-slate-500 pf-num">
                {reordering && (
                  <span className="inline-flex items-center gap-1 text-[#2563EB] font-medium">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    同步排序...
                  </span>
                )}
                <span>共 {segments.length} 镜</span>
                <span className="text-slate-300">·</span>
                <span className="font-semibold text-[#0B1220]">
                  总时长 {formatTimecode(totalDuration)}
                </span>
              </div>
            </div>

            {/* Filmstrip Track Trough (#F1F4F8) */}
            <div className="p-3 bg-white">
              <div
                ref={filmstripScrollRef}
                onScroll={() => {
                  if (connectorMenu) {
                    connectorTriggerRef.current = null;
                    setConnectorMenu(null);
                  }
                }}
                className="flow-timeline-track flow-scrollbar-thin !p-4"
              >
                <div className="inline-flex items-stretch gap-2.5 min-w-full pb-1">
                {segments.map((seg, idx) => {
                  const { clip } = seg;
                  const isSelected = clip.id === selectedClipId;
                  const isCurrentPlaying = activeClip?.id === clip.id;
                  const isDragging = dragClipId === clip.id;
                  const isDragOver = dragOverClipId === clip.id && dragClipId !== clip.id;
                  const trimLeftPct = clamp((seg.trimStart / seg.durationSec) * 100, 0, 100);
                  const trimWidthPct = clamp(
                    ((seg.trimEnd - seg.trimStart) / seg.durationSec) * 100,
                    4,
                    100,
                  );
                  const localPlayheadPct = isCurrentPlaying
                    ? clamp(
                        ((seg.trimStart + activePosition.localOffset) / seg.durationSec) * 100,
                        0,
                        100,
                      )
                    : null;

                  return (
                    <React.Fragment key={clip.id}>
                      {/* Filmstrip Clip Card */}
                      <div
                        draggable={!reordering}
                        onDragStart={(e) => {
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', clip.id);
                          setDragClipId(clip.id);
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                          if (dragClipId && dragClipId !== clip.id) {
                            setDragOverClipId(clip.id);
                          }
                        }}
                        onDragLeave={() => {
                          if (dragOverClipId === clip.id) setDragOverClipId(null);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          handleCardDrop(clip.id);
                        }}
                        onDragEnd={() => {
                          setDragClipId(null);
                          setDragOverClipId(null);
                        }}
                        onClick={() => {
                          setSelectedClipId(clip.id);
                          seekGlobalTime(seg.globalStart);
                        }}
                        className={`flow-clip-card group relative w-[228px] sm:w-[244px] shrink-0 cursor-pointer select-none ${
                          isSelected
                            ? 'flow-clip-card-active'
                            : isCurrentPlaying
                              ? 'border-[#2563EB]/60 shadow-panel'
                              : ''
                        } ${isDragging ? 'opacity-45 scale-[0.98]' : ''} ${
                          isDragOver ? 'ring-2 ring-[#2563EB] translate-x-1' : ''
                        }`}
                      >
                        {/* Drop insertion indicator bar on left edge */}
                        {isDragOver && (
                          <div className="pointer-events-none absolute left-0 top-2 bottom-2 z-20 w-1 rounded-r-full bg-[#2563EB]" />
                        )}

                        {/* Cumulative Start Time Ruler Pill */}
                        <div className="flex items-center justify-between px-2.5 pt-2 pb-1 text-[10px] text-slate-400 pf-num">
                          <span className="inline-flex items-center gap-1">
                            <GripVertical className="h-3 w-3 text-slate-300 group-hover:text-slate-500 cursor-grab" />
                            <span>{formatTimecode(seg.globalStart)}</span>
                          </span>
                          <span
                            className={`font-semibold ${
                              isCurrentPlaying ? 'text-[#2563EB]' : 'text-slate-400'
                            }`}
                          >
                            {isCurrentPlaying ? '正在播放' : clip.transition === 'fade' ? 'Fade 转场' : '硬切'}
                          </span>
                        </div>

                        {/* Thumbnail Cover Frame */}
                        <div className="relative mx-2.5 aspect-video overflow-hidden rounded-xl bg-[#F1F4F8] border border-slate-200/70">
                          {clip.thumbUrl || clip.posterUrl ? (
                            <img
                              src={clip.thumbUrl || clip.posterUrl}
                              alt={seg.displayTitle}
                              loading="lazy"
                              decoding="async"
                              className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                            />
                          ) : clip.media_type === 'video' && clip.url ? (
                            <video
                              src={clip.url}
                              muted
                              playsInline
                              preload="metadata"
                              className="h-full w-full object-cover"
                            />
                          ) : clip.url ? (
                            <img
                              src={clip.url}
                              alt={seg.displayTitle}
                              loading="lazy"
                              decoding="async"
                              className="h-full w-full object-cover"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center text-slate-400">
                              <Film className="h-5 w-5" />
                            </div>
                          )}

                          {/* Index Badge (#01) */}
                          <span
                            className={`absolute top-1.5 left-1.5 rounded-full px-2 py-0.5 text-[10px] font-bold pf-num shadow-sm border ${
                              isSelected
                                ? 'bg-[#2563EB] text-white border-[#2563EB]'
                                : 'bg-white/95 text-[#0B1220] border-slate-200/80'
                            }`}
                          >
                            {formatClipIndex(idx)}
                          </span>

                          {/* Effective Duration Pill (4.2s) */}
                          <span className="absolute top-1.5 right-1.5 rounded-full bg-white/95 border border-slate-200/80 px-2 py-0.5 text-[10px] font-bold text-[#0B1220] pf-num shadow-sm">
                            {formatShortSec(seg.effectiveDuration)}
                          </span>

                          {/* Media Type Micro Tag */}
                          <span className="absolute bottom-2.5 left-1.5 inline-flex items-center gap-1 rounded-md bg-white/90 backdrop-blur-sm px-1.5 py-0.5 text-[10px] font-medium text-slate-700 shadow-sm">
                            {clip.media_type === 'video' ? (
                              <Film className="h-2.5 w-2.5 text-[#2563EB]" />
                            ) : (
                              <ImageIcon className="h-2.5 w-2.5 text-emerald-600" />
                            )}
                            {clip.media_type === 'video' ? '视频' : '图像'}
                          </span>

                          {/* Visual Trim Range Indicator Strip */}
                          <div className="absolute inset-x-0 bottom-0 h-1.5 bg-white/85">
                            <div
                              className="absolute inset-y-0 bg-[#2563EB]"
                              style={{ left: `${trimLeftPct}%`, width: `${trimWidthPct}%` }}
                            />
                            {localPlayheadPct !== null && (
                              <div
                                className="absolute inset-y-0 w-1 bg-[#0B1220]"
                                style={{ left: `${localPlayheadPct}%` }}
                              />
                            )}
                          </div>
                        </div>

                        {/* Title & Prompt First Line */}
                        <div className="px-3 pt-2 pb-2">
                          <div className="text-xs font-bold text-[#0B1220] truncate">
                            {seg.displayTitle}
                          </div>
                          <p className="mt-0.5 text-[11px] text-slate-500 line-clamp-1 min-h-[16px]">
                            {clip.prompt || clip.notes || '点击选中此镜头以微调入出点与转场'}
                          </p>
                        </div>

                        {/* Explicit Reorder Buttons (← 左移 / 右移 →) */}
                        <div
                          className="flex items-center justify-between gap-1 border-t border-slate-100 px-2.5 py-1.5 bg-[#F8F9FB]/70 rounded-b-2xl"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            disabled={idx === 0 || reordering}
                            onClick={() => handleMoveClipByOffset(idx, -1)}
                            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] disabled:opacity-35 disabled:pointer-events-none"
                          >
                            <ArrowLeft className="h-3 w-3" />
                            <span>左移</span>
                          </button>

                          <button
                            type="button"
                            disabled={idx === segments.length - 1 || reordering}
                            onClick={() => handleMoveClipByOffset(idx, 1)}
                            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:bg-white hover:text-[#0B1220] disabled:opacity-35 disabled:pointer-events-none"
                          >
                            <span>右移</span>
                            <ArrowRight className="h-3 w-3" />
                          </button>
                        </div>
                      </div>

                      {/* Google Flow Iconic `+` Connector Button (after every clip & at track end) */}
                      <div className="flex flex-col items-center justify-center shrink-0 px-0.5">
                        <button
                          type="button"
                          aria-label={`在镜头 ${formatClipIndex(idx)} 后续写或插入镜头`}
                          title="Extend 续写 / Jump To 跳切 / 插入镜头"
                          disabled={extendingClipId === clip.id}
                          onClick={(e) => openConnectorMenuAt(e, clip)}
                          className={`group flex h-9 w-9 items-center justify-center rounded-full border transition-all shadow-soft ${
                            connectorMenu?.clip.id === clip.id
                              ? 'border-[#2563EB] bg-[#2563EB] text-white scale-105 shadow-blue-glow'
                              : 'border-slate-200/90 bg-white text-slate-500 hover:border-[#2563EB] hover:bg-[#EEF2FF] hover:text-[#2563EB] hover:scale-105'
                          }`}
                        >
                          {extendingClipId === clip.id ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <Plus className="h-4 w-4 transition-transform group-hover:rotate-90" />
                          )}
                        </button>
                        {idx === segments.length - 1 ? (
                          <span className="mt-1.5 text-[10px] font-semibold text-[#2563EB] whitespace-nowrap">
                            续接镜头
                          </span>
                        ) : (
                          <span className="mt-1 text-[9px] font-medium text-slate-400 whitespace-nowrap">
                            {clip.transition === 'fade' ? 'Fade' : 'Cut'}
                          </span>
                        )}
                      </div>
                    </React.Fragment>
                  );
                })}
                </div>
              </div>
            </div>
          </section>
        </>
      )}

      {/* Viewport-Pinned Floating `+` Connector Bubble Menu (capture pointerdown + Esc dismiss) */}
      {connectorMenu && (
        <div
          ref={connectorMenuRef}
          role="menu"
          data-flow-popover="scenebuilder-connector"
          style={{ top: connectorMenu.top, left: connectorMenu.left }}
          className="fixed z-[60] w-72 max-h-[calc(100vh-88px)] overflow-y-auto flow-scrollbar-thin rounded-2xl border border-slate-200/95 bg-white/95 backdrop-blur-xl p-2 shadow-modal animate-in fade-in zoom-in-95 duration-150"
        >
          <div className="sticky top-0 z-10 flex items-center justify-between bg-white/95 backdrop-blur-sm px-2.5 py-1.5 mb-1 border-b border-slate-100">
            <span className="text-[11px] font-bold text-[#0B1220]">
              在 {formatClipIndex(orderedClips.findIndex((c) => c.id === connectorMenu.clip.id))} 后接续镜头
            </span>
            <button
              type="button"
              onClick={() => {
                connectorTriggerRef.current = null;
                setConnectorMenu(null);
              }}
              className="rounded-md p-0.5 text-slate-400 hover:bg-[#F1F4F8] hover:text-slate-600"
              aria-label="关闭菜单"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="space-y-1">
            <button
              type="button"
              role="menuitem"
              onClick={() => handleTriggerExtend(connectorMenu.clip)}
              className="w-full flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[#EEF2FF]"
            >
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#EEF2FF] text-[#2563EB] border border-[#C7D2FE]">
                <Wand2 className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-bold text-[#0B1220]">Extend 续写镜头</div>
                <p className="text-[11px] text-slate-500 leading-snug mt-0.5">
                  自动抽取当前画面尾帧作为首帧，无缝延伸动作与运镜
                </p>
              </div>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => handleTriggerJumpTo(connectorMenu.clip)}
              className="w-full flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-emerald-50/80"
            >
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200">
                <CornerDownRight className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-bold text-[#0B1220]">Jump To 跳切下一镜</div>
                <p className="text-[11px] text-slate-500 leading-snug mt-0.5">
                  携带项目 @Ingredients 角色与场景素材切入新机位/剧情
                </p>
              </div>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => handleOpenPickerAfter(connectorMenu.clip.id)}
              className="w-full flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[#F1F4F8]"
            >
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#F1F4F8] text-slate-700 border border-slate-200">
                <Library className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-bold text-[#0B1220]">从项目成片库插入镜头</div>
                <p className="text-[11px] text-slate-500 leading-snug mt-0.5">
                  选择当前项目已生成的视频或图像，一键插入此位置之后
                </p>
              </div>
            </button>
          </div>
        </div>
      )}

      {/* Lightweight Project Media Picker Overlay (capture pointerdown outside + Esc dismiss) */}
      {pickerOpen && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-[#0B1220]/30 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-label="从项目成片库插入镜头"
          data-flow-popover="scenebuilder-picker"
        >
          <div
            ref={pickerPanelRef}
            className="w-full max-w-3xl max-h-[min(86vh,calc(100vh-88px))] flex flex-col pf-panel-elevated overflow-hidden animate-in fade-in zoom-in-95 duration-150"
          >
            <div className="shrink-0 sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-slate-200/80 bg-white/95 backdrop-blur-sm px-6 py-4">
              <div>
                <h3 className="text-base font-bold text-[#0B1220] tracking-tight">
                  从项目成片库插入镜头
                </h3>
                <p className="text-xs text-slate-500 mt-1">
                  {pickerInsertAfterId
                    ? `选中的成片将精确插入到 ${formatClipIndex(
                        Math.max(0, orderedClips.findIndex((c) => c.id === pickerInsertAfterId)),
                      )} 镜头之后`
                    : '选择当前项目已生成的视频或图像加入时间轴末尾'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPickerOpen(false)}
                className="rounded-xl p-1.5 text-slate-400 hover:bg-[#F1F4F8] hover:text-[#0B1220] transition-colors"
                aria-label="关闭插入镜头浮层"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="px-6 py-5 overflow-y-auto flow-scrollbar-thin flex-1 min-h-0">
              <div className="space-y-4">
                {/* Filter Tabs + Search */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <div className="inline-flex items-center rounded-full bg-[#F1F4F8] p-1 border border-slate-200/80">
                    {(
                      [
                        { id: 'all', label: `全部 (${availableMediaNewest.length})` },
                        {
                          id: 'video',
                          label: `视频 (${availableMediaNewest.filter((m) => m.mediaType === 'video').length})`,
                        },
                        {
                          id: 'image',
                          label: `图像 (${availableMediaNewest.filter((m) => m.mediaType === 'image').length})`,
                        },
                      ] as const
                    ).map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setPickerFilter(tab.id)}
                        className={`rounded-full px-3 py-1 text-xs font-semibold transition-all ${
                          pickerFilter === tab.id
                            ? 'bg-white text-[#0B1220] shadow-soft'
                            : 'text-slate-500 hover:text-[#0B1220]'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  <div className="relative w-full sm:w-60">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      value={pickerSearch}
                      onChange={(e) => setPickerSearch(e.target.value)}
                      placeholder="搜索提示词或模型..."
                      className="pf-input !pl-8 !py-1.5 !text-xs"
                    />
                  </div>
                </div>

                {filteredPickerMedia.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-slate-200 bg-[#F8F9FB] px-6 py-10 text-center">
                    <Film className="h-7 w-7 text-slate-300 mx-auto mb-2" />
                    <p className="text-xs font-semibold text-slate-600">暂无符合条件的已生成成片</p>
                    <p className="text-[11px] text-slate-400 mt-1">
                      请先在底部悬浮工作栏或「成片流」生成视频/图像后，再回到此处一键插入。
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 max-h-[54vh] overflow-y-auto flow-scrollbar-thin pr-1">
                    {filteredPickerMedia.map((item) => {
                      const usedCount = clipUsageCountMap.get(item.key) ?? 0;
                      const adding = addingMediaKey === item.key;

                      return (
                        <button
                          key={item.key}
                          type="button"
                          disabled={Boolean(addingMediaKey)}
                          onClick={() => handlePickMediaInsert(item)}
                          className="group text-left overflow-hidden rounded-2xl border border-slate-200/90 bg-white transition-all hover:border-[#2563EB] hover:shadow-panel disabled:opacity-60"
                        >
                          <div className="relative aspect-video bg-[#F1F4F8] overflow-hidden">
                            {item.thumbUrl ? (
                              <img
                                src={item.thumbUrl}
                                alt={item.prompt || '成片缩略图'}
                                loading="lazy"
                                decoding="async"
                                className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                              />
                            ) : item.mediaType === 'video' ? (
                              <video
                                src={item.url}
                                muted
                                playsInline
                                preload="metadata"
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center text-slate-400">
                                <ImageIcon className="h-5 w-5" />
                              </div>
                            )}

                            <span className="absolute top-1.5 left-1.5 inline-flex items-center gap-1 rounded-full bg-white/95 border border-slate-200/80 px-2 py-0.5 text-[10px] font-semibold text-[#0B1220]">
                              {item.mediaType === 'video' ? (
                                <Film className="h-2.5 w-2.5 text-[#2563EB]" />
                              ) : (
                                <ImageIcon className="h-2.5 w-2.5 text-emerald-600" />
                              )}
                              {formatShortSec(item.durationSec)}
                            </span>

                            {usedCount > 0 && (
                              <span className="absolute top-1.5 right-1.5 rounded-full bg-[#EEF2FF]/95 border border-[#C7D2FE] px-2 py-0.5 text-[10px] font-semibold text-[#1D4ED8]">
                                已在轨 ×{usedCount}
                              </span>
                            )}

                            {adding && (
                              <div className="absolute inset-0 flex items-center justify-center bg-white/75 backdrop-blur-[2px]">
                                <Loader2 className="h-5 w-5 animate-spin text-[#2563EB]" />
                              </div>
                            )}
                          </div>

                          <div className="p-2.5">
                            <p className="text-xs font-medium text-[#0B1220] line-clamp-2 min-h-[32px]">
                              {item.prompt || item.modelName}
                            </p>
                            <div className="mt-1.5 flex items-center justify-between text-[10px] text-slate-400">
                              <span className="truncate max-w-[110px]">{item.resolution}</span>
                              <span className="font-semibold text-[#2563EB] group-hover:underline">
                                + 插入此处
                              </span>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* High-Craft Aurora White Export Modal */}
      <FlowExportModal
        open={exportModalOpen}
        onClose={() => setExportModalOpen(false)}
        project={project}
        clips={orderedClips}
        exports={exportRecords}
        ffmpegAvailable={ffmpegAvailable}
        onStartExport={onStartExport}
      />
    </div>
  );
}

export default FlowScenebuilder;
