const GLYPH_ICONS = {
  academic:       'static/icons/glyph-academic.svg',
  faculty:        'static/icons/glyph-faculty.svg',
  administrative: 'static/icons/glyph-administrative.svg',
  facility:       'static/icons/glyph-facility.svg',
  building:       'static/icons/glyph-building.svg',
  department:     'static/icons/glyph-department.svg',
};

const CAT_COLORS = {
  academic:       '#5b8dee',
  faculty:        '#f5a623',
  administrative: '#3ecf8e',
  facility:       '#f56565',
  building:       '#9899a8',
  department:     '#f59e0b',
};

const DEFAULT_CENTER = { lat: 7.726715, lng: 8.560399};
const DEFAULT_ZOOM   = 17;
const sidebarSearch = document.getElementById('sidebarSearch');
const urlParams  = new URLSearchParams(window.location.search);
const FROM_LAT   = parseFloat(urlParams.get('fromlat'));
const FROM_LNG   = parseFloat(urlParams.get('fromlng'));
const hasFromLoc = !isNaN(FROM_LAT) && !isNaN(FROM_LNG);

function parseIdList(value) {
  return value
    ? value.split(',').map(Number).filter(id => Number.isInteger(id) && id > 0)
    : [];
}

const STOP_IDS = parseIdList(urlParams.get('stops'));
const REST_ROUTE_IDS = parseIdList(urlParams.get('rest_route'));
const REST_POINT_IDS = parseIdList(urlParams.get('rest_points'));
const HAS_REST_ROUTE = REST_ROUTE_IDS.length >= 2 && REST_POINT_IDS.length > 0;
const restPointToggle = document.getElementById('restPointToggle');
let multiRoutePolylines = [];
let restPointMarkers = [];
let showingRestPoints = false;

let map;
let markersById      = {};
let activeInfoWindow = null;
let routePolyline    = null;
let userMarker       = null;
let activeBldgId     = null;

// ── initMap — called by Google Maps API callback ──────────
function initMap() {
  map = new google.maps.Map(document.getElementById('map'), {
    center:            DEFAULT_CENTER,
    zoom:              DEFAULT_ZOOM,
    mapTypeId:         'satellite',
    mapId:             'cba0f345bbc76ac2a52f94c3',
    gestureHandling: 'greedy',
    disableDefaultUI:  false,
    zoomControl:       true,
    mapTypeControl:    false,
    streetViewControl: false,
    fullscreenControl: false,
    styles: [
      { featureType: 'poi',     stylers: [{ visibility: 'off' }] },
      { featureType: 'transit', stylers: [{ visibility: 'off' }] },
    ],
  });

  BUILDINGS.forEach(b => addMarker(b, (HIGHLIGHT_ID && b.id === HIGHLIGHT_ID) || STOP_IDS.includes(b.id)));
  if (HAS_REST_ROUTE) {
    restPointToggle.hidden = false;
    restPointToggle.disabled = true;
    restPointToggle.textContent = 'Loading resting points...';
    restPointToggle.addEventListener('click', () => {
      const showRestPoints = !showingRestPoints;
      drawMultiStopRoute(
        showRestPoints ? REST_ROUTE_IDS : STOP_IDS,
        showRestPoints
      );
    });
  }
  if (HIGHLIGHT_ID && hasFromLoc) {
    const target = BUILDINGS.find(b => b.id === HIGHLIGHT_ID);
    if (target) {
      setTimeout(() => {
        drawRoute(FROM_LAT, FROM_LNG, target);
        markersById[HIGHLIGHT_ID]?.iw?.open(map, markersById[HIGHLIGHT_ID]?.marker);
        openDetail(target);
      }, 400);
    }
  } else if (HIGHLIGHT_ID) {
    const target = BUILDINGS.find(b => b.id === HIGHLIGHT_ID);
    if (target) {
      setTimeout(() => {
        map.panTo({ lat: target.latitude, lng: target.longitude });
        map.setZoom(18);
        markersById[HIGHLIGHT_ID]?.iw?.open(map, markersById[HIGHLIGHT_ID]?.marker);
        openDetail(target);
      }, 400);
    }
  }
  if (STOP_IDS.length >= 2) {
    setTimeout(() => {
      drawMultiStopRoute(
        HAS_REST_ROUTE ? REST_ROUTE_IDS : STOP_IDS,
        HAS_REST_ROUTE
      );
    }, 400);
  }
  getUserLocation(STOP_IDS.length < 2);
}

function getUserLocation(panToUser = true) {
  if (!navigator.geolocation) {
    alert('Geolocation is not supported by your browser.');
    return;
  }

  navigator.geolocation.getCurrentPosition(
    position => {
      const lat = position.coords.latitude;
      const lng = position.coords.longitude;

      // Place or update user marker
      if (userMarker) userMarker.map = null;

      const dot = document.createElement('div');
        dot.style.cssText = `
          width: 16px; height: 16px;
          background: #3b82f6;
          border: 1px solid white;
          border-radius: 50%;
          box-shadow: 0 0 0 4px rgba(59,130,246,.3);
        `;
        userMarker = new google.maps.marker.AdvancedMarkerElement({
          position: { lat, lng },
          map,
          title: 'You are here',
          content: dot,
      });

      if (panToUser) {
        map.panTo({ lat, lng });
        map.setZoom(18);
      }

      // Find nearest node and connect
      findNearestNode(lat, lng);
    },
    error => {
      console.error('Geolocation error:', error.code, error.message);
      const messages = {
        1: 'Location permission denied. Enable it in your browser settings.',
        2: 'Position unavailable — try moving near a window or outdoors.',
        3: 'Location timed out. Retrying with lower accuracy...'
      };
      alert(messages[error.code] || 'Could not get your location.');
      if (error.code === 3) {
        // retry once with relaxed accuracy instead of giving up
        navigator.geolocation.getCurrentPosition(onSuccess, onFinalError, {
          enableHighAccuracy: false, timeout: 10000, maximumAge: 30000
        });
      }
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 }
  );
}


// ── Markers ───────────────────────────────────────────────
function addMarker(building, highlighted = false) {
  const color = highlighted ? '#ffffff00' : (CAT_COLORS[building.category] || '#9899a8');
  const iconSrc = GLYPH_ICONS[building.category] || 'static/icons/glyph-facility.svg';

  const pin = document.createElement('div');
  pin.style.cssText = `
    width: ${highlighted ? 44 : 36}px;
    height: ${highlighted ? 44 : 36}px;
    background: none;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: transform .2s ease;
    ${highlighted ? 'animation: markerPulse 2s ease infinite;' : ''}
  `;

  const img = document.createElement('img');
  img.src = iconSrc;
  img.style.width = highlighted ? '2.75rem' : '2rem';
  img.style.height = highlighted ? '2.75rem' : '2rem';
  pin.appendChild(img);

  const marker = new google.maps.marker.AdvancedMarkerElement({
    position: { lat: building.latitude, lng: building.longitude },
    map,
    title: building.name,
    content: pin,
  });

  const iw = new google.maps.InfoWindow({
    content: `
      <div style="padding:10px 12px;min-width:160px;font-family:sans-serif;">
        <div style="font-weight:700;font-size:14px;margin-bottom:3px;color:#0f172a;">${building.name}</div>
        <div style="font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px;">${building.category}</div>
        <div style="font-size:12px;color:#475569;line-height:1.5;">${building.description || ''}</div>
      </div>`,
  });

  marker.addListener('gmp-click', () => {
    if (activeInfoWindow) activeInfoWindow.close();
    iw.open(map, marker);
    activeInfoWindow = iw;
    activeBldgId = building.id;
    openDetail(building);
  });

  markersById[building.id] = { marker, iw };
  return { marker, iw };
}

// ── Turn-by-turn directions ───────────────────────────────
const DirectionsPanel = (() => {
  const STEP_REACHED_METERS = 20;

  const ARROW_ROTATION = {
    depart: 0, straight: 0,
    slight_right: 45, right: 90, sharp_right: 135,
    slight_left: -45, left: -90, sharp_left: -135,
  };

  const ARROW_SVG = `
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"
         stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 20V4M12 4l-6 6M12 4l6 6"/>
    </svg>`;

  const PIN_SVG = `
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"
         stroke-linecap="round" stroke-linejoin="round">
      <path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/>
      <circle cx="12" cy="10" r="2.5"/>
    </svg>`;

  const panel   = document.getElementById('directionsPanel');
  const header  = document.getElementById('directionsHeader');
  const title   = document.getElementById('directionsTitle');
  const summary = document.getElementById('directionsSummary');
  const list    = document.getElementById('directionsList');

  let activeSteps = [];
  let currentStepIndex = 0;

  function formatDistance(meters) {
    return meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${meters} m`;
  }

  function arrowIcons(color) {
    return [{
      icon: {
        path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW,
        scale: 2.5,
        strokeColor: '#ffffff',
        strokeWeight: 1,
        fillColor: color,
        fillOpacity: 1,
      },
      offset: '30px',
      repeat: '90px',
    }];
  }

  function markCurrentStep() {
    activeSteps.forEach((step, i) => step.element.classList.toggle('current', i === currentStepIndex));
    activeSteps[currentStepIndex]?.element.scrollIntoView({ block: 'nearest' });
  }

  function show(titleText, summaryText, groups) {
    list.replaceChildren();
    title.textContent = titleText;
    summary.textContent = summaryText;
    activeSteps = [];
    currentStepIndex = 0;

    groups.forEach(group => {
      if (group.heading) {
        const heading = document.createElement('li');
        heading.className = 'directions-leg';
        heading.textContent = group.heading;
        list.appendChild(heading);
      }

      group.steps.forEach(step => {
        const item = document.createElement('li');
        item.className = 'directions-step';

        const icon = document.createElement('span');
        icon.className = 'directions-icon';
        icon.innerHTML = step.maneuver === 'arrive' ? PIN_SVG : ARROW_SVG;
        if (step.maneuver !== 'arrive') {
          icon.firstElementChild.style.transform = `rotate(${ARROW_ROTATION[step.maneuver] ?? 0}deg)`;
        }

        const text = document.createElement('div');
        text.className = 'directions-text';
        text.textContent = step.instruction;
        if (step.note) {
          const note = document.createElement('div');
          note.className = 'directions-note';
          note.textContent = step.note;
          text.appendChild(note);
        }

        const distance = document.createElement('span');
        distance.className = 'directions-distance';
        distance.textContent = step.distance_m ? formatDistance(step.distance_m) : '';

        item.append(icon, text, distance);
        item.addEventListener('click', () => {
          map.panTo({ lat: step.lat, lng: step.lng });
          map.setZoom(Math.max(map.getZoom(), 18));
        });

        list.appendChild(item);
        activeSteps.push({ ...step, element: item });
      });
    });

    panel.classList.remove('collapsed');
    panel.hidden = !activeSteps.length;
    markCurrentStep();
  }

  function hide() {
    panel.hidden = true;
    activeSteps = [];
    currentStepIndex = 0;
  }

  function advance(userLat, userLng) {
    while (currentStepIndex < activeSteps.length - 1) {
      const next = activeSteps[currentStepIndex + 1];
      if (calcDistance(userLat, userLng, next.lat, next.lng) > STEP_REACHED_METERS) break;
      currentStepIndex++;
    }
    markCurrentStep();
  }

  // Keeps the step counter clear of the panel as it opens, collapses and closes
  new ResizeObserver(() => {
    const height = panel.hidden ? 0 : panel.offsetHeight;
    document.documentElement.style.setProperty('--directions-panel-height', `${height}px`);
  }).observe(panel);

  header.addEventListener('click', () => panel.classList.toggle('collapsed'));
  document.getElementById('directionsClose').addEventListener('click', event => {
    event.stopPropagation();
    hide();
  });

  return { show, hide, advance, arrowIcons, formatDistance };
})();

// ── Route drawing ─────────────────────────────────────────
async function drawRoute(fromLat, fromLng, toBuilding) {
  hideArButton();
  DirectionsPanel.hide();
  if (routePolyline) routePolyline.setMap(null);
  if (userMarker)    userMarker.map = null;

  const dot = document.createElement('div');
    dot.style.cssText = `
      width: 16px; height: 16px;
      background: #3b82f6;
      border: 1px solid white;
      border-radius: 50%;
      box-shadow: 0 0 0 4px rgba(59,130,246,.3);
    `;
    userMarker = new google.maps.marker.AdvancedMarkerElement({
      position: { lat: fromLat, lng: fromLng },
      map,
      title: 'You are here',
      content: dot,
  });

  // Ask the server for the real walking route (A* over the path nodes).
  // If nothing is mapped it comes back empty and we fall back to a straight line.
  let waypoints = [];
  let method = 'straight_line';
  let routeInfo = { steps: [], distance: 0, minutes: 0 };
  try {
    const data = await fetch(
      `/api/directions/from-point?lat=${fromLat}&lng=${fromLng}&to=${toBuilding.id}`
    ).then(r => r.json());
    waypoints = data.waypoints || [];
    method = data.method || method;
    routeInfo = {
      steps: data.steps || [],
      distance: data.distance_meters,
      minutes: data.walk_minutes,
    };
  } catch (err) {
    console.error('Route request failed, using a straight line:', err);
  }

  const path = [{ lat: fromLat, lng: fromLng }];
  if (waypoints.length) {
    waypoints.forEach(w => path.push({ lat: w.lat ?? w.latitude, lng: w.lng ?? w.longitude }));
  } else {
    path.push({ lat: toBuilding.latitude, lng: toBuilding.longitude });
  }

  routePolyline = new google.maps.Polyline({
    path,
    geodesic: true,
    strokeColor: method === 'astar' ? '#22c55e' : '#f59e0b',
    strokeOpacity: 0.9,
    strokeWeight: 6.5,
    icons: DirectionsPanel.arrowIcons(method === 'astar' ? '#22c55e' : '#f59e0b'),
    map,
  });

  const bounds = new google.maps.LatLngBounds();
  path.forEach(p => bounds.extend(p));
  map.fitBounds(bounds, { top: 80, right: 60, bottom: 80, left: 60 });

  startProgressiveTracking();

  if (routeInfo.steps.length) {
    DirectionsPanel.show(
      `To ${toBuilding.name}`,
      `${DirectionsPanel.formatDistance(routeInfo.distance)} · ${routeInfo.minutes} min`,
      [{ heading: null, steps: routeInfo.steps }]
    );
  }

  showArButton(toBuilding.id, waypoints);
}

let walkedPolyline = null;
let progressWatchId = null;

function startProgressiveTracking() {
  if (!routePolyline) return;
  if (progressWatchId !== null) navigator.geolocation.clearWatch(progressWatchId);

  const fullPath = routePolyline.getPath().getArray().map(p => ({ lat: p.lat(), lng: p.lng() }));

  if (walkedPolyline) walkedPolyline.setMap(null);
  walkedPolyline = new google.maps.Polyline({
    path: [],
    geodesic: true,
    strokeColor: '#9899a8',
    strokeOpacity: 0.9,
    strokeWeight: 8,
    map,
  });

  progressWatchId = navigator.geolocation.watchPosition(
    position => {
      const { latitude, longitude } = position.coords;
      updateWalkedSegment(fullPath, latitude, longitude);
      DirectionsPanel.advance(latitude, longitude);
    },
    error => console.error('Progress tracking error:', error.code, error.message),
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
  );
}

function updateWalkedSegment(fullPath, userLat, userLng) {
  // Find the closest point on the path to the user's current position
  let closestIndex = 0;
  let closestDist = Infinity;
  fullPath.forEach((point, i) => {
    const d = calcDistance(userLat, userLng, point.lat, point.lng);
    if (d < closestDist) { closestDist = d; closestIndex = i; }
  });

  const walked = fullPath.slice(0, closestIndex + 1);
  walked.push({ lat: userLat, lng: userLng });
  walkedPolyline.setPath(walked);
}

function stopProgressiveTracking() {
  if (progressWatchId !== null) {
    navigator.geolocation.clearWatch(progressWatchId);
    progressWatchId = null;
  }
  if (walkedPolyline) { walkedPolyline.setMap(null); walkedPolyline = null; }
}

async function drawMultiStopRoute(stopIds, withRestPoints = false) {
  hideArButton();
  DirectionsPanel.hide();
  if (HAS_REST_ROUTE) restPointToggle.disabled = true;

  try {
    const response = await fetch('/api/routes/multistop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stops: stopIds })
    });
    if (!response.ok) throw new Error(`Route request failed (${response.status})`);
    const data = await response.json();

    if (data.error) throw new Error(data.error);
    if (!Array.isArray(data.segments) || !data.segments.length) {
      throw new Error('The selected stops did not produce a route.');
    }

    const bounds = new google.maps.LatLngBounds();
    const nextPolylines = [];
    data.segments.forEach(seg => {
      const path = seg.waypoints.map(w => ({ lat: w.lat ?? w.latitude, lng: w.lng ?? w.longitude }));
      const poly = new google.maps.Polyline({
        path,
        geodesic: true,
        strokeColor: '#22c55e',
        strokeOpacity: 0.9,
        strokeWeight: 8,
        icons: DirectionsPanel.arrowIcons('#22c55e'),
        map,
      });
      nextPolylines.push(poly);
      path.forEach(p => bounds.extend(p));
    });

    stopProgressiveTracking();
    if (routePolyline) routePolyline.setMap(null);
    multiRoutePolylines.forEach(polyline => polyline.setMap(null));
    multiRoutePolylines = nextPolylines;
    setRestPointLabels(withRestPoints);
    showingRestPoints = withRestPoints;
    if (HAS_REST_ROUTE) {
      restPointToggle.textContent = showingRestPoints
        ? 'View without resting points'
        : 'View with resting points';
    }

    map.fitBounds(bounds, { top: 80, right: 60, bottom: 80, left: 60 });
    updateStepCounter(data.total_distance_meters);

    DirectionsPanel.show(
      'Your route',
      `${DirectionsPanel.formatDistance(data.total_distance_meters)} · ${data.total_walk_minutes} min`,
      data.segments.map(seg => ({
        heading: `${seg.from.name} to ${seg.to.name}`,
        steps: seg.steps || [],
      }))
    );

    // AR follows every leg in order and ends at the last stop
    const allWaypoints = data.segments.flatMap(seg => seg.waypoints);
    showArButton(stopIds[stopIds.length - 1], allWaypoints);
  } catch (err) {
    console.error('Failed to draw multi-stop route:', err);
    if (HAS_REST_ROUTE) {
      restPointToggle.textContent = showingRestPoints
        ? 'Retry route without resting points'
        : 'Retry route with resting points';
    }
  } finally {
    if (HAS_REST_ROUTE) restPointToggle.disabled = false;
  }
}

function setRestPointLabels(visible) {
  restPointMarkers.forEach(marker => { marker.map = null; });
  restPointMarkers = [];
  if (!visible) return;

  REST_POINT_IDS.forEach(id => {
    const building = BUILDINGS.find(candidate => candidate.id === id);
    if (!building) return;

    const label = document.createElement('div');
    label.className = 'rest-point-label';
    label.textContent = 'rest point';

    restPointMarkers.push(new google.maps.marker.AdvancedMarkerElement({
      position: { lat: building.latitude, lng: building.longitude },
      anchorLeft: '-50%',
      anchorTop: '-100%',
      map,
      title: 'Rest point',
      content: label,
      zIndex: 1000,
    }));
  });
}

async function findNearestNode(userLat, userLng) {
  try {
    const nodes = await fetch('/api/path/nodes').then(r => r.json());

    if (!nodes.length) return;

    // Find the nearest node using Haversine
    const nearest = nodes.reduce((best, node) => {
      const d = calcDistance(userLat, userLng, node.latitude, node.longitude);
      return d < best.dist ? { node, dist: d } : best;
    }, { node: null, dist: Infinity });

    if (!nearest.node) return;

    // Draw a connector line from user to nearest node
    if (routePolyline) routePolyline.setMap(null);

    routePolyline = new google.maps.Polyline({
      path: [
        { lat: userLat,                   lng: userLng },
        { lat: nearest.node.latitude,     lng: nearest.node.longitude },
      ],
      geodesic: true,
      strokeColor: '#3b82f6',
      strokeOpacity: 0.6,
      strokeWeight: 2,
      icons: [{
        icon: {
          path: 'M 0,-1 0,1',
          strokeOpacity: 1,
          scale: 3,
          strokeColor: '#3b82f6',
          strokeWeight: 2,
        },
        offset: '0',
        repeat: '10px',
      }],
      map,
    });

    console.log(`Nearest node: ${nearest.node.name || 'Node ' + nearest.node.id} (${Math.round(nearest.dist)}m away)`);

    return nearest.node;
  } catch (err) {
    console.error('Failed to find nearest node:', err);
  }
}

// Like getLocationAsFromId() below, but returns the user's actual coordinates
// instead of snapping to the nearest building (routes now start from the
// nearest path node, so the building guess is no longer needed).
function getUserPosition() {
  return new Promise(resolve => {
    if (!navigator.geolocation) { resolve(null); return; }
    navigator.geolocation.getCurrentPosition(position => {
      const lat = position.coords.latitude;
      const lng = position.coords.longitude;

      if (userMarker) userMarker.map = null;
      const dot = document.createElement('div');
        dot.style.cssText = `
          width: 16px; height: 16px;
          background: #3b82f6;
          border: 3px solid white;
          border-radius: 50%;
          box-shadow: 0 0 0 4px rgba(59,130,246,.3);
        `;
        userMarker = new google.maps.marker.AdvancedMarkerElement({
          position: { lat, lng },
          map,
          title: 'You are here',
          content: dot,
      });

      resolve({ lat, lng });
    }, () => resolve(null), { enableHighAccuracy: true, timeout: 6000 });
  });
}

function getLocationAsFromId() {
  return new Promise(resolve => {
    if (!navigator.geolocation) { resolve(null); return; }
    navigator.geolocation.getCurrentPosition(async position => {
      const lat = position.coords.latitude;
      const lng = position.coords.longitude;

      if (userMarker) userMarker.map = null;
      const dot = document.createElement('div');
        dot.style.cssText = `
          width: 16px; height: 16px;
          background: #3b82f6;
          border: 3px solid white;
          border-radius: 50%;
          box-shadow: 0 0 0 4px rgba(59,130,246,.3);
        `;
        userMarker = new google.maps.marker.AdvancedMarkerElement({
          position: { lat, lng },
          map,
          title: 'You are here',
          content: dot,
      });

      const nearest = BUILDINGS.reduce((best, b) => {
        const d = calcDistance(lat, lng, b.latitude, b.longitude);
        return d < best.dist ? { b, dist: d } : best;
      }, { b: null, dist: Infinity });

      resolve(nearest.b ? nearest.b.id : null);
    }, () => resolve(null), { enableHighAccuracy: true, timeout: 6000 });
  });
}

function calcDistance(lat1, lng1, lat2, lng2) {
  const R    = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a    = Math.sin(dLat/2)**2
             + Math.cos(lat1 * Math.PI/180) * Math.cos(lat2 * Math.PI/180)
             * Math.sin(dLng/2)**2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

// ── Detail panel ──────────────────────────────────────────
const detailPanel    = document.getElementById('detailPanel');
const detailName     = document.getElementById('detailName');
const detailCat      = document.getElementById('detailCat');
const detailDesc     = document.getElementById('detailDesc');
const dtabSpaces     = document.getElementById('dtabSpaces');
const dtabOffices    = document.getElementById('dtabOffices');
const dtabInfo       = document.getElementById('dtabInfo');
const dtabs          = document.querySelectorAll('.dtab');
const detailClose    = document.getElementById('detailClose');
const detailDirBtn   = document.getElementById('detailDirBtn');
const detailShareBtn = document.getElementById('detailShareBtn');
let currentDetailBuilding = null;

async function openDetail(building) {
  currentDetailBuilding  = building;
  detailPanel.hidden     = false;
  detailName.textContent = building.name;
  detailCat.textContent  = building.category;
  detailDesc.textContent = building.description || 'No description available.';

  try {
    const spaces = await fetch(`/api/spaces?building_id=${building.id}`).then(r => r.json());
    dtabSpaces.innerHTML = spaces.length
      ? spaces.map(s => `
          <div class="space-item">
            <span class="space-type-tag">${s.space_type}</span>
            <div>
              <div style="font-weight:600;color:var(--text);font-size:.7rem;">${s.name}</div>
              ${s.capacity ? `<div style="font-size:.78rem;color:var(--text-4);">Capacity: ${s.capacity}</div>` : ''}
            </div>
          </div>`).join('')
      : '<p style="color:var(--text-4);font-size:.875rem;">No spaces recorded.</p>';
  } catch { dtabSpaces.innerHTML = '<p style="color:var(--text-4);">Could not load spaces.</p>'; }

  try {
    const offices = await fetch(`/api/offices?building_id=${building.id}`).then(r => r.json());
    dtabOffices.innerHTML = offices.length
      ? offices.map(o => `
          <div class="office-item">
            <div>
              <div style="font-weight:600;color:var(--text);font-size:.875rem;">${o.name}</div>
              <div style="font-size:.78rem;color:var(--text-4);">${o.department || ''}</div>
              ${o.contact ? `<div style="font-size:.78rem;color:#64625f94;">${o.contact}</div>` : ''}
            </div>
          </div>`).join('')
      : '<p style="color:var(--text-4);font-size:.875rem;">No offices recorded.</p>';
  } catch { dtabOffices.innerHTML = '<p style="color:var(--text-4);">Could not load offices.</p>'; }

  dtabInfo.innerHTML = `
    <div class="info-grid">
      <div class="info-cell">
        <div class="info-cell-label">Latitude</div>
        <div class="info-cell-value">${building.latitude.toFixed(5)}</div>
      </div>
      <div class="info-cell">
        <div class="info-cell-label">Longitude</div>
        <div class="info-cell-value">${building.longitude.toFixed(5)}</div>
      </div>
      <div class="info-cell">
        <div class="info-cell-label">Floors</div>
        <div class="info-cell-value">${building.floor_count}</div>
      </div>
      <div class="info-cell">
        <div class="info-cell-label">Code</div>
        <div class="info-cell-value">${building.short_name || '—'}</div>
      </div>
    </div>`;

  dtabs.forEach(t => t.classList.remove('active'));
  dtabs[0].classList.add('active');
  dtabSpaces.hidden  = false;
  dtabOffices.hidden = true;
  dtabInfo.hidden    = true;
}

detailClose.addEventListener('click', () => { detailPanel.hidden = true; });

dtabs.forEach(tab => {
  tab.addEventListener('click', () => {
    dtabs.forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    dtabSpaces.hidden  = tab.dataset.tab !== 'spaces';
    dtabOffices.hidden = tab.dataset.tab !== 'offices';
    dtabInfo.hidden    = tab.dataset.tab !== 'info';
  });
});

detailShareBtn.addEventListener('click', () => {
  if (!currentDetailBuilding) return;
  navigator.clipboard.writeText(
    `${currentDetailBuilding.latitude}, ${currentDetailBuilding.longitude}`
  ).then(() => {
    detailShareBtn.textContent = '✓ Copied!';
    setTimeout(() => { detailShareBtn.textContent = 'Copy Coordinates'; }, 1800);
  });
});

detailDirBtn.addEventListener('click', () => {
  // Open sidebar
  sidebar.classList.remove('collapsed');
  // Show the directions drawer
  document.getElementById('navSearchWrap').classList.remove('hidden');
  // Pre-fill destination
  detailPanel.hidden = true;
  populateDropdowns().then(() => {
    setupModalSearch('dirFromInput', 'dirFromId', 'dirFromDropdown');
    setupModalSearch('dirToInput', 'dirToId', 'dirToDropdown');
    document.getElementById('dirToInput').value = currentDetailBuilding.name;
    document.getElementById('dirToId').value = currentDetailBuilding.id;
    document.getElementById('dirFromInput').focus();
  });
});

const detailArBtn = document.getElementById('detailArBtn');

detailArBtn.addEventListener('click', () => {
  if (!currentDetailBuilding) return;
  window.location.href = `/ar?id=${currentDetailBuilding.id}`;
});

let usingMyLocation = true;

document.getElementById('useLocationBtn').addEventListener('click', () => {
  usingMyLocation = !usingMyLocation;
  const fromWrap = document.getElementById('fromSearchWrap');
  const btn = document.getElementById('useLocationBtn');

  if (usingMyLocation) {
    fromWrap.style.display = 'none';
    btn.textContent = 'tap here to search building to building';
    btn.classList.add('active');
  } else {
    fromWrap.style.display = 'block';
    btn.textContent = 'Tap here to Use Location';
    btn.classList.remove('active');
    document.getElementById('dirFromInput').focus();
  }
});

const searchDropdown = document.getElementById('searchDropdown');

function highlightMatch(text, query) {
  if (!query) return text;
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return text;
  return text.slice(0, idx)
    + `<span class="sd-match">${text.slice(idx, idx + query.length)}</span>`
    + text.slice(idx + query.length);
}

function focusBuilding(building) {
  map.panTo({ lat: building.latitude, lng: building.longitude });
  map.setZoom(18);
  openDetail(building);
}

function showDropdown(query) {
  if (!query.trim()) {
    hideDropdown();
    return;
  }

  const q = query.toLowerCase().trim();
  const matches = BUILDINGS.filter(b =>
    b.name.toLowerCase().includes(q) ||
    (b.short_name || '').toLowerCase().includes(q) ||
    (b.description || '').toLowerCase().includes(q) ||
    (b.category || '').toLowerCase().includes(q)
  ).slice(0, 6); // max 6 results

  if (!matches.length) {
    searchDropdown.innerHTML = `<div class="search-dropdown-empty">No buildings found for "${query}"</div>`;
    searchDropdown.classList.add('visible');
    return;
  }

  searchDropdown.innerHTML = matches.map(b => `
    <div class="search-dropdown-item" data-id="${b.id}">
      <div>
        <div class="sd-name">${highlightMatch(b.name, query)}</div>
        <div class="sd-meta">${b.category}${b.floor_count > 1 ? ' · ' + b.floor_count + ' floors' : ''}${b.short_name ? ' · ' + b.short_name : ''}</div>
      </div>
    </div>
  `).join('');

  // click handler for each result
  searchDropdown.querySelectorAll('.search-dropdown-item').forEach(item => {
    item.addEventListener('click', () => {
      const building = BUILDINGS.find(b => b.id == item.dataset.id);
      if (!building) return;
      sidebarSearch.value = building.name;
      hideDropdown();
      focusBuilding(building);
    });
  });

  searchDropdown.classList.add('visible');
}
let modalBuildings = [];

async function populateDropdowns() {
  try {
    const response = await fetch('/api/buildings');
    modalBuildings = await response.json();
  } catch (error) {
    console.error('Could not load buildings:', error);
  }
}

function setupModalSearch(inputId, hiddenId, dropdownId) {
  const input = document.getElementById(inputId);
  const hidden = document.getElementById(hiddenId);
  const dropdown = document.getElementById(dropdownId);

  input.addEventListener('input', () => {
    const q = input.value.toLowerCase().trim();
    hidden.value = '';
    if (!q) { dropdown.innerHTML = ''; dropdown.classList.remove('visible'); return; }

    const matches = modalBuildings.filter(b =>
      b.name.toLowerCase().includes(q) ||
      (b.short_name || '').toLowerCase().includes(q)
    ).slice(0, 6);

    if (!matches.length) {
      dropdown.innerHTML = `<div class="modal-dropdown-empty">No results for "${input.value}"</div>`;
      dropdown.classList.add('visible');
      return;
    }

    dropdown.innerHTML = matches.map(b => `
      <div class="modal-dropdown-item" data-id="${b.id}" data-name="${b.name}">
        <span class="sd-name">${b.name}</span>
      </div>
    `).join('');

    dropdown.querySelectorAll('.modal-dropdown-item').forEach(item => {
      item.addEventListener('click', (e) => {
        e.stopPropagation(); 
        input.value = item.dataset.name;
        hidden.value = item.dataset.id;
        dropdown.innerHTML = '';
        dropdown.classList.remove('visible');
      });
    });

    dropdown.classList.add('visible');
  });

  document.addEventListener('click', e => {
    if (!e.target.closest(`#${dropdownId}`) && !e.target.closest(`#${inputId}`)) {
      dropdown.classList.remove('visible');
    }
  });
}

function hideDropdown() {
  searchDropdown.classList.remove('visible');
}

sidebarSearch.addEventListener('input', e => {
  showDropdown(e.target.value);
});

// hide when clicking outside
document.addEventListener('click', e => {
  if (!e.target.closest('.searchbar')) {
    hideDropdown();
  }
});

// hide on Escape
sidebarSearch.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    hideDropdown();
    sidebarSearch.blur();
  }
  // Enter selects first result
  if (e.key === 'Enter') {
    const first = searchDropdown.querySelector('.search-dropdown-item');
    if (first) first.click();
  }
});

const sidebar = document.getElementById('Sidebar');
const openModal = document.getElementById('useModalBtn');
const removemodal = document.getElementById('navSearchWrap');

menuToggle.addEventListener('click', () => {
    sidebar.classList.toggle('collapsed');
    removemodal.classList.add('hidden');
});

// Initialize sidebar direction inputs on page load
populateDropdowns().then(() => {
  setupModalSearch('dirFromInput', 'dirFromId', 'dirFromDropdown');
  setupModalSearch('dirToInput', 'dirToId', 'dirToDropdown');
});

document.getElementById('useModalBtn').addEventListener('click', () => {
  sidebar.classList.remove('collapsed');
  document.getElementById('dirToInput').focus();
  document.getElementById('navSearchWrap').classList.toggle('hidden');
});
document.getElementById('mapWrap').addEventListener('click', () => {
  sidebar.classList.add('collapsed');
  document.getElementById('navSearchWrap').classList.add('hidden');
})

document.getElementById('modalBtn').addEventListener('click', async () => {
  const toId = document.getElementById('dirToId').value;
  if (!toId) {
    showModalFeedback('Please select a destination.', 'warning');
    return;
  }

  const btn = document.getElementById('modalBtn');
  btn.disabled = true;

  hideArButton();   // the old route is about to be replaced
  DirectionsPanel.hide();

  let fromId;
  let userPoint = null;   // set when the route starts from the user's GPS position

  if (usingMyLocation) {
    showModalFeedback('Getting your location…', 'warning');
    userPoint = await getUserPosition();
    if (!userPoint) {
      showModalFeedback('Could not get your location. Try searching a building instead.', 'warning');
      btn.disabled = false;
      return;
    }
  } else {
    fromId = document.getElementById('dirFromId').value;
    if (!fromId) {
      showModalFeedback('Please select a starting building.', 'warning');
      btn.disabled = false;
      return;
    }
  }

  if (!usingMyLocation && fromId === toId) {
    showModalFeedback('Start and destination are the same building.', 'warning');
    btn.disabled = false;
    return;
  }

  try {
    // From the user's position: snap to the nearest path node, then A*.
    // From a building: A* between the two building nodes.
    const url = userPoint
      ? `/api/directions/from-point?lat=${userPoint.lat}&lng=${userPoint.lng}&to=${toId}`
      : `/api/directions?from=${fromId}&to=${toId}`;
    const data = await fetch(url).then(r => r.json());

    // Draw route
    if (routePolyline) routePolyline.setMap(null);
    let routeDrawn = false;
    if (data.waypoints?.length >= 1 && (userPoint || data.waypoints.length >= 2)) {
      const path = data.waypoints.map(w => ({ lat: w.lat ?? w.latitude, lng: w.lng ?? w.longitude }));
      // connect the blue "you are here" dot to the first path node
      if (userPoint) path.unshift({ lat: userPoint.lat, lng: userPoint.lng });
      routePolyline = new google.maps.Polyline({
        path, geodesic: true, strokeColor: '#22c55e', strokeOpacity: 0.9,
        strokeWeight: 6.5, map,
      });
      const bounds = new google.maps.LatLngBounds();
      path.forEach(p => bounds.extend(p));
      map.fitBounds(bounds, { top: 80, right: 60, bottom: 80, left: 60 });
      routeDrawn = true;
    } else {
      // No mapped path: straight line from the start (GPS point or building) to the destination
      const fromB = userPoint
        ? { latitude: userPoint.lat, longitude: userPoint.lng }
        : BUILDINGS.find(b => b.id == fromId);
      const toB   = BUILDINGS.find(b => b.id == toId);
      if (fromB && toB) {
        routePolyline = new google.maps.Polyline({
          path: [{ lat: fromB.latitude, lng: fromB.longitude }, { lat: toB.latitude, lng: toB.longitude }],
          geodesic: true, strokeColor: '#f59e0b', strokeOpacity: 0.7, strokeWeight: 3, map,
        });
        const bounds = new google.maps.LatLngBounds();
        bounds.extend({ lat: fromB.latitude, lng: fromB.longitude });
        bounds.extend({ lat: toB.latitude, lng: toB.longitude });
        map.fitBounds(bounds, { top: 80, right: 60, bottom: 80, left: 60 });
        routeDrawn = true;
      }
    }

    // Update step counter
    updateStepCounter(data.distance_meters);

    // The route is highlighted: now AR can follow it
    if (routeDrawn) showArButton(toId, data.waypoints);

  } catch (err) {
    console.error('Directions error:', err);
    showModalFeedback('Could not get directions. Please try again.', 'warning');
  } finally {
    btn.disabled = false;
  }
});

function showModalFeedback(msg, type) {
  const el = document.getElementById('modalFeedback');
  if (!el) return;
  el.textContent = msg;
  el.className = `modal-feedback ${type}`;
  el.style.display = 'block';
  setTimeout(() => el.style.display = 'none', 4000);
}

function toggleTheme(){
  document.documentElement.dataset.theme = localStorage.getItem('theme') || 'light';
}
toggleTheme();

// ── AR camera button ──────────────────────────────────────
// Appears (top right) only once a route is highlighted. Tapping it opens the
// AR view, which follows the highlighted route node by node.
const arCameraBtn = document.getElementById('arCameraBtn');
let activeArRoute = null;   // { to: buildingId, waypoints: [{ lat, lng, name }] }

function showArButton(toBuildingId, waypoints) {
  activeArRoute = {
    to: Number(toBuildingId),
    waypoints: (waypoints || []).map(w => ({
      lat:  w.lat ?? w.latitude,
      lng:  w.lng ?? w.longitude,
      name: w.name || '',
    })),
  };
  arCameraBtn.hidden = false;
}

// Separate function so tests can check where the button sends the user
function navigateTo(url) {
  window.location.href = url;
}

function hideArButton() {
  activeArRoute = null;
  arCameraBtn.hidden = true;
}

arCameraBtn.addEventListener('click', async () => {
  if (!activeArRoute) return;

  // iPhones only allow compass access from a tap, so ask here, on the tap.
  // (If the browser forgets it on the next page, AR shows one "Start AR" button.)
  if (typeof DeviceOrientationEvent !== 'undefined' &&
      typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      await DeviceOrientationEvent.requestPermission();
    } catch (err) {
      console.error('Orientation permission error:', err);
    }
  }

  // Hand the highlighted route to the AR page so both follow the same path
  try {
    sessionStorage.setItem('arRoute', JSON.stringify({
      to:        activeArRoute.to,
      waypoints: activeArRoute.waypoints,
      savedAt:   Date.now(),
    }));
  } catch (err) {
    console.error('Could not save route for AR:', err);   // AR will just fetch a fresh route
  }
  navigateTo(`/ar?to=${activeArRoute.to}&route=1`);
});

// ── Step Counter ──────────────────────────────────────────
let totalSteps = 0;
const STEP_GOAL = 10000;

function updateStepCounter(distanceMeters) {
  const steps = Math.round(distanceMeters / 0.762); // avg stride 76.2cm
  const calories = Math.round(steps * 0.04);
  totalSteps = steps;

  const counter = document.getElementById('stepCounter');
  counter.style.display = 'block';

  document.getElementById('stepCount').textContent = totalSteps.toLocaleString();
  document.getElementById('stepMeta').textContent = `${distanceMeters}m · ${calories} cal`;
}

document.getElementById('stepClose').addEventListener('click', () => {
  document.getElementById('stepCounter').style.display = 'none';
});