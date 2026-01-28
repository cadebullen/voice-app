import os
import torch
import subprocess
import numpy as np
# Hotfix for Pyannote/NumPy 2.0 compatibility
if not hasattr(np, 'NAN'):
    np.NAN = np.nan

from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from faster_whisper import WhisperModel
# Enable High Performance TF32 on Ampere+ GPUs
torch.backends.cuda.matmul.allow_tf32 = True
torch.backends.cudnn.allow_tf32 = True

from pyannote.audio import Pipeline
from pyannote.audio.core.task import Specifications, Problem, Resolution
from huggingface_hub import login

import shutil
import asyncio
import time

import gc

# --- CONFIGURATION ---
load_dotenv()
HF_TOKEN = os.getenv("HF_TOKEN")
if not HF_TOKEN:
    raise ValueError("HF_TOKEN not found in .env file")

# Music filtering toggle (set FILTER_MUSIC=false in .env to disable)
FILTER_MUSIC = os.getenv("FILTER_MUSIC", "true").lower() == "true"

# Audio normalization (equalizes volume between speakers)
NORMALIZE_AUDIO = os.getenv("NORMALIZE_AUDIO", "true").lower() == "true"

# Language setting (set to specific lang code like "en", "es", "de" or "auto" for detection)
WHISPER_LANGUAGE = os.getenv("WHISPER_LANGUAGE", "en")
if WHISPER_LANGUAGE.lower() == "auto":
    WHISPER_LANGUAGE = None  # Whisper auto-detects

# Initial prompt helps with gaming/Discord vocabulary and reduces hallucinations
WHISPER_PROMPT = os.getenv("WHISPER_PROMPT", "Discord voice chat conversation between gamers.")

login(token=HF_TOKEN)

app = FastAPI()

# Global locks/state
processing_lock = asyncio.Lock()
USING_CUDA = torch.cuda.is_available()

# Register globals once at startup
try:
    torch.serialization.add_safe_globals([torch.torch_version.TorchVersion, Specifications, Problem, Resolution])
except Exception:
    pass

# Common Whisper hallucinations to filter out
HALLUCINATION_PATTERNS = [
    "thank you for watching",
    "thanks for watching",
    "subscribe to",
    "like and subscribe",
    "see you in the next",
    "goodbye",
    "thank you.",
    "you",
    "...",
]

def is_hallucination(text: str) -> bool:
    """Check if text is likely a Whisper hallucination."""
    text_lower = text.strip().lower()
    # Filter very short segments
    if len(text_lower) < 3:
        return True
    # Filter known hallucination patterns
    for pattern in HALLUCINATION_PATTERNS:
        if text_lower == pattern or text_lower.startswith(pattern):
            return True
    # Filter repetitive text (same word repeated 3+ times)
    words = text_lower.split()
    if len(words) >= 3 and len(set(words)) == 1:
        return True
    return False

print("--- AI SERVER INITIALIZED (Gaming Mode) ---")
print("Mode: Sequential Loading (Zero VRAM usage while recording)")
if FILTER_MUSIC:
    print("Music Filtering: ENABLED (Demucs vocal isolation)")
if NORMALIZE_AUDIO:
    print("Audio Normalization: ENABLED")
print(f"Language: {WHISPER_LANGUAGE or 'Auto-detect'}")


@app.websocket("/ws")
async def audio_websocket(websocket: WebSocket):
    await websocket.accept()
    print("Client connected!")
    
    # Create recordings directory
    os.makedirs("recordings", exist_ok=True)
    
    # Generate timestamped filename to prevent overwriting
    timestamp = time.strftime("%Y%m%d-%H%M%S")
    temp_filename = f"recordings/session_{timestamp}.webm"
    print(f"Recording to: {temp_filename}")
    
    # Clean start (only temp wavs)
    if os.path.exists("live_segment.wav"):
        os.remove("live_segment.wav")

    try:
        def blocking_audio_processing(current_temp_file):
            """Sync function running in a separate thread. Loads/Unloads models to save VRAM."""
            t_start = time.time()
            wav_filename = f"{current_temp_file}.wav"
            
            try:
                # --- 1. FFmpeg Conversion ---
                if NORMALIZE_AUDIO:
                    # loudnorm filter equalizes volume between speakers
                    command = [
                        "ffmpeg", "-y", 
                        "-i", current_temp_file,
                        "-ac", "1",
                        "-ar", "16000",
                        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
                        wav_filename
                    ]
                else:
                    command = [
                        "ffmpeg", "-y", 
                        "-i", current_temp_file,
                        "-ac", "1",
                        "-ar", "16000",
                        wav_filename
                    ]
                # Log full ffmpeg command for debug
                # print(f"Running FFmpeg: {' '.join(command)}")
                
                result = subprocess.run(command, capture_output=True, text=True)
                if result.returncode != 0:
                    print(f"FFmpeg failed: {result.stderr[:200]}...") 
                    return None
                
                t_ffmpeg = time.time()
                t_demucs = t_ffmpeg  # Initialize for timing
                processing_filename = wav_filename
                
                # --- 1.5 Music Separation (Demucs) ---
                if FILTER_MUSIC:
                    print("Step A.0: Loading Demucs (Music Filtering)...")
                    try:
                        import torchaudio
                        from demucs.pretrained import get_model
                        from demucs.apply import apply_model

                        # 'htdemucs' is fast, 'htdemucs_ft' is more accurate
                        demucs_model = get_model('htdemucs')
                        if USING_CUDA:
                            demucs_model.cuda()
                        
                        print("Step A.0: Separating Vocals...")
                        wav, sr = torchaudio.load(processing_filename)
                        
                        # Resample if needed (Demucs expects 44.1kHz)
                        if sr != demucs_model.samplerate:
                            resampler = torchaudio.transforms.Resample(sr, demucs_model.samplerate)
                            if USING_CUDA:
                                resampler = resampler.cuda()
                            wav = resampler(wav.cuda() if USING_CUDA else wav)
                        else:
                            if USING_CUDA:
                                wav = wav.cuda()

                        # Demucs expects (Batch, Channels, Time)
                        wav = wav[None]
                        
                        # Apply model - extract sources
                        sources = apply_model(demucs_model, wav, shifts=0)[0]
                        
                        # Get vocals track
                        vocals_idx = demucs_model.sources.index('vocals')
                        vocals = sources[vocals_idx]  # (Channels, Time)

                        # Mix to mono and normalize
                        vocals = vocals.mean(0, keepdim=True)
                        vocals = vocals / max(1.01 * vocals.abs().max(), 1)
                        
                        # Resample back to 16kHz for Whisper/Pyannote (important for Discord audio)
                        if demucs_model.samplerate != 16000:
                            resampler_out = torchaudio.transforms.Resample(demucs_model.samplerate, 16000)
                            vocals = resampler_out(vocals.cpu())
                            output_sr = 16000
                        else:
                            vocals = vocals.cpu()
                            output_sr = demucs_model.samplerate
                        
                        # Save separated vocals
                        vocals_filename = f"{current_temp_file}_vocals.wav"
                        torchaudio.save(vocals_filename, vocals, output_sr)
                        
                        # Use clean vocals for rest of pipeline
                        processing_filename = vocals_filename
                        print("Step A.0: Vocals isolated successfully")

                        # Cleanup Demucs
                        del demucs_model, wav, sources, vocals
                        gc.collect()
                        if USING_CUDA:
                            torch.cuda.empty_cache()

                    except ImportError:
                        print("Warning: Demucs not installed. Run: pip install demucs")
                    except Exception as e:
                        print(f"Warning: Music Filter Error: {e}")

                    t_demucs = time.time()

                # --- 2. Diarization (Load -> Run -> Unload) ---
                print("Step A: Loading Diarization (Pyannote)...")
                try:
                    diarization_pipeline = Pipeline.from_pretrained(
                        "pyannote/speaker-diarization-3.1",
                        use_auth_token=HF_TOKEN
                    )
                    if USING_CUDA:
                        diarization_pipeline.to(torch.device("cuda"))
                    
                    print("Step A: Running Diarization...")
                    diarization = diarization_pipeline(processing_filename)
                    
                    # Cleanup Diarization
                    del diarization_pipeline
                    gc.collect()
                    if USING_CUDA:
                        torch.cuda.empty_cache()
                        
                except Exception as e:
                    print(f"Diarization Error: {e}")
                    return None

                t_diar = time.time()
                
                # --- 3. Transcription (Load -> Run -> Unload) ---
                print("Step B: Loading Whisper (Large-v3)...")
                try:
                    if USING_CUDA:
                        # 'large-v3' is the most accurate model available
                        # Using int8_float16 to fit in 4GB VRAM
                        transcriber = WhisperModel("large-v3", device="cuda", compute_type="int8_float16")
                    else:
                        print("Warning: CPU Mode with Large model will be very slow")
                        transcriber = WhisperModel("large-v3", device="cpu", compute_type="int8")

                    print("Step B: Running Transcription...")
                    # Maximize accuracy parameters
                    segments_generator, _ = transcriber.transcribe(
                        processing_filename,
                        beam_size=10,              # Deeper search for better accuracy (slower)
                        vad_filter=True,           # Remove silence/noise to prevent hallucinations
                        word_timestamps=True,      # Better alignment
                        temperature=0.0,           # Greedy decoding for consistency
                        language=WHISPER_LANGUAGE, # Set language (None = auto-detect)
                        initial_prompt=WHISPER_PROMPT,  # Context for better accuracy
                        condition_on_previous_text=True,  # Better context continuity
                        no_speech_threshold=0.6,   # Filter low-confidence speech
                        compression_ratio_threshold=2.4  # Filter repetitive hallucinations
                    )
                    
                    segments = []
                    # Stream the segments to show progress and avoid blocking silently
                    for i, segment in enumerate(segments_generator):
                        # Filter hallucinations
                        if not is_hallucination(segment.text):
                            segments.append(segment)
                        if i % 5 == 0:
                            print(f"  -> Transcribing... Segment {i} at {segment.start:.1f}s")
                    
                    # Cleanup Whisper
                    del transcriber
                    gc.collect()
                    if USING_CUDA:
                        torch.cuda.empty_cache()

                except Exception as e:
                    print(f"Whisper Error: {e}")
                    return None

                t_trans = time.time()
                
                # Print Timing Stats
                if FILTER_MUSIC:
                    print(f"Perf: FFmpeg={t_ffmpeg-t_start:.2f}s | Demucs={t_demucs-t_ffmpeg:.2f}s | Diar={t_diar-t_demucs:.2f}s | Trans={t_trans-t_diar:.2f}s")
                else:
                    print(f"Perf: FFmpeg={t_ffmpeg-t_start:.2f}s | Diar={t_diar-t_ffmpeg:.2f}s | Trans={t_trans-t_diar:.2f}s")
                
                # --- C. Merge (Optimized Overlap Strategy) ---
                response_text = ""
                speaker_map = []
                for turn, _, speaker in diarization.itertracks(yield_label=True):
                    speaker_map.append({"start": turn.start, "end": turn.end, "speaker": speaker})

                for segment in segments:
                    active_speakers = []
                    
                    # Find all speakers active during this segment
                    for spk in speaker_map:
                        start = max(segment.start, spk["start"])
                        end = min(segment.end, spk["end"])
                        overlap = max(0, end - start)
                        
                        # If meaningful overlap (>0.2s), consider them active
                        if overlap > 0.2:
                            active_speakers.append((overlap, spk["speaker"]))

                    if not active_speakers:
                        current_label = "Unknown"
                        # Fallback: Nearest neighbor or simple containment
                        for spk in speaker_map:
                            if (spk["start"] <= segment.start <= spk["end"]):
                                current_label = spk["speaker"]
                                break
                    else:
                        # Sort by overlap duration (most active first)
                        active_speakers.sort(key=lambda x: x[0], reverse=True)
                        # Join top 2 speakers if multiple (e.g., "Speaker 1 & Speaker 2")
                        # This handles "talking over each other" scenarios clearly
                        labels = [s[1] for s in active_speakers[:2]]
                        current_label = " & ".join(set(labels)) # set() removes duplicates just in case

                    # Format timestamp as MM:SS
                    start_min, start_sec = divmod(int(segment.start), 60)
                    end_min, end_sec = divmod(int(segment.end), 60)
                    timestamp = f"{start_min:02d}:{start_sec:02d}-{end_min:02d}:{end_sec:02d}"
                    
                    response_text += f"[{timestamp}] [{current_label}]: {segment.text.strip()}\n"
                
                return response_text

            except Exception as e:
                print(f"Error in processing thread: {e}")
                return None
            finally:
                if os.path.exists(wav_filename):
                    os.remove(wav_filename)
                # Cleanup vocals temp file if it exists
                vocals_temp = f"{current_temp_file}_vocals.wav"
                if os.path.exists(vocals_temp):
                    os.remove(vocals_temp)
                # Ensure cleanup here as well
                gc.collect()
                if USING_CUDA:
                    torch.cuda.empty_cache()

        async def process_current_buffer():
            # If a process is already running, skip this beat to prevent lag buildup
            if processing_lock.locked():
                print("Skipping frame (Processing busy)...")
                return

            async with processing_lock:
                print("Processing audio...")
                
                # 1. Snapshot the file so we don't fight with the writer
                snapshot_filename = f"snapshot_{os.urandom(4).hex()}.webm"
                try:
                    # quick copy
                    shutil.copy(temp_filename, snapshot_filename)
                    
                    # 2. Run Heavy ML in Thread
                    response_text = await asyncio.to_thread(blocking_audio_processing, snapshot_filename)

                    # 3. Send Result
                    if response_text:
                        print(f"Found speech: {len(response_text)} chars")
                        await websocket.send_text(response_text)
                    else:
                        print(".") # Pulse
                
                finally:
                    if os.path.exists(snapshot_filename):
                        os.remove(snapshot_filename)

        while True:
            # 1. Receive Message (Text or Bytes)
            message = await websocket.receive()
            
            if "bytes" in message:
                data = message["bytes"]
                
                # 2. Append to file
                with open(temp_filename, "ab") as f:
                    f.write(data)

            elif "text" in message and message["text"] == "STOP":
                print("End of stream received. Final processing...")
                try: 
                    await process_current_buffer()
                except asyncio.CancelledError:
                    print("Processing was cancelled (Client disconnected?).")
                break

    except WebSocketDisconnect:
        print("Client disconnected")
        if os.path.exists(temp_filename):
            os.remove(temp_filename)