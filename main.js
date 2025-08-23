import 'leaflet';

// --- DOM Elements ---
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const playBtn = document.getElementById('playBtn');
const statusDiv = document.getElementById('status');
const mapId = 'map';

// --- Constants ---
const MIN_FREQ = 100; // Hz
const MAX_FREQ = 1000; // Hz
const HUE_RANGE = 240; // Use a range of hues (e.g., blue to red)

// --- State ---
let isRecording = false;
let isPlaying = false;
let audioContext, analyser, microphone;
let map, userMarker, playbackMarker;
let recordedPath = []; // Array of {lat, lng, freq}
let currentPolylines = [];
let audioProcessorNode;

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
    analyser = audioContext.createAnalyser();
    analyser.fftSize = 2048;
    microphone.connect(analyser);

    // This processor will run in the background to analyze audio
    audioProcessorNode = audioContext.createScriptProcessor(analyser.fftSize, 1, 1);
    audioProcessorNode.onaudioprocess = analyzeAudio;
    analyser.connect(audioProcessorNode);
    audioProcessorNode.connect(audioContext.destination); // Connect to output to keep it alive
}

function stopAudio() {
    if (microphone) {
        microphone.mediaStream.getTracks().forEach(track => track.stop());
        microphone.disconnect();
        analyser.disconnect();
        audioProcessorNode.disconnect();
        microphone = null;
        analyser = null;
    }
}

function analyzeAudio() {
    if (!isRecording) return;
    const bufferLength = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);
    analyser.getByteFrequencyData(dataArray);

    let maxVal = -1;
    let maxIndex = -1;

    for (let i = 0; i < bufferLength; i++) {
        if (dataArray[i] > maxVal) {
            maxVal = dataArray[i];
            maxIndex = i;
        }
    }

    const dominantFreq = maxIndex * audioContext.sampleRate / analyser.fftSize;
    updateGeolocation(dominantFreq);
}


// --- Geolocation and Path Drawing ---
function updateGeolocation(freq) {
    navigator.geolocation.getCurrentPosition(position => {
        const { latitude, longitude } = position.coords;
        const latLng = { lat: latitude, lng: longitude };
        
        userMarker.setLatLng(latLng);
        if (isRecording) {
            map.panTo(latLng);
            const pathPoint = { ...latLng, freq };
            
            if (recordedPath.length > 0) {
                const lastPoint = recordedPath[recordedPath.length - 1];
                drawPathSegment(lastPoint, pathPoint);
            }
            recordedPath.push(pathPoint);
        }
    }, error => {
        console.error("Geolocation error:", error);
        updateStatus("Error: Could not get location.");
    }, { enableHighAccuracy: true });
}

function freqToColor(freq) {
    if (freq < MIN_FREQ) return `hsl(240, 100%, 50%)`; // Blue for low/no sound
    if (freq > MAX_FREQ) return `hsl(0, 100%, 50%)`; // Red for high sound
    
    const freqRatio = (freq - MIN_FREQ) / (MAX_FREQ - MIN_FREQ);
    const hue = HUE_RANGE - (freqRatio * HUE_RANGE); // 240 (blue) down to 0 (red)
    return `hsl(${hue}, 100%, 50%)`;
}

function drawPathSegment(startPoint, endPoint) {
    const color = freqToColor(endPoint.freq);
    const polyline = L.polyline([
        [startPoint.lat, startPoint.lng],
        [endPoint.lat, endPoint.lng]
    ], { color: color, weight: 5 }).addTo(map);
    currentPolylines.push(polyline);
}

// --- Playback ---
function playTrail() {
    if (recordedPath.length < 2 || isPlaying) return;
    
    isPlaying = true;
    updateStatus("Playing trail...");
    startBtn.disabled = true;
    stopBtn.disabled = true;
    playBtn.disabled = true;

    if (!audioContext) {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    const oscillator = audioContext.createOscillator();
    const gainNode = audioContext.createGain();
    oscillator.connect(gainNode);
    gainNode.connect(audioContext.destination);
    gainNode.gain.setValueAtTime(0, audioContext.currentTime);
    oscillator.start();
    
    let currentPointIndex = 0;
    playbackMarker.setLatLng([recordedPath[0].lat, recordedPath[0].lng]).setOpacity(1);
    map.panTo([recordedPath[0].lat, recordedPath[0].lng]);
    
    function animate() {
        if (currentPointIndex >= recordedPath.length || !isPlaying) {
            oscillator.stop();
            gainNode.gain.setValueAtTime(0, audioContext.currentTime);
            playbackMarker.setOpacity(0);
            isPlaying = false;
            updateStatus("Playback finished.");
            playBtn.disabled = recordedPath.length < 2;
            startBtn.disabled = false;
            return;
        }

        const point = recordedPath[currentPointIndex];
        playbackMarker.setLatLng([point.lat, point.lng]);
        map.panTo([point.lat, point.lng]);
        
        const freq = point.freq;
        if (freq > MIN_FREQ) {
            oscillator.frequency.setValueAtTime(freq, audioContext.currentTime);
            gainNode.gain.setValueAtTime(0.5, audioContext.currentTime);
        } else {
            gainNode.gain.setValueAtTime(0, audioContext.currentTime);
        }
        
        currentPointIndex++;
        setTimeout(animate, 200); // 200ms per step
    }
    
    animate();
}


// --- UI and State Management ---
function updateStatus(text) {
    statusDiv.textContent = `Status: ${text}`;
}

function startRecording() {
    isRecording = true;
    recordedPath = [];
    currentPolylines.forEach(pl => map.removeLayer(pl));
    currentPolylines = [];

    startBtn.disabled = true;
    stopBtn.disabled = false;
    playBtn.disabled = true;
    updateStatus("Recording...");
    
    setupAudio().catch(err => {
        console.error("Audio setup failed:", err);
        updateStatus("Error: Mic access denied.");
        stopRecording();
    });
    // Start polling location immediately
    updateGeolocation(0); 
}

function stopRecording() {
    isRecording = false;
    isPlaying = false; // Also stops playback if it was running
    
    stopAudio();
    
    startBtn.disabled = false;
    stopBtn.disabled = true;
    playBtn.disabled = recordedPath.length < 2;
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
    // Initial location fetch to center map
    navigator.geolocation.getCurrentPosition(position => {
        const { latitude, longitude } = position.coords;
        map.setView([latitude, longitude], 16);
        userMarker.setLatLng([latitude, longitude]);
    });
};

