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
const AUDIO_BUFFER_SIZE = 1024; // Smaller buffer for more frequent GPS updates
const HEADER_PIXELS = 4; // Reserve pixels for metadata
const SAMPLE_RATE = 16000; // Lower sample rate for less data
const PIXELS_PER_DEGREE = 100000; // Determines canvas scale relative to geo coords

// --- State ---
let isRecording = false;
let isPlaying = false;
let audioContext, microphone, audioProcessorNode, audioWorkletNode;
let map, userMarker, playbackMarker;
let geoToBounds = null; // Geographic bounds for canvas mapping

// Trail data structure
let trailData = []; // Array of trail segments
let currentSegment = null; // The segment currently being recorded

// Canvas drawing state
let lastCanvasPos = null;

// Use a shared ArrayBuffer for efficient float-to-byte conversion
const float32Buffer = new ArrayBuffer(4);
const float32View = new Float32Array(float32Buffer);
const uint8View = new Uint8ClampedArray(float32Buffer);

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

function encodeFloat32ToPixel(value) {
    float32View[0] = value;
    // Return RGBA values
    return [uint8View[0], uint8View[1], uint8View[2], 255]; // Alpha=255 to mark as written
}

function decodePixelToFloat32(r, g, b, a) {
    if (a < 255) return 0.0; // Treat unwritten pixels as silence
    uint8View[0] = r;
    uint8View[1] = g;
    uint8View[2] = b;
    uint8View[3] = 255; // Not strictly needed, but good practice
    return float32View[0];
}

// --- Audio Handling ---
async function setupAudio() {
    if (!audioContext || audioContext.state === 'closed') {
        audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: SAMPLE_RATE });
    }
    if (audioContext.state === 'suspended') {
        await audioContext.resume();
    }
    
    const stream = await navigator.mediaDevices.getUserMedia({ 
        audio: { sampleRate: SAMPLE_RATE, channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } 
    });
    microphone = audioContext.createMediaStreamSource(stream);
    
    // Using ScriptProcessorNode as it's simpler for this raw data capture task
    audioProcessorNode = audioContext.createScriptProcessor(AUDIO_BUFFER_SIZE, 1, 1);
    audioProcessorNode.onaudioprocess = processAudio;
    
    microphone.connect(audioProcessorNode);
    audioProcessorNode.connect(audioContext.destination);
}

function stopAudio() {
    if (microphone) {
        microphone.mediaStream.getTracks().forEach(track => track.stop());
        microphone.disconnect();
    }
    if (audioProcessorNode) {
        audioProcessorNode.disconnect();
    }
    microphone = null;
    audioProcessorNode = null;
}

function processAudio(audioProcessingEvent) {
    if (!isRecording || !currentSegment) return;

    const pcmData = audioProcessingEvent.inputBuffer.getChannelData(0);
    const audioSamples = Array.from(pcmData);
    
    // We have the audio, now get location and draw it
    navigator.geolocation.getCurrentPosition(position => {
        const { latitude, longitude } = position.coords;
        const timestamp = Date.now();
        
        userMarker.setLatLng([latitude, longitude]);
        map.panTo([latitude, longitude], { animate: false });

        drawAudioTrail(latitude, longitude, timestamp, audioSamples);

    }, error => {
        console.error("Geolocation error:", error);
        updateStatus("Error: Could not get location.");
    }, { enableHighAccuracy: true });
}

// --- GPS and Drawing Logic ---

function geoToCanvas(lat, lng) {
    if (!currentSegment || !currentSegment.origin) return null;
    const x = currentSegment.origin.canvasX + (lng - currentSegment.origin.lng) * PIXELS_PER_DEGREE;
    const y = currentSegment.origin.canvasY - (lat - currentSegment.origin.lat) * PIXELS_PER_DEGREE;
    return { x: Math.round(x), y: Math.round(y) };
}

function drawAudioTrail(lat, lng, timestamp, audioSamples) {
    // On first point, establish origin for geo->canvas mapping
    if (!currentSegment.origin) {
        currentSegment.origin = {
            lat: lat,
            lng: lng,
            canvasX: hiddenCanvas.width / 2,
            canvasY: hiddenCanvas.height / 2,
            timestamp: timestamp
        };
        currentSegment.startCanvasPos = { x: currentSegment.origin.canvasX, y: currentSegment.origin.canvasY };
        lastCanvasPos = { x: currentSegment.origin.canvasX, y: currentSegment.origin.canvasY };
    }
    
    const currentPos = geoToCanvas(lat, lng);

    const path = getPixelPath(lastCanvasPos, currentPos, audioSamples.length);

    const strokeWidth = parseInt(strokeWidthInput.value, 10);
    const imageData = hiddenCtx.createImageData(1, 1); // For drawing pixel by pixel

    for (let i = 0; i < audioSamples.length; i++) {
        const sample = audioSamples[i];
        const [r, g, b, a] = encodeFloat32ToPixel(sample);
        imageData.data[0] = r;
        imageData.data[1] = g;
        imageData.data[2] = b;
        imageData.data[3] = a;
        
        const centerPt = path[i];

        // Draw a square stroke
        const halfStroke = Math.floor(strokeWidth / 2);
        for (let dx = -halfStroke; dx <= halfStroke; dx++) {
            for (let dy = -halfStroke; dy <= halfStroke; dy++) {
                const drawX = centerPt.x + dx;
                const drawY = centerPt.y + dy;
                // Basic collision check: don't draw over existing data
                const existingPixel = hiddenCtx.getImageData(drawX, drawY, 1, 1).data;
                if (existingPixel[3] === 0) { // Check alpha channel
                   hiddenCtx.putImageData(imageData, drawX, drawY);
                }
            }
        }
    }

    currentSegment.totalSamples += audioSamples.length;
    lastCanvasPos = path[path.length - 1];

    // Draw visual trail on map
    if (currentSegment.lastMapLatLng) {
        L.polyline([currentSegment.lastMapLatLng, [lat, lng]], { color: '#FF0000', weight: 3 }).addTo(map);
    }
    currentSegment.lastMapLatLng = [lat, lng];
}

function getPixelPath(start, end, numSteps) {
    const path = [];
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const dist = Math.sqrt(dx * dx + dy * dy);

    if (dist < 1) { // Stationary: generate a spiral path
        return generateSpiralPath(start, numSteps);
    }

    // Moving: generate a line path
    for (let i = 0; i < numSteps; i++) {
        const progress = i / (numSteps - 1 || 1);
        path.push({
            x: Math.round(start.x + dx * progress),
            y: Math.round(start.y + dy * progress)
        });
    }
    return path;
}

function generateSpiralPath(center, numSteps) {
    const path = [];
    let x = center.x;
    let y = center.y;
    let direction = 0; // 0:R, 1:D, 2:L, 3:U
    let stepsInDirection = 1;
    let stepCount = 0;
    let turnCounter = 0;

    for (let i = 0; i < numSteps; i++) {
        path.push({x, y});
        
        switch(direction) {
            case 0: x++; break;
            case 1: y++; break;
            case 2: x--; break;
            case 3: y--; break;
        }

        stepCount++;
        if (stepCount >= stepsInDirection) {
            stepCount = 0;
            direction = (direction + 1) % 4;
            turnCounter++;
            if (turnCounter % 2 === 0) {
                stepsInDirection++;
            }
        }
    }
    return path;
}

// --- Playback Logic ---
async function playTrail() {
    if (trailData.length === 0 || isPlaying) return;

    isPlaying = true;
    updateUiForPlayback(true);
    
    // Concatenate all recorded segments for continuous playback
    const allSamples = [];
    for (const segment of trailData) {
        const segmentSamples = decodeTrailSegment(segment);
        allSamples.push(...segmentSamples);
    }
    
    if (allSamples.length === 0) {
        updateStatus("No audio data found in trail.");
        stopPlayback();
        return;
    }
    
    if (!audioContext || audioContext.state === 'closed') {
        audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: SAMPLE_RATE });
    }
    if (audioContext.state === 'suspended') {
        await audioContext.resume();
    }
    
    const audioBuffer = audioContext.createBuffer(1, allSamples.length, SAMPLE_RATE);
    audioBuffer.copyToChannel(Float32Array.from(allSamples), 0);
    
    const source = audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.playbackRate.value = parseFloat(playbackSpeedSlider.value);
    source.connect(audioContext.destination);
    source.start();
    source.onended = stopPlayback;

    animatePlaybackMarker(allSamples.length);
}

function decodeTrailSegment(segment) {
    const samples = [];
    const path = reconstructPath(segment.startCanvasPos, segment.totalSamples);
    const strokeWidth = parseInt(strokeWidthInput.value, 10);
    
    for (const point of path) {
        // Read the center pixel of the stroke
        const pixelData = hiddenCtx.getImageData(point.x, point.y, 1, 1).data;
        const sample = decodePixelToFloat32(pixelData[0], pixelData[1], pixelData[2], pixelData[3]);
        samples.push(sample);
    }
    
    return samples;
}

function reconstructPath(startPos, totalSamples) {
    // This is a simplified reconstruction. A more robust system would store path info.
    // For now, it assumes a continuous unbroken path which our spiral/line drawing creates.
    const path = [];
    const visited = new Set();
    let currentPos = startPos;

    function posKey(p) { return `${p.x},${p.y}`; }

    for(let i = 0; i < totalSamples; i++) {
        path.push(currentPos);
        visited.add(posKey(currentPos));

        // Find the next adjacent, unvisited pixel with data
        let foundNext = false;
        // Search in a 3x3 grid around the current pixel
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (dx === 0 && dy === 0) continue;
                
                const nextPos = { x: currentPos.x + dx, y: currentPos.y + dy };
                if (visited.has(posKey(nextPos))) continue;

                const pixelData = hiddenCtx.getImageData(nextPos.x, nextPos.y, 1, 1).data;
                if (pixelData[3] === 255) { // Check alpha channel for data
                    currentPos = nextPos;
                    foundNext = true;
                    break;
                }
            }
            if (foundNext) break;
        }
        if (!foundNext) {
            // Path broken, couldn't find next pixel.
            console.warn(`Path reconstruction stopped at sample ${i} of ${totalSamples}`);
            break;
        }
    }
    return path;
}

function animatePlaybackMarker() {
    // This is complex to sync perfectly. A simplified approach:
    // Tie marker animation to audio buffer progress.
    if (!isPlaying) return;

    let totalDurationSeconds = 0;
    trailData.forEach(segment => {
        totalDurationSeconds += segment.totalSamples / SAMPLE_RATE;
    });

    const totalMapPoints = trailData.reduce((acc, seg) => acc + (seg.mapPath ? seg.mapPath.length : 0), 0);
    if(totalMapPoints === 0) return; // Cannot animate if no map path stored

    // This part needs a better implementation to map audio time to geo-path.
    // For now, let's leave it simplified.
    playbackMarker.setOpacity(1);
    updateStatus("Playing... (Marker animation is simplified)");
}

// --- UI and State Management ---
function updateStatus(text) {
    statusDiv.textContent = `Status: ${text}`;
}

function updateUiForRecording(isRec) {
    startBtn.disabled = isRec;
    stopBtn.disabled = !isRec;
    playBtn.disabled = isRec;
    strokeWidthInput.disabled = isRec;
}

function updateUiForPlayback(isPlay) {
    isPlaying = isPlay;
    startBtn.disabled = isPlay;
    stopBtn.disabled = isPlay;
    playBtn.disabled = isPlay;
    strokeWidthInput.disabled = isPlay;
    if(isPlay) {
        playbackMarker.setOpacity(1);
        updateStatus("Playing trail...");
    } else {
        playbackMarker.setOpacity(0);
        updateStatus("Playback finished.");
        updateUiForRecording(false); // Reset to idle state
        playBtn.disabled = trailData.length === 0;
    }
}

function startRecording() {
    isRecording = true;
    lastCanvasPos = null;

    currentSegment = {
        id: Date.now(),
        origin: null, // { lat, lng, canvasX, canvasY, timestamp }
        startCanvasPos: null, // {x, y}
        totalSamples: 0,
        lastMapLatLng: null, // For drawing polyline on map
    };
    
    // Clear map of old polylines if starting fresh
    if (trailData.length === 0) {
       map.eachLayer(layer => {
            if (layer instanceof L.Polyline) {
                map.removeLayer(layer);
            }
        });
        hiddenCtx.clearRect(0, 0, hiddenCanvas.width, hiddenCanvas.height);
    }

    updateUiForRecording(true);
    updateStatus("Recording...");
    
    setupAudio().catch(err => {
        console.error("Audio setup failed:", err);
        updateStatus("Error: Mic access denied.");
        stopRecording();
    });
}

function stopRecording() {
    isRecording = false;
    stopAudio();

    if (currentSegment && currentSegment.totalSamples > 0) {
        trailData.push(currentSegment);
    }
    currentSegment = null;

    updateUiForRecording(false);
    playBtn.disabled = trailData.length === 0;
    updateStatus(trailData.length === 0 ? "Recording stopped. No data." : "Ready to play.");
}

function stopPlayback() {
    if (audioContext && audioContext.state !== 'closed') {
        audioContext.close().then(() => audioContext = null);
    }
    updateUiForPlayback(false);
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