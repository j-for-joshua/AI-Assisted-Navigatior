/* ── CampusFind Map Page — Google Maps ───────────────────── */

const CAT_EMOJI = {
  academic:       '📚',
  faculty:        '🏗️',
  administrative: '🏛️',
  student:        '🎓',
  facility:       '🏋️',
  building:       '🏢',
  department:     '🏫',
};

const CAT_COLORS = {
  academic:       '#5b8dee',
  faculty:        '#f5a623',
  administrative: '#3ecf8e',
  student:        '#c084fc',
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
    mapTypeId:         'roadmap',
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

  BUILDINGS.forEach(b => addMarker(b, HIGHLIGHT_ID && b.id === HIGHLIGHT_ID));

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
}

// ── Markers ───────────────────────────────────────────────
function makeIcon(building, highlighted) {
  const color = highlighted ? '#16a34a' : (CAT_COLORS[building.category] || '#9899a8');
  const size  = highlighted ? 44 : 36;
  const emoji = CAT_EMOJI[building.category] || '🏢';
  const ring  = highlighted
    ? `<circle cx="${size/2}" cy="${size/2}" r="${size/2 - 1}" fill="none" stroke="#16a34a" stroke-width="3" opacity=".4"/>`
    : '';
  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`
      <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg">
        ${ring}
        <circle cx="${size/2}" cy="${size/2}" r="${size/2 - 4}" fill="${color}" stroke="white" stroke-width="2"/>
        <text x="${size/2}" y="${size/2 + 6}" text-anchor="middle" font-size="15" font-family="sans-serif">${emoji}</text>
      </svg>`)}`,
    scaledSize: new google.maps.Size(size, size),
    anchor:     new google.maps.Point(size / 2, size / 2),
  };
}

function addMarker(building, highlighted = false) {
  const marker = new google.maps.Marker({
    position:  { lat: building.latitude, lng: building.longitude },
    map,
    title:     building.name,
    icon:      makeIcon(building, highlighted),
    animation: highlighted ? google.maps.Animation.BOUNCE : null,
  });
  if (highlighted) setTimeout(() => marker.setAnimation(null), 2100);

  const iw = new google.maps.InfoWindow({
    content: `
      <div style="padding:10px 12px;min-width:160px;font-family:sans-serif;">
        <div style="font-weight:700;font-size:14px;margin-bottom:3px;color:#0f172a;">${building.name}</div>
        <div style="font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px;">${building.category}</div>
        <div style="font-size:12px;color:#475569;line-height:1.5;">${building.description || ''}</div>
      </div>`,
  });

  marker.addListener('click', () => {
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
  if (userMarker)    userMarker.setMap(null);

  userMarker = new google.maps.Marker({
    position: { lat: fromLat, lng: fromLng },
    map,
    title: 'You are here',
    icon: {
      url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`
        <svg width="20" height="20" viewBox="0 0 20 20" xmlns="http://www.w3.org/2000/svg">
          <circle cx="10" cy="10" r="9" fill="#3b82f6" stroke="white" stroke-width="2"/>
          <circle cx="10" cy="10" r="4" fill="white"/>
        </svg>`)}`,
      scaledSize: new google.maps.Size(20, 20),
      anchor:     new google.maps.Point(10, 10),
    },
  });

  routePolyline = new google.maps.Polyline({
    path: [
      { lat: fromLat,             lng: fromLng              },
      { lat: toBuilding.latitude, lng: toBuilding.longitude },
    ],
    geodesic:      true,
    strokeColor:   '#16a34a',
    strokeOpacity: 0,
    icons: [{
      icon:   { path: 'M 0,-1 0,1', strokeOpacity: 1, scale: 4, strokeColor: '#16a34a', strokeWeight: 2.5 },
      offset: '0',
      repeat: '16px',
    }],
    map,
  });

  const bounds = new google.maps.LatLngBounds();
  bounds.extend({ lat: fromLat,             lng: fromLng              });
  bounds.extend({ lat: toBuilding.latitude, lng: toBuilding.longitude });
  map.fitBounds(bounds, { top: 80, right: 60, bottom: 80, left: 60 });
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
              <div style="font-weight:600;color:var(--text);font-size:.875rem;">${s.name}</div>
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
              ${o.contact ? `<div style="font-size:.78rem;color:var(--accent);">${o.contact}</div>` : ''}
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

detailDirBtn.addEventListener('click', () => {
  document.getElementById('dirTo').value = currentDetailBuilding?.id || '';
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

const searchDropdown = document.getElementById('searchDropdown');

function highlightMatch(text, query) {
  if (!query) return text;
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return text;
  return text.slice(0, idx)
    + `<span class="sd-match">${text.slice(idx, idx + query.length)}</span>`
    + text.slice(idx + query.length);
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
      <div class="sd-icon">${CAT_EMOJI[b.category] || '🏢'}</div>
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

// ── Directions panel ──────────────────────────────────────
const dirPanel  = document.getElementById('dirPanel');
const dirFrom   = document.getElementById('dirFrom');
const dirTo     = document.getElementById('dirTo');
const calcDir   = document.getElementById('calcDir');
const dirResult = document.getElementById('dirResult');
const dirClose  = document.getElementById('dirClose');

dirClose.addEventListener('click', () => {
  document.getElementById('dirPanel').classList.remove('hidden');
});

calcDir.addEventListener('click', async () => {
  const from = dirFrom.value;
  const to   = dirTo.value;
  if (!from || !to) return;
  if (from === to) {
    dirResult.hidden = false;
    dirResult.innerHTML = '<em>Same building selected.</em>';
    return;
  }

  const origText      = calcDir.textContent;
  calcDir.textContent = 'Calculating…';
  calcDir.disabled    = true;

  try {
    const data  = await fetch(`/api/directions?from=${from}&to=${to}`).then(r => r.json());
    const fromB = BUILDINGS.find(b => b.id == from);
    const toB   = BUILDINGS.find(b => b.id == to);

    const googleUrl  = `https://www.google.com/maps/dir/?api=1`
      + `&origin=${fromB.latitude},${fromB.longitude}`
      + `&destination=${toB.latitude},${toB.longitude}`
      + `&travelmode=driving`;

    const hasFootpath = data.waypoints?.length >= 2;

    dirResult.hidden   = false;
    dirResult.innerHTML = `
      <div class="dist-badge">
        <span class="badge">🚶 ${data.walk_minutes} min walk</span>
        <span class="badge">📏 ${data.distance_meters}m</span>
      </div>
      <p style="margin-bottom:.75rem;">${data.instruction}</p>
      ${data.landmarks ? `<p style="font-style:italic;font-size:.8rem;margin-bottom:.75rem;">Landmarks: ${data.landmarks}</p>` : ''}
      <div style="display:flex;gap:.5rem;flex-wrap:wrap;">
        <button class="tbl-btn ${hasFootpath ? 'tbl-edit' : ''}" id="walkBtn"
          ${!hasFootpath ? 'style="opacity:.5;cursor:not-allowed;" title="No footpath saved yet"' : ''}>
          🚶 ${hasFootpath ? 'Show Footpath' : 'No footpath saved'}
        </button>
        <button class="tbl-btn tbl-edit" id="driveBtn">
          🚗 Get Driving Directions
        </button>
      </div>`;

    // FIX 4: walkBtn now uses Google Maps Polyline, not Leaflet
    document.getElementById('walkBtn').addEventListener('click', () => {
      if (!hasFootpath) return;
      if (routePolyline) routePolyline.setMap(null);
      const path = data.waypoints.map(w => ({ lat: w.latitude, lng: w.longitude }));
      routePolyline = new google.maps.Polyline({
        path,
        geodesic:      true,
        strokeColor:   '#16a34a',
        strokeOpacity: 0,
        icons: [{
          icon:   { path: 'M 0,-1 0,1', strokeOpacity: 1, scale: 3, strokeColor: '#16a34a', strokeWeight: 3 },
          offset: '0',
          repeat: '12px',
        }],
        map,
      });
      const bounds = new google.maps.LatLngBounds();
      path.forEach(p => bounds.extend(p));
      map.fitBounds(bounds, { top: 80, right: 60, bottom: 160, left: 60 });
    });

    document.getElementById('driveBtn').addEventListener('click', () => {
      window.open(googleUrl, '_blank');
    });

  } catch {
    dirResult.hidden    = false;
    dirResult.innerHTML = '<em>Could not calculate directions.</em>';
  } finally {
    calcDir.textContent = origText;
    calcDir.disabled    = false;
  }
});


    const button = document.getElementById('menuToggle');
    const sidebar = document.getElementById('Sidebar');

    function toggleSidebar() {
      sidebar.classList.toggle('collapsed');
    }

    document.getElementById('menuToggle').onclick = toggleSidebar;
    const modalBtn = document.getElementById('useModalBtn');
    const modal = document.getElementById('dirPanel');

    modalBtn.addEventListener('click', () => { modal.classList.toggle('hidden'); });