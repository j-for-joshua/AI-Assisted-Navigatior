/*
 * ar.js — AR wayfinding view.
 *
 * Flow:
 *   1. Load the destination building.
 *   2. Get the route as an ordered list of path nodes (the A* result):
 *        - from sessionStorage when opened from the map's camera button
 *          (so AR follows exactly the route that was highlighted), or
 *        - from /api/directions/from-point using the user's first GPS fix.
 *   3. A NavigationSession (ar-nav.js) decides which node is "next". The ground
 *      arrow points at it, a beacon stands on it, and when the user is within
 *      8 m it moves on to the following node, until the destination.
 *   4. If the user wanders off the route the route is rebuilt from where they
 *      stand and a "Route updated" notice is shown.
 *
 * Needs ar-nav.js and ar-components.js (loaded in <head>) and ICON_BASE (ar.html).
 */

const arTargetName = document.getElementById('arTargetName');
const arTargetDist = document.getElementById('arTargetDist');
const arNextLine   = document.getElementById('arNextLine');
const arBanner     = document.getElementById('arBanner');
const arDebug      = document.getElementById('arDebug');
const arStartBtn   = document.getElementById('arStart');
const arScene      = document.querySelector('a-scene');
const arDestMarker = document.getElementById('arDestMarker');
const arNodeBeacon = document.getElementById('arNodeBeacon');
const arArrow      = document.getElementById('arArrow');

const params          = new URLSearchParams(window.location.search);
const DEST_ID         = params.get('to') || params.get('id');   // ?id= is the old "View in AR" link
const USE_SAVED_ROUTE = params.get('route') === '1';            // set by the map's camera button
const DEBUG           = params.get('debug') === '1';

const SAVED_ROUTE_KEY        = 'arRoute';
const SAVED_ROUTE_MAX_AGE_MS = 30 * 60 * 1000;
const REROUTE_COOLDOWN_MS    = 15000;

// Same category -> icon mapping the map uses for its building markers
const GLYPH_ICONS = {
  academic:       'glyph-academic.svg',
  faculty:        'glyph-faculty.svg',
  administrative: 'glyph-administrative.svg',
  facility:       'glyph-facility.svg',
  building:       'glyph-building.svg',
  department:     'glyph-department.svg',
};

let destination        = null;
let session            = null;      // ARNav.NavigationSession
let started            = false;
let lastFix            = null;
let routeRequestActive = false;
let rerouting          = false;
let lastRerouteAt      = -Infinity;
let beaconIndex        = -1;
let arrivedShown       = false;
let destMarkerEl       = null;
let beaconEl           = null;
let bannerTimer        = null;


// ── Small UI helpers ──────────────────────────────────────────────────────

function showBanner(message, kind, durationMs) {
  arBanner.textContent = message;
  arBanner.className = 'ar-banner' + (kind === 'success' ? ' ar-banner-success' : '');
  arBanner.hidden = false;
  clearTimeout(bannerTimer);
  if (durationMs !== 0) {
    bannerTimer = setTimeout(() => { arBanner.hidden = true; }, durationMs || 4000);
  }
}

function createEntity(attributes, parent) {
  const el = document.createElement('a-entity');
  Object.keys(attributes).forEach(name => el.setAttribute(name, attributes[name]));
  if (parent) parent.appendChild(el);
  return el;
}

function setScale(el, factor) {
  if (el) el.setAttribute('scale', `${factor} ${factor} ${factor}`);
}


// ── Loading the destination and the route ─────────────────────────────────

async function loadDestination() {
  if (!DEST_ID) {
    arTargetName.textContent = 'No destination set';
    arTargetDist.textContent = '';
    return false;
  }
  try {
    const buildings = await fetch('/api/buildings').then(r => r.json());
    destination = buildings.find(b => b.id == DEST_ID);
  } catch (err) {
    console.error('Failed to load building:', err);
    arTargetName.textContent = 'Could not load destination';
    arTargetDist.textContent = '';
    return false;
  }
  if (!destination) {
    arTargetName.textContent = 'Building not found';
    arTargetDist.textContent = '';
    return false;
  }
  arTargetName.textContent = destination.name;
  return true;
}

/** The route the map highlighted, if the map's camera button put one in sessionStorage. */
function readSavedRoute() {
  if (!USE_SAVED_ROUTE) return null;
  try {
    const saved = JSON.parse(sessionStorage.getItem(SAVED_ROUTE_KEY) || 'null');
    if (!saved || String(saved.to) !== String(DEST_ID)) return null;
    if (Date.now() - saved.savedAt > SAVED_ROUTE_MAX_AGE_MS) return null;
    return ARNav.buildRouteNodes(saved.waypoints, destination);
  } catch (err) {
    return null;
  }
}

/** Ask the server for a route from the user's current position to the destination. */
async function fetchRouteFrom(fix) {
  const url = `/api/directions/from-point?lat=${fix.lat}&lng=${fix.lng}&to=${destination.id}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error('Route request failed: ' + response.status);
  const data = await response.json();
  return {
    nodes:  ARNav.buildRouteNodes(data.waypoints, destination),
    method: data.method,
  };
}

function startSession(nodes) {
  session      = new ARNav.NavigationSession(nodes);
  beaconIndex  = -1;
  arrivedShown = false;
  arArrow.setAttribute('visible', 'true');
}


// ── Scene objects ─────────────────────────────────────────────────────────

/** Draw the building's own map icon to a canvas so it stays sharp when scaled up in AR. */
function renderIconCanvas(src) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.id     = 'arDestIcon';
      canvas.width  = 256;
      canvas.height = 360;
      const ctx = canvas.getContext && canvas.getContext('2d');
      if (!ctx) { resolve(null); return; }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.style.display = 'none';
      document.body.appendChild(canvas);
      resolve(canvas);
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

async function placeDestinationMarker() {
  const iconFile   = GLYPH_ICONS[destination.category] || GLYPH_ICONS.facility;
  const iconCanvas = await renderIconCanvas(ICON_BASE + iconFile);

  destMarkerEl = createEntity({
    'gps-new-entity-place': `latitude: ${destination.latitude}; longitude: ${destination.longitude};`,
    'face-camera': '',
  }, arDestMarker);

  // The pin (same artwork as the map marker). Falls back to a plain green card if the icon fails.
  createEntity({
    geometry: 'primitive: plane; width: 1.8; height: 2.53',
    material: iconCanvas
      ? 'src: #arDestIcon; transparent: true; shader: flat; side: double; alphaTest: 0.05'
      : 'color: #16a34a; shader: flat; side: double',
    position: '0 3.2 0',
  }, destMarkerEl);

  // Name label under the pin
  createEntity({
    geometry: 'primitive: plane; width: 4.4; height: 0.7',
    material: 'color: #0f172a; opacity: 0.85; shader: flat; side: double',
    position: '0 1.45 0',
  }, destMarkerEl);
  createEntity({
    // An object (not a "key: value;" string) so names containing ; or : cannot break the parsing
    text:     { value: destination.name, align: 'center', color: '#ffffff', width: 8, wrapCount: 28 },
    position: '0 1.45 0.01',
  }, destMarkerEl);
}

/** A beacon standing on the next path node. Rebuilt each time the target node changes. */
function showNodeBeacon(node, index) {
  clearNodeBeacon();
  beaconIndex = index;

  beaconEl = createEntity({
    'gps-new-entity-place': `latitude: ${node.lat}; longitude: ${node.lng};`,
  }, arNodeBeacon);

  // Light beam
  createEntity({
    geometry: 'primitive: cylinder; radius: 0.12; height: 4',
    material: 'color: #f59e0b; shader: flat; opacity: 0.75',
    position: '0 0.4 0',
  }, beaconEl);

  // Pulsing ring on the ground
  createEntity({
    geometry:  'primitive: torus; radius: 0.9; radiusTubular: 0.07',
    material:  'color: #f59e0b; shader: flat',
    rotation:  '-90 0 0',
    position:  '0 -1.4 0',
    animation: 'property: scale; from: 1 1 1; to: 1.3 1.3 1.3; dir: alternate; dur: 800; loop: true; easing: easeInOutSine',
  }, beaconEl);
}

function clearNodeBeacon() {
  while (arNodeBeacon.firstChild) arNodeBeacon.removeChild(arNodeBeacon.firstChild);
  beaconEl    = null;
  beaconIndex = -1;
}


// ── Reacting to each GPS fix ──────────────────────────────────────────────

function renderHud(state) {
  if (state.arrived) {
    arTargetDist.textContent = 'You have arrived';
    arNextLine.textContent   = '';
    return;
  }
  arTargetDist.textContent = `${ARNav.formatDistance(state.remainingMeters)} to go`;

  const label = state.isLastNode
    ? destination.name
    : (state.target.name || `Point ${state.index + 1} of ${state.totalNodes}`);
  arNextLine.textContent = `Next: ${label} · ${ARNav.formatDistance(state.distanceToTarget)}`;
}

/** Compass direction the camera is facing (debug overlay only). */
function currentHeading() {
  const camera = arScene && arScene.camera;
  if (!camera || !window.AFRAME) return null;
  const dir = new AFRAME.THREE.Vector3();
  camera.getWorldDirection(dir);
  return ARNav.normalizeDegrees(Math.atan2(dir.x, -dir.z) * 180 / Math.PI);
}

function renderDebug(state, fix) {
  if (!DEBUG) return;
  const heading = currentHeading();
  const lines = [
    `node        ${state.index + 1}/${state.totalNodes}  ${state.target.name || '(unnamed)'}`,
    `to node     ${state.distanceToTarget.toFixed(1)} m   remaining ${state.remainingMeters.toFixed(0)} m`,
    `bearing     ${state.bearing.toFixed(0)} deg`,
    `heading     ${heading === null ? 'n/a' : heading.toFixed(0) + ' deg'}`,
    `turn        ${heading === null ? 'n/a' : (((state.bearing - heading + 540) % 360) - 180).toFixed(0) + ' deg (+ = right)'}`,
    `gps         ${fix.lat.toFixed(6)}, ${fix.lng.toFixed(6)}  +/-${Math.round(fix.accuracy)} m`,
    `joined ${state.joined}  offRoute ${state.offRoute}  ignored ${state.ignored}`,
  ];
  arDebug.textContent = lines.join('\n');
}

function handleState(state, fix) {
  renderDebug(state, fix);
  if (state.ignored) return;            // GPS too inaccurate: keep showing what we had

  renderHud(state);

  if (state.arrived) {
    if (!arrivedShown) {
      arrivedShown = true;
      arArrow.setAttribute('visible', 'false');
      clearNodeBeacon();
      showBanner(`You have arrived at ${destination.name}`, 'success', 8000);
    }
    return;
  }

  // The destination pin already marks the last node, so the beacon is only for stops on the way.
  if (state.isLastNode) {
    clearNodeBeacon();
  } else if (state.index !== beaconIndex) {
    showNodeBeacon(state.target, state.index);
  }

  arArrow.setAttribute('nav-arrow', 'bearing', state.bearing);
  setScale(beaconEl, ARNav.scaleForDistance(state.distanceToTarget));
  setScale(destMarkerEl, ARNav.scaleForDistance(
    ARNav.distanceMeters(fix, { lat: destination.latitude, lng: destination.longitude })
  ));

  if (state.offRoute) reroute(fix);
}

async function onPosition(position) {
  const fix = {
    lat:      position.coords.latitude,
    lng:      position.coords.longitude,
    accuracy: position.coords.accuracy,
  };
  lastFix = fix;

  // No route yet (opened without the map's saved route): build one from the first fix.
  if (!session) {
    if (routeRequestActive) return;
    routeRequestActive = true;
    try {
      const route = await fetchRouteFrom(fix);
      startSession(route.nodes);
      if (route.method !== 'astar') {
        showBanner('No mapped path from here. Pointing straight at the building.', null, 5000);
      }
    } catch (err) {
      console.error('Route request failed:', err);
      startSession(ARNav.buildRouteNodes([], destination));
      showBanner('Could not load the walking route. Pointing straight at the building.', null, 5000);
    } finally {
      routeRequestActive = false;
    }
  }

  handleState(session.update(fix), fix);
}

function onPositionError(err) {
  console.error('Geolocation error:', err.code, err.message);
  const messages = {
    1: 'Location permission denied. AR needs your location.',
    2: 'Position unavailable. Try moving outdoors.',
    3: 'Location timed out. Still trying…',
  };
  showBanner(messages[err.code] || 'Could not get your location.', null, 5000);
}

/** The user left the route: build a new one from where they stand now. */
async function reroute(fix) {
  const now = Date.now();
  if (rerouting || now - lastRerouteAt < REROUTE_COOLDOWN_MS) return;
  rerouting     = true;
  lastRerouteAt = now;
  try {
    const route = await fetchRouteFrom(fix);
    startSession(route.nodes);
    showBanner('Route updated', null, 4000);
    handleState(session.update(lastFix || fix), lastFix || fix);
  } catch (err) {
    console.error('Re-route failed:', err);
    showBanner('Could not update the route. Keep heading toward the arrow.', null, 4000);
  } finally {
    rerouting = false;
  }
}


// ── Starting AR ───────────────────────────────────────────────────────────

function whenSceneReady() {
  if (!arScene || arScene.hasLoaded) return Promise.resolve();
  return new Promise(resolve => arScene.addEventListener('loaded', resolve, { once: true }));
}

async function beginNavigation() {
  if (started) return;
  started = true;
  arStartBtn.hidden = true;

  if (!(await loadDestination())) return;
  await whenSceneReady();
  await placeDestinationMarker();

  const savedNodes = readSavedRoute();
  if (savedNodes) startSession(savedNodes);

  if (!navigator.geolocation) {
    showBanner('This device does not support GPS.', null, 0);
    return;
  }
  navigator.geolocation.watchPosition(onPosition, onPositionError, {
    enableHighAccuracy: true,
    maximumAge:         1000,
    timeout:            15000,
  });
}

function needsOrientationPermission() {
  return typeof DeviceOrientationEvent !== 'undefined' &&
         typeof DeviceOrientationEvent.requestPermission === 'function';
}

/**
 * Android and desktop browsers need no permission, so AR starts by itself.
 * iPhones only allow the compass after a tap on the page that uses it. The
 * map's camera button already asks for it, so if that carried over we start
 * straight away; if not, one "Start AR" tap is shown.
 */
async function tryAutoStart() {
  if (!needsOrientationPermission()) {
    beginNavigation();
    return;
  }
  try {
    const permission = await DeviceOrientationEvent.requestPermission();
    if (permission === 'granted') {
      beginNavigation();
      return;
    }
  } catch (err) {
    // Not allowed without a tap: fall through to the button
  }
  arStartBtn.hidden = false;
}

arStartBtn.addEventListener('click', async () => {
  try {
    const permission = await DeviceOrientationEvent.requestPermission();
    if (permission !== 'granted') {
      arTargetName.textContent = 'Compass access denied. AR needs it to work.';
      return;
    }
  } catch (err) {
    console.error('Orientation permission error:', err);
  }
  beginNavigation();
});

document.getElementById('arBack').addEventListener('click', () => window.history.back());

arDebug.hidden = !DEBUG;
tryAutoStart();