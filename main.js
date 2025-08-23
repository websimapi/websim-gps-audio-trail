import 'leaflet';

// --- DOM Elements ---
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const playBtn = document.getElementById('playBtn');
const statusDiv = document.getElementById('status');
const mapId = 'map';
const hiddenCanvas = document.getElementById('hiddenCanvas');
const hiddenCtx = hiddenCanvas.getContext('2d', { willReadFrequently: true });

// --- Constants ---
const LOW_FREQ_BAND = [0, 255]; // Hz
const MID_FREQ_BAND = [256, 1500]; // Hz
const HIGH_FREQ_BAND = [1501, 5000]; // Hz

// --- State ---
let isRecording = false;
let isPlaying = false;
let audioContext, analyser, microphone, audioProcessorNode;
let map, userMarker, playbackMarker;

// Path and Canvas data
let recordedPath = []; // Array of {lat, lng}
let currentPolylines = [];
let geoToBounds = null; // To map GPS coordinates to canvas pixels
const STROKE_RADIUS = 15; // px on hidden canvas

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
    analyser.smoothingTimeConstant = 0.5;
    microphone.connect(analyser);

    // This processor will run in the background to analyze audio
    // A buffer size of 0 lets the browser pick the best one.
    audioProcessorNode = audioContext.createScriptProcessor(0, 1, 1);
    audioProcessorNode.onaudioprocess = analyzeAudio;
    microphone.connect(audioProcessorNode); // Connect microphone to processor
    audioProcessorNode.connect(audioContext.destination); // Connect processor to output
}

function stopAudio() {
    if (microphone) {
        microphone.mediaStream.getTracks().forEach(track => track.stop());
        microphone.disconnect();
        audioProcessorNode.disconnect();
        microphone = null;
    }
    // Don't disconnect analyser, it's connected to the processor which is now disconnected.
}

function analyzeAudio() {
    if (!isRecording) return;
    const bufferLength = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);
    analyser.getByteFrequencyData(dataArray);

    const color = audioToColor(dataArray, audioContext.sampleRate, analyser.fftSize);
    
    updateGeolocation(color);
}

function getFrequencyBandIndices(band, sampleRate, fftSize) {
    const [low, high] = band;
    const nyquist = sampleRate / 2;
    const lowIndex = Math.round(low / nyquist * (fftSize / 2));
    const highIndex = Math.round(high / nyquist * (fftSize / 2));
    return [lowIndex, highIndex];
}

function getAverageAmplitude(dataArray, startIndex, endIndex) {
    let sum = 0;
    for (let i = startIndex; i <= endIndex; i++) {
        sum += dataArray[i];
    }
    const avg = sum / (endIndex - startIndex + 1);
    return isNaN(avg) ? 0 : Math.min(255, avg * 2); // Amplify for better color
}

function audioToColor(dataArray, sampleRate, fftSize) {
    const [lowStart, lowEnd] = getFrequencyBandIndices(LOW_FREQ_BAND, sampleRate, fftSize);
    const [midStart, midEnd] = getFrequencyBandIndices(MID_FREQ_BAND, sampleRate, fftSize);
    const [highStart, highEnd] = getFrequencyBandIndices(HIGH_FREQ_BAND, sampleRate, fftSize);

    const r = getAverageAmplitude(dataArray, lowStart, lowEnd);
    const g = getAverageAmplitude(dataArray, midStart, midEnd);
    const b = getAverageAmplitude(dataArray, highStart, highEnd);

    return { r: Math.round(r), g: Math.round(g), b: Math.round(b) };
}

// --- Geolocation and Path Drawing ---
function updateGeolocation(color) {
    navigator.geolocation.getCurrentPosition(position => {
        const { latitude, longitude } = position.coords;
        const latLng = { lat: latitude, lng: longitude };
        
        userMarker.setLatLng(latLng);

        if (isRecording) {
            map.panTo(latLng);
            
            if (recordedPath.length > 0) {
                const lastPoint = recordedPath[recordedPath.length - 1];
                drawOnMap(lastPoint, latLng, color);
                drawOnCanvas(lastPoint, latLng, color);
            } else {
                // This is the first point. Set up the coordinate mapping.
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

function drawOnMap(startLatLng, endLatLng, color) {
    const colorStr = `rgb(${color.r}, ${color.g}, ${color.b})`;
    const polyline = L.polyline([
        [startLatLng.lat, startLatLng.lng],
        [endLatLng.lat, endLatLng.lng]
    ], { color: colorStr, weight: 5 }).addTo(map);
    currentPolylines.push(polyline);
}

function drawOnCanvas(startLatLng, endLatLng, color) {
    const start = geoToCanvas(startLatLng.lat, startLatLng.lng);
    const end = geoToCanvas(endLatLng.lat, endLatLng.lng);
    if (!start || !end) return;

    hiddenCtx.beginPath();
    hiddenCtx.moveTo(start.x, start.y);
    hiddenCtx.lineTo(end.x, end.y);
    hiddenCtx.lineWidth = STROKE_RADIUS * 2;
    hiddenCtx.strokeStyle = `rgb(${color.r}, ${color.g}, ${color.b})`;
    hiddenCtx.lineCap = 'round';
    hiddenCtx.stroke();

    // Also draw a circle at the end point to ensure continuous data
    hiddenCtx.beginPath();
    hiddenCtx.arc(end.x, end.y, STROKE_RADIUS, 0, Math.PI * 2);
    hiddenCtx.fillStyle = `rgb(${color.r}, ${color.g}, ${color.b})`;
    hiddenCtx.fill();
}

// --- Playback ---
function colorToAudio(oscBank, color) {
    const [oscLow, oscMid, oscHigh] = oscBank;

    // Map color channel intensity to gain (volume)
    const gainLow = color.r / 255;
    const gainMid = color.g / 255;
    const gainHigh = color.b / 255;

    const now = audioContext.currentTime;
    oscLow.gain.gain.linearRampToValueAtTime(gainLow, now + 0.05);
    oscMid.gain.gain.linearRampToValueAtTime(gainMid, now + 0.05);
    oscHigh.gain.gain.linearRampToValueAtTime(gainHigh, now + 0.05);
}

function createOscillatorBank() {
    if (!audioContext) {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    
    const createOsc = (freq) => {
        const osc = audioContext.createOscillator();
        const gain = audioContext.createGain();
        osc.frequency.value = freq;
        osc.connect(gain);
        gain.connect(audioContext.destination);
        gain.gain.value = 0;
        osc.start();
        return { osc, gain };
    };

    const oscLow = createOsc((LOW_FREQ_BAND[0] + LOW_FREQ_BAND[1]) / 2);
    const oscMid = createOsc((MID_FREQ_BAND[0] + MID_FREQ_BAND[1]) / 2);
    const oscHigh = createOsc((HIGH_FREQ_BAND[0] + HIGH_FREQ_BAND[1]) / 2);
    
    return [oscLow, oscMid, oscHigh];
}

function stopOscillatorBank(oscBank) {
    oscBank.forEach(({ osc, gain }) => {
        const now = audioContext.currentTime;
        gain.gain.linearRampToValueAtTime(0, now + 0.1);
        osc.stop(now + 0.2);
    });
}

function playTrail() {
    if (recordedPath.length < 2 || isPlaying) return;
    
    isPlaying = true;
    updateStatus("Playing trail...");
    startBtn.disabled = true;
    stopBtn.disabled = true;
    playBtn.disabled = true;

    const oscillatorBank = createOscillatorBank();
    
    let currentPointIndex = 0;
    playbackMarker.setLatLng([recordedPath[0].lat, recordedPath[0].lng]).setOpacity(1);
    map.panTo([recordedPath[0].lat, recordedPath[0].lng]);
    
    function animate() {
        if (currentPointIndex >= recordedPath.length || !isPlaying) {
            stopOscillatorBank(oscillatorBank);
            playbackMarker.setOpacity(0);
            isPlaying = false;
            updateStatus("Playback finished.");
            playBtn.disabled = recordedPath.length < 2;
            startBtn.disabled = false;
            stopBtn.disabled = true; // Stop should be disabled when not recording
            return;
        }

        const point = recordedPath[currentPointIndex];
        playbackMarker.setLatLng([point.lat, point.lng]);
        map.panTo([point.lat, point.lng]);
        
        const canvasPos = geoToCanvas(point.lat, point.lng);
        if (canvasPos) {
            const pixelData = hiddenCtx.getImageData(canvasPos.x, canvasPos.y, 1, 1).data;
            const color = { r: pixelData[0], g: pixelData[1], b: pixelData[2] };
            colorToAudio(oscillatorBank, color);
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
    
    // Clear and setup canvas
    hiddenCtx.clearRect(0, 0, hiddenCanvas.width, hiddenCanvas.height);
    hiddenCtx.fillStyle = 'black';
    hiddenCtx.fillRect(0, 0, hiddenCanvas.width, hiddenCanvas.height);
    hiddenCtx.globalCompositeOperation = 'lighter'; // Additive blending for overlaps

    startBtn.disabled = true;
    stopBtn.disabled = false;
    playBtn.disabled = true;
    updateStatus("Recording...");
    
    setupAudio().catch(err => {
        console.error("Audio setup failed:", err);
        updateStatus("Error: Mic access denied.");
        stopRecording();
    });
    // Start polling location immediately, color is irrelevant here
    updateGeolocation({ r: 0, g: 0, b: 0 }); 
}

function stopRecording() {
    isRecording = false;
    // If playback is running, stop it via isPlaying flag.
    if(isPlaying) isPlaying = false; 
    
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
    // Clear canvas on load
    hiddenCtx.fillStyle = 'black';
    hiddenCtx.fillRect(0, 0, hiddenCanvas.width, hiddenCanvas.height);

    updateStatus("Ready. Grant location access.");
    // Initial location fetch to center map
    navigator.geolocation.getCurrentPosition(position => {
        const { latitude, longitude } = position.coords;
        map.setView([latitude, longitude], 16);
        userMarker.setLatLng([latitude, longitude]);
    }, () => {
        updateStatus("Could not get initial location.");
    }, { enableHighAccuracy: true });
};