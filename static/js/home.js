/* Campus Navigator Home — chat logic */

const chatInput = document.getElementById('chatInput');
const sendBtn = document.getElementById('sendBtn');
const chatMessages = document.getElementById('chatMessages');
const inputBtn = document.getElementById('input-btn');

let currentBuilding = null;
let selectedFile = null;
let chatHistory = [];

// Load stats
async function loadStats() {
  try {
    const [buildings, spaces, offices] = await Promise.all([
      fetch('/api/buildings').then(r => {
        if (!r.ok) throw new Error('buildings failed');
        return r.json();
      }),
      fetch('/api/spaces').then(r => {
        if (!r.ok) throw new Error('spaces failed');
        return r.json();
      }),
      fetch('/api/offices').then(r => {
        if (!r.ok) throw new Error('offices failed');
        return r.json();
      }),
    ]);
    animateCount('statBuildings', buildings.length);
    animateCount('statSpaces', spaces.length);
    animateCount('statOffices', offices.length);
  } catch (e) {
    console.error('Stats load failed:', e);
    // Retry once after 1 second
    setTimeout(loadStats, 1000);
  }
}
loadStats();

function animateCount(id, target) {
  const el = document.getElementById(id);
  if (!el) return;
  let current = 0;
  const step = Math.ceil(target / 20);
  const timer = setInterval(() => {
    current = Math.min(current + step, target);
    el.textContent = current;
    if (current >= target) clearInterval(timer);
  }, 40);
}

// Messages
function addMessage(role, html, actions = []) {
  const greeting = document.getElementById('aiGreeting');
  const input = document.getElementById('inputArea')
  if (greeting) {
    greeting.classList.add('hidden');
    input.classList.add('bottom');
  }
  
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;


  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.innerHTML = html;

  if (actions.length) {
    const act = document.createElement('div');
    act.className = 'msg-actions';
    actions.forEach(({ label, onClick }) => {
      const btn = document.createElement('button');
      btn.className = 'msg-action-btn';
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      act.appendChild(btn);
    });
    bubble.appendChild(act);
  }

  wrap.appendChild(bubble);
  chatMessages.appendChild(wrap);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return wrap;
}

function addTyping() {
  const wrap = document.createElement('div');
  wrap.className = 'msg bot';
  wrap.id = 'typingIndicator';
  const dots = document.createElement('div');
  dots.className = 'typing-dots';
  dots.innerHTML = '<span></span><span></span><span></span>';
  wrap.appendChild(dots);
  chatMessages.appendChild(wrap);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return wrap;
}

function removeTyping() {
  const t = document.getElementById('typingIndicator');
  if (t) t.remove();
}

function parseMarkdown(text) {
  return text
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/\n/g, '<br>');
}

function getUserLocation() {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (position) => {
        resolve({
          lat: position.coords.latitude,
          lng: position.coords.longitude
        });
      },
      (error) => {
        reject(error);
      }
    );
  });
}
// Send regular query
async function sendQuery(query) {
  if (!query.trim()) return;
  chatInput.value = '';
  sendBtn.disabled = true;
  addMessage('user', parseMarkdown(query));
  addTyping();
  let coords = null;

  try {
    coords = await getUserLocation();
  } catch (err) {
    coords = null;
  }

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: query,
        lat: coords ? coords.lat : null,
        lng: coords ? coords.lng : null,
        history: chatHistory,
        weather: document.getElementById('weatherTemp')?.textContent || null
      })
    });
    const data = await response.json();
    removeTyping();
    
    if (data.error) {
      addMessage('bot', 'Something went wrong. Please try again.');
      return;
    }

    chatHistory.push({ role: 'user', text: query });
    chatHistory.push({ role: 'model', text: data.response });
    if (chatHistory.length > 12) chatHistory = chatHistory.slice(-12);
    
    currentBuilding = data.matched_building;
    const actions = [];
    if (data.redirect && data.map_url) {
      actions.push({
        label: 'View on Map',
        onClick: () => window.location.href = data.map_url
      });
    }

    addMessage('bot', parseMarkdown(data.response), actions);
  } catch (error) {
    console.error('Chat error:', error);
    removeTyping();
    addMessage('bot', 'Could not reach the server.');
  } finally {
    sendBtn.disabled = false;
    chatInput.focus();
  }
}

// Single click handler for send button
sendBtn.addEventListener('click', async () => {
  const query = chatInput.value.trim();

  if (selectedFile) {
    // Handle file upload
    sendBtn.disabled = true;

    try {
      const formData = new FormData();

      if (selectedFile.type.includes('pdf')) {
        formData.append('pdf', selectedFile);
      } else {
        const text = await selectedFile.text();
        formData.append('text', text);
      }

      const response = await fetch('/api/timetable/upload', {
        method: 'POST',
        body: formData
      });

      const data = await response.json();
      selectedFile = null;
      document.querySelector('.uploaded-file-card')?.remove();

      if (data.success) {
        const msg = `Success: ${data.message}`;
        addMessage('bot', msg, [
          {
            label: 'Plan My Day',
            onClick: (e) => {
              e.target.disabled = true;
              planMyDay(); }
          }
        ]);
      } else {
        addMessage('bot', `Error: ${data.error}`);
      }
    } catch (error) {
      console.error('Upload failed:', error);
      addMessage('bot', 'Upload failed. Try again.');
    } finally {
      sendBtn.disabled = false;
    }
  } else if (query) {
    // Handle regular chat
    sendQuery(query);
  }
});

async function planMyDay() {
  addTyping();
  try {
    const response = await fetch('/api/routes/plan-day');
    const data = await response.json();
    removeTyping();

    if (data.message) {
      addMessage('bot', data.message);
      chatHistory.push({ role: 'model', text: data.message });
      if (chatHistory.length > 12) chatHistory = chatHistory.slice(-12);
      return;
    }

    let summary = `Here's your day: ${data.stops.length} stop(s), ` +
      `${data.route.total_walk_minutes} min total walking (${data.route.total_distance_meters}m). ` +
      `Roughly ${data.total_steps.toLocaleString()} steps, ${data.total_calories} calories.`;

    if (data.skipped.length) {
      const names = data.skipped.map(s => s.course_code).join(', ');
      summary += ` Couldn't locate: ${names}.`;
    }

    if (data.breaks.length) {
      data.breaks.forEach(b => {
        summary += `\n\nYou've got a ${b.gap_minutes}-min break after ${b.after_course}.`;
        if (b.nearest_facility) {
          summary += ` ${b.nearest_facility.name} is nearby — tap View on Map to locate it.`;
        }
      });
    }

    scheduleClassNotifications(data.stops);

    const actions = [
      {
        label: 'View on Map',
        onClick: () => {
          // pass stop building IDs to the map page
          const ids = data.stops.map(s => s.building_id).join(',');
          window.location.href = `/map?stops=${ids}`;
        }
      }
    ];

    addMessage('bot', summary, actions);
    chatHistory.push({ role: 'model', text: summary });
    if (chatHistory.length > 12) chatHistory = chatHistory.slice(-12);
  } catch (error) {
    console.error('Plan my day error:', error);
    removeTyping();
    addMessage('bot', 'Could not build your day plan. Try again.');
  }
}

let scheduledNotificationTimers = [];

function scheduleClassNotifications(stops) {
  scheduledNotificationTimers.forEach(id => clearTimeout(id));
  scheduledNotificationTimers = [];

  if (!('Notification' in window)) return;
  if (Notification.permission !== 'granted') {
    Notification.requestPermission();
    return;
  }

  const now = new Date();
  stops.forEach(stop => {
    if (!stop.start_time) return;
    const [h, m] = stop.start_time.split(':').map(Number);
    const classTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
    const notifyTime = new Date(classTime.getTime() - 5 * 60 * 1000);
    const msUntilNotify = notifyTime - now;

    if (msUntilNotify > 0) {
      const timerId = setTimeout(() => {
        new Notification('Class starting soon', {
          body: `${stop.course_code} at ${stop.venue || 'venue TBD'} starts in 5 minutes.`
        });
      }, msUntilNotify);
      scheduledNotificationTimers.push(timerId);
    }
  });
}

chatInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (selectedFile) {
      sendBtn.click();
    } else {
      sendQuery(chatInput.value);
    }
  }
});

function setQuery(q) {
  chatInput.value = q;
  chatInput.focus();
  sendQuery(q);
}

// File upload button
if (inputBtn) {
  inputBtn.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,.txt';
    input.onchange = (e) => {
      selectedFile = e.target.files[0];
      if (selectedFile) {
        displayUploadedFile();
      }
    };
    input.click();
  });
}

function displayUploadedFile() {
  const fileCard = document.getElementById('fileCard');
  fileCard.style.display = 'block';

  let fileType = 'File';
  if (selectedFile.type.includes('pdf')) fileType = 'PDF';
  else fileType = 'Text';
  // const input = document.getElementById('inputArea');
  // function positionFileCard(input, fileCard) {
  // // 1. Get the boundary coordinates of the input
  // const rect = input.getBoundingClientRect();

  // // 2. Account for page scrolling so the card doesn't misalign when scrolling
  // const scrollTop = window.scrollY || document.documentElement.scrollTop;
  // const scrollLeft = window.scrollX || document.documentElement.scrollLeft;

  // // 3. Apply coordinates (Example: Placing the card directly below the input)
  // uploaded-file-card.style.top = `${rect.top + scrollTop}px`;
  // uploaded-file-card.style.left = `${rect.left + scrollLeft}px`;
  // }

  fileCard.innerHTML = `
    <div class="file-icon">${fileType}</div>
    <div class="file-info">
      <div class="file-name">${selectedFile.name}</div>
      <div class="file-size">${(selectedFile.size / 1024).toFixed(1)} KB</div>
    </div>
    <button class="file-remove" onclick="removeUploadedFile(this)"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-x-icon lucide-x"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
  `;

  chatMessages.appendChild(fileCard);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function removeUploadedFile(btn) {
  selectedFile = null;
  btn.closest('.uploaded-file-card').remove();
}

//Dark Mode
const toggle = document.getElementById('themeToggle');

toggle.addEventListener('click', () => {
    const current = document.documentElement.dataset.theme;

    if(current === 'dark'){
        document.documentElement.dataset.theme = 'light';
        localStorage.setItem('theme','light');
    }else{
        document.documentElement.dataset.theme = 'dark';
        localStorage.setItem('theme','dark');
    }
});

document.documentElement.dataset.theme =
    localStorage.getItem('theme') || 'light';
async function loadWeather() {
  try {
    // Makurdi coordinates
    const res = await fetch(
      'https://api.open-meteo.com/v1/forecast?latitude=7.7256&longitude=8.5477&current=temperature_2m,weathercode&timezone=Africa%2FLagos'
    );
    const data = await res.json();
    const temp = Math.round(data.current.temperature_2m);
    const code = data.current.weathercode;
    const desc = weatherDesc(code);
    const tempEl = document.getElementById('weatherTemp');
    const descEl = document.getElementById('weatherDesc');
    if (tempEl) tempEl.textContent = `${temp}°C`;
    if (descEl) descEl.textContent = desc;
  } catch (e) {
    const descEl = document.getElementById('weatherDesc');
    if (descEl) descEl.textContent = 'Unavailable';
  }
}

function weatherDesc(code) {
  if (code === 0) return 'Clear sky';
  if (code <= 3) return 'Partly cloudy';
  if (code <= 49) return 'Foggy';
  if (code <= 69) return 'Rainy';
  if (code <= 79) return 'Snowy';
  if (code <= 99) return 'Thunderstorm';
  return 'Unknown';
}


loadWeather();