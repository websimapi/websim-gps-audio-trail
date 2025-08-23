import 'leaflet';

// --- DOM Elements ---
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const playBtn = document.getElementById('playBtn');
const playbackSpeedSlider = document.getElementById('playbackSpeed');
const strokeWidthInput = document.getElementById('strokeWidth');
const statusDiv = document.getElementById('status');
const mapId = 'map';
const hiddenCanvas = document.getElementById('hiddenCanvas');
const hiddenCtx = hiddenCanvas.getContext('2d', { willReadFrequently: true });

// --- Constants ---
const AUDIO_BUFFER_SIZE = 4096; // Must be a power of 2
const HEADER_PIXELS = 4; // Reserve pixels for metadata

// --- State ---
let isRecording = false;
let isPlaying = false;
let audioContext, microphone, audioProcessorNode;
let map, userMarker, playbackMarker;

// Path and Canvas data
let recordedPath = []; // Array of {lat, lng, timestamp}
let audioDataChunks = 0; // Count of audio chunks saved
let lastCanvasPosition = null; // {x, y, angle} for drawing on canvas
let geoToBounds = null; // To map GPS coordinates to canvas pixels

// --- Map Initialization ---
function initMap() {
    map = L.map(mapId).setView([51.505, -0.09], 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '© OpenStreetMap contributors'
    }).addTo(map);

    userMarker = L.circleMarker([0, 0], { radius: 8, color: 'blue', fillColor: '#30f', fillOpacity: 0.8 }).addTo(map);
    playbackMarker = L.marker([0, 0], { opacity: 0 }).addTo(map);
}

// --- Audio Data Encoding/Decoding ---

// Use a shared ArrayBuffer to easily convert between Float32 and Uint8 arrays
const float32Buffer = new ArrayBuffer(4);
const float32View = new Float32Array(float32Buffer);
const uint8View = new Uint8ClampedArray(float32Buffer);

function encodeFloat32(value) {
    float32View[0] = value;
    return [uint8View[0], uint8View[1], uint8View[2], uint8View[3]]; // R, G, B, A
}

function decodeFloat32(r, g, b, a) {
    uint8View[0] = r;
    uint8View[1] = g;
    uint8View[2] = b;
    uint8View[3] = a;
    return float32View[0];
}

// --- Audio Handling ---
async function setupAudio() {
    if (!audioContext) {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioContext.state === 'suspended') {
        await audioContext.resume();
    }
    
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    microphone = audioContext.createMediaStreamSource(stream);
    
    // Using createScriptProcessor for broad compatibility. AudioWorklet is the modern replacement.
    audioProcessorNode = audioContext.createScriptProcessor(AUDIO_BUFFER_SIZE, 1, 1);
    audioProcessorNode.onaudioprocess = processAudio;
    
    microphone.connect(audioProcessorNode);
    audioProcessorNode.connect(audioContext.destination); // Connect to output to keep the process running
}

function stopAudio() {
    if (microphone) {
        microphone.mediaStream.getTracks().forEach(track => track.stop());
        microphone.disconnect();
        audioProcessorNode.disconnect();
        microphone = null;
    }
    if (audioContext && audioContext.state !== 'closed') {
        audioContext.close().then(() => audioContext = null);
    }
}

function processAudio(audioProcessingEvent) {
    if (!isRecording) return;

    const inputBuffer = audioProcessingEvent.inputBuffer;
    const pcmData = inputBuffer.getChannelData(0); // Raw Float32 audio samples

    // The audio data is now in pcmData. We'll draw it when GPS updates.
    // For now, we trigger a GPS read and pass the audio data along.
    updateGeolocation(pcmData);
}

// --- Geolocation and Path Drawing ---
function updateGeolocation(audioData) {
    navigator.geolocation.getCurrentPosition(position => {
        const { latitude, longitude } = position.coords;
        const latLng = { lat: latitude, lng: longitude, timestamp: position.timestamp };
        
        userMarker.setLatLng(latLng);

        if (isRecording) {
            map.panTo(latLng);
            
            if (recordedPath.length === 0) {
                 // Initialize canvas mapping bounds on the first point
                const boundsSize = 0.05; // Approx 5km area
                geoToBounds = {
                    latMin: latLng.lat - boundsSize / 2,
                    latMax: latLng.lat + boundsSize / 2,
                    lngMin: latLng.lng - boundsSize / 2,
                    lngMax: latLng.lng + boundsSize / 2,
                };
                const canvasPos = geoToCanvas(latLng.lat, latLng.lng);
                lastCanvasPosition = {x: canvasPos.x, y: canvasPos.y, angle: 0};
            }
            
            drawOnCanvas(latLng, audioData);
            
            if (recordedPath.length > 0) {
                const lastPoint = recordedPath[recordedPath.length - 1];
                 L.polyline([
                    [lastPoint.lat, lastPoint.lng],
                    [latLng.lat, latLng.lng]
                ], { color: '#FF0000', weight: 3 }).addTo(map);
            }

            recordedPath.push(latLng);
        }
    }, error => {
        console.error("Geolocation error:", error);
        updateStatus("Error: Could not get location.");
    }, { enableHighAccuracy: true });
}

function geoToCanvas(lat, lng) {
    if (!geoToBounds) return null;
    const x = ((lng - geoToBounds.lngMin) / (geoToBounds.lngMax - geoToBounds.lngMin)) * hiddenCanvas.width;
    const y = ((geoToBounds.latMax - lat) / (geoToBounds.latMax - geoToBounds.latMin)) * hiddenCanvas.height;
    return { x, y };
}

function drawOnCanvas(currentLatLng, pcmData) {
    const startPos = lastCanvasPosition;
    const endPos = geoToCanvas(currentLatLng.lat, currentLatLng.lng);
    if (!startPos || !endPos) return;

    const dx = endPos.x - startPos.x;
    const dy = endPos.y - startPos.y;
    const distance = Math.sqrt(dx * dx + dy * dy);
    
    // Determine the angle for this segment. If standing still, use the last known angle.
    let angle = startPos.angle;
    if (distance > 0.1) { // Only update angle if moved significantly
        angle = Math.atan2(dy, dx);
    }
    
    const strokeWidth = parseInt(strokeWidthInput.value, 10);
    const numSamples = pcmData.length;
    const dataBlockHeight = Math.ceil((numSamples + HEADER_PIXELS) / strokeWidth);
    
    // Create an ImageData object for our audio data block
    const imageData = hiddenCtx.createImageData(strokeWidth, dataBlockHeight);
    
    // --- Encode Header ---
    // Pixel 0: Sample Rate
    const [r0, g0, b0, a0] = encodeFloat32(audioContext.sampleRate);
    imageData.data.set([r0, g0, b0, a0], 0);

    // Pixel 1: Timestamp (first part)
    const [r1, g1, b1, a1] = encodeFloat32(currentLatLng.timestamp);
     imageData.data.set([r1, g1, b1, a1], 4);
    
    // Pixels 2, 3: Reserved for future use (e.g., higher precision timestamp)
    
    // --- Encode Audio Data ---
    for (let i = 0; i < numSamples; i++) {
        const pixelIndex = (i + HEADER_PIXELS) * 4;
        const [r, g, b, a] = encodeFloat32(pcmData[i]);
        imageData.data[pixelIndex] = r;
        imageData.data[pixelIndex + 1] = g;
        imageData.data[pixelIndex + 2] = b;
        imageData.data[pixelIndex + 3] = a;
    }

    // Save the current drawing state
    hiddenCtx.save();
    
    // Position and rotate the canvas context to draw the data block
    hiddenCtx.translate(startPos.x, startPos.y);
    hiddenCtx.rotate(angle);
    
    // Draw the encoded data
    hiddenCtx.putImageData(imageData, 0, -dataBlockHeight / 2);

    // Restore the context to its original state
    hiddenCtx.restore();

    // Update lastCanvasPosition for the next block
    // We advance it along the current angle by the height of the block we just drew
    lastCanvasPosition.x += Math.cos(angle) * dataBlockHeight;
    lastCanvasPosition.y += Math.sin(angle) * dataBlockHeight;
    lastCanvasPosition.angle = angle;
    
    audioDataChunks++;
}

// --- Playback ---
async function playTrail() {
    if (recordedPath.length < 2 || isPlaying) return;

    isPlaying = true;
    updateStatus("Decoding and playing trail...");
    startBtn.disabled = true;
    stopBtn.disabled = false; // Allow stopping playback
    playBtn.disabled = true;
    strokeWidthInput.disabled = true;

    if (!audioContext || audioContext.state === 'closed') {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }

    let currentPathIndex = 0;
    let decodedSamples = [];
    let lastTimestamp = recordedPath[0].timestamp;
    
    // Reset canvas position for reading
    const firstPoint = geoToCanvas(recordedPath[0].lat, recordedPath[0].lng);
    let readPosition = {x: firstPoint.x, y: firstPoint.y, angle: 0};
    
    const strokeWidth = parseInt(strokeWidthInput.value, 10);

    for(let i = 0; i < audioDataChunks; i++) {
        if (!isPlaying) break; // Check if playback was stopped

        // --- Find correct position and angle on canvas ---
        // Find which path segment this audio chunk belongs to
        while(currentPathIndex < recordedPath.length - 2 && 
              recordedPath[currentPathIndex+1].timestamp < lastTimestamp) {
            currentPathIndex++;
        }
        
        const p1 = geoToCanvas(recordedPath[currentPathIndex].lat, recordedPath[currentPathIndex].lng);
        const p2 = geoToCanvas(recordedPath[currentPathIndex + 1].lat, recordedPath[currentPathIndex + 1].lng);
        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        
        let angle = readPosition.angle;
        if (Math.sqrt(dx*dx + dy*dy) > 0.1) {
            angle = Math.atan2(dy, dx);
        }
        
        // --- Read the data block ---
        hiddenCtx.save();
        hiddenCtx.translate(readPosition.x, readPosition.y);
        hiddenCtx.rotate(angle);

        // Read header first to get block height
        const headerData = hiddenCtx.getImageData(0, -strokeWidth / 2, strokeWidth, 2);
        const sampleRate = decodeFloat32(headerData.data[0], headerData.data[1], headerData.data[2], headerData.data[3]);
        const timestamp = decodeFloat32(headerData.data[4], headerData.data[5], headerData.data[6], headerData.data[7]);

        const dataBlockHeight = Math.ceil((AUDIO_BUFFER_SIZE + HEADER_PIXELS) / strokeWidth);
        const imageData = hiddenCtx.getImageData(0, -dataBlockHeight / 2, strokeWidth, dataBlockHeight);
        hiddenCtx.restore();

        // --- Decode and schedule audio ---
        const timeDiff = (timestamp - lastTimestamp) / 1000.0; // seconds
        const silenceSamples = Math.max(0, Math.floor(timeDiff * sampleRate) - AUDIO_BUFFER_SIZE);
        
        // Add silence to respect the original timing
        if (silenceSamples > 0) {
            decodedSamples.push(...new Float32Array(silenceSamples));
        }

        // Decode audio samples
        for (let j = 0; j < AUDIO_BUFFER_SIZE; j++) {
            const pixelIndex = (j + HEADER_PIXELS) * 4;
            const r = imageData.data[pixelIndex];
            const g = imageData.data[pixelIndex + 1];
            const b = imageData.data[pixelIndex + 2];
            const a = imageData.data[pixelIndex + 3];
            decodedSamples.push(decodeFloat32(r, g, b, a));
        }
        
        lastTimestamp = timestamp;

        // Update read position for the next block
        readPosition.x += Math.cos(angle) * dataBlockHeight;
        readPosition.y += Math.sin(angle) * dataBlockHeight;
        readPosition.angle = angle;
    }
    
    if (!isPlaying) { // If stopped during decoding
        stopRecording(); // Reset UI
        return;
    }
    
    updateStatus("Playing...");

    // Create an AudioBuffer and play it
    const audioBuffer = audioContext.createBuffer(1, decodedSamples.length, audioContext.sampleRate);
    audioBuffer.copyToChannel(Float32Array.from(decodedSamples), 0);
    
    const source = audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.playbackRate.value = parseFloat(playbackSpeedSlider.value);
    source.connect(audioContext.destination);
    source.start();

    source.onended = () => {
        isPlaying = false;
        updateStatus("Playback finished.");
        playBtn.disabled = recordedPath.length < 2;
        startBtn.disabled = false;
        stopBtn.disabled = true;
        strokeWidthInput.disabled = false;
        playbackMarker.setOpacity(0);
    };

    // Animate the playback marker
    let playbackStartTime = audioContext.currentTime;
    let currentSegment = 0;
    
    function animateMarker() {
        if (!isPlaying) return;
        
        const elapsedTime = (audioContext.currentTime - playbackStartTime) * source.playbackRate.value;
        const elapsedMillis = elapsedTime * 1000;
        
        // Find which path segment we should be on based on time
        while(currentSegment < recordedPath.length - 2 && 
              (recordedPath[currentSegment+1].timestamp - recordedPath[0].timestamp) < elapsedMillis) {
            currentSegment++;
        }
        
        const p1 = recordedPath[currentSegment];
        const p2 = recordedPath[currentSegment + 1];
        
        const segmentDuration = p2.timestamp - p1.timestamp;
        const timeIntoSegment = elapsedMillis - (p1.timestamp - recordedPath[0].timestamp);
        const progress = segmentDuration > 0 ? timeIntoSegment / segmentDuration : 0;
        
        const lat = p1.lat + (p2.lat - p1.lat) * progress;
        const lng = p1.lng + (p2.lng - p1.lng) * progress;
        
        playbackMarker.setLatLng([lat, lng]).setOpacity(1);
        map.panTo([lat, lng]);

        requestAnimationFrame(animateMarker);
    }
    animateMarker();
}

// --- UI and State Management ---
function updateStatus(text) {
    statusDiv.textContent = `Status: ${text}`;
}

function startRecording() {
    isRecording = true;
    recordedPath = [];
    audioDataChunks = 0;
    lastCanvasPosition = null;
    geoToBounds = null;

    // Clear map overlays if any
    map.eachLayer(layer => {
        if (layer instanceof L.Polyline) {
            map.removeLayer(layer);
        }
    });
    
    hiddenCtx.clearRect(0, 0, hiddenCanvas.width, hiddenCanvas.height);
    
    startBtn.disabled = true;
    stopBtn.disabled = false;
    playBtn.disabled = true;
    strokeWidthInput.disabled = true;
    updateStatus("Recording...");
    
    setupAudio().catch(err => {
        console.error("Audio setup failed:", err);
        updateStatus("Error: Mic access denied.");
        stopRecording();
    });
    // First geolocation call will be triggered by the first audio process event
}

function stopRecording() {
    if (isPlaying) {
        isPlaying = false; // This will stop decoding/playback loops
         if (audioContext && audioContext.state !== 'closed') {
            audioContext.close().then(() => audioContext = null);
        }
    }
    
    isRecording = false;
    stopAudio();
    
    startBtn.disabled = false;
    stopBtn.disabled = true;
    playBtn.disabled = recordedPath.length < 2;
    strokeWidthInput.disabled = false;
    updateStatus(recordedPath.length < 2 ? "Recording stopped. Path too short." : "Ready to play.");
}

// --- Event Listeners ---
startBtn.addEventListener('click', startRecording);
stopBtn.addEventListener('click', stopRecording);
playBtn.addEventListener('click', playTrail);

// --- Initialization ---
window.onload = () => {
    initMap();
    updateStatus("Ready. Grant location access.");
    navigator.geolocation.getCurrentPosition(position => {
        const { latitude, longitude } = position.coords;
        map.setView([latitude, longitude], 16);
        userMarker.setLatLng([latitude, longitude]);
        updateStatus("Ready to record.");
    }, () => {
        updateStatus("Could not get initial location.");
    }, { enableHighAccuracy: true });
};