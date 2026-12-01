/* Campus Navigator Home — chat logic */

const chatInput = document.getElementById('chatInput');
const sendBtn = document.getElementById('sendBtn');
const chatMessages = document.getElementById('chatMessages');
const inputBtn = document.getElementById('input-btn');

function resizeChatInput() {
  const maxHeight = 200;
  chatInput.style.height = 'auto';
  chatInput.style.height = `${Math.min(chatInput.scrollHeight, maxHeight)}px`;
  chatInput.style.overflowY = chatInput.scrollHeight > maxHeight ? 'auto' : 'hidden';
}

let currentBuilding = null;
let selectedFile = null;
let chatHistory = [];

// Visible conversation, persisted to sessionStorage so it survives page navigation.
const CHAT_STATE_KEY = 'moaum_chat_state';
let chatLog = []; // [{role, html, actions}] -- actions are plain data, never closures

function saveChatState() {
  try {
    // Cap the stored log to bound sessionStorage usage.
    const trimmedLog = chatLog.slice(-60);
    sessionStorage.setItem(CHAT_STATE_KEY, JSON.stringify({ chatLog: trimmedLog, chatHistory }));
  } catch (e) {
    console.error('Could not save chat state:', e); // e.g. storage disabled/full -- chat still works, just won't persist
  }
}

// Dispatches message action buttons. Actions are stored as plain data so they can be restored.
async function runAction(action) {
  switch (action.type) {
    case 'navigate':
      window.location.href = action.url;
      break;
    case 'directions': {
      // Use a fresh location at click time.
      let coords = null;
      try { coords = await getUserLocation(); } catch (e) { coords = null; }
      const url = new URL(action.url, window.location.origin);
      if (coords) {
        url.searchParams.set('fromlat', coords.lat);
        url.searchParams.set('fromlng', coords.lng);
      }
      window.location.href = url.pathname + url.search;
      break;
    }
    case 'planMyDay':
      planMyDay(action.day ?? null, { notify: action.notify !== false });
      break;
  }
}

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

// Hides the greeting and docks the input bar at the bottom
function hideGreeting() {
  const greeting = document.getElementById('aiGreeting');
  const input = document.getElementById('inputArea');
  if (greeting) greeting.classList.add('hidden');
  if (input) input.classList.add('bottom');
}

function escapeHtml(value) {
  const div = document.createElement('div');
  div.textContent = value;
  return div.innerHTML;
}

// Messages
// Renders a chat message. `record` controls whether it is saved to the chat log.
function addMessage(role, html, actions = [], record = true) {
  hideGreeting();

  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;


  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.innerHTML = html;

  if (actions.length) {
    const act = document.createElement('div');
    act.className = 'msg-actions';
    actions.forEach((action) => {
      const btn = document.createElement('button');
      btn.className = 'msg-action-btn';
      btn.textContent = action.label;
      btn.addEventListener('click', (e) => {
        e.currentTarget.disabled = true;
        runAction(action);
      });
      act.appendChild(btn);
    });
    bubble.appendChild(act);
  }

  wrap.appendChild(bubble);
  chatMessages.appendChild(wrap);
  chatMessages.scrollTop = chatMessages.scrollHeight;

  if (record) {
    chatLog.push({ role, html, actions });
    saveChatState();
  }

  return wrap;
}

// Restores the saved conversation on page load.
let hasRestoredChatState = false;

function restoreChatState() {
  if (hasRestoredChatState) return;
  hasRestoredChatState = true;

  let saved = null;
  try {
    const raw = sessionStorage.getItem(CHAT_STATE_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch (e) {
    console.error('Could not restore chat state:', e);
  }
  if (!saved) return;

  chatHistory = Array.isArray(saved.chatHistory) ? saved.chatHistory : [];
  (saved.chatLog || []).forEach(m => addMessage(m.role, m.html, m.actions || [], false));
  chatLog = saved.chatLog || []; // restore the backing array itself, not just the DOM
}
restoreChatState();

// ---------------------------------------------------------------------------
// Typing indicator with rotating status messages
// ---------------------------------------------------------------------------
let typingTimer = null;

// Pick status messages that fit what the user asked, so the wait feels purposeful.
function getTypingSteps(query = '') {
  const q = query.toLowerCase();
  const steps = ['Thinking'];

  if (/(office|department|hod|dean|contact|lecturer)/.test(q)) {
    steps.push('Checking the database', 'Looking up the office');
  } else if (/(near|close|around|nearby)/.test(q)) {
    steps.push('Checking where you are', 'Looking for places nearby');
  } else if (/(where|find|locate|direction|how do i get|go to|building|hall|theatre|lab|library)/.test(q)) {
    steps.push('Checking the database', 'Looking for the building');
  } else {
    steps.push('Checking the database', 'Looking for the best answer');
  }

  steps.push('Putting it together');
  return steps;
}

function addTyping(query = '', customSteps = null) {
  removeTyping(); // never stack two indicators

  const steps = customSteps || getTypingSteps(query);

  const wrap = document.createElement('div');
  wrap.className = 'msg bot';
  wrap.id = 'typingIndicator';

  const row = document.createElement('div');
  row.className = 'typing-row';

  const dots = document.createElement('div');
  dots.className = 'typing-dots';
  dots.innerHTML = '<span></span><span></span><span></span>';

  const label = document.createElement('span');
  label.className = 'typing-label';
  label.setAttribute('aria-live', 'polite');
  label.textContent = steps[0] + '…';

  row.appendChild(dots);
  row.appendChild(label);
  wrap.appendChild(row);
  chatMessages.appendChild(wrap);
  chatMessages.scrollTop = chatMessages.scrollHeight;

  const startedAt = Date.now();
  let i = 0;

  const setLabel = (text) => {
    label.classList.add('fade');
    setTimeout(() => {
      label.textContent = text + '…';
      label.classList.remove('fade');
    }, 3500);
  };

  typingTimer = setInterval(() => {
    const elapsed = Date.now() - startedAt;

    // Indicate that a backup model may be in use when the reply is slow.
    if (elapsed > 10000) {
      setLabel('Still working, trying another route');
      return;
    }

    if (i < steps.length - 1) {
      i += 1;
      setLabel(steps[i]);
    }
  }, 1800);

  return wrap;
}

function removeTyping() {
  if (typingTimer) {
    clearInterval(typingTimer);
    typingTimer = null;
  }
  const t = document.getElementById('typingIndicator');
  if (t) t.remove();
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseMarkdown(text) {
  return escapeHtml(text)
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
  resizeChatInput();
  sendBtn.disabled = true;
  addMessage('user', parseMarkdown(query));
  addTyping(query);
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
      // Get Directions carries the user's live coordinates so the map can draw the route.
      if (coords) {
        actions.push({ label: 'Get Directions', type: 'directions', url: data.map_url });
      }
      // View on Map highlights the building without drawing a route.
      actions.push({ label: 'View on Map', type: 'navigate', url: data.map_url });
    }

    // Offer Plan My Day when the server returns a plan day.
    if (data.plan_day !== undefined && data.plan_day !== null) {
      // Reminders are disabled for typed schedules.
      actions.push({ label: 'Plan My Day', type: 'planMyDay', day: data.plan_day, notify: false });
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
    const fileToSend = selectedFile;
    const note = query;

    hideGreeting();
    clearFileCard();
    chatInput.value = '';
    resizeChatInput();
    sendBtn.disabled = true;

    const attachment = `<em>Attached: ${escapeHtml(fileToSend.name)}</em>`;
    addMessage('user', note ? `${parseMarkdown(note)}<br>${attachment}` : attachment);
    addTyping('', ['Reading your timetable', 'Matching venues to the map', 'Saving your schedule']);

    try {
      const formData = new FormData();

      if (fileToSend.type.includes('pdf')) {
        formData.append('pdf', fileToSend);
      } else {
        const text = await fileToSend.text();
        formData.append('text', text);
      }

      if (note) {
        formData.append('message', note);
        formData.append('history', JSON.stringify(chatHistory));
      }

      const response = await fetch('/api/timetable/upload', {
        method: 'POST',
        body: formData
      });

      const data = await response.json();
      removeTyping();

      if (data.success) {
        const replyText = data.reply || `Success: ${data.message}`;
        chatHistory.push({ role: 'user', text: note || `Uploaded timetable: ${fileToSend.name}` });
        chatHistory.push({ role: 'model', text: replyText });
        if (chatHistory.length > 12) chatHistory = chatHistory.slice(-12);

        addMessage('bot', parseMarkdown(replyText), [
          { label: 'Plan My Day', type: 'planMyDay', day: null, notify: true }
        ]);
      } else {
        addMessage('bot', `Error: ${data.error}`);
      }
    } catch (error) {
      console.error('Upload failed:', error);
      removeTyping();
      addMessage('bot', 'Upload failed. Try again.');
    } finally {
      sendBtn.disabled = false;
    }
  } else if (query) {
    // Handle regular chat
    sendQuery(query);
  }
});

// Fetches and displays the day plan. `day` is 0 (Mon) to 5 (Sat), or null for today.
async function planMyDay(day = null, { notify = true } = {}) {
  if (typeof day !== 'number') day = null; // guards against an Event object sneaking in
  addTyping('', ['Reading your timetable', 'Mapping your route', 'Checking places near each class']);
  try {
    const response = await fetch(day === null ? '/api/routes/plan-day' : `/api/routes/plan-day?day=${day}`);
    const data = await response.json();
    removeTyping();

    if (data.message) {
      // Update history before addMessage(), which persists it.
      chatHistory.push({ role: 'model', text: data.message });
      if (chatHistory.length > 12) chatHistory = chatHistory.slice(-12);
      addMessage('bot', data.message);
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

    if (notify) scheduleClassNotifications(data.stops);

    // Building ids passed to the map page.
    const classStopIds = Array.isArray(data.class_stop_ids)
      ? data.class_stop_ids
      : data.stops.map(stop => stop.building_id);
    const routeStopIds = Array.isArray(data.route_stop_ids)
      ? data.route_stop_ids
      : classStopIds;
    const restPointIds = Array.isArray(data.rest_point_ids) ? data.rest_point_ids : [];
    const mapParams = new URLSearchParams({ stops: classStopIds.join(',') });
    if (restPointIds.length) {
      mapParams.set('rest_route', routeStopIds.join(','));
      mapParams.set('rest_points', restPointIds.join(','));
    }
    const actions = [
      { label: 'View on Map', type: 'navigate', url: `/map?${mapParams.toString()}` }
    ];

    // Update history before addMessage().
    chatHistory.push({ role: 'model', text: summary });
    if (chatHistory.length > 12) chatHistory = chatHistory.slice(-12);
    addMessage('bot', summary, actions);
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

chatInput.addEventListener('input', resizeChatInput);
window.addEventListener('resize', resizeChatInput);

function setQuery(q) {
  chatInput.value = q;
  resizeChatInput();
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
}

// Hides and resets the file card without removing it from the DOM.
function clearFileCard() {
  selectedFile = null;
  const fileCard = document.getElementById('fileCard');
  if (fileCard) {
    fileCard.style.display = 'none';
    fileCard.innerHTML = '';
  }
}

function removeUploadedFile(btn) {
  clearFileCard();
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