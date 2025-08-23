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
const SAMPLE_RATE = 16000; // Lower sample rate for simpler encoding

// --- State ---
let isRecording = false;
let isPlaying = false;
let audioContext, microphone, audioProcessorNode;
let map, userMarker, playbackMarker;
let geoToBounds = null; // Geographic bounds for canvas mapping

// Simplified trail data
let trailData = []; // Array of {lat, lng, timestamp, audioSamples, canvasX, canvasY}
let canvasTrailPath = []; // For drawing the visual trail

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
        audioContext = new (window.AudioContext || window.webkitAudioContext)({ 
            sampleRate: SAMPLE_RATE 
        });
    }
    if (audioContext.state === 'suspended') {
        await audioContext.resume();
    }
    
    const stream = await navigator.mediaDevices.getUserMedia({ 
        audio: { 
            sampleRate: SAMPLE_RATE,
            channelCount: 1 
        } 
    });
    microphone = audioContext.createMediaStreamSource(stream);
    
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
    
    // Convert to simpler format and trigger GPS update
    const audioSamples = Array.from(pcmData);
    getCurrentLocationAndStore(audioSamples);
}

// --- Simplified GPS and Storage ---
function getCurrentLocationAndStore(audioSamples) {
    navigator.geolocation.getCurrentPosition(position => {
        const { latitude, longitude } = position.coords;
        const timestamp = Date.now();
        
        userMarker.setLatLng([latitude, longitude]);
        map.panTo([latitude, longitude]);

        if (isRecording) {
            // Initialize canvas bounds on first point
            if (trailData.length === 0) {
                const boundsSize = 0.01; // 1km area
                geoToBounds = {
                    latMin: latitude - boundsSize / 2,
                    latMax: latitude + boundsSize / 2,
                    lngMin: longitude - boundsSize / 2,
                    lngMax: longitude + boundsSize / 2,
                };
            }
            
            const canvasPos = geoToCanvas(latitude, longitude);
            if (canvasPos) {
                // Store the data point
                const dataPoint = {
                    lat: latitude,
                    lng: longitude,
                    timestamp: timestamp,
                    audioSamples: audioSamples,
                    canvasX: Math.round(canvasPos.x),
                    canvasY: Math.round(canvasPos.y)
                };
                
                trailData.push(dataPoint);
                drawAudioToCanvas(dataPoint);
                
                // Draw visual trail on map
                if (trailData.length > 1) {
                    const lastPoint = trailData[trailData.length - 2];
                    L.polyline([
                        [lastPoint.lat, lastPoint.lng],
                        [latitude, longitude]
                    ], { color: '#FF0000', weight: 3 }).addTo(map);
                }
            }
        }
    }, error => {
        console.error("Geolocation error:", error);
        updateStatus("Error: Could not get location.");
    }, { enableHighAccuracy: true, timeout: 5000 });
}

function geoToCanvas(lat, lng) {
    if (!geoToBounds) return null;
    const x = ((lng - geoToBounds.lngMin) / (geoToBounds.lngMax - geoToBounds.lngMin)) * hiddenCanvas.width;
    const y = ((geoToBounds.latMax - lat) / (geoToBounds.latMax - geoToBounds.latMin)) * hiddenCanvas.height;
    return { x, y };
}

function drawAudioToCanvas(dataPoint) {
    const { audioSamples, canvasX, canvasY } = dataPoint;
    const strokeWidth = parseInt(strokeWidthInput.value, 10);
    
    // Create a simple vertical strip of pixels for this audio chunk
    const imageData = hiddenCtx.createImageData(strokeWidth, audioSamples.length);
    
    for (let i = 0; i < audioSamples.length; i++) {
        // Convert audio sample (-1 to 1) to grayscale (0 to 255)
        const sample = Math.max(-1, Math.min(1, audioSamples[i]));
        const grayValue = Math.round((sample + 1) * 127.5);
        
        // Fill the entire width of the stroke with this sample
        for (let x = 0; x < strokeWidth; x++) {
            const pixelIndex = (i * strokeWidth + x) * 4;
            imageData.data[pixelIndex] = grayValue;     // R
            imageData.data[pixelIndex + 1] = grayValue; // G  
            imageData.data[pixelIndex + 2] = grayValue; // B
            imageData.data[pixelIndex + 3] = 255;       // A
        }
    }
    
    // Draw at the GPS position
    hiddenCtx.putImageData(imageData, canvasX, canvasY);
    canvasTrailPath.push({x: canvasX, y: canvasY, width: strokeWidth, height: audioSamples.length});
}

// --- Simplified Playback ---
async function playTrail() {
    if (trailData.length === 0 || isPlaying) return;

    isPlaying = true;
    updateStatus("Playing trail...");
    startBtn.disabled = true;
    stopBtn.disabled = false;
    playBtn.disabled = true;
    strokeWidthInput.disabled = true;

    if (!audioContext || audioContext.state === 'closed') {
        audioContext = new (window.AudioContext || window.webkitAudioContext)({ 
            sampleRate: SAMPLE_RATE 
        });
    }

    // Reconstruct audio from trail data
    let allSamples = [];
    let timeOffset = 0;
    
    for (let i = 0; i < trailData.length; i++) {
        if (!isPlaying) break;
        
        const dataPoint = trailData[i];
        const { canvasX, canvasY, audioSamples, timestamp } = dataPoint;
        
        // Add timing gaps between chunks
        if (i > 0) {
            const timeDiff = (timestamp - trailData[i-1].timestamp) / 1000.0;
            const silenceSamples = Math.floor(timeDiff * SAMPLE_RATE) - audioSamples.length;
            if (silenceSamples > 0) {
                allSamples.push(...new Array(silenceSamples).fill(0));
            }
        }
        
        // Read audio data back from canvas to verify encoding
        const strokeWidth = parseInt(strokeWidthInput.value, 10);
        const imageData = hiddenCtx.getImageData(canvasX, canvasY, strokeWidth, audioSamples.length);
        
        const decodedSamples = [];
        for (let j = 0; j < audioSamples.length; j++) {
            // Read from first column of pixels
            const pixelIndex = j * strokeWidth * 4;
            const grayValue = imageData.data[pixelIndex]; // R channel
            const sample = (grayValue / 127.5) - 1; // Convert back to -1 to 1
            decodedSamples.push(sample);
        }
        
        allSamples.push(...decodedSamples);
    }
    
    if (!isPlaying) {
        stopRecording();
        return;
    }
    
    if (allSamples.length === 0) {
        updateStatus("No audio data to play");
        stopRecording();
        return;
    }
    
    // Create and play audio buffer
    const audioBuffer = audioContext.createBuffer(1, allSamples.length, SAMPLE_RATE);
    audioBuffer.copyToChannel(Float32Array.from(allSamples), 0);
    
    const source = audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.playbackRate.value = parseFloat(playbackSpeedSlider.value);
    source.connect(audioContext.destination);
    source.start();

    source.onended = () => {
        isPlaying = false;
        updateStatus("Playback finished.");
        playBtn.disabled = false;
        startBtn.disabled = false;
        stopBtn.disabled = true;
        strokeWidthInput.disabled = false;
        playbackMarker.setOpacity(0);
    };

    // Animate playback marker
    animatePlaybackMarker(source.playbackRate.value);
}

function animatePlaybackMarker(playbackRate) {
    if (!isPlaying || trailData.length === 0) return;
    
    const startTime = audioContext.currentTime;
    let currentIndex = 0;
    
    function updateMarker() {
        if (!isPlaying || currentIndex >= trailData.length) return;
        
        const elapsedTime = (audioContext.currentTime - startTime) * playbackRate;
        const targetTime = elapsedTime * 1000; // Convert to milliseconds
        
        // Find current position based on elapsed time
        while (currentIndex < trailData.length - 1 && 
               (trailData[currentIndex].timestamp - trailData[0].timestamp) < targetTime) {
            currentIndex++;
        }
        
        if (currentIndex < trailData.length) {
            const point = trailData[currentIndex];
            playbackMarker.setLatLng([point.lat, point.lng]).setOpacity(1);
            map.panTo([point.lat, point.lng]);
        }
        
        requestAnimationFrame(updateMarker);
    }
    
    updateMarker();
}

// --- UI and State Management ---
function updateStatus(text) {
    statusDiv.textContent = `Status: ${text}`;
}

function startRecording() {
    isRecording = true;
    trailData = [];
    canvasTrailPath = [];
    geoToBounds = null;

    // Clear map overlays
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
}

function stopRecording() {
    if (isPlaying) {
        isPlaying = false;
        if (audioContext && audioContext.state !== 'closed') {
            audioContext.close().then(() => audioContext = null);
        }
    }
    
    isRecording = false;
    stopAudio();
    
    startBtn.disabled = false;
    stopBtn.disabled = true;
    playBtn.disabled = trailData.length === 0;
    strokeWidthInput.disabled = false;
    updateStatus(trailData.length === 0 ? "Recording stopped. No data." : "Ready to play.");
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