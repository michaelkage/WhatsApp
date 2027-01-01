import { useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { ArrowLeft, Download, FileText, Images, LoaderCircle, Maximize2, Pause, Play, Volume2, X } from "lucide-react";
import type { ChatMessage } from "../types/messages.js";
import { api } from "../lib/api";

const mediaTitle = (message: ChatMessage) => message.mediaType === "IMAGE" ? "Picture" : message.mediaType === "VOICE_NOTE" ? "Voice note" + (message.mediaDuration ? " · " + message.mediaDuration + " seconds" : "") : message.mediaType === "STICKER" ? "Sticker" : message.mediaType === "VIDEO" ? "Video" + (message.mediaDuration ? " · " + message.mediaDuration + " seconds" : "") : message.mediaType === "DOCUMENT" ? "Document" + (message.mediaFileName ? " · " + message.mediaFileName : "") : message.mediaType === "AUDIO" ? "Audio" : "";

function formatMediaTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  return String(Math.floor(whole / 60)) + ":" + String(whole % 60).padStart(2, "0");
}
function VoiceNotePlayer({ src, duration, autoPlay = false }: { src: string; duration?: number | null; autoPlay?: boolean }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [actualDuration, setActualDuration] = useState(duration ?? 0);
  const [speed, setSpeed] = useState(1);
  const bars = useMemo(() => Array.from({ length: 42 }, (_, index) => 22 + Math.round(Math.abs(Math.sin(index * 1.73) * Math.cos(index * 0.37)) * 70)), []);
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const updateTime = () => setCurrentTime(audio.currentTime);
    const updateDuration = () => { if (Number.isFinite(audio.duration)) setActualDuration(audio.duration); };
    const ended = () => setPlaying(false);
    audio.addEventListener("timeupdate", updateTime);
    audio.addEventListener("loadedmetadata", updateDuration);
    audio.addEventListener("durationchange", updateDuration);
    audio.addEventListener("ended", ended);
    return () => {
      audio.removeEventListener("timeupdate", updateTime);
      audio.removeEventListener("loadedmetadata", updateDuration);
      audio.removeEventListener("durationchange", updateDuration);
      audio.removeEventListener("ended", ended);
    };
  }, [src]);
  useEffect(() => { if (audioRef.current) audioRef.current.playbackRate = speed; }, [speed]);
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const pauseForOtherVoiceNote = (event: Event) => {
      if ((event as CustomEvent<HTMLAudioElement>).detail !== audio && !audio.paused) {
        audio.pause();
        setPlaying(false);
      }
    };
    window.addEventListener("wa-voice-note-play", pauseForOtherVoiceNote);
    return () => window.removeEventListener("wa-voice-note-play", pauseForOtherVoiceNote);
  }, [src]);
  useEffect(() => {
    const audio = audioRef.current;
    if (!autoPlay || !audio) return;
    window.dispatchEvent(new CustomEvent("wa-voice-note-play", { detail: audio }));
    void audio.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
  }, [autoPlay, src]);
  const togglePlayback = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      window.dispatchEvent(new CustomEvent("wa-voice-note-play", { detail: audio }));
      void audio.play().then(() => setPlaying(true)).catch(() => setPlaying(false));
    }
    else { audio.pause(); setPlaying(false); }
  };
  const seek = (event: ReactMouseEvent<HTMLDivElement>) => {
    const audio = audioRef.current;
    if (!audio || !Number.isFinite(audio.duration)) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    audio.currentTime = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) * audio.duration;
    setCurrentTime(audio.currentTime);
  };
  const progress = actualDuration > 0 ? Math.min(1, currentTime / actualDuration) : 0;
  return <div className="voice-note-player">
    <audio ref={audioRef} src={src} preload="metadata"/>
    <button type="button" className="voice-play-button" onClick={togglePlayback} aria-label={playing ? "Pause voice note" : "Play voice note"}>{playing ? <Pause size={17} fill="currentColor"/> : <Play size={17} fill="currentColor"/>}</button>
    <div className="voice-track">
      <div className="voice-waveform" role="slider" aria-label="Voice note position" aria-valuemin={0} aria-valuemax={Math.round(actualDuration)} aria-valuenow={Math.round(currentTime)} tabIndex={0}
        onClick={seek} onKeyDown={(event) => { if (event.key === "ArrowRight" || event.key === "ArrowLeft") { event.preventDefault(); const audio = audioRef.current; if (audio) { audio.currentTime = Math.max(0, Math.min(audio.duration || actualDuration, audio.currentTime + (event.key === "ArrowRight" ? 5 : -5))); setCurrentTime(audio.currentTime); } } }}>
        {bars.map((height, index) => <span key={index} className={index / bars.length <= progress ? "played" : ""} style={{ height: String(height) + "%" }}/>)}
      </div>
      <div className="voice-time"><span>{formatMediaTime(currentTime)}</span><span>{formatMediaTime(actualDuration)}</span></div>
    </div>
    <button type="button" className="voice-speed" onClick={() => setSpeed((value) => value === 1 ? 1.5 : value === 1.5 ? 2 : 1)} aria-label={"Playback speed " + speed + " times"}>{speed}×</button>
  </div>;
}
export function MediaPreview({ message, chatJid, url, loading, onLoad, viewerItems, viewerUrls, viewerLoading, onLoadViewerItem }: { message: ChatMessage; chatJid: string; url?: string; loading: boolean; onLoad: () => void; viewerItems: ChatMessage[]; viewerUrls: Record<string, string>; viewerLoading: Record<string, boolean>; onLoadViewerItem: (message: ChatMessage) => void }) {
  const [viewerOpen, setViewerOpen] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [transcript, setTranscript] = useState(message.transcriptionText ?? (message.content.startsWith("Transcript: ") ? message.content.slice(11) : ""));
  const [transcriptionError, setTranscriptionError] = useState("");
  const [viewerIndex, setViewerIndex] = useState(0);
  const [autoPlayRequested, setAutoPlayRequested] = useState(false);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const type = message.mediaType ?? "";
  const isImage = type === "IMAGE" || type === "STICKER";
  const label = type === "STICKER" ? "View sticker" : type === "IMAGE" ? "View photo" : type === "VIDEO" ? "Load video" : type === "DOCUMENT" ? "Open document" : "Play audio";
  const currentViewerItem = viewerItems[viewerIndex] ?? message;
  const currentViewerUrl = viewerUrls[currentViewerItem.id];
  const currentViewerType = currentViewerItem.mediaType ?? "";
  const openViewer = () => {
    setViewerIndex(Math.max(0, viewerItems.findIndex((item) => item.id === message.id)));
    setViewerOpen(true);
  };
  const moveViewer = (direction: -1 | 1) => {
    if (viewerItems.length < 2) return;
    setViewerIndex((index) => (index + direction + viewerItems.length) % viewerItems.length);
  };
  useEffect(() => {
    if (!viewerOpen) return;
    const handleKeys = (event: KeyboardEvent) => {
      if (event.key === "Escape") setViewerOpen(false);
      else if (event.key === "ArrowLeft") { event.preventDefault(); moveViewer(-1); }
      else if (event.key === "ArrowRight") { event.preventDefault(); moveViewer(1); }
    };
    window.addEventListener("keydown", handleKeys);
    return () => window.removeEventListener("keydown", handleKeys);
  }, [viewerOpen, viewerItems.length]);
  useEffect(() => {
    if (viewerOpen && !currentViewerUrl && !viewerLoading[currentViewerItem.id]) onLoadViewerItem(currentViewerItem);
  }, [viewerOpen, currentViewerItem.id, currentViewerUrl, viewerLoading, onLoadViewerItem]);
  return <div className={"media-preview " + (type === "VOICE_NOTE" ? "voice-note-preview" : "")}>
    {url && isImage && <button type="button" className="image-view-trigger" onClick={openViewer} aria-label="Open image viewer">
      <img className={type === "STICKER" ? "sticker-media" : "image-media"} src={url} alt={type === "STICKER" ? "WhatsApp sticker" : "Shared image"} loading="lazy" decoding="async"/>
      <span className="image-view-hint"><Maximize2 size={14}/> View</span>
    </button>}
    {url && type === "VIDEO" && <div className="video-media-card"><video className="video-media" src={url} controls preload="metadata" playsInline/><div className="media-file-meta"><Play size={13}/><span>Video{message.mediaDuration ? " · " + formatMediaTime(message.mediaDuration) : ""}</span><button type="button" className="media-video-expand" onClick={openViewer}><Maximize2 size={13}/> Full screen</button></div></div>}
    {url && type === "VOICE_NOTE" && <VoiceNotePlayer src={url} duration={message.mediaDuration} autoPlay={autoPlayRequested}/>}
    {url && type === "AUDIO" && <div className="audio-file-card"><Volume2 size={18}/><div><strong>{message.mediaFileName || "Audio message"}</strong><small>{message.mediaDuration ? formatMediaTime(message.mediaDuration) : "Audio file"}</small></div><audio src={url} controls preload="none"/></div>}
    {url && type === "DOCUMENT" && <a className="document-media-link document-media-card" href={url} target="_blank" rel="noreferrer"><FileText size={21}/><span><strong>{message.mediaFileName || "Shared document"}</strong><small>Open document in a new tab</small></span><Download size={15}/></a>}
    {!url && message.mediaThumbnail && (type === "IMAGE" || type === "VIDEO") && <button type="button" className="media-thumb-trigger" onClick={openViewer} disabled={loading} aria-label={label}>
      <img className="image-media media-thumb-preview" src={"data:image/jpeg;base64," + message.mediaThumbnail} alt="Shared media preview" loading="lazy" decoding="async"/>
      <span className="media-thumb-overlay">{loading ? <LoaderCircle className="spin" size={20}/> : type === "VIDEO" ? <Play size={22} fill="currentColor"/> : <Maximize2 size={18}/>}</span>
    </button>}
    {!url && type === "STICKER" && <button type="button" className="sticker-load-trigger" onClick={openViewer} disabled={loading}>{loading ? <LoaderCircle className="spin" size={18}/> : <Images size={20}/>}<span>{loading ? "Opening sticker…" : "Tap to view sticker"}</span></button>}
    {!url && !(message.mediaThumbnail && (type === "IMAGE" || type === "VIDEO")) && type !== "STICKER" && <button type="button" className="media-load-button" onClick={() => { if (type === "VOICE_NOTE") setAutoPlayRequested(true); onLoad(); }} disabled={loading}>{loading ? <><LoaderCircle className="spin" size={14}/> Loading media…</> : <>{type === "VOICE_NOTE" ? <Play size={14}/> : type === "AUDIO" ? <Volume2 size={14}/> : type === "DOCUMENT" ? <FileText size={14}/> : <Download size={14}/>} {type === "VOICE_NOTE" ? "Load and play voice note" : label}</>}</button>}
    {type === "VOICE_NOTE" && <div className="voice-transcription">
      {transcript && <p><strong>Transcript</strong> {transcript}</p>}
      {!transcript && <button type="button" className="media-load-button" disabled={transcribing} onClick={async()=>{setTranscribing(true);setTranscriptionError("");try{const result=await api<{transcript:string}>("/api/chats/"+encodeURIComponent(chatJid)+"/messages/"+encodeURIComponent(message.id)+"/transcribe",{method:"POST"});setTranscript(result.transcript);}catch(error){setTranscriptionError(error instanceof Error?error.message:"Could not transcribe this voice note.");}finally{setTranscribing(false);}}}>{transcribing?<><LoaderCircle className="spin" size={13}/> Transcribing…</>:"Transcribe voice note"}</button>}
      {transcriptionError&&<small role="alert">{transcriptionError}</small>}
    </div>}
    {url && <a className="media-download-link" href={url} download={message.mediaFileName || (type === "STICKER" ? "whatsapp-sticker.webp" : "whatsapp-media")}><Download size={12}/> Save file</a>}
    <span className="media-caption">{mediaTitle(message)}</span>
    {viewerOpen && <div className="media-lightbox" role="dialog" aria-modal="true" aria-label="Shared media viewer" onClick={() => setViewerOpen(false)} onTouchStart={(event) => { touchStart.current = { x: event.touches[0].clientX, y: event.touches[0].clientY }; }} onTouchEnd={(event) => {
      if (!touchStart.current) return;
      const dx = event.changedTouches[0].clientX - touchStart.current.x;
      const dy = event.changedTouches[0].clientY - touchStart.current.y;
      touchStart.current = null;
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.25) moveViewer(dx < 0 ? 1 : -1);
      else if (dy > 100 && Math.abs(dy) > Math.abs(dx) * 1.4) setViewerOpen(false);
    }}>
      <div className="media-lightbox-toolbar" onClick={(event) => event.stopPropagation()}>
        <span>{currentViewerItem.mediaFileName || (currentViewerType === "STICKER" ? "WhatsApp sticker" : "Photo")} · {viewerIndex + 1} of {viewerItems.length}</span>
        {currentViewerUrl && <a href={currentViewerUrl} download={currentViewerItem.mediaFileName || (currentViewerType === "STICKER" ? "whatsapp-sticker.webp" : "whatsapp-image")}><Download size={16}/> Save</a>}
        <button type="button" onClick={() => setViewerOpen(false)} aria-label="Close media viewer"><X size={20}/></button>
      </div>
      <button type="button" className="media-viewer-nav previous" onClick={(event) => { event.stopPropagation(); moveViewer(-1); }} disabled={viewerItems.length < 2} aria-label="Previous media"><ArrowLeft size={22}/></button>
      <div className="media-viewer-stage" onClick={(event) => event.stopPropagation()}>
        {currentViewerUrl && currentViewerType === "VIDEO" ? <video key={currentViewerItem.id} className="media-viewer-video" src={currentViewerUrl} controls playsInline preload="metadata"/> : currentViewerUrl ? <img key={currentViewerItem.id} src={currentViewerUrl} alt={currentViewerType === "STICKER" ? "WhatsApp sticker enlarged" : "Shared image enlarged"} decoding="async"/> : <div className="media-viewer-loading">{viewerLoading[currentViewerItem.id] ? <LoaderCircle className="spin" size={28}/> : <Images size={26}/>}<span>{viewerLoading[currentViewerItem.id] ? "Loading media…" : "Preparing media…"}</span></div>}
      </div>
      <button type="button" className="media-viewer-nav next" onClick={(event) => { event.stopPropagation(); moveViewer(1); }} disabled={viewerItems.length < 2} aria-label="Next media"><ArrowLeft size={22}/></button>
      <span className="media-lightbox-help">Swipe or use ← → to browse · swipe down or press Esc to close</span>
    </div>}
  </div>;
}
