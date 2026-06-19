/* ── BSU Admin Dashboard JS ──────────────────────────────── */
'use strict';

let allBuildings = [];
let editingBuildingId = null;
let editingOfficeId   = null;
let editingSpaceId    = null;
let miniMap, pickerMap, routeMap;
let pickerMarker = null;
let routeWaypoints   = [];
let routePolyline    = null;
let waypointMarkers  = [];
let pickerMarkers = [];

/* ── initMap (Google Maps callback) ─────────────────────── */
async function initMap() {
  const BSU = {lat:7.726636, lng:8.558};

  // Mini overview map
  const miniEl = document.getElementById('miniMap');
  if (miniEl) {
    miniMap = new google.maps.Map(miniEl, {
      center: BSU, zoom: 15,
      mapTypeId: 'roadmap',
      disableDefaultUI: true, zoomControl: true,
      mapId: 'cba0f345bbc76ac2a52f94c3',
    });
    
  }

  // Picker map (add building)
  const pickerEl = document.getElementById('pickerMap');
  if (pickerEl) {
    pickerMap = new google.maps.Map(pickerEl, {
      center: BSU, zoom: 16, mapTypeId: 'satellite',
      disableDefaultUI: true, zoomControl: true,
      mapId: 'cba0f345bbc76ac2a52f94c3',
    });

    pickerMap.addListener('click', e => {
      const lat=e.latLng.lat(), lng=e.latLng.lng();
      document.getElementById('fLat').value = lat.toFixed(6);
      document.getElementById('fLng').value = lng.toFixed(6);
      document.getElementById('pickerCoords').textContent = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
      if(pickerMarker) pickerMarker.position = e.latLng;
      else {
        const dot = document.createElement('div');
        dot.innerHTML = ``;
        dot.style.cssText = `width:16px;height:16px;background:#1a5c38;border:3px solid #fff;border-radius:50%;box-shadow:0 2px 6px rgba(0,0,0,.4);`;
        pickerMarker = new google.maps.marker.AdvancedMarkerElement({
          position: e.latLng, map: pickerMap, content: dot
        });
      }
    });
  }

  // Route drawing map
  const routeEl = document.getElementById('routeMap');
  if (routeEl) {
    routeMap = new google.maps.Map(routeEl, {
      center: BSU, zoom: 16, mapTypeId: 'satellite',
      disableDefaultUI: true, zoomControl: true,
      cursor: 'crosshair',
      mapId: 'cba0f345bbc76ac2a52f94c3',
    });
    routeMap.addListener('click', e => addWaypoint(e.latLng));
  }

  await loadBuildings();

  populateBuildingSelects();

  loadBuildingsTable();
  renderPickerMarkers();
  loadOfficesTable();
  loadSpacesTable();
  loadRoutes();
  loadDirectoryData();
  loadDashboard();
}

function renderPickerMarkers() {
  if (!pickerMap) return;

  // Clear old markers
  pickerMarkers.forEach(m => m.map = null);
  pickerMarkers = [];

  const sharedInfoWindow = new google.maps.InfoWindow({ shouldFocus: false });

  allBuildings.forEach(b => {
    // Create a custom HTML pin element
    const pin = document.createElement('div');
    pin.style.cssText = `
      width: 14px; height: 14px;
      background: #1a5c38;
      border: 2px solid #fff;
      border-radius: 50%;
      box-shadow: 0 2px 4px rgba(0,0,0,.3);
      cursor: pointer;
    `;

    const marker = new google.maps.marker.AdvancedMarkerElement({
      position: { lat: b.latitude, lng: b.longitude },
      map: pickerMap,
      title: b.name,
      content: pin,
    });

    marker.addListener('gmp-click', () => {
      sharedInfoWindow.setContent(`
        <div style="font-family:Outfit,sans-serif;font-size:.85rem;padding:.25rem .5rem;">
          <strong>${b.name}</strong><br>
          <span style="color:#666;font-size:.75rem;">${b.category} · ${b.floor_count} floor${b.floor_count > 1 ? 's' : ''}</span><br>
          <span style="color:#888;font-size:.72rem;">${b.latitude.toFixed(5)}, ${b.longitude.toFixed(5)}</span>
        </div>
      `);
      sharedInfoWindow.open(pickerMap, marker);
    });

    pickerMarkers.push(marker);
  });
}

function renderRouteMarkers() {
  if (!routeMap) return;
  allBuildings.forEach(b => {
    const dot = document.createElement('div');
    dot.style.cssText = `width:12px;height:12px;background:#c9991a;border:2px solid #fff;border-radius:50%;`;
    new google.maps.marker.AdvancedMarkerElement({
      position: { lat: b.latitude, lng: b.longitude },
      map: routeMap, title: b.name, content: dot,
    });
  });
}

/* Load Buuildings */
async function loadBuildings() {
    const response = await fetch("/api/buildings");
    allBuildings = await response.json();

    populateBuildingSelects();
    renderPickerMarkers();
    renderRouteMarkers()
}

/* ── Dashboard ───────────────────────────────────────────── */
async function loadDashboard() {
  try {
    const [buildings, spaces, offices, routes, activity] = await Promise.all([
      fetch('/api/buildings').then(r=>r.json()),
      fetch('/api/spaces').then(r=>r.json()),
      fetch('/api/offices').then(r=>r.json()),
      fetch('/api/routes').then(r=>r.json()),
      fetch('/api/activity').then(r=>r.json()),
    ]);
    allBuildings = buildings;

    const set = (id,v) => { const el=document.getElementById(id); if(el) el.textContent=v; };
    set('acBuildings', buildings.length);
    set('acSpaces',    spaces.length);
    set('acOffices',   offices.length);
    set('acRoutes',    routes.length);

    // Dashboard summary tables (max 8)
    const dBld = document.getElementById('dashBuildingsBody');
    if(dBld) {
      dBld.innerHTML = buildings.slice(0,8).map(b=>`
        <tr>
          <td><strong>${b.name}</strong></td>
          <td>${b.short_name||'—'}</td>
          <td><span class="badge badge-${b.category}">${b.category||'building'}</span></td>
          <td style="font-size:.78rem;color:var(--text-3);">${b.latitude.toFixed(4)}, ${b.longitude.toFixed(4)}</td>
        </tr>`).join('');
    }
    const dOff = document.getElementById('dashOfficesBody');
    if(dOff) {
      dOff.innerHTML = offices.slice(0,5).map(o=>`
        <tr>
          <td>${o.name}</td>
          <td>${o.department||'—'}</td>
          <td>${o.building_name||'—'}</td>
        </tr>`).join('');
    }
    const dSpc = document.getElementById('dashSpacesBody');
    if(dSpc) {
      dSpc.innerHTML = spaces.slice(0,5).map(s=>`
        <tr>
          <td>${s.name}</td>
          <td>${s.space_type||'—'}</td>
          <td>${s.building_name||'—'}</td>
        </tr>`).join('');
    }

    // Activity feed
    const feed = document.getElementById('activityFeed');
    if(feed) {
      const dotColor = {building:'dot-green', office:'dot-purple', space:'dot-blue'};
      feed.innerHTML = activity.slice(0,8).map(a=>`
        <div class="activity-item">
          <div class="activity-dot ${dotColor[a.type]||'dot-gold'}"></div>
          <div class="activity-body">
            <span class="activity-text">${a.text}</span>
            <span class="activity-time">${fmtTime(a.time)}</span>
          </div>
        </div>`).join('') || '<div style="color:var(--text-3);font-size:.82rem;">No activity yet.</div>';
    }
  } catch(e) { console.error('Dashboard load failed:', e); }
}

function fmtTime(ts) {
  if(!ts) return '';
  try {
    const d=new Date(ts.replace(' ','T')+'Z');
    const now=new Date(); const diff=Math.floor((now-d)/1000);
    if(diff<60) return 'just now';
    if(diff<3600) return `${Math.floor(diff/60)}min ago`;
    if(diff<86400) return `${Math.floor(diff/3600)}hrs ago`;
    return d.toLocaleDateString();
  } catch { return ts; }
}

/* ── Building selects ────────────────────────────────────── */
function populateBuildingSelects() {
  const ids = ['oBuilding','sBuilding','oFilterBuilding','sFilterBuilding','rFrom','rTo','dirOffBuilding','dirSpcBuilding'];
  ids.forEach(id => {
    const sel = document.getElementById(id);
    if(!sel) return;
    const hasAll = ['oFilterBuilding','sFilterBuilding','dirOffBuilding','dirSpcBuilding'].includes(id);
    sel.innerHTML = hasAll ? '<option value="">All buildings</option>' : '<option value="">Select a building…</option>';
    allBuildings.forEach(b => sel.add(new Option(b.name, b.id)));
  });
}

/* ── Buildings CRUD ──────────────────────────────────────── */
function loadBuildingsTable() {
  fetch('/api/buildings').then(r=>r.json()).then(buildings => {
    allBuildings = buildings;
    renderBuildingsTable(buildings);
  });
}

function renderBuildingsTable(buildings) {
  const tbody = document.getElementById('tableBody');
  if(!tbody) return;
  tbody.innerHTML = buildings.map(b=>`
    <tr>
      <td><strong>${b.name}</strong></td>
      <td>${b.short_name||'—'}</td>
      <td><span class="badge badge-${b.category}">${b.category||'building'}</span></td>
      <td style="font-size:.78rem;color:var(--text-3);">${b.latitude.toFixed(5)}, ${b.longitude.toFixed(5)}</td>
      <td>${b.floor_count||1}</td>
      <td><div class="tbl-actions">
        <button class="tbl-btn edit" onclick="editBuilding(${b.id})" title="Edit"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pencil-icon lucide-pencil"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg></button></button>
        <button class="tbl-btn del"  onclick="deleteBuilding(${b.id})" title="Delete"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-trash2-icon lucide-trash-2"><path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
      </div></td>
    </tr>`).join('');
}

// Table search
const tableSearch = document.getElementById('tableSearch');
if(tableSearch) tableSearch.oninput = () => {
  const q = tableSearch.value.toLowerCase();
  fetch('/api/buildings').then(r=>r.json()).then(bs => {
    renderBuildingsTable(bs.filter(b =>
      b.name.toLowerCase().includes(q) ||
      (b.short_name||'').toLowerCase().includes(q) ||
      (b.category||'').toLowerCase().includes(q)
    ));
  });
};

// Add/Edit building
const submitBtn = document.getElementById('submitBtn');
if(submitBtn) submitBtn.onclick = async () => {
  const name=document.getElementById('fName').value.trim();
  const lat =parseFloat(document.getElementById('fLat').value);
  const lng =parseFloat(document.getElementById('fLng').value);
  if(!name||isNaN(lat)||isNaN(lng)) { showFeedback('feedbackMsg','Please fill Name, Latitude and Longitude.','error'); return; }
  const body={
    name, short_name:document.getElementById('fShort').value.trim(),
    category:document.getElementById('fCat').value,
    description:document.getElementById('fDesc').value.trim(),
    latitude:lat, longitude:lng,
    floor_count:parseInt(document.getElementById('fFloors').value)||1
  };
  const url  = editingBuildingId ? `/api/buildings/${editingBuildingId}` : '/api/buildings';
  const method = editingBuildingId ? 'PUT' : 'POST';
  const resp = await fetch(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(resp.ok) {
    showFeedback('feedbackMsg', editingBuildingId ? 'Building updated!' : 'Building added!','success');
    cancelEdit(); loadBuildingsTable(); loadDashboard();
  } else {
    const err=await resp.json();
    showFeedback('feedbackMsg',err.error||'Error saving building.','error');
  }
};

function editBuilding(id) {
  const b = allBuildings.find(x=>x.id===id); if(!b) return;
  editingBuildingId=id;
  document.getElementById('fName').value=b.name;
  document.getElementById('fShort').value=b.short_name||'';
  document.getElementById('fCat').value=b.category||'academic';
  document.getElementById('fDesc').value=b.description||'';
  document.getElementById('fLat').value=b.latitude;
  document.getElementById('fLng').value=b.longitude;
  document.getElementById('fFloors').value=b.floor_count||1;
  document.getElementById('formTitle').textContent='Edit Building';
  document.getElementById('submitBtn').textContent='Update Building';
  document.getElementById('cancelEditBtn').hidden=false;
  document.getElementById('pickerCoords').textContent=`${b.latitude.toFixed(5)}, ${b.longitude.toFixed(5)}`;
  if(pickerMap) {
    const pos={lat:b.latitude,lng:b.longitude};
    pickerMap.panTo(pos);
    if(pickerMarker) pickerMarker.position = pos;
    else {
      const dot = document.createElement('div');
      dot.style.cssText = `width:16px;height:16px;background:#1a5c38;border:3px solid #fff;border-radius:50%;box-shadow:0 2px 6px rgba(0,0,0,.4);`;
      pickerMarker = new google.maps.marker.AdvancedMarkerElement({
      position: pos, map: pickerMap, content: dot
    });
    }
  // Scroll to form
  document.getElementById('addSection')?.scrollIntoView({behavior:'smooth'});
  navTo('buildings');
  }
}

function cancelEdit() {
  editingBuildingId=null;
  ['fName','fShort','fDesc','fLat','fLng'].forEach(id=>{const el=document.getElementById(id);if(el)el.value='';});
  document.getElementById('fFloors').value='1';
  document.getElementById('formTitle').textContent='Add Building / Location';
  document.getElementById('submitBtn').textContent='Add Building';
  document.getElementById('cancelEditBtn').hidden=true;
  document.getElementById('pickerCoords').textContent='none';
  if(pickerMarker){pickerMarker.map=null;pickerMarker=null;}
}
const cancelEditBtn=document.getElementById('cancelEditBtn');
if(cancelEditBtn) cancelEditBtn.onclick=cancelEdit;

async function deleteBuilding(id) {
  if(!confirm('Delete this building and all its offices/spaces?')) return;
  await fetch(`/api/buildings/${id}`,{method:'DELETE'});
  loadBuildingsTable(); loadDashboard();
  renderPickerMarkers();
}

/* ── Offices CRUD ─────────────────────────────────────────── */
function loadOfficesTable(filterBldId='') {
  const url = filterBldId ? `/api/offices?building_id=${filterBldId}` : '/api/offices';
  fetch(url).then(r=>r.json()).then(renderOfficesTable);
}

function renderOfficesTable(offices) {
  const tbody=document.getElementById('officesTableBody'); if(!tbody) return;
  tbody.innerHTML=offices.map(o=>`
    <tr>
      <td>${o.name}</td>
      <td>${o.department||'—'}</td>
      <td>${o.building_name||'—'}</td>
      <td>${o.floor||0}</td>
      <td>${o.contact||'—'}</td>
      <td><div class="tbl-actions">
        <button class="tbl-btn edit" onclick="editOffice(${o.id})"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pencil-icon lucide-pencil"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg></button></button>
        <button class="tbl-btn del"  onclick="deleteOffice(${o.id})"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-trash2-icon lucide-trash-2"><path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
      </div></td>
    </tr>`).join('');
}

const oFilter=document.getElementById('oFilterBuilding');
if(oFilter) oFilter.onchange=()=>loadOfficesTable(oFilter.value);

const saveOfficeBtn=document.getElementById('saveOfficeBtn');
if(saveOfficeBtn) saveOfficeBtn.onclick=async()=>{
  const body={
    building_id:document.getElementById('oBuilding').value,
    name:document.getElementById('oName').value.trim(),
    department:document.getElementById('oDept').value.trim(),
    floor:parseInt(document.getElementById('oFloor').value)||1,
    contact:document.getElementById('oContact').value.trim(),
    description:document.getElementById('oDesc').value.trim(),
  };
  if(!body.building_id||!body.name){showFeedback('officeFeedback','Building and Office Name are required.','error');return;}
  const url=editingOfficeId?`/api/offices/${editingOfficeId}`:'/api/offices';
  const method=editingOfficeId?'PUT':'POST';
  const resp=await fetch(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(resp.ok){
    showFeedback('officeFeedback',editingOfficeId?'Office updated!':'Office added!','success');
    cancelOfficeEdit(); loadOfficesTable();
  } else {
    const err=await resp.json(); showFeedback('officeFeedback',err.error||'Error saving office.','error');
  }
};

function editOffice(id) {
  fetch('/api/offices').then(r=>r.json()).then(offices=>{
    const o=offices.find(x=>x.id===id); if(!o) return;
    editingOfficeId=id;
    document.getElementById('oBuilding').value=o.building_id;
    document.getElementById('oName').value=o.name;
    document.getElementById('oDept').value=o.department||'';
    document.getElementById('oFloor').value=o.floor||1;
    document.getElementById('oContact').value=o.contact||'';
    document.getElementById('oDesc').value=o.description||'';
    document.getElementById('saveOfficeBtn').textContent='Update Office';
    document.getElementById('cancelOfficeBtn').hidden=false;
    navTo('offices');
  });
}

function cancelOfficeEdit() {
  editingOfficeId=null;
  ['oBuilding','oName','oDept','oContact','oDesc'].forEach(id=>{const el=document.getElementById(id);if(el)el.value='';});
  document.getElementById('oFloor').value='1';
  document.getElementById('saveOfficeBtn').textContent='Add Office';
  const cb=document.getElementById('cancelOfficeBtn'); if(cb) cb.hidden=true;
}
const cancelOfficeBtn=document.getElementById('cancelOfficeBtn');
if(cancelOfficeBtn) cancelOfficeBtn.onclick=cancelOfficeEdit;

async function deleteOffice(id) {
  if(!confirm('Delete this office?')) return;
  await fetch(`/api/offices/${id}`,{method:'DELETE'});
  loadOfficesTable(); loadDashboard();
}

/* ── Spaces CRUD ──────────────────────────────────────────── */
function loadSpacesTable(filterBldId='') {
  const url=filterBldId?`/api/spaces?building_id=${filterBldId}`:'/api/spaces';
  fetch(url).then(r=>r.json()).then(renderSpacesTable);
}

function renderSpacesTable(spaces) {
  const tbody=document.getElementById('spacesTableBody'); if(!tbody) return;
  tbody.innerHTML=spaces.map(s=>`
    <tr>
      <td>${s.name}</td>
      <td>${s.short_code||'—'}</td>
      <td>${s.space_type||'—'}</td>
      <td>${s.building_name||'—'}</td>
      <td>${s.floor||0}</td>
      <td>${s.capacity||'—'}</td>
      <td><div class="tbl-actions">
        <button class="tbl-btn edit" onclick="editSpace(${s.id})"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pencil-icon lucide-pencil"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg></button></button>
        <button class="tbl-btn del"  onclick="deleteSpace(${s.id})"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-trash2-icon lucide-trash-2"><path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
      </div></td>
    </tr>`).join('');
}

const sFilter=document.getElementById('sFilterBuilding');
if(sFilter) sFilter.onchange=()=>loadSpacesTable(sFilter.value);

const saveSpaceBtn=document.getElementById('saveSpaceBtn');
if(saveSpaceBtn) saveSpaceBtn.onclick=async()=>{
  const body={
    building_id:document.getElementById('sBuilding').value,
    name:document.getElementById('sName').value.trim(),
    short_code:document.getElementById('sShort').value.trim(),
    space_type:document.getElementById('sType').value,
    floor:parseInt(document.getElementById('sFloor').value)||0,
    capacity:parseInt(document.getElementById('sCapacity').value)||null,
    description:document.getElementById('sDesc').value.trim(),
  };
  if(!body.building_id||!body.name){showFeedback('spaceFeedback','Building and Space Name are required.','error');return;}
  const url=editingSpaceId?`/api/spaces/${editingSpaceId}`:'/api/spaces';
  const method=editingSpaceId?'PUT':'POST';
  const resp=await fetch(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(resp.ok){
    showFeedback('spaceFeedback',editingSpaceId?'Space updated!':'Space added!','success');
    cancelSpaceEdit(); loadSpacesTable();
  } else {
    const err=await resp.json(); showFeedback('spaceFeedback',err.error||'Error saving space.','error');
  }
};

function editSpace(id) {
  fetch('/api/spaces').then(r=>r.json()).then(spaces=>{
    const s=spaces.find(x=>x.id===id); if(!s) return;
    editingSpaceId=id;
    document.getElementById('sBuilding').value=s.building_id;
    document.getElementById('sName').value=s.name;
    document.getElementById('sShort').value=s.short_code||'';
    document.getElementById('sType').value=s.space_type||'lecture_hall';
    document.getElementById('sFloor').value=s.floor||0;
    document.getElementById('sCapacity').value=s.capacity||'';
    document.getElementById('sDesc').value=s.description||'';
    document.getElementById('saveSpaceBtn').textContent='Update Space';
    document.getElementById('cancelSpaceBtn').hidden=false;
    navTo('spaces');
  });
}

function cancelSpaceEdit() {
  editingSpaceId=null;
  ['sBuilding','sName','sShort','sCapacity','sDesc'].forEach(id=>{const el=document.getElementById(id);if(el)el.value='';});
  document.getElementById('sFloor').value='0';
  document.getElementById('saveSpaceBtn').textContent='Add Space';
  const cb=document.getElementById('cancelSpaceBtn'); if(cb) cb.hidden=true;
}
const cancelSpaceBtn=document.getElementById('cancelSpaceBtn');
if(cancelSpaceBtn) cancelSpaceBtn.onclick=cancelSpaceEdit;

async function deleteSpace(id) {
  if(!confirm('Delete this space?')) return;
  await fetch(`/api/spaces/${id}`,{method:'DELETE'});
  loadSpacesTable(); loadDashboard();
}

/* ── Route builder ───────────────────────────────────────── */
function addWaypoint(latLng) {
  routeWaypoints.push(latLng);

  const dot = document.createElement('div');
  dot.style.cssText = `width:14px;height:14px;background:#1a5c38;border:2px solid #fff;border-radius:50%;cursor:pointer;`;

  const marker = new google.maps.marker.AdvancedMarkerElement({
    position: latLng,
    map: routeMap,
    title: `Waypoint ${routeWaypoints.length}`,
    content: dot,
  });

  marker.addListener('gmp-click', () => {
    const idx = waypointMarkers.indexOf(marker);
    if (idx > -1) {
      routeWaypoints.splice(idx, 1);
      waypointMarkers.splice(idx, 1);
      marker.map = null;
      updateRoutePolyline();
    }
  });

  waypointMarkers.push(marker);
  document.getElementById('waypointCount').textContent = routeWaypoints.length;
  updateRoutePolyline();
}

function updateRoutePolyline() {
  if(routePolyline) routePolyline.setMap(null);
  if(routeWaypoints.length<2) return;
  routePolyline=new google.maps.Polyline({
    path:routeWaypoints, map:routeMap,
    strokeColor:'#1a5c38', strokeOpacity:.8, strokeWeight:3,
    icons:[{icon:{path:'M 0,-1 0,1',strokeOpacity:1,scale:4},offset:'0',repeat:'20px'}]
  });
}

const clearRouteBtn=document.getElementById('clearRouteBtn');
if(clearRouteBtn) clearRouteBtn.onclick=()=>{
  routeWaypoints=[]; waypointMarkers.forEach(m=>m.setMap(null)); waypointMarkers=[];
  if(routePolyline){waypointMarkers.forEach(m => m.map = null);routePolyline=null;}
  document.getElementById('waypointCount').textContent=0;
};

const saveRouteBtn=document.getElementById('saveRouteBtn');
if(saveRouteBtn) saveRouteBtn.onclick=async()=>{
  const fromId=document.getElementById('rFrom').value;
  const toId  =document.getElementById('rTo').value;
  if(!fromId||!toId){showFeedback('routeFeedback','Select From and To buildings.','error');return;}
  if(routeWaypoints.length<2){showFeedback('routeFeedback','Add at least 2 waypoints on the map.','error');return;}
  const body={
    from_building_id:parseInt(fromId), to_building_id:parseInt(toId),
    instruction:document.getElementById('rInstruction').value.trim()||'Follow the marked footpath.',
    walk_minutes:parseInt(document.getElementById('rWalkMins').value)||0,
    landmarks:document.getElementById('rLandmarks').value.trim(),
    waypoints:routeWaypoints.map(p=>({lat:p.lat(),lng:p.lng()})),
  };
  const resp=await fetch('/api/routes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(resp.ok){
    showFeedback('routeFeedback','Route saved!','success');
    clearRouteBtn.click(); loadRoutes();
  } else {
    const err=await resp.json(); showFeedback('routeFeedback',err.error||'Error saving route.','error');
  }
};

function loadRoutes() {
  const list=document.getElementById('savedRoutesList'); if(!list) return;
  fetch('/api/routes').then(r=>r.json()).then(routes=>{
    list.innerHTML=routes.map(r=>`
      <div style="display:flex;align-items:center;justify-content:space-between;padding:.5rem .75rem;background:var(--bg-2);border-radius:var(--radius-sm);font-size:.82rem;">
        <span>📍 <strong>${r.from_name}</strong> → <strong>${r.to_name}</strong> (${r.waypoints?.length||0} pts)</span>
        <button class="tbl-btn del" onclick="deleteRoute(${r.id})"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-trash2-icon lucide-trash-2"><path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
      </div>`).join('') || '<div style="color:var(--text-3);font-size:.82rem;">No routes saved yet.</div>';
  });
}

async function deleteRoute(id) {
  if(!confirm('Delete this route?')) return;
  await fetch(`/api/routes/${id}`,{method:'DELETE'});
  loadRoutes();
}

/* ── Directory ───────────────────────────────────────────── */
let dirBuildings=[], dirOffices=[], dirSpaces=[];

function loadDirectoryData() {
  Promise.all([
    fetch('/api/buildings').then(r=>r.json()),
    fetch('/api/offices').then(r=>r.json()),
    fetch('/api/spaces').then(r=>r.json()),
  ]).then(([buildings, offices, spaces])=>{
    dirBuildings=buildings; dirOffices=offices; dirSpaces=spaces;
    renderDirBuildings(); renderDirOffices(); renderDirSpaces();
    // Populate building selects in directory filters
    ['dirOffBuilding','dirSpcBuilding'].forEach(id=>{
      const sel=document.getElementById(id); if(!sel) return;
      sel.innerHTML='<option value="">All buildings</option>';
      buildings.forEach(b=>sel.add(new Option(b.name,b.id)));
    });
  });
}

function renderDirBuildings(filter='',cat='') {
  const tbody=document.getElementById('dirBldBody'); if(!tbody) return;
  const items=dirBuildings.filter(b=>{
    const q=filter.toLowerCase();
    return (!q||b.name.toLowerCase().includes(q)||(b.short_name||'').toLowerCase().includes(q)) &&
           (!cat||b.category===cat);
  });
  tbody.innerHTML=items.map(b=>`
    <tr>
      <td><strong>${b.name}</strong></td>
      <td>${b.short_name||'—'}</td>
      <td><span class="badge badge-${b.category}">${b.category||'building'}</span></td>
      <td style="font-size:.8rem;color:var(--text-3);">${(b.description||'').slice(0,60)}${b.description?.length>60?'…':''}</td>
      <td style="font-size:.68rem;color:var(--text-3);">${b.latitude.toFixed(4)}, ${b.longitude.toFixed(4)}</td>
      <td><div class="tbl-actions">
        <button class="tbl-btn edit" onclick="editBuilding(${b.id})"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pencil-icon lucide-pencil"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg></button></button>
        <button class="tbl-btn del"  onclick="deleteBuilding(${b.id})"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-trash2-icon lucide-trash-2"><path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
      </div></td>
    </tr>`).join('') || '<tr><td colspan="6" style="text-align:center;color:var(--text-3);padding:2rem;">No results</td></tr>';
}

function renderDirOffices(filter='',bldId='') {
  const tbody=document.getElementById('dirOffBody'); if(!tbody) return;
  const items=dirOffices.filter(o=>{
    const q=filter.toLowerCase();
    return (!q||o.name.toLowerCase().includes(q)||(o.department||'').toLowerCase().includes(q)) &&
           (!bldId||String(o.building_id)===String(bldId));
  });
  tbody.innerHTML=items.map(o=>`
    <tr>
      <td>${o.name}</td>
      <td>${o.department||'—'}</td>
      <td>${o.building_name||'—'}</td>
      <td>${o.floor||0}</td>
      <td>${o.contact||'—'}</td>
      <td><div class="tbl-actions">
        <button class="tbl-btn edit" onclick="editOffice(${o.id})"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pencil-icon lucide-pencil"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg></button></button>
        <button class="tbl-btn del"  onclick="deleteOffice(${o.id})"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-trash2-icon lucide-trash-2"><path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
      </div></td>
    </tr>`).join('') || '<tr><td colspan="6" style="text-align:center;color:var(--text-3);padding:2rem;">No results</td></tr>';
}

function renderDirSpaces(filter='',bldId='',type='') {
  const tbody=document.getElementById('dirSpcBody'); if(!tbody) return;
  const items=dirSpaces.filter(s=>{
    const q=filter.toLowerCase();
    return (!q||s.name.toLowerCase().includes(q)||(s.short_code||'').toLowerCase().includes(q)) &&
           (!bldId||String(s.building_id)===String(bldId)) &&
           (!type||s.space_type===type);
  });
  tbody.innerHTML=items.map(s=>`
    <tr>
      <td>${s.name}</td>
      <td>${s.short_code||'—'}</td>
      <td>${s.space_type||'—'}</td>
      <td>${s.building_name||'—'}</td>
      <td>${s.floor||0}</td>
      <td>${s.capacity||'—'}</td>
      <td><div class="tbl-actions">
        <button class="tbl-btn edit" onclick="editSpace(${s.id})"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pencil-icon lucide-pencil"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg></button>
        <button class="tbl-btn del"  onclick="deleteSpace(${s.id})"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-trash2-icon lucide-trash-2"><path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
      </div></td>
    </tr>`).join('') || '<tr><td colspan="7" style="text-align:center;color:var(--text-3);padding:2rem;">No results</td></tr>';
}

// Directory filter wiring
const dirBldSearch=document.getElementById('dirBldSearch');
const dirBldCat   =document.getElementById('dirBldCat');
if(dirBldSearch) dirBldSearch.oninput=()=>renderDirBuildings(dirBldSearch.value,dirBldCat?.value||'');
if(dirBldCat)    dirBldCat.onchange  =()=>renderDirBuildings(dirBldSearch?.value||'',dirBldCat.value);

const dirOffSearch   =document.getElementById('dirOffSearch');
const dirOffBuilding =document.getElementById('dirOffBuilding');
if(dirOffSearch)   dirOffSearch.oninput   =()=>renderDirOffices(dirOffSearch.value,dirOffBuilding?.value||'');
if(dirOffBuilding) dirOffBuilding.onchange=()=>renderDirOffices(dirOffSearch?.value||'',dirOffBuilding.value);

const dirSpcSearch   =document.getElementById('dirSpcSearch');
const dirSpcBuilding =document.getElementById('dirSpcBuilding');
const dirSpcType     =document.getElementById('dirSpcType');
const updateDirSpaces=()=>renderDirSpaces(dirSpcSearch?.value||'',dirSpcBuilding?.value||'',dirSpcType?.value||'');
if(dirSpcSearch)   dirSpcSearch.oninput   =updateDirSpaces;
if(dirSpcBuilding) dirSpcBuilding.onchange=updateDirSpaces;
if(dirSpcType)     dirSpcType.onchange    =updateDirSpaces;

/* ── Feedback helper ─────────────────────────────────────── */
function showFeedback(id, msg, type) {
  const el=document.getElementById(id); if(!el) return;
  el.textContent=msg; el.className=`feedback-msg ${type}`; el.style.display='block';
  setTimeout(()=>{el.style.display='none';},10000);
}