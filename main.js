import 'leaflet';

// --- DOM Elements ---
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const playBtn = document.getElementById('playBtn');
const playbackSpeedSlider = document.getElementById('playbackSpeed');
const statusDiv = document.getElementById('status');
const mapId = 'map';
const hiddenCanvas = document.getElementById('hiddenCanvas');
const hiddenCtx = hiddenCanvas.getContext('2d', { willReadFrequently: true });

// --- Constants ---
const LOW_FREQ_BAND = [0, 255]; // Hz
const MID_FREQ_BAND = [256, 1500]; // Hz
const HIGH_FREQ_BAND = [1501, 5000]; // Hz
const STROKE_RADIUS = 15; // px on hidden canvas
const NUM_BINS = STROKE_RADIUS * 2; // Number of frequency bands to visualize in the stroke

// --- State ---
let isRecording = false;
let isPlaying = false;
let audioContext, analyser, microphone, audioProcessorNode;
let map, userMarker, playbackMarker;

// Path and Canvas data
let recordedPath = []; // Array of {lat, lng}
let currentPolylines = [];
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
    analyser.minDecibels = -90;
    analyser.maxDecibels = -10;
    analyser.smoothingTimeConstant = 0.5;
    microphone.connect(analyser);

    audioProcessorNode = audioContext.createScriptProcessor(2048, 1, 1);
    audioProcessorNode.onaudioprocess = analyzeAudio;
    microphone.connect(audioProcessorNode);
    audioProcessorNode.connect(audioContext.destination);
}

function stopAudio() {
    if (microphone) {
        microphone.mediaStream.getTracks().forEach(track => track.stop());
        microphone.disconnect();
        audioProcessorNode.disconnect();
        microphone = null;
    }
}

function analyzeAudio() {
    if (!isRecording) return;
    const bufferLength = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);
    analyser.getByteFrequencyData(dataArray);

    updateGeolocation(dataArray);
}

// --- Geolocation and Path Drawing ---
function updateGeolocation(audioData) {
    navigator.geolocation.getCurrentPosition(position => {
        const { latitude, longitude } = position.coords;
        const latLng = { lat: latitude, lng: longitude };
        
        userMarker.setLatLng(latLng);

        if (isRecording) {
            map.panTo(latLng);
            
            if (recordedPath.length > 0) {
                const lastPoint = recordedPath[recordedPath.length - 1];
                drawOnMap(lastPoint, latLng, audioData);
                drawOnCanvas(lastPoint, latLng, audioData);
            } else {
                const boundsSize = 0.05; // Approx 5km area
                geoToBounds = {
                    latMin: latLng.lat - boundsSize / 2,
                    latMax: latLng.lat + boundsSize / 2,
                    lngMin: latLng.lng - boundsSize / 2,
                    lngMax: latLng.lng + boundsSize / 2,
                };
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

function drawOnMap(startLatLng, endLatLng, audioData) {
    // Average color for the map polyline
    let r = 0, g = 0, b = 0;
    const step = Math.floor(audioData.length / NUM_BINS);
    for (let i = 0; i < NUM_BINS; i++) {
        const color = amplitudeToColor(audioData[i * step], i, NUM_BINS);
        r += color.r; g += color.g; b += color.b;
    }
    const avgColorStr = `rgb(${Math.round(r/NUM_BINS)}, ${Math.round(g/NUM_BINS)}, ${Math.round(b/NUM_BINS)})`;

    const polyline = L.polyline([
        [startLatLng.lat, startLatLng.lng],
        [endLatLng.lat, endLatLng.lng]
    ], { color: avgColorStr, weight: 5 }).addTo(map);
    currentPolylines.push(polyline);
}

function hslToRgb(h, s, l) {
    s /= 100; l /= 100;
    let c = (1 - Math.abs(2 * l - 1)) * s,
        x = c * (1 - Math.abs((h / 60) % 2 - 1)),
        m = l - c / 2,
        r = 0, g = 0, b = 0;
    if (0 <= h && h < 60) { r = c; g = x; b = 0; }
    else if (60 <= h && h < 120) { r = x; g = c; b = 0; }
    else if (120 <= h && h < 180) { r = 0; g = c; b = x; }
    else if (180 <= h && h < 240) { r = 0; g = x; b = c; }
    else if (240 <= h && h < 300) { r = x; g = 0; b = c; }
    else if (300 <= h && h < 360) { r = c; g = 0; b = x; }
    r = Math.round((r + m) * 255); g = Math.round((g + m) * 255); b = Math.round((b + m) * 255);
    return { r, g, b };
}

function amplitudeToColor(amplitude, index, total) {
    const hue = (index / total) * 280; // 0 (red) to 280 (violet/purple)
    const saturation = 90;
    const lightness = Math.max(10, (amplitude / 255) * 80); // Ensure it's not pure black
    return hslToRgb(hue, saturation, lightness);
}

function drawOnCanvas(startLatLng, endLatLng, dataArray) {
    const start = geoToCanvas(startLatLng.lat, startLatLng.lng);
    const end = geoToCanvas(endLatLng.lat, endLatLng.lng);
    if (!start || !end) return;

    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const distance = Math.sqrt(dx * dx + dy * dy);
    if (distance < 0.1) return;

    const angle = Math.atan2(dy, dx);
    const perpAngle = angle + Math.PI / 2;

    const step = Math.floor(analyser.frequencyBinCount / NUM_BINS);

    for (let i = 0; i < NUM_BINS; i++) {
        const binIndex = i * step;
        const amplitude = dataArray[binIndex] || 0;
        const color = amplitudeToColor(amplitude, i, NUM_BINS);
        
        const offset = i - STROKE_RADIUS;

        const startX = start.x + Math.cos(perpAngle) * offset;
        const startY = start.y + Math.sin(perpAngle) * offset;
        const endX = end.x + Math.cos(perpAngle) * offset;
        const endY = end.y + Math.sin(perpAngle) * offset;

        hiddenCtx.beginPath();
        hiddenCtx.moveTo(startX, startY);
        hiddenCtx.lineTo(endX, endY);
        hiddenCtx.strokeStyle = `rgb(${color.r},${color.g},${color.b})`;
        hiddenCtx.lineWidth = 1.5; // Slightly thicker lines to avoid gaps
        hiddenCtx.stroke();
    }
}

// --- Playback ---
class SpectrumSynth {
    constructor(audioCtx, numOscillators) {
        this.ctx = audioCtx;
        this.numOsc = numOscillators;
        this.oscs = [];
        const nyquist = audioCtx.sampleRate / 2;

        for (let i = 0; i < numOscillators; i++) {
            const freq = (i / numOscillators) * (nyquist * 0.8); // Cover 80% of audible spectrum

            const osc = this.ctx.createOscillator();
            const gain = this.ctx.createGain();
            osc.frequency.value = freq;
            gain.gain.value = 0;
            osc.connect(gain);
            gain.connect(this.ctx.destination);
            osc.start();
            this.oscs.push({ osc, gain });
        }
    }

    update(spectrum) { // spectrum is array of amplitudes [0, 255]
        const now = this.ctx.currentTime;
        for (let i = 0; i < this.numOsc; i++) {
            const amp = spectrum[i] / 255;
            // Use an exponential ramp for smoother volume changes
            this.oscs[i].gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, amp), now + 0.05);
        }
    }

    stop() {
        const now = this.ctx.currentTime;
        this.oscs.forEach(({ osc, gain }) => {
            gain.gain.cancelScheduledValues(now);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
            osc.stop(now + 0.3);
        });
    }
}

function playTrail() {
    if (recordedPath.length < 2 || isPlaying) return;
    
    isPlaying = true;
    updateStatus("Playing trail...");
    startBtn.disabled = true;
    stopBtn.disabled = false; // Allow stopping playback
    playBtn.disabled = true;
    playbackSpeedSlider.disabled = true;

    if (!audioContext || audioContext.state === 'closed') {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    const synth = new SpectrumSynth(audioContext, NUM_BINS);
    
    let currentPointIndex = 0;
    playbackMarker.setLatLng([recordedPath[0].lat, recordedPath[0].lng]).setOpacity(1);
    map.panTo([recordedPath[0].lat, recordedPath[0].lng]);
    
    function animate() {
        if (currentPointIndex >= recordedPath.length || !isPlaying) {
            synth.stop();
            playbackMarker.setOpacity(0);
            isPlaying = false;
            updateStatus("Playback finished.");
            playBtn.disabled = recordedPath.length < 2;
            startBtn.disabled = false;
            stopBtn.disabled = true;
            playbackSpeedSlider.disabled = false;
            return;
        }

        const point = recordedPath[currentPointIndex];
        playbackMarker.setLatLng([point.lat, point.lng]);
        
        const canvasPos = geoToCanvas(point.lat, point.lng);
        if (canvasPos) {
            const dx = (currentPointIndex > 0) ? point.lng - recordedPath[currentPointIndex - 1].lng : 1;
            const dy = (currentPointIndex > 0) ? point.lat - recordedPath[currentPointIndex - 1].lat : 0;
            const angle = Math.atan2(dy, dx);
            const perpAngle = angle + Math.PI / 2;

            const spectrum = [];
            for (let i = 0; i < NUM_BINS; i++) {
                const offset = i - STROKE_RADIUS;
                const x = canvasPos.x + Math.cos(perpAngle) * offset;
                const y = canvasPos.y + Math.sin(perpAngle) * offset;

                const pixelData = hiddenCtx.getImageData(Math.round(x), Math.round(y), 1, 1).data;
                const lightness = (pixelData[0] + pixelData[1] + pixelData[2]) / 3;
                spectrum.push(lightness);
            }
            synth.update(spectrum);
        }
        
        currentPointIndex++;
        const playbackSpeed = parseFloat(playbackSpeedSlider.value);
        setTimeout(animate, 200 / playbackSpeed);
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
    geoToBounds = null;
    
    hiddenCtx.clearRect(0, 0, hiddenCanvas.width, hiddenCanvas.height);
    hiddenCtx.fillStyle = '#0a0a0a'; // Near-black to avoid 0 values
    hiddenCtx.fillRect(0, 0, hiddenCanvas.width, hiddenCanvas.height);

    startBtn.disabled = true;
    stopBtn.disabled = false;
    playBtn.disabled = true;
    updateStatus("Recording...");
    
    setupAudio().catch(err => {
        console.error("Audio setup failed:", err);
        updateStatus("Error: Mic access denied.");
        stopRecording();
    });
    updateGeolocation([]);
}

function stopRecording() {
    if (isPlaying) { // If playing, stop playback
        isPlaying = false; // The animation loop will handle the rest
        updateStatus("Playback stopped.");
        return;
    }
    
    isRecording = false;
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
    hiddenCtx.fillStyle = 'black';
    hiddenCtx.fillRect(0, 0, hiddenCanvas.width, hiddenCanvas.height);

    updateStatus("Ready. Grant location access.");
    navigator.geolocation.getCurrentPosition(position => {
        const { latitude, longitude } = position.coords;
        map.setView([latitude, longitude], 16);
        userMarker.setLatLng([latitude, longitude]);
    }, () => {
        updateStatus("Could not get initial location.");
    }, { enableHighAccuracy: true });
};