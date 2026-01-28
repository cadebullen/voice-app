import "./index.css";
import fixWebmDuration from "fix-webm-duration";

let mediaRecord;
let audioChunks = [];
let audioContext;
let analyser;
let dataArray;
let source;
let startBtn;
let stopBtn;
let canvas;
let playback;
let canvasCtx;
let micStream;
let systemStream;
let socket;
let recordingStartTime;
let isRecordingPaused = false;

document.addEventListener("DOMContentLoaded", () => {
  // --- Audio Import (Drag & Drop) ---
  const importArea = document.getElementById("import-audio-area");
  const importInput = document.getElementById("import-audio-input");
  const importBtn = document.getElementById("import-audio-btn");
  const importFilename = document.getElementById("import-audio-filename");

  function handleAudioFile(file) {
    if (!file || !file.type.startsWith("audio/")) {
      importFilename.textContent = "Please select a valid audio file.";
      return;
    }
    importFilename.textContent = `Selected: ${file.name}`;
    // TODO: Send file to backend for transcription or process locally
    // Example: read as ArrayBuffer or Blob and handle as needed
    // const reader = new FileReader();
    // reader.onload = (e) => { ... };
    // reader.readAsArrayBuffer(file);
  }

  importBtn.addEventListener("click", () => {
    importInput.click();
  });
  importInput.addEventListener("change", (e) => {
    if (e.target.files && e.target.files[0]) {
      handleAudioFile(e.target.files[0]);
    }
  });
  importArea.addEventListener("dragover", (e) => {
    e.preventDefault();
    importArea.classList.add("dragover");
  });
  importArea.addEventListener("dragleave", (e) => {
    e.preventDefault();
    importArea.classList.remove("dragover");
  });
  importArea.addEventListener("drop", (e) => {
    e.preventDefault();
    importArea.classList.remove("dragover");
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleAudioFile(e.dataTransfer.files[0]);
    }
  });
  const micSelect = document.getElementById("micSelect");
  let availableMics = [];
  let selectedMicId = null;

  // Populate microphone selector
  function populateMicSelector() {
    navigator.mediaDevices.enumerateDevices().then((devices) => {
      availableMics = devices.filter((d) => d.kind === "audioinput");
      micSelect.innerHTML = "";
      availableMics.forEach((mic, idx) => {
        const option = document.createElement("option");
        option.value = mic.deviceId;
        option.textContent = mic.label || `Microphone ${idx + 1}`;
        micSelect.appendChild(option);
      });
      if (availableMics.length > 0) {
        selectedMicId = micSelect.value = availableMics[0].deviceId;
      }
    });
  }
  micSelect.addEventListener("change", () => {
    selectedMicId = micSelect.value;
  });
  populateMicSelector();
  navigator.mediaDevices.addEventListener("devicechange", populateMicSelector);
  // Keyboard shortcuts: Spacebar (pause/resume), Escape (stop)
  document.addEventListener("keydown", (e) => {
    // Ignore if focus is in an input, textarea, or content editable
    const active = document.activeElement;
    if (
      active &&
      (active.tagName === "INPUT" ||
        active.tagName === "TEXTAREA" ||
        active.isContentEditable)
    )
      return;

    // Spacebar: pause/resume
    if (e.code === "Space") {
      if (!startBtn.disabled && startBtn.innerText === "Start Recording")
        return; // Not recording
      const pauseBtn = document.getElementById("pauseBtn");
      if (pauseBtn && !pauseBtn.disabled) {
        pauseBtn.click();
        e.preventDefault();
      }
    }
    // Escape: stop
    if (e.code === "Escape") {
      if (!stopBtn.disabled) {
        stopBtn.click();
        e.preventDefault();
      }
    }
  });

  const recordingTimer = document.getElementById("recording-timer");
  let timerInterval = null;
  let pausedElapsed = 0;
  const recordingIndicator = document.getElementById("recording-indicator");

  function formatTimerTime(ms) {
    const totalSeconds = Math.floor(ms / 1000);
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  }

  function startRecordingTimer() {
    if (timerInterval) clearInterval(timerInterval);
    pausedElapsed = 0;
    recordingTimer.style.display = "block";
    if (recordingIndicator) recordingIndicator.style.display = "inline-block";
    function update() {
      if (!isRecordingPaused) {
        const elapsed = pausedElapsed + (Date.now() - recordingStartTime);
        recordingTimer.textContent = `Recording: ${formatTimerTime(elapsed)}`;
      }
    }
    update();
    timerInterval = setInterval(update, 500);
  }

  function pauseRecordingTimer() {
    // Store elapsed time so far and stop timer updates
    if (timerInterval) clearInterval(timerInterval);
    timerInterval = null;
    pausedElapsed += Date.now() - recordingStartTime;
  }

  function resumeRecordingTimer() {
    // Resume timer updates from pausedElapsed
    recordingStartTime = Date.now();
    if (timerInterval) clearInterval(timerInterval);
    function update() {
      if (!isRecordingPaused) {
        const elapsed = pausedElapsed + (Date.now() - recordingStartTime);
        recordingTimer.textContent = `Recording: ${formatTimerTime(elapsed)}`;
      }
    }
    update();
    timerInterval = setInterval(update, 500);
  }

  function stopRecordingTimer() {
    if (timerInterval) clearInterval(timerInterval);
    timerInterval = null;
    pausedElapsed = 0;
    recordingTimer.style.display = "none";
    recordingTimer.textContent = "Recording: 0:00";
    if (recordingIndicator) recordingIndicator.style.display = "none";
  }
  startBtn = document.getElementById("startBtn");
  stopBtn = document.getElementById("stopBtn");
  const pauseBtn = document.getElementById("pauseBtn");
  canvas = document.getElementById("audio-visualizer");
  playback = document.getElementById("audio-playback");
  canvasCtx = canvas.getContext("2d");

  const customPlayBtn = document.getElementById("custom-play-btn");
  const volumeSlider = document.getElementById("volume-slider");
  const transcriptBox = document.getElementById("transcript-box");
  const playbackControls = document.getElementById("playback-controls");
  const playbackSection = document.getElementById("playback-section");
  const playbackStatus = document.getElementById("playback-status");
  const transcriptSection = document.getElementById("transcript-section");
  const downloadBtn = document.getElementById("downloadBtn");
  const copyTranscriptBtn = document.getElementById("copyTranscriptBtn");
  const progressBar = document.getElementById("progress-bar");
  const currentTimeEl = document.getElementById("current-time");
  const durationEl = document.getElementById("duration");
  const speedSelect = document.getElementById("speed-select");
  const downloadAudioBtn = document.getElementById("download-audio-btn");

  let currentAudioBlob = null; // Store for download

  // Copy Transcript functionality
  if (copyTranscriptBtn) {
    copyTranscriptBtn.addEventListener("click", () => {
      const text = transcriptBox.textContent;
      if (!text) return;
      navigator.clipboard.writeText(text).then(() => {
        copyTranscriptBtn.textContent = "Copied!";
        setTimeout(() => {
          copyTranscriptBtn.textContent = "Copy Transcript";
        }, 1200);
      });
    });
  }

  // Download functionality
  downloadBtn.addEventListener("click", () => {
    const text = transcriptBox.textContent;
    if (!text) return;

    const blob = new Blob([text], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `transcript_${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  });

  // Custom Playback Controls
  customPlayBtn.addEventListener("click", () => {
    if (playback.paused) {
      playback.play();
      customPlayBtn.innerText = "⏸ Pause";
    } else {
      playback.pause();
      customPlayBtn.innerText = "▶ Play";
    }
  });

  playback.addEventListener("ended", () => {
    customPlayBtn.innerText = "▶ Play";
    // Update duration if it wasn't available before
    if (isFinite(playback.duration)) {
      durationEl.textContent = formatTime(playback.duration);
      progressBar.max = playback.duration;
    }
  });

  volumeSlider.addEventListener("input", (e) => {
    playback.volume = e.target.value;
  });

  // Format time as M:SS
  function formatTime(seconds) {
    if (isNaN(seconds) || !isFinite(seconds)) return "0:00";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  }

  // Update duration when audio loads
  playback.addEventListener("loadedmetadata", () => {
    if (isFinite(playback.duration)) {
      durationEl.textContent = formatTime(playback.duration);
      progressBar.max = playback.duration;
    }
  });

  // Also listen for durationchange in case metadata updates later
  playback.addEventListener("durationchange", () => {
    if (isFinite(playback.duration)) {
      durationEl.textContent = formatTime(playback.duration);
      progressBar.max = playback.duration;
    }
  });

  // When audio can play through, ensure duration is set
  playback.addEventListener("canplaythrough", () => {
    if (isFinite(playback.duration)) {
      durationEl.textContent = formatTime(playback.duration);
      progressBar.max = playback.duration;
    }
  });

  // Update progress bar smoothly using requestAnimationFrame
  let progressAnimationId = null;

  function updateProgress() {
    if (!playback.paused && !playback.ended) {
      progressBar.value = playback.currentTime;
      currentTimeEl.textContent = formatTime(playback.currentTime);
      // Update duration if it wasn't available before
      if (isFinite(playback.duration) && durationEl.textContent === "0:00") {
        durationEl.textContent = formatTime(playback.duration);
        progressBar.max = playback.duration;
      }
      progressAnimationId = requestAnimationFrame(updateProgress);
    }
  }

  // Start smooth progress updates when playing
  playback.addEventListener("play", () => {
    progressAnimationId = requestAnimationFrame(updateProgress);
  });

  // Stop animation when paused or ended
  playback.addEventListener("pause", () => {
    if (progressAnimationId) {
      cancelAnimationFrame(progressAnimationId);
      progressAnimationId = null;
    }
  });

  playback.addEventListener("ended", () => {
    if (progressAnimationId) {
      cancelAnimationFrame(progressAnimationId);
      progressAnimationId = null;
    }
    // Ensure slider goes to the end
    if (isFinite(playback.duration)) {
      progressBar.max = playback.duration;
      progressBar.value = playback.duration;
      durationEl.textContent = formatTime(playback.duration);
      currentTimeEl.textContent = formatTime(playback.duration);
    }
  });

  // Seek when user drags progress bar
  progressBar.addEventListener("input", (e) => {
    playback.currentTime = e.target.value;
  });

  // Playback speed control
  speedSelect.addEventListener("change", (e) => {
    playback.playbackRate = parseFloat(e.target.value);
  });

  // Download audio button
  downloadAudioBtn.addEventListener("click", () => {
    if (!currentAudioBlob) return;
    const url = URL.createObjectURL(currentAudioBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `recording_${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.webm`;
    a.click();
    URL.revokeObjectURL(url);
  });

  startBtn.addEventListener("click", async () => {
    try {
      startBtn.disabled = true;
      startBtn.innerText = "Initializing...";

      // Reset UI - hide sections until recording is done
      transcriptBox.textContent = "";
      playbackSection.classList.remove("visible");
      transcriptSection.classList.remove("visible");
      playbackControls.classList.remove("visible");
      playbackStatus.classList.remove("visible");

      // Connect to Python Server
      socket = new WebSocket("ws://localhost:8000/ws");

      socket.onopen = () => {
        console.log("WebSocket Connected");
        transcriptBox.textContent =
          "Recording... (Audio hidden until finished)\n";
      };

      socket.onmessage = (event) => {
        const text = event.data;
        // Server sends the full transcript history every time, so we replace instead of append
        transcriptBox.textContent = text;
        // Auto-scroll to bottom
        transcriptBox.scrollTop = transcriptBox.scrollHeight;

        // Show transcript section and playback controls when we get results
        transcriptSection.classList.add("visible");
        playbackSection.classList.add("visible");
        playbackStatus.classList.remove("visible");
        playbackControls.classList.add("visible");
      };

      socket.onerror = (error) => {
        console.error("WebSocket Error:", error);
        transcriptBox.textContent +=
          "\nError connecting to server. Is server.py running?\n";
      };

      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: selectedMicId ? { exact: selectedMicId } : undefined,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });

      console.log("Microphone access granted");

      const sources = await window.electronAPI.getSources();

      const mainScreen =
        sources.find(
          (s) => s.name === "Entire Screen" || s.name === "Screen 1",
        ) || sources[0];

      systemStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: "desktop",
            chromeMediaSourceId: mainScreen.id,
          },
        },
        video: {
          mandatory: {
            chromeMediaSource: "desktop",
            chromeMediaSourceId: mainScreen.id,
            minFrameRate: 1,
            maxFrameRate: 1,
            maxWidth: 2,
            maxHeight: 2,
          },
        },
      });
      console.log("System audio access granted");

      if (!audioContext) audioContext = new AudioContext();
      const destination = audioContext.createMediaStreamDestination();

      if (micStream.getAudioTracks().length > 0) {
        const micSource = audioContext.createMediaStreamSource(micStream);
        micSource.connect(destination);
      }

      if (systemStream.getAudioTracks().length > 0) {
        const sysSource = audioContext.createMediaStreamSource(systemStream);
        sysSource.connect(destination);
      }

      const combinedStream = destination.stream;

      setupVisualizer(combinedStream);

      mediaRecord = new MediaRecorder(combinedStream, {
        mimeType: "audio/webm;codecs=opus",
      });
      audioChunks = [];

      mediaRecord.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunks.push(event.data);
          // Send to Python Server if connected
          if (socket && socket.readyState === WebSocket.OPEN) {
            console.log("Sending chunk size:", event.data.size);
            socket.send(event.data);
          } else {
            console.warn(
              "Socket not sending. State:",
              socket ? socket.readyState : "null",
            );
          }
        }
      };

      mediaRecord.onstop = async () => {
        const audioBlob = new Blob(audioChunks, { type: "audio/webm" });

        // Calculate duration from recording time
        const duration = Date.now() - recordingStartTime;

        // Fix WebM duration metadata for proper seeking
        const fixedBlob = await fixWebmDuration(audioBlob, duration, {
          logger: false,
        });
        currentAudioBlob = fixedBlob; // Store for download
        const audioUrl = URL.createObjectURL(fixedBlob);
        playback.src = audioUrl;

        // UI State: Show playback immediately (doesn't need backend)
        playbackSection.classList.add("visible");
        playbackStatus.classList.remove("visible");
        playbackControls.classList.add("visible");

        // Transcript waits for backend
        transcriptSection.classList.add("visible");
        transcriptBox.textContent = "Transcribing audio... please wait...";

        if (socket && socket.readyState === WebSocket.OPEN) {
          // Send special STOP message to server to process the final bit of audio
          // Small delay to ensure the final 'dataavailable' event has time to send its payload
          setTimeout(() => {
            console.log("Sending STOP command...");
            socket.send("STOP");
          }, 1000);
        } else {
          // No backend connection - show message
          transcriptBox.textContent =
            "Server not connected. Audio playback available, but no transcript.";
        }
        micStream.getTracks().forEach((track) => track.stop());
        systemStream.getTracks().forEach((track) => track.stop());
        stopRecordingTimer();
        console.log("All streams stopped.");
      };

      // Start recording with 1000ms (1s) timeslices
      // Reduced from 2s to ensure the final chunk isn't too large/truncation-prone
      recordingStartTime = Date.now();
      pausedElapsed = 0;
      mediaRecord.start(1000);
      startRecordingTimer();

      stopBtn.disabled = false;
      pauseBtn.disabled = false;
      startBtn.innerText = "Recording...";
    } catch (err) {
      console.error("Error setting up audio:", err);
      alert(("Error: " + err.message) | "\n(Check console for details)");
      startBtn.disabled = false;
      startBtn.innerText = "Start Recording";
    }
  });

  // Pause/Resume recording
  pauseBtn.addEventListener("click", () => {
    if (mediaRecord && mediaRecord.state === "recording") {
      mediaRecord.pause();
      isRecordingPaused = true;
      pauseRecordingTimer();
      pauseBtn.innerText = "Resume";
      startBtn.innerText = "Paused";
      if (recordingIndicator) recordingIndicator.style.opacity = 0.3;
    } else if (mediaRecord && mediaRecord.state === "paused") {
      mediaRecord.resume();
      isRecordingPaused = false;
      resumeRecordingTimer();
      pauseBtn.innerText = "Pause";
      startBtn.innerText = "Recording...";
      if (recordingIndicator) recordingIndicator.style.opacity = 1;
    }
  });

  stopBtn.addEventListener("click", () => {
    if (mediaRecord && mediaRecord.state !== "inactive") {
      const confirmStop = window.confirm(
        "Are you sure you want to stop the recording?\nYour current recording will be finalized.",
      );
      if (!confirmStop) return;
      mediaRecord.stop();
    }
    stopRecordingTimer();
    if (recordingIndicator) recordingIndicator.style.opacity = 1;
    startBtn.disabled = false;
    stopBtn.disabled = true;
    pauseBtn.disabled = true;
    pauseBtn.innerText = "Pause";
    startBtn.innerText = "Start Recording";
  });
});

// find microphone
navigator.mediaDevices;

function setupVisualizer(stream) {
  if (!audioContext) audioContext = new AudioContext();

  source = audioContext.createMediaStreamSource(stream);
  analyser = audioContext.createAnalyser();
  source.connect(analyser);
  analyser.fftSize = 256;
  const bufferLength = analyser.frequencyBinCount;
  dataArray = new Uint8Array(bufferLength);
  drawVisualizer();
}

function drawVisualizer() {
  requestAnimationFrame(drawVisualizer);

  canvasCtx.fillStyle = "#333";
  canvasCtx.fillRect(0, 0, canvas.width, canvas.height);

  // Show flat line when paused
  if (isRecordingPaused) {
    return;
  }

  analyser.getByteFrequencyData(dataArray);
  const barWidth = (canvas.width / dataArray.length) * 2.5;
  let barHeight;
  let x = 0;

  for (let i = 0; i < dataArray.length; i++) {
    barHeight = dataArray[i] / 2;
    canvasCtx.fillStyle = `rgb(${barHeight + 100},50,50)`;
    canvasCtx.fillRect(x, canvas.height - barHeight, barWidth, barHeight);
    x += barWidth + 1;
  }
}
