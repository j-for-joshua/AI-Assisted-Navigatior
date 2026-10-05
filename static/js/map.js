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

const DEFAULT_CENTER = { lat: 7.725761815600766, lng: 8.554482483240966 };
const DEFAULT_ZOOM   = 17;
const sidebarSearch = document.getElementById('sidebarSearch');
const urlParams  = new URLSearchParams(window.location.search);
const FROM_LAT   = parseFloat(urlParams.get('fromlat'));
const FROM_LNG   = parseFloat(urlParams.get('fromlng'));
const hasFromLoc = !isNaN(FROM_LAT) && !isNaN(FROM_LNG);

const STOPS_PARAM = urlParams.get('stops');
const STOP_IDS = STOPS_PARAM
  ? STOPS_PARAM.split(',').map(Number).filter(n => !isNaN(n))
  : [];
let multiRoutePolylines = [];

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
    setTimeout(() => drawMultiStopRoute(STOP_IDS), 400);
  }
  getUserLocation()
}

function getUserLocation() {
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

      map.panTo({ lat, lng });
      map.setZoom(18);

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
  const color = highlighted ? '#16a34a' : (CAT_COLORS[building.category] || '#9899a8');
  const iconSrc = GLYPH_ICONS[building.category] || 'static/icons/glyph-facility.svg';

  const pin = document.createElement('div');
  pin.style.cssText = `
    width: ${highlighted ? 66 : 56}px;
    height: ${highlighted ? 66 : 56}px;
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
  img.style.width = highlighted ? '4.75rem' : '4rem';
  img.style.height = highlighted ? '4.75rem' : '4rem';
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

// ── Route drawing ─────────────────────────────────────────
function drawRoute(fromLat, fromLng, toBuilding) {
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

  routePolyline = new google.maps.Polyline({
    path: [
      { lat: fromLat,             lng: fromLng              },
      { lat: toBuilding.latitude, lng: toBuilding.longitude },
    ],
    geodesic: true,
        strokeColor: '#0d2cddd3',
        strokeOpacity: 0.8,
        strokeweight: 14,
    map,
  });

  const bounds = new google.maps.LatLngBounds();
  bounds.extend({ lat: fromLat,             lng: fromLng              });
  bounds.extend({ lat: toBuilding.latitude, lng: toBuilding.longitude });
  map.fitBounds(bounds, { top: 80, right: 60, bottom: 80, left: 60 });

  startProgressiveTracking()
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
    position => updateWalkedSegment(fullPath, position.coords.latitude, position.coords.longitude),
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

async function drawMultiStopRoute(stopIds) {
  if (routePolyline) routePolyline.setMap(null);
  multiRoutePolylines.forEach(p => p.setMap(null));
  multiRoutePolylines = [];

  try {
    const data = await fetch('/api/routes/multistop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stops: stopIds })
    }).then(r => r.json());

    if (data.error) {
      console.error('Multistop route error:', data.error);
      return;
    }

    const bounds = new google.maps.LatLngBounds();
    data.segments.forEach(seg => {
      const path = seg.waypoints.map(w => ({ lat: w.lat ?? w.latitude, lng: w.lng ?? w.longitude }));
      const poly = new google.maps.Polyline({
        path, geodesic: true, strokeColor: '#22c55e', strokeOpacity: 0.9,
        strokeWeight: 8, map,
      });
      multiRoutePolylines.push(poly);
      path.forEach(p => bounds.extend(p));
    });

    map.fitBounds(bounds, { top: 80, right: 60, bottom: 80, left: 60 });
    updateStepCounter(data.total_distance_meters);
    startProgressiveTracking()
  } catch (err) {
    console.error('Failed to draw multi-stop route:', err);
  }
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

  let fromId;

  if (usingMyLocation) {
    showModalFeedback('Getting your location…', 'warning');
    fromId = await getLocationAsFromId();
    if (!fromId) {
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

  if (fromId === toId) {
    showModalFeedback('Start and destination are the same building.', 'warning');
    btn.disabled = false;
    return;
  }

  try {
    const data = await fetch(`/api/directions?from=${fromId}&to=${toId}`).then(r => r.json());

    // Draw route
    if (routePolyline) routePolyline.setMap(null);
    if (data.waypoints?.length >= 2) {
      const path = data.waypoints.map(w => ({ lat: w.lat ?? w.latitude, lng: w.lng ?? w.longitude }));
      routePolyline = new google.maps.Polyline({
        path, geodesic: true, strokeColor: '#22c55e', strokeOpacity: 0.9,
        strokeWeight: 6.5, map,
      });
      const bounds = new google.maps.LatLngBounds();
      path.forEach(p => bounds.extend(p));
      map.fitBounds(bounds, { top: 80, right: 60, bottom: 80, left: 60 });
    } else {
      const fromB = BUILDINGS.find(b => b.id == fromId);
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
      }
    }

    // Update step counter
    updateStepCounter(data.distance_meters);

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

// ── Step Counter ──────────────────────────────────────────
let totalSteps = 0;
const STEP_GOAL = 10000;

function updateStepCounter(distanceMeters) {
  const steps = Math.round(distanceMeters / 0.762); // avg stride 76.2cm
  const calories = Math.round(steps * 0.04);
  totalSteps += steps;

  const counter = document.getElementById('stepCounter');
  counter.style.display = 'block';

  document.getElementById('stepCount').textContent = totalSteps.toLocaleString();
  document.getElementById('stepMeta').textContent = `${distanceMeters}m · ${calories} cal`;
}

document.getElementById('stepClose').addEventListener('click', () => {
  document.getElementById('stepCounter').style.display = 'none';
});