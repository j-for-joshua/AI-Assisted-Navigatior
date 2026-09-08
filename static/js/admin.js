/* ── BSU Admin Dashboard JS ──────────────────────────────── */
'use strict';

let allBuildings = [];
let editingBuildingId = null;
let editingOfficeId   = null;
let editingSpaceId    = null;
let miniMap, pickerMap;
let pickerMarker = null;
let routeWaypoints   = [];
let routePolyline    = null;
let waypointMarkers  = [];
let pickerMarkers = [];
let pathMap = null;
let pathNodes = [];
let pathEdges = [];
let nodeMarkers = {};      // node id → AdvancedMarkerElement
let edgePolylines = [];    // array of google.maps.Polyline
let selectedNodeId = null; // first node selected in connect mode
let pathMode = 'place';    // 'place' or 'connect'
let initialized = false;

/* ── initMap (Google Maps callback) ─────────────────────── */
window.initMap = async function() {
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
  await loadBuildings();

  populateBuildingSelects();

  loadBuildingsTable();
  renderPickerMarkers();
  loadOfficesTable();
  loadSpacesTable();
  loadDirectoryData();
  loadDashboard();
}


function initPathEditor() {
  if (!initialized) {
    pathMap = new google.maps.Map(document.getElementById('pathMap'), {
      center: { lat: 7.726636, lng: 8.558 },
      zoom: 17,
      mapTypeId: 'satellite',
      disableDefaultUI: true,
      zoomControl: true,
      mapId: 'cba0f345bbc76ac2a52f94c3',
    });

    allBuildings.forEach(b => {
      const dot = document.createElement('div');
      dot.style.cssText = `width:10px;height:10px;background:#f59e0b;border:2px solid #fff;border-radius:50%;opacity:.6;`;
      new google.maps.marker.AdvancedMarkerElement({
        position: { lat: b.latitude, lng: b.longitude },
        map: pathMap,
        title: b.name,
        content: dot,
      });
    });

    pathMap.addListener('click', e => handleMapClick(e.latLng, allBuildings));
    setupControls();
    initialized = true;
  }

  google.maps.event.trigger(pathMap, 'resize');
  loadPathNetwork();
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

/* Load Buuildings */
async function loadBuildings() {
    const response = await fetch("/api/buildings");
    allBuildings = await response.json();

    populateBuildingSelects();
    renderPickerMarkers();
}

/* ── Dashboard ───────────────────────────────────────────── */
async function loadDashboard() {
  try {
    const [buildings, spaces, offices, activity] = await Promise.all([
      fetch('/api/buildings').then(r=>r.json()),
      fetch('/api/spaces').then(r=>r.json()),
      fetch('/api/offices').then(r=>r.json()),
      fetch('/api/activity').then(r=>r.json()),
    ]);
    allBuildings = buildings;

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
  const ids = ['oBuilding','sBuilding','oFilterBuilding','sFilterBuilding','rFrom','rTo','dirOffBuilding','dirSpcBuilding','markBuilding'];
  ids.forEach(id => {
    const sel = document.getElementById(id);
    if(!sel) return;
    const hasAll = ['oFilterBuilding','sFilterBuilding','dirOffBuilding','dirSpcBuilding','markBuilding'].includes(id);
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

/* ── Path Network Editor ─────────────────────────────────── */


// ── Load existing network ─────────────────────────────────
async function loadPathNetwork() {
  try {
    const [nodes, edges] = await Promise.all([
      fetch('/api/path/nodes').then(r => r.json()),
      fetch('/api/path/edges').then(r => r.json()),
    ]);

    pathNodes = nodes;
    pathEdges = edges;

    // Clear existing markers and lines
    Object.values(nodeMarkers).forEach(m => m.map = null);
    nodeMarkers = {};
    edgePolylines.forEach(p => p.setMap(null));
    edgePolylines = [];

    // Render all nodes
    nodes.forEach(n => renderNode(n));

    // Render all edges
    edges.forEach(e => renderEdge(e));

    updateCounts();
  } catch (err) {
    console.error('Failed to load path network:', err);
  }
}

// ── Render a single node on the map ──────────────────────
function renderNode(node) {
  const dot = document.createElement('div');

  // Building nodes are gold, junctions are green
  // This visually shows which nodes are attached to buildings
  const color = node.node_type === 'building' ? '#f59e0b' : '#22c55e';

  dot.style.cssText = `
    width: 12px; height: 12px;
    background: ${color};
    border: 2px solid #fff;
    border-radius: 50%;
    cursor: pointer;
    transition: transform .15s;
  `;

  const marker = new google.maps.marker.AdvancedMarkerElement({
    position: { lat: node.latitude, lng: node.longitude },
    map: pathMap,
    title: node.name || `Node ${node.id}`,
    content: dot,
  });

  marker.addListener('gmp-click', () => handleNodeClick(node, dot));
  nodeMarkers[node.id] = marker;
  return marker;
}

// ── Render an edge (line between two nodes) ───────────────
function renderEdge(edge) {
  const line = new google.maps.Polyline({
    path: [
      { lat: edge.from_lat, lng: edge.from_lng },
      { lat: edge.to_lat,   lng: edge.to_lng   },
    ],
    map: pathMap,
    strokeColor: '#22c55e',
    strokeOpacity: 0.8,
    strokeWeight: 2,
  });

  // Click edge to delete it
  line.addListener('click', async () => {
    if (!confirm('Delete this path connection?')) return;
    await fetch(`/api/path/edges/${edge.id}`, { method: 'DELETE' });
    line.setMap(null);
    edgePolylines = edgePolylines.filter(p => p !== line);
    updateCounts();
  });

  edgePolylines.push(line);
}

// ── Handle click on the map ───────────────────────────────
async function handleMapClick(latLng, buildings) {
  if (pathMode !== 'place') return;

  const lat = latLng.lat();
  const lng = latLng.lng();

  // Check if "snap to building" is on
  const snap = document.getElementById('snapToBuilding').checked;
  let nodeType = 'junction';
  let buildingId = null;
  let name = '';

  if (snap) {
    // Find nearest building within 20 meters
    const nearest = buildings.reduce((best, b) => {
      const d = haversineMeters(lat, lng, b.latitude, b.longitude);
      return d < best.dist ? { b, dist: d } : best;
    }, { b: null, dist: Infinity });

    if (nearest.dist < 20) {
      nodeType  = 'building';
      buildingId = nearest.b.id;
      name      = nearest.b.name + ' Entrance';
    }
  }

  try {
    const response = await fetch('/api/path/nodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ latitude: lat, longitude: lng, node_type: nodeType, building_id: buildingId, name }),
    });

    const node = await response.json();
    pathNodes.push(node);
    renderNode(node);
    updateCounts();
  } catch (err) {
    console.error('Failed to add node:', err);
  }
}

// ── Handle click on an existing node ─────────────────────
async function handleNodeClick(node, dot) {
  if (pathMode === 'place') {
    // In place mode, clicking a node deletes it
    if (!confirm(`Delete node "${node.name || 'Node ' + node.id}"? This removes all its connections too.`)) return;
    await fetch(`/api/path/nodes/${node.id}`, { method: 'DELETE' });
    nodeMarkers[node.id].map = null;
    delete nodeMarkers[node.id];
    pathNodes = pathNodes.filter(n => n.id !== node.id);
    await loadPathNetwork(); // reload to remove orphaned edges
    return;
  }

  // In connect mode, first click selects a node, second click connects them
  if (selectedNodeId === null) {
    // First selection — highlight it
    selectedNodeId = node.id;
    dot.style.transform = 'scale(1.6)';
    dot.style.background = '#a78bfa';
    document.getElementById('pathTip').textContent =
      `Selected: ${node.name || 'Node ' + node.id}. Now click the node to connect it to.`;
  } else {
    if (selectedNodeId === node.id) {
      // Clicked same node — deselect
      clearSelection();
      return;
    }

    // Second selection — create edge between the two nodes
    try {
      const response = await fetch('/api/path/edges', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from_node_id: selectedNodeId,
          to_node_id:   node.id,
        }),
      });
      const edge = await response.json();

      // Get coordinates for rendering
      const fromNode = pathNodes.find(n => n.id === selectedNodeId);
      renderEdge({
        ...edge,
        from_lat: fromNode.latitude,
        from_lng: fromNode.longitude,
        to_lat:   node.latitude,
        to_lng:   node.longitude,
      });

      pathEdges.push(edge);
      updateCounts();
      showFeedback('pathFeedback', `Connected! Distance: ${edge.distance_meters}m`, 'success');
    } catch (err) {
      console.error('Failed to add edge:', err);
    }

    clearSelection();
  }
}

// ── Mode switching ────────────────────────────────────────
function setupControls() {
  document.getElementById('togglePathMode').addEventListener('click', () => {
    pathMode = pathMode === 'place' ? 'connect' : 'place';
    clearSelection();

    const label  = document.getElementById('pathModeLabel');
    const btn    = document.getElementById('togglePathMode');
    const tip    = document.getElementById('pathTip');

    if (pathMode === 'place') {
      label.textContent = 'Mode: Place Node';
      btn.textContent   = 'Switch to Connect Mode';
      tip.textContent   = 'Click anywhere on the map to place a junction node. Click an existing node to delete it.';
    } else {
      label.textContent = 'Mode: Connect Nodes';
      btn.textContent   = 'Switch to Place Mode';
      tip.textContent   = 'Click a node to select it (turns purple), then click another node to draw a path between them.';
    }
  });

  document.getElementById('savePathNetwork').addEventListener('click', () => {
  showFeedback('pathFeedback', `Network saved — ${pathNodes.length} nodes, ${pathEdges.length} edges.`, 'success');
  });
  document.getElementById('deleteLastNode').addEventListener('click', async () => {
    if (!pathNodes.length) return;
    const last = pathNodes[pathNodes.length - 1];
    await fetch(`/api/path/nodes/${last.id}`, { method: 'DELETE' });
    nodeMarkers[last.id].map = null;
    delete nodeMarkers[last.id];
    pathNodes.pop();
    await loadPathNetwork();
  });
}

function clearSelection() {
  // Reset any highlighted node back to normal color
  if (selectedNodeId !== null) {
    const marker = nodeMarkers[selectedNodeId];
    if (marker) {
      const dot = marker.content;
      const node = pathNodes.find(n => n.id === selectedNodeId);
      dot.style.transform = 'scale(1)';
      dot.style.background = node?.node_type === 'building' ? '#f59e0b' : '#22c55e';
    }
  }
  selectedNodeId = null;
  document.getElementById('pathTip').textContent =
    pathMode === 'place'
      ? 'Click anywhere on the map to place a junction node.'
      : 'Click a node to select it, then click another to connect them.';
}

function updateCounts() {
  const nc = document.getElementById('nodeCount');
  const ec = document.getElementById('edgeCount');
  if (nc) nc.textContent = pathNodes.length;
  if (ec) ec.textContent = pathEdges.length;
}

// ── Haversine in metres ───────────────────────────────────
function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2
    + Math.cos(lat1 * Math.PI/180) * Math.cos(lat2 * Math.PI/180)
    * Math.sin(dLng/2)**2;
  return 2 * R * Math.asin(Math.sqrt(a));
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

document.documentElement.dataset.theme = localStorage.getItem('theme') || 'light';