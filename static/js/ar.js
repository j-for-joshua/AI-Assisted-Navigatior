const arTargetName  = document.getElementById('arTargetName');
const arTargetDist  = document.getElementById('arTargetDist');
const arDestMarker  = document.getElementById('arDestMarker');

let targetBuilding = null;

async function loadTargetBuilding() {
  if (!BUILDING_ID) {
    arTargetName.textContent = 'No destination set';
    return;
  }
  try {
    const buildings = await fetch('/api/buildings').then(r => r.json());
    targetBuilding = buildings.find(b => b.id == BUILDING_ID);
    if (!targetBuilding) {
      arTargetName.textContent = 'Building not found';
      return;
    }
    arTargetName.textContent = targetBuilding.name;
    placeMarker();
    navigator.geolocation.watchPosition(updateDistance, null, { enableHighAccuracy: true });
  } catch (err) {
    console.error('Failed to load building:', err);
    arTargetName.textContent = 'Could not load destination';
  }
}

function placeMarker() {
  const label = document.createElement('a-entity');
  label.setAttribute('gps-new-entity-place', `latitude: ${targetBuilding.latitude}; longitude: ${targetBuilding.longitude};`);
  label.setAttribute('geometry', 'primitive: plane; width: 4; height: 1.4');
  label.setAttribute('material', 'color: #16a34a; opacity: 0.92; shader: flat');
  label.setAttribute('text', `value: ${targetBuilding.name}; align: center; color: #ffffff; width: 8; wrapCount: 20`);
  label.setAttribute('look-at', '[gps-new-camera]');

  const cone = document.createElement('a-entity');
  cone.setAttribute('gps-new-entity-place', `latitude: ${targetBuilding.latitude}; longitude: ${targetBuilding.longitude};`);
  cone.setAttribute('geometry', 'primitive: cone; radiusBottom: 1.2; radiusTop: 0; height: 2.5');
  cone.setAttribute('material', 'color: #16a34a; shader: flat');
  cone.setAttribute('position', '0 2.2 0');
  cone.setAttribute('animation', 'property: position; to: 0 2.8 0; dir: alternate; dur: 900; loop: true; easing: easeInOutSine');

  arDestMarker.appendChild(label);
  arDestMarker.appendChild(cone);
}

function updateDistance(position) {
  if (!targetBuilding) return;
  const d = calcDistance(position.coords.latitude, position.coords.longitude, targetBuilding.latitude, targetBuilding.longitude);
  arTargetDist.textContent = d < 1000 ? `${d} m away` : `${(d / 1000).toFixed(1)} km away`;
}

function calcDistance(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
          + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

document.getElementById('arBack').addEventListener('click', () => window.history.back());

document.getElementById('arStart').addEventListener('click', async () => {
  if (typeof DeviceOrientationEvent !== 'undefined' &&
      typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      const perm = await DeviceOrientationEvent.requestPermission();
      if (perm !== 'granted') {
        arTargetName.textContent = 'Compass access denied — AR needs it to work.';
        return;
      }
    } catch (err) {
      console.error('Orientation permission error:', err);
    }
  }
  document.getElementById('arStart').remove();
  loadTargetBuilding();
});